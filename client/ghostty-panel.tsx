import {
  openExternalUrl,
  type PluginWorkspacePanelProps,
  useRpc,
  useSettings,
  useSubscription,
  useTabState,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import { z } from "zod";
import {
  type AttachmentTransport,
  attachmentAbort,
  attachmentBegin,
  attachmentChunk,
  attachmentFinish,
  uploadAttachment,
} from "../shared/attachments";
import { terminalSettings, type TerminalSettings } from "../shared/settings";
import {
  decodeTerminalFrame,
  TerminalOpcode,
  terminalFonts,
  terminalInput,
  terminalResize,
  terminalResolveLink,
  terminalStream,
} from "../shared/terminal";
import type { ResolvedFile } from "./file-links";
import { probeClientFonts, terminalFontConfig, terminalFontKey } from "./fonts";
import { GHOSTTY_ICON } from "./icon";
import { trackGhosttyTab, useGhosttySession } from "./integrations";
import { openFileTarget } from "./open-file";
import { useLaunchClaim } from "./takeover";
import { createSerialSender } from "./serial-sender";
import type { FindStatus } from "./terminal-find";
import { type GhosttyTerminalHandle, mountTerminal, terminalThemeKey } from "./web";
type PanelTheme = PluginWorkspacePanelProps["theme"];

const tabStateSchema = z.object({ sessionId: z.string() });
const emptyTabState = { sessionId: "" };
const DEFAULT_SETTINGS: TerminalSettings = terminalSettings.schema.parse({});
const ERROR_TOAST_INTERVAL_MS = 5000;
/** `crypto.randomUUID` is missing on some hosts, so build an id from random bytes. */
function newSessionId(): string {
  const bytes = new Uint8Array(16);
  const webCrypto = globalThis.crypto as { getRandomValues?(array: Uint8Array): unknown } | undefined;
  if (webCrypto?.getRandomValues) webCrypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return `ghostty-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** What the mounted emulator calls into; the live session fills it in. */
interface TerminalBridge {
  input(data: string): void;
  resize(cols: number, rows: number): void;
  resolveLink(candidate: string): Promise<ResolvedFile | null>;
}

const idleBridge: TerminalBridge = {
  input() { },
  resize() { },
  resolveLink: () => Promise.resolve(null),
};

/** One mounted emulator and the size it was fitted to. Later sizes travel by the resize RPC. */
interface MountedTerminal {
  handle: GhosttyTerminalHandle;
  cols: number;
  rows: number;
  /** Tells instances apart: a new emulator needs a fresh subscription to receive the replay. */
  generation: number;
}

function useBannerStyles(theme: PanelTheme) {
  return useMemo(
    () => ({
      banner: {
        position: "absolute" as const,
        left: 8,
        right: 8,
        bottom: 8,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 12,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      message: { flex: 1, color: theme.colors.foreground },
      error: { flex: 1, color: theme.colors.statusDanger },
      action: { color: theme.colors.accent },
    }),
    [theme],
  );
}

interface BannerProps {
  theme: PanelTheme;
  message: string;
  failed?: boolean;
  actionLabel: string;
  onAction(): void;
}

function Banner({ theme, message, failed, actionLabel, onAction }: BannerProps) {
  const styles = useBannerStyles(theme);
  return (
    <View style={styles.banner}>
      <Text selectable style={failed ? styles.error : styles.message}>
        {message}
      </Text>
      <Pressable accessibilityRole="button" accessibilityLabel={actionLabel} onPress={onAction}>
        <Text style={styles.action}>{actionLabel}</Text>
      </Pressable>
    </View>
  );
}

/** Marks the tab as modified while a shell prints output the user is not looking at. */
interface ActivityTracker {
  /** Live output arrived. Sets the tab dot unless the terminal has the user's attention. */
  output(): void;
  /** The user typed in, clicked, or focused the terminal. Clears the tab dot. */
  attended(): void;
}

interface TerminalSessionProps {
  theme: PanelTheme;
  sessionId: string;
  workspaceId: string;
  cwd: string;
  terminal: MountedTerminal;
  bridge: RefObject<TerminalBridge>;
  activity: ActivityTracker;
  onRestart(): void;
  onReconnect(): void;
}

/**
 * The live link between one emulator and one shell. Renders only status. The parent keys it on
 * the session, emulator and reconnect count, so a new key means a new subscription and a replay.
 */
function TerminalSession({
  theme,
  sessionId,
  workspaceId,
  cwd,
  terminal,
  bridge,
  activity,
  onRestart,
  onReconnect,
}: TerminalSessionProps) {
  const { handle } = terminal;
  const sendInput = useRpc(terminalInput);
  const sendResize = useRpc(terminalResize);
  const resolveLink = useRpc(terminalResolveLink);
  const toast = useToast();
  const latest = useRef({ sendInput, sendResize, resolveLink, toast, onRestart });
  latest.current = { sendInput, sendResize, resolveLink, toast, onRestart };
  const [exitCode, setExitCode] = useState<number | null>(null);
  const exited = useRef(false);
  const restarted = useRef(false);

  // Shallow-stable: the size is the one the emulator had at mount, so a resize never resubscribes.
  const subscriptionInput = useMemo(
    () => ({ sessionId, workspaceId, cwd, cols: terminal.cols, rows: terminal.rows }),
    [sessionId, workspaceId, cwd, terminal],
  );

  const status = useSubscription(terminalStream, subscriptionInput, (event) => {
    const frame = decodeTerminalFrame(event);
    if (!frame) return;
    if (frame.opcode === TerminalOpcode.Exit) {
      exited.current = true;
      handle.write(`\r\n\x1b[2m[process exited with code ${frame.exitCode}]\x1b[0m\r\n`);
      setExitCode(frame.exitCode);
      return;
    }
    if (frame.opcode === TerminalOpcode.Replay) handle.reset();
    else activity.output();
    handle.write(frame.payload);
  });

  useEffect(() => {
    let lastReported = 0;
    const report = (cause: unknown) => {
      const now = Date.now();
      if (now - lastReported < ERROR_TOAST_INTERVAL_MS) return;
      lastReported = now;
      latest.current.toast.error(`Terminal request failed: ${messageOf(cause)}`);
    };
    const sendKeys = createSerialSender<string>(
      (data) => latest.current.sendInput({ sessionId, data }),
      (pending, next) => pending + next,
      report,
    );
    const sendSize = createSerialSender<{ cols: number; rows: number }>(
      ({ cols, rows }) => latest.current.sendResize({ sessionId, cols, rows }),
      (_pending, next) => next,
      report,
    );
    const live: TerminalBridge = {
      input(data) {
        activity.attended();
        // After the shell exits, the next keypress starts a new one instead of going nowhere.
        if (!exited.current) sendKeys(data);
        else if (!restarted.current) {
          restarted.current = true;
          latest.current.onRestart();
        }
      },
      resize(cols, rows) {
        if (!exited.current) sendSize({ cols, rows });
      },
      resolveLink: (candidate) =>
        latest.current.resolveLink({ sessionId, workspaceDir: cwd, candidate }),
    };
    bridge.current = live;
    return () => {
      if (bridge.current === live) bridge.current = idleBridge;
    };
  }, [bridge, sessionId, cwd, activity]);

  // A resize can land before the daemon has the session, so tell it the size once it is live.
  const live = status.status === "live";
  useEffect(() => {
    if (live) bridge.current.resize(handle.cols, handle.rows);
  }, [live, bridge, handle]);

  const restart = useCallback(() => {
    if (restarted.current) return;
    restarted.current = true;
    latest.current.onRestart();
  }, []);

  if (exitCode !== null) {
    return (
      <Banner
        theme={theme}
        message={`The shell exited with code ${exitCode}.`}
        actionLabel="Restart"
        onAction={restart}
      />
    );
  }
  if (status.status === "error") {
    return (
      <Banner
        theme={theme}
        failed
        message={`Terminal connection failed: ${status.error.message}`}
        actionLabel="Retry"
        onAction={onReconnect}
      />
    );
  }
  if (status.status === "closed") {
    return (
      <Banner
        theme={theme}
        message="The terminal connection closed."
        actionLabel="Reconnect"
        onAction={onReconnect}
      />
    );
  }
  return null;
}

interface KeyPressData {
  key: string;
  shiftKey?: boolean;
}

interface FindBarProps {
  theme: PanelTheme;
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  status: FindStatus;
  /** Changes each time Ctrl+F is pressed, so an open bar takes focus again. */
  focusNonce: number;
  onQuery(query: string): void;
  onToggleCase(): void;
  onToggleRegex(): void;
  onNext(): void;
  onPrevious(): void;
  onClose(): void;
}

function describeFind(status: FindStatus): string {
  if (status.state === "idle") return "";
  if (status.state === "invalid") return "Invalid pattern";
  if (status.total === 0) return status.state === "searching" ? "Searching…" : "No results";
  const more = status.capped ? "+" : status.state === "searching" ? "…" : "";
  return `${status.current} of ${status.total}${more}`;
}

function FindBar(props: FindBarProps) {
  const { theme, status, focusNonce } = props;
  const input = useRef<TextInput>(null);
  useEffect(() => {
    input.current?.focus();
  }, [focusNonce]);
  const styles = useMemo(
    () => ({
      bar: {
        position: "absolute" as const,
        top: 8,
        right: 16,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        padding: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      input: { width: 180, paddingHorizontal: 6, paddingVertical: 2, color: theme.colors.foreground },
      count: { minWidth: 64, color: theme.colors.foregroundMuted },
      invalid: { minWidth: 64, color: theme.colors.statusDanger },
      button: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 },
      on: { backgroundColor: theme.colors.surface2 },
      label: { color: theme.colors.foreground },
    }),
    [theme],
  );
  const onKeyPress = useCallback(
    (event: { nativeEvent: unknown }) => {
      const key = event.nativeEvent as KeyPressData;
      if (key.key === "Enter") {
        if (key.shiftKey) props.onPrevious();
        else props.onNext();
      } else if (key.key === "Escape") props.onClose();
    },
    [props.onNext, props.onPrevious, props.onClose],
  );
  return (
    <View style={styles.bar}>
      <TextInput
        ref={input}
        value={props.query}
        onChangeText={props.onQuery}
        onKeyPress={onKeyPress}
        placeholder="Find"
        placeholderTextColor={theme.colors.foregroundMuted}
        selectTextOnFocus
        autoFocus
        autoCorrect={false}
        autoCapitalize="none"
        accessibilityLabel="Find in terminal"
        style={styles.input}
      />
      <Text style={status.state === "invalid" ? styles.invalid : styles.count}>
        {describeFind(status)}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Match case"
        accessibilityState={{ selected: props.caseSensitive }}
        onPress={props.onToggleCase}
        style={[styles.button, props.caseSensitive ? styles.on : null]}
      >
        <Text style={styles.label}>Aa</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Regular expression"
        accessibilityState={{ selected: props.regex }}
        onPress={props.onToggleRegex}
        style={[styles.button, props.regex ? styles.on : null]}
      >
        <Text style={styles.label}>.*</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Previous match"
        onPress={props.onPrevious}
        style={styles.button}
      >
        <Icon name="ChevronUp" size={14} color={theme.colors.foreground} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Next match"
        onPress={props.onNext}
        style={styles.button}
      >
        <Icon name="ChevronDown" size={14} color={theme.colors.foreground} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close find"
        onPress={props.onClose}
        style={styles.button}
      >
        <Icon name="X" size={14} color={theme.colors.foreground} />
      </Pressable>
    </View>
  );
}

const FIND_DEBOUNCE_MS = 120;
const idleFind: FindStatus = { state: "idle" };

/** The slice of the DOM the activity tracking reads. The plugin builds without the DOM lib. */
interface DomLike {
  hasFocus?(): boolean;
}

function readDocument(): DomLike | undefined {
  if (!("document" in globalThis)) return undefined;
  const doc: unknown = Reflect.get(globalThis, "document");
  if (!doc || typeof doc !== "object") return undefined;
  return doc as DomLike;
}
interface DomElementLike {
  offsetWidth?: number;
  offsetHeight?: number;
  addEventListener?(type: string, listener: () => void, capture?: boolean): void;
  removeEventListener?(type: string, listener: () => void, capture?: boolean): void;
}

function WebTerminal({ theme, workspaceId, tab, params }: PluginWorkspacePanelProps) {
  const [tabState, setTabState] = useTabState(tab, tabStateSchema, emptyTabState);
  const settingsState = useSettings(terminalSettings);
  const listFonts = useRpc(terminalFonts);
  const attachmentRpc: AttachmentTransport = {
    begin: useRpc(attachmentBegin),
    chunk: useRpc(attachmentChunk),
    finish: useRpc(attachmentFinish),
    abort: useRpc(attachmentAbort),
  };
  const attachmentTransport = useRef(attachmentRpc);
  attachmentTransport.current = attachmentRpc;
  const [hostFonts, setHostFonts] = useState<string[]>([]);
  const cwd = useWorkspace(workspaceId, (workspace) => workspace.directory);
  const toast = useToast();
  const layout = useWorkspaceLayout(workspaceId);
  const parent = useRef<View>(null);
  const modified = useRef(false);
  const latestTab = useRef(tab);
  latestTab.current = tab;
  const activity = useMemo<ActivityTracker>(() => {
    const mark = (next: boolean) => {
      if (modified.current === next) return;
      modified.current = next;
      try {
        latestTab.current.setModified(next);
      } catch {
        modified.current = !next;
      }
    };
    // Watching means the window is focused and this tab is visible on screen (including split panes).
    const watching = () => {
      const doc = readDocument();
      if (!doc) return true;
      if (doc.hasFocus?.() === false) return false;
      const host = parent.current as unknown as DomElementLike | null;
      if (!host) return false;
      return !((host.offsetWidth ?? 1) === 0 && (host.offsetHeight ?? 1) === 0);
    };
    return {
      output() {
        if (!watching()) mark(true);
      },
      attended() {
        mark(false);
      },
    };
  }, []);

  // Looking at the terminal clears the dot, as does closing the panel.
  useEffect(() => {
    const host = parent.current as unknown as DomElementLike | null;
    const attended = () => activity.attended();
    host?.addEventListener?.("focusin", attended, true);
    host?.addEventListener?.("pointerdown", attended, true);
    return () => {
      host?.removeEventListener?.("focusin", attended, true);
      host?.removeEventListener?.("pointerdown", attended, true);
      activity.attended();
    };
  }, [activity]);

  // Kill the daemon PTY immediately when this Ghostty tab is removed from the workspace layout.
  useEffect(() => {
    if (!tabState.sessionId || !tab.id) return undefined;
    return trackGhosttyTab(workspaceId, tab.id, tabState.sessionId);
  }, [workspaceId, tab.id, tabState.sessionId]);

  const sessionInfo = useGhosttySession(tabState.sessionId);
  const headerTitle = useMemo(() => {
    if (sessionInfo?.displayTitle) return sessionInfo.displayTitle;
    const folder = cwd ? cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() : "";
    return folder ? `Ghostty · ${folder}` : "Ghostty";
  }, [sessionInfo?.displayTitle, cwd]);

  // Forward dynamic title to the host tab if a future Paseo version adds `tab.setTitle`.
  useEffect(() => {
    const mutableTab = tab as { setTitle?: (title: string) => void };
    mutableTab.setTitle?.(headerTitle);
  }, [tab, headerTitle]);

  useEffect(() => {
    let cancelled = false;
    listFonts({}).then(
      (result) => {
        if (!cancelled) setHostFonts(result.families);
      },
      () => { },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const activeSettings = settingsState.status === "ready" ? settingsState.values : DEFAULT_SETTINGS;
  const fontCatalog = useMemo(() => probeClientFonts(hostFonts), [hostFonts]);
  const fontConfig = useMemo(
    () => terminalFontConfig(activeSettings, fontCatalog.nerdFonts),
    [
      activeSettings.fontFamily,
      activeSettings.iconFont,
      activeSettings.fontSize,
      activeSettings.lineHeight,
      activeSettings.fontLigatures,
      fontCatalog.nerdFonts,
    ],
  );
  const fontKey = terminalFontKey(fontConfig);
  const bridge = useRef<TerminalBridge>(idleBridge);
  const generations = useRef(0);
  const [terminal, setTerminal] = useState<MountedTerminal | null>(null);
  const [mountError, setMountError] = useState<string | null>(null);
  const [mountAttempt, setMountAttempt] = useState(0);
  const [reconnects, setReconnects] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findFocus, setFindFocus] = useState(0);
  const [findQuery, setFindQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [findStatus, setFindStatus] = useState<FindStatus>(idleFind);

  const openFile = useCallback(
    (file: ResolvedFile, beside: boolean) => {
      try {
        if (!openFileTarget(layout, cwd ?? "", file, beside).opened) {
          toast.error(`${file.path} is outside this workspace.`);
        }
      } catch (cause) {
        toast.error(`Could not open ${file.path}: ${messageOf(cause)}`);
      }
    },
    [layout, cwd, toast],
  );

  const latest = useRef({ theme, fontConfig, toast, setTabState, openFile });
  latest.current = { theme, fontConfig, toast, setTabState, openFile };
  // Persist the id before any subscription uses it, so a reload re-attaches to the same shell.
  const { sessionId } = tabState;
  const requestedId = useRef(false);
  // A tab the takeover opened claims its launch instead of starting a fresh shell.
  const claimLaunch = useLaunchClaim(params, tab.id, layout);
  useEffect(() => {
    if (sessionId !== "" || requestedId.current) return;
    requestedId.current = true;
    const claim = claimLaunch(newSessionId());
    if (!claim) {
      latest.current.setTabState({ sessionId: newSessionId() });
      return;
    }
    void claim.then((outcome) => {
      if (outcome.kind === "session") latest.current.setTabState({ sessionId: outcome.sessionId });
    });
  }, [sessionId]);

  // ghostty-webgpu updates themes and fonts live; toggling ligatures or presentation remounts the terminal.
  const themeKey = terminalThemeKey(theme);
  const ligaturesEnabled = fontConfig.fontLigatures;
  const presentation = activeSettings.presentation;
  useEffect(() => {
    const element = parent.current;
    if (!element) return;
    let cancelled = false;
    let handle: GhosttyTerminalHandle | null = null;
    setMountError(null);
    mountTerminal({
      parent: element,
      theme: latest.current.theme,
      font: latest.current.fontConfig,
      presentation,
      onData: (data) => bridge.current.input(data),
      onResize: (cols, rows) => bridge.current.resize(cols, rows),
      onExternalLink: (url) => {
        if (!/^https?:\/\//i.test(url)) return;
        openExternalUrl(url).catch((cause) =>
          latest.current.toast.error(`Could not open ${url}: ${messageOf(cause)}`),
        );
      },
      resolveFile: (candidate) => bridge.current.resolveLink(candidate),
      onOpenFile: (file, beside) => latest.current.openFile(file, beside),
      onFindRequest: () => {
        setFindOpen(true);
        setFindFocus((count) => count + 1);
      },
      onFindStatus: setFindStatus,
      uploadFile: (name, mime, bytes) => uploadAttachment(attachmentTransport.current, name, mime, bytes),
      onAttachmentError: (message) => latest.current.toast.error(message),
    }).then(
      (mounted) => {
        if (cancelled) {
          mounted.dispose();
          return;
        }
        handle = mounted;
        generations.current += 1;
        setTerminal({
          handle: mounted,
          cols: mounted.cols,
          rows: mounted.rows,
          generation: generations.current,
        });
      },
      (cause) => {
        console.error("Ghostty terminal mount failed:", cause);
        if (!cancelled) setMountError(messageOf(cause));
      },
    );
    return () => {
      cancelled = true;
      setTerminal(null);
      handle?.dispose();
    };
  }, [ligaturesEnabled, presentation, mountAttempt]);

  // Apply theme, font, size, and line-height changes live without remounting or replaying scrollback.
  const emulator = terminal?.handle ?? null;
  useEffect(() => {
    emulator?.setTheme(theme);
  }, [emulator, themeKey]);
  useEffect(() => {
    emulator?.setFont(fontConfig);
  }, [emulator, fontKey]);
  useEffect(() => {
    if (!emulator) return;
    if (!findOpen || findQuery === "") {
      emulator.clearFind();
      return;
    }
    const timer = setTimeout(
      () => emulator.find(findQuery, { caseSensitive, regex }),
      FIND_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [emulator, findOpen, findQuery, caseSensitive, regex]);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindStatus(idleFind);
    emulator?.focus();
  }, [emulator]);
  const findNext = useCallback(() => emulator?.findNext(), [emulator]);
  const findPrevious = useCallback(() => emulator?.findPrevious(), [emulator]);
  const toggleCase = useCallback(() => setCaseSensitive((value) => !value), []);
  const toggleRegex = useCallback(() => setRegex((value) => !value), []);

  const restart = useCallback(() => {
    latest.current.setTabState({ sessionId: newSessionId() });
  }, []);
  const reconnect = useCallback(() => setReconnects((count) => count + 1), []);
  const retryMount = useCallback(() => setMountAttempt((count) => count + 1), []);

  const openFind = useCallback(() => {
    setFindOpen(true);
    setFindFocus((count) => count + 1);
  }, []);

  const styles = useMemo(
    () => ({
      panel: { flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 },
      header: {
        height: 26,
        paddingHorizontal: 10,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      headerLeft: {
        flex: 1,
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      headerTitle: {
        flexShrink: 1,
        fontSize: 12,
        fontWeight: "500" as const,
        color: theme.colors.foreground,
      },
      headerCwd: {
        flexShrink: 2,
        fontSize: 11,
        color: theme.colors.foregroundMuted,
      },
      headerAction: {
        padding: 3,
        borderRadius: 4,
      },
      host: { flex: 1, minHeight: 0, position: "relative" as const, overflow: "hidden" as const },
    }),
    [theme],
  );

  const displayCwd = sessionInfo?.cwd ?? cwd ?? "";

  return (
    <View style={styles.panel}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Icon
            icon={GHOSTTY_ICON}
            size={13}
            color={sessionInfo?.busy ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <Text numberOfLines={1} style={styles.headerTitle}>
            {headerTitle}
          </Text>
          {displayCwd ? (
            <Text numberOfLines={1} style={styles.headerCwd}>
              {displayCwd}
            </Text>
          ) : null}
        </View>
        <Pressable
          accessibilityLabel="Find in terminal"
          onPress={openFind}
          style={styles.headerAction}
        >
          <Icon name="Search" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      <View ref={parent} style={styles.host} />
      {terminal && cwd && sessionId ? (
        <TerminalSession
          key={`${sessionId}:${terminal.generation}:${reconnects}`}
          theme={theme}
          sessionId={sessionId}
          workspaceId={workspaceId}
          cwd={cwd}
          terminal={terminal}
          bridge={bridge}
          activity={activity}
          onRestart={restart}
          onReconnect={reconnect}
        />
      ) : null}
      {findOpen ? (
        <FindBar
          theme={theme}
          query={findQuery}
          caseSensitive={caseSensitive}
          regex={regex}
          status={findStatus}
          focusNonce={findFocus}
          onQuery={setFindQuery}
          onToggleCase={toggleCase}
          onToggleRegex={toggleRegex}
          onNext={findNext}
          onPrevious={findPrevious}
          onClose={closeFind}
        />
      ) : null}
      {mountError ? (
        <Banner
          theme={theme}
          failed
          message={`The Ghostty terminal could not start: ${mountError}`}
          actionLabel="Retry"
          onAction={retryMount}
        />
      ) : null}
    </View>
  );
}

function UnavailableNotice({ theme }: { theme: PanelTheme }) {
  const styles = useMemo(
    () => ({
      panel: {
        flex: 1,
        minHeight: 0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 8,
        padding: 24,
        backgroundColor: theme.colors.surface0,
      },
      title: { color: theme.colors.foreground, fontSize: 16, textAlign: "center" as const },
      detail: { color: theme.colors.foregroundMuted, textAlign: "center" as const },
    }),
    [theme],
  );
  return (
    <View style={styles.panel}>
      <Text style={styles.title}>The Ghostty terminal is not available on this device.</Text>
      <Text style={styles.detail}>Open this workspace in the Paseo desktop or web app to use it.</Text>
    </View>
  );
}

export function GhosttyPanel(props: PluginWorkspacePanelProps) {
  if (Platform.OS !== "web" || props.layout.platform !== "web") {
    return <UnavailableNotice theme={props.theme} />;
  }
  return <WebTerminal {...props} />;
}

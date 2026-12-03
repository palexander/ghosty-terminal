import {
  type PluginSurfaceProps,
  type SettingsState,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Text, View } from "react-native";
import type { z } from "zod";
import { terminalSettings } from "../shared/settings";
import { terminalFonts, terminalShells } from "../shared/terminal";
import {
  type ClientFontCatalog,
  FONT_SIZE_OPTIONS,
  ICON_FONT_AUTO,
  ICON_FONT_NONE,
  LINE_HEIGHT_OPTIONS,
  probeClientFonts,
  terminalFontConfig,
} from "./fonts";

type Theme = PluginSurfaceProps["theme"];
type ReadySettings = Extract<SettingsState<typeof terminalSettings.schema>, { status: "ready" }>;
type Values = z.infer<typeof terminalSettings.schema>;
const PRESENTATION_OPTIONS: readonly { label: string; value: "immediate" | "frame" }[] = [
  { label: "Immediate (lowest latency)", value: "immediate" },
  { label: "Frame-synced", value: "frame" },
];
type ShellList = z.infer<(typeof terminalShells)["output"]>;

type Shells =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; list: ShellList };

const AUTO = "";
const CUSTOM = "custom";
const CUSTOM_FONT = "__custom__";

function useShells(): [Shells, () => void] {
  const listShells = useRpc(terminalShells);
  const [state, setState] = useState<Shells>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    listShells({}).then(
      (list) => {
        if (!cancelled) setState({ status: "ready", list });
      },
      (cause) => {
        if (!cancelled) {
          setState({ status: "error", message: cause instanceof Error ? cause.message : String(cause) });
        }
      },
    );
    return () => {
      cancelled = true;
    };
    // `listShells` is a fresh function each render; one request per attempt is enough.
  }, [attempt]);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  return [state, retry];
}

function useFonts(): ClientFontCatalog {
  const listFonts = useRpc(terminalFonts);
  const [hostFonts, setHostFonts] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    listFonts({}).then(
      (result) => {
        if (!cancelled) setHostFonts(result.families);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return useMemo(() => probeClientFonts(hostFonts), [hostFonts]);
}

/** Text fields cannot save on blur (the settings input has no such callback), so they keep a draft. */
interface Draft {
  values: Partial<Pick<Values, "customCommand" | "shellArgs" | "fontFamily">>;
  /** The revision when editing began: another client's save then produces a conflict. */
  revision: string;
}

function shellOptions(shells: Shells, current: string) {
  const options: { label: string; value: string }[] = [];
  if (shells.status === "ready") {
    const auto = shells.list.shells.find((shell) => shell.id === shells.list.autoId);
    options.push({ label: `Auto (${auto?.label ?? shells.list.autoId})`, value: AUTO });
    for (const shell of shells.list.shells) options.push({ label: shell.label, value: shell.id });
  } else {
    options.push({ label: "Auto", value: AUTO });
  }
  options.push({ label: "Custom…", value: CUSTOM });
  if (!options.some((option) => option.value === current)) {
    options.push({ label: `${current} (not found)`, value: current });
  }
  return options;
}

function fontFamilyOptions(catalog: ClientFontCatalog) {
  const options: { label: string; value: string }[] = [{ label: "Default (Auto)", value: AUTO }];
  for (const font of catalog.fonts) {
    if (!font.monospace && !font.nerdFont) continue;
    const tag = font.nerdFont ? (font.monospace ? " (Nerd Font)" : " (Icons)") : "";
    options.push({ label: `${font.family}${tag}`, value: font.family });
  }
  options.push({ label: "Custom…", value: CUSTOM_FONT });
  return options;
}

function iconFontOptions(catalog: ClientFontCatalog, current: string) {
  const primaryAuto = catalog.nerdFonts[0];
  const options: { label: string; value: string }[] = [
    {
      label: primaryAuto ? `Auto (${primaryAuto})` : "Auto (System symbols)",
      value: ICON_FONT_AUTO,
    },
  ];
  for (const family of catalog.nerdFonts) {
    options.push({ label: family, value: family });
  }
  options.push({ label: "None (Primary font only)", value: ICON_FONT_NONE });
  if (!options.some((option) => option.value === current)) {
    options.push({ label: current, value: current });
  }
  return options;
}

function fontSizeOptions(current: number) {
  const values = new Set<number>(FONT_SIZE_OPTIONS);
  values.add(Math.round(current));
  return [...values]
    .sort((a, b) => a - b)
    .map((size) => ({ label: `${size} px`, value: String(size) }));
}

function lineHeightOptions(current: number) {
  const rounded = Math.round(current * 100) / 100;
  const values = new Set<number>(LINE_HEIGHT_OPTIONS);
  values.add(rounded);
  return [...values]
    .sort((a, b) => a - b)
    .map((lh) => ({
      label: lh === 1.0 ? "1.0 (Default)" : lh.toFixed(1),
      value: String(lh),
    }));
}

function FontPreview({
  values,
  catalog,
  theme,
}: {
  values: Values;
  catalog: ClientFontCatalog;
  theme: Theme;
}) {
  const config = useMemo(
    () => terminalFontConfig(values, catalog.nerdFonts),
    [values.fontFamily, values.iconFont, values.fontSize, values.lineHeight, values.fontLigatures, catalog.nerdFonts],
  );

  const webTextStyle = useMemo(() => {
    const base = {
      color: theme.colors.foreground,
      fontFamily: config.fontFamily,
      fontSize: config.fontSize,
      lineHeight: Math.round(config.fontSize * 1.35 * config.lineHeight),
    };
    if (Platform.OS !== "web") return base;
    return {
      ...base,
      fontVariantLigatures: config.fontLigatures ? "contextual common-ligatures" : "none",
      fontFeatureSettings: config.fontLigatures ? '"liga" 1, "calt" 1' : '"liga" 0, "calt" 0',
    };
  }, [theme, config]);

  const boxStyle = useMemo(
    () => ({
      marginTop: 8,
      padding: 12,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
      gap: 4,
    }),
    [theme],
  );
  const labelStyle = useMemo(
    () => ({
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      marginBottom: 4,
    }),
    [theme],
  );

  return (
    <View style={boxStyle}>
      <Text style={labelStyle}>Preview</Text>
      <Text style={webTextStyle as never}>{"\uE725 main  \uF07C src/terminal  \uE0B0  \uF00C ready  🚀"}</Text>
      <Text style={webTextStyle as never}>{"const ok = (a !== b && x <= y) => fn(a -> b :: c |> d);"}</Text>
      <Text style={webTextStyle as never}>{"┌─ Ghostty ──────┐  ▄▆▇█ 85%"}</Text>
    </View>
  );
}

function TerminalControls({ settings, theme }: { settings: ReadySettings; theme: Theme }) {
  const [shells, retryShells] = useShells();
  const fontCatalog = useFonts();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [customFontMode, setCustomFontMode] = useState(false);
  // `SettingsInput` only reads `initialValue` on mount, so a new key re-seeds it.
  const [inputGeneration, setInputGeneration] = useState(0);
  const styles = useMemo(
    () => ({
      container: { gap: 16 },
      error: { color: theme.colors.statusDanger },
      muted: { color: theme.colors.foregroundMuted },
    }),
    [theme],
  );

  const { values } = settings;
  const shown: Values = { ...values, ...draft?.values };
  const options = useMemo(() => shellOptions(shells, values.shell), [shells, values.shell]);
  const fontOptions = useMemo(() => fontFamilyOptions(fontCatalog), [fontCatalog]);
  const iconOptions = useMemo(
    () => iconFontOptions(fontCatalog, values.iconFont),
    [fontCatalog, values.iconFont],
  );
  const sizeOptions = useMemo(() => fontSizeOptions(values.fontSize), [values.fontSize]);
  const lhOptions = useMemo(() => lineHeightOptions(values.lineHeight), [values.lineHeight]);

  const knownFontValue = fontOptions.some(
    (option) => option.value !== CUSTOM_FONT && option.value === shown.fontFamily,
  );
  const showCustomFontInput = customFontMode || (shown.fontFamily !== "" && !knownFontValue);
  const selectedFontOption = showCustomFontInput ? CUSTOM_FONT : shown.fontFamily;

  const saveField = useCallback(
    <K extends keyof Values>(field: K, value: Values[K]) => {
      void settings.save({ ...settings.values, ...draft?.values, [field]: value }, settings.revision);
    },
    [settings, draft],
  );

  const changeShell = useCallback((shell: string) => saveField("shell", shell), [saveField]);
  const changeHeaderButton = useCallback((value: boolean) => saveField("showHeaderButton", value), [saveField]);
  const changeAutoOpen = useCallback((autoOpen: boolean) => saveField("autoOpen", autoOpen), [saveField]);
  const changeTakeover = useCallback(
    (takeoverPaseoTerminal: boolean) => saveField("takeoverPaseoTerminal", takeoverPaseoTerminal),
    [saveField],
  );
  const changeIconFont = useCallback((iconFont: string) => saveField("iconFont", iconFont), [saveField]);
  const changeFontSize = useCallback(
    (raw: string) => {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) saveField("fontSize", parsed);
    },
    [saveField],
  );
  const changeLineHeight = useCallback(
    (raw: string) => {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) saveField("lineHeight", parsed);
    },
    [saveField],
  );
  const changeLigatures = useCallback(
    (fontLigatures: boolean) => saveField("fontLigatures", fontLigatures),
    [saveField],
  );
  const changePresentation = useCallback(
    (presentation: Values["presentation"]) => saveField("presentation", presentation),
    [saveField],
  );
  const changeNotifyOnOsc = useCallback(
    (notifyOnOsc: boolean) => saveField("notifyOnOsc", notifyOnOsc),
    [saveField],
  );
  const changeNotifyOnExit = useCallback(
    (notifyOnExit: boolean) => saveField("notifyOnExit", notifyOnExit),
    [saveField],
  );
  const changeAgentTools = useCallback(
    (agentTools: boolean) => saveField("agentTools", agentTools),
    [saveField],
  );
  const changeFontFamilySelect = useCallback(
    (selected: string) => {
      if (selected === CUSTOM_FONT) {
        setCustomFontMode(true);
        setInputGeneration((count) => count + 1);
        return;
      }
      setCustomFontMode(false);
      setDraft((current) => {
        if (!current) return null;
        const { fontFamily: _, ...rest } = current.values;
        return Object.keys(rest).length > 0 ? { ...current, values: rest } : null;
      });
      void settings.save({ ...settings.values, fontFamily: selected }, settings.revision);
    },
    [settings],
  );

  const edit = useCallback(
    (field: "customCommand" | "shellArgs" | "fontFamily", text: string) => {
      setDraft((current) => ({
        revision: current?.revision ?? settings.revision,
        values: {
          ...current?.values,
          [field]: text,
        },
      }));
    },
    [settings],
  );
  const changeCommand = useCallback((text: string) => edit("customCommand", text), [edit]);
  const changeArgs = useCallback((text: string) => edit("shellArgs", text), [edit]);
  const changeCustomFont = useCallback((text: string) => edit("fontFamily", text), [edit]);

  const discard = useCallback(() => {
    setDraft(null);
    setCustomFontMode(false);
    setInputGeneration((count) => count + 1);
    void settings.reload();
  }, [settings]);
  const saveDraft = useCallback(async () => {
    if (!draft) return;
    if (await settings.save({ ...settings.values, ...draft.values }, draft.revision)) {
      setDraft(null);
    }
  }, [settings, draft]);
  // Save by itself 700 ms after the last keystroke; a failed save leaves the draft and the Save row.
  const saveDraftRef = useRef(saveDraft);
  saveDraftRef.current = saveDraft;
  useEffect(() => {
    if (!draft) return undefined;
    const timer = setTimeout(() => void saveDraftRef.current(), 700);
    return () => clearTimeout(timer);
  }, [draft]);

  const customMissing = shown.shell === CUSTOM && shown.customCommand.trim() === "";

  return (
    <View style={styles.container}>
      <SettingsSection title="Font & Display">
        <SettingsCard>
          <SettingsSelect
            label="Font family"
            hint="Applies immediately to open Ghostty terminals. Pick a Nerd Font or pair any font with an icon fallback below."
            value={selectedFontOption}
            options={fontOptions}
            disabled={settings.saving}
            onValueChange={changeFontFamilySelect}
          />
          {showCustomFontInput ? (
            <SettingsInput
              key={`font-${inputGeneration}`}
              label="Custom font family"
              hint="One font name or a comma-separated CSS stack, e.g. JetBrains Mono, Symbols Nerd Font."
              placeholder="JetBrains Mono"
              initialValue={shown.fontFamily}
              onChangeText={changeCustomFont}
              disabled={settings.saving}
            />
          ) : null}
          <SettingsSelect
            label="Icon fallback font"
            hint="Fallback font for Nerd Font icons (git, folders, languages) when your primary font lacks them."
            value={values.iconFont}
            options={iconOptions}
            disabled={settings.saving}
            onValueChange={changeIconFont}
          />
          <SettingsSelect
            label="Font size"
            value={String(Math.round(values.fontSize))}
            options={sizeOptions}
            disabled={settings.saving}
            onValueChange={changeFontSize}
          />
          <SettingsSelect
            label="Line height"
            hint="Row height multiplier. Powerline, box-drawing, and block glyphs scale cleanly to match."
            value={String(Math.round(values.lineHeight * 100) / 100)}
            options={lhOptions}
            disabled={settings.saving}
            onValueChange={changeLineHeight}
          />
          <SettingsSwitch
            label="Font ligatures"
            hint="Shape programming operators like ->, =>, !==, <=, and :: when the font supports them."
            value={values.fontLigatures}
            disabled={settings.saving}
            onValueChange={changeLigatures}
          />
          <SettingsSelect
            label="Rendering"
            hint="Immediate draws output as soon as it arrives (lowest latency, uncapped, prefers WebGL2). Frame-synced waits for the next display refresh. Changing it restarts the open terminal view; the shell keeps running."
            value={values.presentation}
            options={PRESENTATION_OPTIONS}
            disabled={settings.saving}
            onValueChange={changePresentation}
          />
        </SettingsCard>
        <FontPreview values={shown} catalog={fontCatalog} theme={theme} />
      </SettingsSection>

      <SettingsSection title="Shell">
        <SettingsCard>
          <SettingsSelect
            label="Default shell"
            hint="Applies to new terminals; running ones keep their shell."
            value={values.shell}
            options={options}
            disabled={settings.saving}
            onValueChange={changeShell}
          />
          {shown.shell === CUSTOM ? (
            <SettingsInput
              key={`command-${inputGeneration}`}
              label="Custom command"
              hint="A program on the daemon host, such as /usr/bin/fish or C:\\Program Files\\Git\\bin\\bash.exe."
              error={customMissing ? "Enter a command, or pick another shell." : null}
              initialValue={values.customCommand}
              onChangeText={changeCommand}
              disabled={settings.saving}
            />
          ) : null}
          <SettingsInput
            key={`args-${inputGeneration}`}
            label="Extra arguments"
            hint="Split on spaces. Use double quotes for an argument that contains spaces."
            initialValue={values.shellArgs}
            onChangeText={changeArgs}
            disabled={settings.saving}
          />
          {draft ? (
            <SettingsAction
              label="Unsaved changes"
              actionLabel="Save"
              disabled={settings.saving}
              onPress={saveDraft}
            />
          ) : null}
          {draft ? (
            <SettingsAction
              label="Discard changes"
              actionLabel="Discard"
              disabled={settings.saving}
              onPress={discard}
            />
          ) : null}
          <SettingsSwitch
            label="Show Ghostty in the workspace header"
            hint="Hiding the button pauses auto-open and Terminal button takeover. You can still open Ghostty from the Explorer."
            value={values.showHeaderButton}
            disabled={settings.saving}
            onValueChange={changeHeaderButton}
          />
          <SettingsSwitch
            label="Open a Ghostty terminal when a workspace is shown"
            hint="Once per workspace each session. A workspace that already has one is left alone."
            value={values.autoOpen}
            disabled={settings.saving || !values.showHeaderButton}
            onValueChange={changeAutoOpen}
          />
          <SettingsSwitch
            label="Open Paseo's Terminal button as Ghostty"
            hint="Terminals started from Paseo (its Terminal button, the CLI and the SDK) open as a Ghostty tab when that workspace is on screen in the desktop or web app. Otherwise the Paseo terminal opens as usual. Agent, script and worktree terminals never change. Set PASEO_GHOSTTY_BYPASS=1 in a terminal's environment to keep it Paseo's."
            value={values.takeoverPaseoTerminal}
            disabled={settings.saving || !values.showHeaderButton}
            onValueChange={changeTakeover}
          />
        </SettingsCard>
        {shells.status === "loading" ? <Text style={styles.muted}>Looking for shells…</Text> : null}
        {shells.status === "error" ? (
          <>
            <Text accessibilityRole="alert" style={styles.error}>
              Could not list the installed shells: {shells.message}
            </Text>
            <SettingsAction label="Installed shells" actionLabel="Try again" onPress={retryShells} />
          </>
        ) : null}
        {settings.saveError ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {settings.saveError}
          </Text>
        ) : null}
      </SettingsSection>

      <SettingsSection title="Notifications & Agents">
        <SettingsCard>
          <SettingsSwitch
            label="Terminal desktop notifications (OSC 9 / 99 / 777)"
            hint="Show a Paseo notification when a program in a terminal asks for one. Tapping it opens the terminal."
            value={values.notifyOnOsc}
            disabled={settings.saving}
            onValueChange={changeNotifyOnOsc}
          />
          <SettingsSwitch
            label="Notify on command or shell exit"
            hint="Show a notification when a long command finishes or a shell exits while you are not watching."
            value={values.notifyOnExit}
            disabled={settings.saving}
            onValueChange={changeNotifyOnExit}
          />
          <SettingsSwitch
            label="Allow agents to control Ghostty terminals"
            hint="Exposes ghostty_* tools for listing, creating, sending keys, capturing output, and closing terminals. Applies to new agent turns/sessions."
            value={values.agentTools}
            disabled={settings.saving}
            onValueChange={changeAgentTools}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

export function TerminalSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(terminalSettings);
  const styles = useMemo(
    () => ({
      text: { color: theme.colors.foreground },
      error: { color: theme.colors.statusDanger },
    }),
    [theme],
  );
  if (settings.status === "loading") return <Text style={styles.text}>Loading settings…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Terminal">
        <Text accessibilityRole="alert" style={styles.error}>
          {settings.status === "invalid"
            ? `The saved terminal settings are not valid: ${settings.error}`
            : `Could not read the terminal settings: ${settings.error}`}
        </Text>
        <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction
            label="Restore default settings"
            actionLabel="Reset"
            onPress={settings.reset}
          />
        ) : null}
      </SettingsSection>
    );
  }
  return <TerminalControls settings={settings} theme={theme} />;
}

import { defineAttachmentSource } from "@getpaseo/plugin";
import type {
  PluginAgentCommandContext,
  PluginClientContext,
  PluginNotificationOpenContext,
  PluginWorkspaceLayout,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useMemo, useSyncExternalStore } from "react";
import {
  type SessionSummary,
  terminalAttachmentSearch,
  terminalCapture,
  terminalKill,
  terminalSessions,
  terminalSessionsStream,
} from "../shared/terminal";
import { GHOSTTY_ICON } from "./icon";

const PANEL_ID = "terminal";
const QUALIFIED_PANEL_ID = "paseo-ghostty-terminal/terminal";
const NAVIGATE_SETTLE_MS = 350;
const CAPTURE_LINES = 120;
const MAX_LABEL = 24;

type PluginCleanup = () => void;

/** One live copy of the daemon's session list, shared by every badge and open panel. */
interface SessionStore {
  subscribe(listener: () => void): () => void;
  get(): readonly SessionSummary[];
  set(sessions: readonly SessionSummary[]): void;
}

const noSessions: readonly SessionSummary[] = [];

function createSessionStore(): SessionStore {
  let current = noSessions;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => current,
    set(sessions) {
      current = sessions;
      for (const listener of [...listeners]) listener();
    },
  };
}

/** Active module-level store & tab-close watcher bound while the plugin is registered. */
const sharedStore = createSessionStore();

interface WorkspaceTabWatcher {
  tabs: Map<string, string>; // tabId -> sessionId
  unsubscribe: () => void;
}

let activeClient: PluginClientContext | null = null;
const tabWatchers = new Map<string, WorkspaceTabWatcher>();

function stopWorkspaceWatcher(workspaceId: string): void {
  const watcher = tabWatchers.get(workspaceId);
  if (!watcher) return;
  tabWatchers.delete(workspaceId);
  try {
    watcher.unsubscribe();
  } catch {
    // Ignore teardown errors if the workspace was removed.
  }
}

function checkClosedTabs(workspaceId: string, layout: PluginWorkspaceLayout): void {
  const watcher = tabWatchers.get(workspaceId);
  if (!watcher || watcher.tabs.size === 0) return;
  let openIds: Set<string>;
  try {
    openIds = new Set(layout.get().tabs.map((tab) => tab.id));
  } catch {
    return;
  }
  for (const [tabId, sessionId] of [...watcher.tabs]) {
    if (openIds.has(tabId)) continue;
    watcher.tabs.delete(tabId);
    if (activeClient) {
      void activeClient.rpc(terminalKill, { sessionId }).catch(() => {});
    }
  }
  if (watcher.tabs.size === 0) stopWorkspaceWatcher(workspaceId);
}

/**
 * Watches a Ghostty tab's id in its workspace layout. When that tab disappears from the layout
 * (closed by the user), kills its daemon PTY immediately instead of leaving a detached shell behind.
 * Switching workspaces or reloading leaves the tab in the layout, so its shell stays alive.
 */
export function trackGhosttyTab(workspaceId: string, tabId: string, sessionId: string): () => void {
  if (!activeClient || !workspaceId || !tabId || !sessionId) return () => {};
  const layout = activeClient.workspaceLayout(workspaceId);

  let watcher = tabWatchers.get(workspaceId);
  if (!watcher) {
    const tabs = new Map<string, string>();
    const unsubscribe = layout.subscribe(() => checkClosedTabs(workspaceId, layout));
    watcher = { tabs, unsubscribe };
    tabWatchers.set(workspaceId, watcher);
  }
  watcher.tabs.set(tabId, sessionId);

  return () => {
    // Check once on unmount (e.g. if the tab was closed right before unmount); if still in layout,
    // leave the session tracked so a later close still kills it.
    checkClosedTabs(workspaceId, layout);
  };
}

/** Subscribes one Ghostty panel to its own live session metadata from the shared stream. */
export function useGhosttySession(sessionId: string): SessionSummary | null {
  const all = useSyncExternalStore(sharedStore.subscribe, sharedStore.get, sharedStore.get);
  return useMemo(
    () => (sessionId ? (all.find((session) => session.id === sessionId) ?? null) : null),
    [all, sessionId],
  );
}

function shorten(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1))}…`;
}

/** Filters to sessions that should appear on the sidebar badge (open, busy, or agent-owned). */
export function visibleWorkspaceSessions(
  sessions: readonly SessionSummary[],
  workspaceId: string,
): SessionSummary[] {
  return sessions.filter(
    (session) =>
      session.running &&
      session.workspaceId === workspaceId &&
      (session.attachedCount > 0 || session.busy || session.agentId !== null),
  );
}

function badgeLabel(sessions: readonly SessionSummary[]): { label: string; busyCount: number } {
  const busyCount = sessions.filter((session) => session.busy).length;
  if (sessions.length === 1) {
    const [only] = sessions;
    const text = shorten(only?.displayTitle || only?.title || only?.name || "", MAX_LABEL);
    return { label: text || (only?.busy ? "Ghostty running" : "1 Ghostty"), busyCount };
  }
  return {
    label:
      busyCount > 0
        ? `${sessions.length} Ghostty (${busyCount} active)`
        : `${sessions.length} Ghostty`,
    busyCount,
  };
}

function createBadge(store: SessionStore) {
  return function GhosttyRunningBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const all = useSyncExternalStore(store.subscribe, store.get, store.get);
    const sessions = useMemo(() => visibleWorkspaceSessions(all, workspaceId), [all, workspaceId]);
    if (sessions.length === 0) return null;
    const { label, busyCount } = badgeLabel(sessions);
    const accessibilityLabel =
      busyCount > 0
        ? `${sessions.length} Ghostty terminals running, ${busyCount} active`
        : `${sessions.length} Ghostty terminals running`;
    return (
      <WorkspaceRowBadge
        icon={GHOSTTY_ICON}
        label={label}
        tone={busyCount > 0 ? "info" : "muted"}
        accessibilityLabel={accessibilityLabel}
      />
    );
  };
}

/** Reveals a Ghostty tab in the workspace, opening one only when none exists. */
function revealTerminal(client: PluginClientContext, workspaceId: string): void {
  const layout = client.workspaceLayout(workspaceId);
  const existing = layout.get().tabs.some((tab) => tab.panelId === QUALIFIED_PANEL_ID);
  layout.open({ panelId: PANEL_ID }, { intent: existing ? "reveal" : "new" });
}

function handleNotificationOpen(client: PluginClientContext, context: PluginNotificationOpenContext) {
  const data = context.event.data;
  if (!data || data.kind !== "ghostty") return;
  const workspaceId = data.workspaceId;
  if (typeof workspaceId !== "string" || workspaceId === "") return;
  context.navigation.openWorkspace({ workspaceId });
  // The workspace's layout is only live once the host has switched to it.
  setTimeout(() => {
    try {
      revealTerminal(client, workspaceId);
    } catch (cause) {
      console.warn(`Could not open the Ghostty terminal in workspace ${workspaceId}`, cause);
    }
  }, NAVIGATE_SETTLE_MS);
}

/** A fence one backtick longer than any run in the text, so the output cannot end it early. */
function fence(text: string): string {
  let longest = 2;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return "`".repeat(longest + 1);
}

async function insertGhosttyOutput(context: PluginAgentCommandContext): Promise<void> {
  const { sessions } = await context.rpc(terminalSessions, { workspaceId: context.workspace.id });
  const latest = sessions.reduce<SessionSummary | null>(
    (best, session) => (!best || session.lastActivityAt > best.lastActivityAt ? session : best),
    null,
  );
  if (!latest) {
    console.warn("No Ghostty terminal is open in this workspace.");
    return;
  }
  const capture = await context.rpc(terminalCapture, {
    sessionId: latest.id,
    lines: CAPTURE_LINES,
    stripAnsi: true,
  });
  const text = capture.text.replace(/\s+$/, "");
  if (!capture.ok || text === "") {
    console.warn("The Ghostty terminal has no output to insert.");
    return;
  }
  const composer = context.composers({ agentId: context.agent.id })[0];
  if (!composer) {
    console.warn("No composer is available for this agent.");
    return;
  }
  const marks = fence(text);
  const label = latest.displayTitle || latest.title || latest.name;
  composer.insertText(`Ghostty terminal output${label ? ` (${label})` : ""}:\n${marks}\n${text}\n${marks}\n`);
}

/**
 * Surfaces that need the live session list: a sidebar badge, notification taps, a composer
 * attachment source, tab-close cleanup, and an agent Command Center item. Opens one stream for all.
 */
export function registerIntegrations(client: PluginClientContext): PluginCleanup {
  activeClient = client;
  const cleanups: PluginCleanup[] = [];
  const add = (register: () => PluginCleanup, what: string) => {
    try {
      cleanups.push(register());
    } catch (cause) {
      console.warn(`Could not register the Ghostty ${what}`, cause);
    }
  };

  try {
    const handle = client.subscribe(
      terminalSessionsStream,
      {},
      (event) => sharedStore.set(event.sessions),
      { onClosed: () => sharedStore.set(noSessions) },
    );
    handle.ready.catch((cause) => console.warn("The Ghostty session stream was refused", cause));
    cleanups.push(() => handle());
  } catch (cause) {
    console.warn("Could not subscribe to Ghostty sessions", cause);
  }

  add(
    () =>
      client.addWorkspaceRowBadgeItem({
        id: "ghostty-running",
        title: "Ghostty terminals",
        icon: GHOSTTY_ICON,
        Component: createBadge(sharedStore),
      }),
    "sidebar badge",
  );
  add(
    () => client.onNotificationOpen((context) => handleNotificationOpen(client, context)),
    "notification handler",
  );
  add(
    () =>
      client.addAttachmentSource(
        defineAttachmentSource({
          id: "ghostty-output",
          title: "Ghostty Terminal",
          icon: GHOSTTY_ICON,
          pickerTitle: "Attach Ghostty terminal output",
          searchPlaceholder: "Filter Ghostty terminals…",
          search: terminalAttachmentSearch,
        }),
      ),
    "attachment source",
  );
  add(
    () =>
      client.addCommandCenterItem({
        id: "insert-ghostty-output",
        context: "agent",
        title: "Insert Ghostty terminal output",
        icon: GHOSTTY_ICON,
        keywords: ["ghostty", "terminal", "output", "log", "capture"],
        onSelect: insertGhosttyOutput,
      }),
    "output command",
  );

  return () => {
    for (const workspaceId of [...tabWatchers.keys()]) stopWorkspaceWatcher(workspaceId);
    if (activeClient === client) activeClient = null;
    for (const cleanup of cleanups.reverse()) {
      try {
        void cleanup();
      } catch (cause) {
        console.warn("Could not remove a Ghostty integration", cause);
      }
    }
    sharedStore.set(noSessions);
  };
}

import {
  type PluginClientContext,
  type PluginWorkspaceCommandContext,
  useSettings,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { headerButtonVisibility, terminalSettings } from "../shared/settings";
import { GHOSTTY_ICON } from "./icon";
import { TakeoverWatch } from "./takeover";

/** The panel registered in `index.client.tsx`. Paseo qualifies it with the plugin id in layouts. */
const PANEL_ID = "terminal";
const QUALIFIED_PANEL_ID = "paseo-ghostty-terminal/terminal";
const BUTTON_ID = "new-ghostty-terminal";
const AUTO_OPEN_SETTLE_MS = 800;
const LIST_RETRY_MS = 2000;
const LIST_RETRY_MAX_MS = 30000;

type PluginCleanup = () => void;

function openFromCommand(context: PluginWorkspaceCommandContext): void {
  context.workspaceLayout.open({ panelId: PANEL_ID }, { intent: "new" });
}

/** Workspaces that already got their automatic terminal decision in this client session. */
const autoOpenDecided = new Set<string>();

/**
 * Draws nothing of its own. Paseo mounts a header button's icon only while that workspace's header
 * is on screen, so this component mounting is "the workspace is shown". Once, per workspace and
 * session, it opens a Ghostty tab unless the workspace already has one (a restored tab).
 */
function AutoOpen({ workspaceId }: { workspaceId: string }) {
  const settings = useSettings(terminalSettings);
  const layout = useWorkspaceLayout(workspaceId);
  const known = useWorkspace(workspaceId, (workspace) => workspace.id) !== null;
  const enabled = settings.status === "ready" && settings.values.showHeaderButton && settings.values.autoOpen;

  useEffect(() => {
    if (!enabled || !known || autoOpenDecided.has(workspaceId)) return;
    // Give the restored layout a moment to load, so a saved tab is not duplicated.
    const timer = setTimeout(() => {
      if (autoOpenDecided.has(workspaceId)) return;
      autoOpenDecided.add(workspaceId);
      const hasTab = layout.get().tabs.some((tab) => tab.panelId === QUALIFIED_PANEL_ID);
      if (hasTab) return;
      try {
        layout.open({ panelId: PANEL_ID }, { intent: "background" });
      } catch (cause) {
        console.warn("Could not open a Ghostty terminal automatically", cause);
      }
    }, AUTO_OPEN_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [enabled, known, layout, workspaceId]);

  return null;
}

function LauncherIcon({
  workspaceId,
  size,
  color,
}: {
  workspaceId: string;
  size: number;
  color: string;
}) {
  return (
    <>
      <Icon icon={GHOSTTY_ICON} size={size} color={color} />
      <AutoOpen workspaceId={workspaceId} />
      <TakeoverWatch workspaceId={workspaceId} />
    </>
  );
}

/**
 * Calls `onSeen` for every workspace of the host and `onGone` when one is removed. The first list
 * can fail while the host connects, so it retries with a growing delay.
 */
function trackWorkspaces(
  client: PluginClientContext,
  onSeen: (workspaceId: string) => void,
  onGone: (workspaceId: string) => void,
): PluginCleanup {
  const { workspaces } = client.paseo;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = LIST_RETRY_MS;

  const stopListening = workspaces.subscribe((update) => {
    if (update.kind === "upsert") onSeen(update.workspace.id);
    else onGone(update.id);
  });

  const load = async () => {
    try {
      let cursor: string | undefined;
      do {
        const page = await workspaces.list({ page: { limit: 200, cursor } });
        if (stopped) return;
        for (const entry of page.entries) onSeen(entry.id);
        cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
      } while (cursor);
    } catch (cause) {
      if (stopped) return;
      console.warn("Could not list workspaces for the Ghostty header button; retrying", cause);
      retry = setTimeout(() => void load(), delay);
      delay = Math.min(delay * 2, LIST_RETRY_MAX_MS);
    }
  };
  void load();

  return () => {
    stopped = true;
    clearTimeout(retry);
    stopListening();
  };
}

/**
 * The ways to reach the panel quickly: a header button in every workspace, a Command Center item,
 * and the `/ghostty` slash command. Also hosts the optional automatic first terminal.
 */
export function registerLauncher(client: PluginClientContext): PluginCleanup {
  const buttons = new Map<string, ReturnType<PluginClientContext["addHeaderButton"]>>();
  let visible = false;
  const visibility = client.subscribe(headerButtonVisibility, {}, (next) => {
    if (visible === next) return;
    visible = next;
    for (const button of buttons.values()) button.update({ visible });
  });
  visibility.ready.catch((cause) => console.warn("Could not watch the Ghostty header setting", cause));

  const stopTracking = trackWorkspaces(
    client,
    (workspaceId) => {
      if (buttons.has(workspaceId)) return;
      try {
        buttons.set(
          workspaceId,
          client.addHeaderButton({
            id: BUTTON_ID,
            workspaceId,
            button: {
              title: "New Ghostty terminal",
              icon: LauncherIcon,
              visible,
              behavior: {
                kind: "action",
                onPress: () => {
                  client.workspaceLayout(workspaceId).open({ panelId: PANEL_ID }, { intent: "new" });
                },
              },
            },
          }),
        );
      } catch (cause) {
        console.warn(`Could not add the Ghostty header button to workspace ${workspaceId}`, cause);
      }
    },
    (workspaceId) => {
      buttons.get(workspaceId)?.remove();
      buttons.delete(workspaceId);
    },
  );

  const removeCommand = client.addCommandCenterItem({
    id: "new-ghostty-terminal",
    title: "New Ghostty terminal",
    icon: GHOSTTY_ICON,
    keywords: ["terminal", "shell", "ghostty", "console"],
    context: "workspace",
    onSelect: openFromCommand,
  });
  const removeSlash = client.addSlashCommand({
    name: "ghostty",
    description: "Open a new Ghostty terminal",
    argumentHint: "(no arguments)",
    context: "workspace",
    onSubmit: openFromCommand,
  });

  return () => {
    visibility();
    stopTracking();
    removeSlash();
    removeCommand();
    for (const button of buttons.values()) button.remove();
    buttons.clear();
  };
}

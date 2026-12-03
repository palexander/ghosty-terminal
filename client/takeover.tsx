import {
  type PluginWorkspaceLayout,
  useRpc,
  useSettings,
  useSubscription,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useRef } from "react";
import { Platform } from "react-native";
import { z } from "zod";
import { terminalSettings } from "../shared/settings";
import { LAUNCH_LOST, takeoverClaim, takeoverLaunches, type TakeoverLaunch } from "../shared/takeover";
import { terminalKill } from "../shared/terminal";

/** The panel registered in `index.client.tsx`. */
const PANEL_ID = "terminal";
/** Paseo's own terminal panel. */
const NATIVE_PANEL_ID = "paseo/terminal";
/** After a launch arrives, Paseo's exited terminal tab is looked for this long. */
const NATIVE_TAB_WINDOW_MS = 12_000;
/** Paseo may remove the exited terminal's tab itself, so it gets this long to do so first. */
const NATIVE_TAB_GRACE_MS = 1_500;
const NATIVE_TAB_POLL_MS = 400;
const REMEMBERED_LAUNCHES = 200;

const launchParams = z.object({ launchId: z.string().min(1) });

/** Launch ids this client already opened a tab for, so two mounted watchers open one tab. */
const opened = new Set<string>();
/** Launch ids of tabs that Paseo opened without params (see `openLaunchTab`), by tab id. */
const launchByTab = new Map<string, string>();

/** The launch a Ghostty tab was opened for, or null for an ordinary tab. */
export function launchIdOf(params: unknown, tabId: string): string | null {
  const parsed = launchParams.safeParse(params);
  return parsed.success ? parsed.data.launchId : (launchByTab.get(tabId) ?? null);
}

function remember(launchId: string): boolean {
  if (opened.has(launchId)) return false;
  opened.add(launchId);
  if (opened.size > REMEMBERED_LAUNCHES) {
    const oldest = opened.values().next();
    if (!oldest.done) opened.delete(oldest.value);
  }
  return true;
}

/**
 * Opens the Ghostty tab for a launch. The launch id travels as a panel param. If the host rejects
 * params for plugin panels, the tab opens bare and the id is kept in memory until its panel mounts.
 */
function openLaunchTab(layout: PluginWorkspaceLayout, launchId: string): void {
  try {
    layout.open({ panelId: PANEL_ID, params: { launchId } }, { intent: "new" });
  } catch {
    const location = layout.open({ panelId: PANEL_ID }, { intent: "new" });
    launchByTab.set(location.tabId, launchId);
  }
}

/**
 * Paseo starts the terminal it was asked for and the wrapper in it exits at once, so its tab shows
 * a finished process. Paseo may drop the tab by itself. If it is still there after a short grace,
 * close it. Only the tab of the exact terminal the daemon named is touched.
 */
function dismissNativeTab(layout: PluginWorkspaceLayout, terminalId: string): void {
  const deadline = Date.now() + NATIVE_TAB_WINDOW_MS;
  let seenAt: number | null = null;
  const check = () => {
    try {
      const tab = layout
        .get()
        .tabs.find((candidate) => candidate.panelId === NATIVE_PANEL_ID && String(candidate.params.terminalId) === terminalId);
      if (tab) {
        seenAt ??= Date.now();
        if (Date.now() - seenAt >= NATIVE_TAB_GRACE_MS) {
          layout.close(tab.id);
          return;
        }
      } else if (seenAt !== null) {
        return;
      }
      if (Date.now() < deadline) setTimeout(check, NATIVE_TAB_POLL_MS);
    } catch (cause) {
      console.warn("Could not close Paseo's terminal tab", cause);
    }
  };
  check();
}

function Subscriber({ workspaceId, layout }: { workspaceId: string; layout: PluginWorkspaceLayout }) {
  const toast = useToast();
  useSubscription(takeoverLaunches, { workspaceId }, (launch: TakeoverLaunch) => {
    if (!remember(launch.launchId)) return;
    try {
      openLaunchTab(layout, launch.launchId);
    } catch (cause) {
      toast.error(`Could not open the Ghostty terminal: ${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    if (launch.nativeTerminalId) dismissNativeTab(layout, launch.nativeTerminalId);
  });
  return null;
}

/**
 * Draws nothing. While the setting is on and this workspace's header is on screen (Paseo mounts a
 * header button's icon only then), this client listens for terminals Paseo is about to start in
 * the workspace. Being subscribed is what tells the daemon that a client can show a Ghostty tab,
 * so with nobody subscribed the daemon leaves the terminal to Paseo.
 */
export function TakeoverWatch({ workspaceId }: { workspaceId: string }) {
  const settings = useSettings(terminalSettings);
  const layout = useWorkspaceLayout(workspaceId);
  const enabled = settings.status === "ready" && settings.values.showHeaderButton && settings.values.takeoverPaseoTerminal;
  // The Ghostty panel renders on the web platform only.
  if (!enabled || Platform.OS !== "web") return null;
  return <Subscriber workspaceId={workspaceId} layout={layout} />;
}

export type LaunchOutcome = { kind: "session"; sessionId: string } | { kind: "closed" };

interface ClaimResult {
  ok: boolean;
  error?: string;
  sessionId: string;
}

/** One claim per launch id and client. A remounted panel reuses the first claim instead of losing to it. */
const claims = new Map<string, Promise<ClaimResult>>();

function claimOnce(
  launchId: string,
  sessionId: string,
  claim: (input: { launchId: string; sessionId: string }) => Promise<{ ok: boolean; error?: string }>,
): Promise<ClaimResult> {
  let pending = claims.get(launchId);
  if (!pending) {
    pending = claim({ launchId, sessionId }).then(
      (result) => ({ ...result, sessionId }),
      (cause) => {
        // Not a lost claim, so a later mount may try again.
        claims.delete(launchId);
        throw cause;
      },
    );
    claims.set(launchId, pending);
  }
  return pending;
}

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * For a Ghostty tab opened by the takeover: returns a function that claims the launch and
 * resolves to the session the tab should show. For any other tab it returns null from that
 * function. A claim that lost closes the tab. A claim that failed for another reason starts a
 * fresh shell and tells the user.
 */
export function useLaunchClaim(
  params: unknown,
  tabId: string,
  layout: PluginWorkspaceLayout,
): (freshSessionId: string) => Promise<LaunchOutcome> | null {
  const claimRpc = useRpc(takeoverClaim);
  const killRpc = useRpc(terminalKill);
  const toast = useToast();
  const latest = useRef({ params, tabId, layout, claimRpc, killRpc, toast });
  latest.current = { params, tabId, layout, claimRpc, killRpc, toast };

  return useCallback((freshSessionId: string) => {
    const { params, tabId, layout, claimRpc, killRpc, toast } = latest.current;
    const launchId = launchIdOf(params, tabId);
    if (!launchId) return null;
    const fallback = (reason: string): LaunchOutcome => {
      toast.error(`Could not start the Ghostty terminal: ${reason}`);
      return { kind: "session", sessionId: freshSessionId };
    };
    return claimOnce(launchId, freshSessionId, claimRpc).then(
      (result): LaunchOutcome => {
        if (result.ok) {
          // A tab closed while the claim ran leaves a shell no tab tracks.
          if (!layout.get().tabs.some((tab) => tab.id === tabId)) {
            killRpc({ sessionId: result.sessionId }).catch(() => {});
            return { kind: "closed" };
          }
          return { kind: "session", sessionId: result.sessionId };
        }
        // The daemon names the same message for every claim that lost.
        if (result.error === undefined || result.error === LAUNCH_LOST) {
          try {
            layout.close(tabId);
          } catch {
            // The tab is gone already.
          }
          return { kind: "closed" };
        }
        return fallback(result.error);
      },
      (cause) => fallback(messageOf(cause)),
    );
  }, []);
}

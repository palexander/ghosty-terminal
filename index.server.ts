import type { PluginNotificationSendInput, PluginServerContext } from "@getpaseo/plugin/server";
import { createGhosttyAgentTools } from "./server/agent-tools";
import { registerAttachments } from "./server/attachments";
import { detectFontFamilies } from "./server/fonts";
import { resolveLink } from "./server/links";
import { SessionManager } from "./server/sessions";
import { autoShellId, detectShells } from "./server/shells";
import { registerTakeover } from "./server/takeover";
import { headerButtonVisibility, terminalSettings, type TerminalSettings } from "./shared/settings";
import {
  terminalAttachmentSearch,
  terminalCapture,
  terminalFonts,
  terminalInput,
  terminalKill,
  terminalResize,
  terminalResolveLink,
  terminalSessions,
  terminalSessionsStream,
  terminalShells,
  terminalStream,
  type SessionSummary,
} from "./shared/terminal";

const DEFAULT_SETTINGS: TerminalSettings = terminalSettings.schema.parse({});

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(terminalSettings);
  const readValues = async (): Promise<TerminalSettings> => {
    const state = await settings.read();
    return state.status === "ready" ? state.values : DEFAULT_SETTINGS;
  };
  server.handle(headerButtonVisibility, async (_input, { push, signal }) => {
    let changed = false;
    const unsubscribe = settings.subscribe((state) => {
      changed = true;
      if (!signal.aborted) return push(state.status !== "ready" || state.values.showHeaderButton);
    });
    try {
      const initial = await settings.read();
      if (!changed && !signal.aborted) {
        await push(initial.status !== "ready" || initial.values.showHeaderButton);
      }
      if (!signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    } finally {
      unsubscribe();
    }
  });
  const notify = async (input: PluginNotificationSendInput) => {
    try {
      await server.notifications.send(input);
    } catch {
      // A failed notification must never disturb the terminal.
    }
  };
  const sessionTarget = (session: SessionSummary) => ({
    open: session.workspaceId ? ({ type: "workspace", workspaceId: session.workspaceId } as const) : undefined,
    data: { kind: "ghostty", sessionId: session.id, workspaceId: session.workspaceId },
  });
  const sessionLabel = (session: SessionSummary) => session.displayTitle || session.title || session.name || "Ghostty Terminal";

  // Read on every new session so a settings change applies to the next shell without a reload.
  const sessions = new SessionManager(
    async () => {
      const state = await settings.read();
      if (state.status === "ready") return { values: state.values };
      return {
        values: DEFAULT_SETTINGS,
        problem: `\x1b[2m[ghostty] terminal settings are invalid (${state.error}), using defaults\x1b[0m\r\n`,
      };
    },
    {
      onNotification: async (event) => {
        if (!(await readValues()).notifyOnOsc) return;
        await notify({
          title: event.title || sessionLabel(event.session),
          body: event.body,
          key: `ghostty-osc:${event.session.id}:${event.title}:${event.body.slice(0, 64)}`,
          ...sessionTarget(event.session),
        });
      },
      onExit: async (event) => {
        if (!(await readValues()).notifyOnExit) return;
        if (event.exitCode === 0 && event.session.attachedCount !== 0) return;
        await notify({
          title: `${sessionLabel(event.session)} exited`,
          body: `Shell exited with code ${event.exitCode}.`,
          key: `ghostty-exit:${event.session.id}`,
          ...sessionTarget(event.session),
        });
      },
      onCommandFinished: async (event) => {
        if (!(await readValues()).notifyOnExit) return;
        const failed = event.exitCode !== 0;
        if (!failed && !(event.durationMs >= 10_000 && event.session.attachedCount === 0)) return;
        await notify({
          title: `Command ${failed ? "failed" : "finished"} (exit ${event.exitCode})`,
          body: `${sessionLabel(event.session)} · ${(event.durationMs / 1000).toFixed(1)}s`,
          key: `ghostty-command:${event.session.id}:${event.session.lastActivityAt}`,
          ...sessionTarget(event.session),
        });
      },
    },
  );

  server.handle(terminalStream, async (input, { push, signal }) => {
    const detach = await sessions.attach(input, push);
    if (signal.aborted) {
      detach();
      return;
    }
    // Settling the handler would close the subscription, so wait for the subscriber to leave.
    await new Promise<void>((resolve) => {
      signal.addEventListener(
        "abort",
        () => {
          detach();
          resolve();
        },
        { once: true },
      );
    });
  });
  server.handle(terminalInput, ({ sessionId, data }) => ({ ok: sessions.write(sessionId, data) }));
  server.handle(terminalResize, ({ sessionId, cols, rows }) => ({
    ok: sessions.resize(sessionId, cols, rows),
  }));
  server.handle(terminalKill, ({ sessionId }) => ({ ok: sessions.kill(sessionId) }));
  server.handle(terminalResolveLink, ({ sessionId, workspaceDir, candidate }) =>
    resolveLink(candidate, sessions.linkContext(sessionId, workspaceDir)),
  );
  server.handle(terminalShells, async () => ({ shells: await detectShells(), autoId: await autoShellId() }));
  server.handle(terminalFonts, async () => ({ families: await detectFontFamilies() }));

  server.handle(terminalSessions, ({ workspaceId }) => ({
    sessions: sessions.listSessions(workspaceId ? { workspaceId } : undefined),
  }));
  server.handle(terminalSessionsStream, async (_input, { push, signal }) => {
    // Coalesce: at most one push in flight, and only the newest snapshot waits behind it.
    let pending: SessionSummary[] | null = null;
    let flushing = false;
    const flush = async () => {
      if (flushing) return;
      flushing = true;
      try {
        while (pending && !signal.aborted) {
          const next: SessionSummary[] = pending;
          pending = null;
          await push({ sessions: next });
        }
      } catch {
        // The subscriber left mid-push.
      } finally {
        flushing = false;
      }
    };
    const unsubscribe = sessions.subscribeSessions((list) => {
      pending = list;
      void flush();
    });
    pending = sessions.listSessions();
    void flush();
    await new Promise<void>((resolve) => {
      const done = () => {
        unsubscribe();
        resolve();
      };
      if (signal.aborted) done();
      else signal.addEventListener("abort", done, { once: true });
    });
  });
  server.handle(terminalCapture, ({ sessionId, lines, stripAnsi }) => sessions.capture(sessionId, { lines, stripAnsi }));
  server.handle(terminalAttachmentSearch, ({ query, workspaceId }) => {
    const needle = query?.trim().toLowerCase();
    const matches = sessions.listSessions(workspaceId ? { workspaceId } : undefined).filter((session) => {
      if (!needle) return true;
      return [session.name, session.title ?? "", session.cwd, session.shellId].some((field) =>
        field.toLowerCase().includes(needle),
      );
    });
    return {
      items: matches.map((session) => ({
        id: session.id,
        identifier: `ghostty:${session.id.slice(0, 8)}`,
        title: sessionLabel(session),
        subtitle: `${session.cwd}${session.busy ? " · running" : ""}`,
        url: `https://ghostty.paseo.local/sessions/${encodeURIComponent(session.id)}`,
        text: sessions.capture(session.id, { lines: 120, stripAnsi: true }).text,
        resourceType: "terminal",
      })),
    };
  });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive" || !(await readValues()).agentTools) return request;
    const existing = new Set(request.tools.map((tool) => tool.name));
    const tools = [...request.tools, ...createGhosttyAgentTools(sessions).filter((tool) => !existing.has(tool.name))];
    return { ...request, tools };
  });
  const removeArchiveHook = server.addHook("workspace.archive.after", async ({ workspace }) => {
    sessions.killWorkspace(workspace.id);
  });
  const removeTakeover = registerTakeover(server, sessions, readValues);
  const removeAttachments = registerAttachments(server);

  return () => {
    removeOpenHook();
    removeArchiveHook();
    removeTakeover();
    removeAttachments();
    sessions.dispose();
  };
}

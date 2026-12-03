import { defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Host-wide terminal preferences. Shell settings apply when a NEW session starts; running shells
 * are not restarted. Font and display settings apply immediately to open terminals.
 *  - `shell`: "" = auto-detect; a detected shell id from `terminalShells` (e.g. "pwsh", "cmd", "bash");
 *    or "custom", which uses `customCommand`.
 *  - `shellArgs`: extra arguments, one string split on whitespace with simple "double quotes" support
 *    (applies to detected and custom shells; "" = the shell's default args).
 *  - `fontFamily`: "" = auto default stack; a font family name or comma-separated CSS stack.
 *  - `iconFont`: "" = auto-detect installed Nerd Font fallback; "none" = disable; or a family name.
 */
export const terminalSettings = defineSettings({
  id: "terminal",
  scope: "host",
  version: 1,
  schema: z.object({
    shell: z.string().default(""),
    customCommand: z.string().default(""),
    shellArgs: z.string().default(""),
    showHeaderButton: z.boolean().default(true),
    /** Open a Ghostty tab automatically the first time a workspace is shown on this client. Off by default. */
    autoOpen: z.boolean().default(false),
    fontFamily: z.string().default(""),
    iconFont: z.string().default(""),
    fontSize: z.number().min(8).max(32).default(13),
    lineHeight: z.number().min(1).max(2).default(1.0),
    fontLigatures: z.boolean().default(true),
    /**
     * `immediate` paints output as soon as it arrives on a desynchronized (low-latency) canvas and
     * prefers WebGL2; `frame` waits for the next display refresh. Changing it remounts open terminals.
     */
    presentation: z.enum(["immediate", "frame"]).default("immediate"),
    /**
     * Opt-in: terminals the user opens through Paseo's own Terminal button (source `client`) open
     * as Ghostty tabs instead. Agent, script and worktree terminals are never taken over.
     */
    takeoverPaseoTerminal: z.boolean().default(false),
    /** Forward terminal OSC 9 / 99 / 777 desktop notification escapes to Paseo notifications. */
    notifyOnOsc: z.boolean().default(true),
    /** Notify when a shell exits non-zero or a long-running background command finishes. */
    notifyOnExit: z.boolean().default(true),
    /** Expose Ghostty terminal control tools to Paseo agents. */
    agentTools: z.boolean().default(true),
  }),
});

export type TerminalSettings = z.infer<typeof terminalSettings.schema>;

/** Keeps the workspace header launcher in sync even while the button itself is hidden. */
export const headerButtonVisibility = defineSubscription({
  name: "ghostty.header.visible",
  input: z.object({}),
  event: z.boolean(),
});

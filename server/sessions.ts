import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { encodeExitFrame, TerminalOpcode, type SessionSummary } from "../shared/terminal";
import type { TerminalSettings } from "../shared/settings";
import type { LinkContext } from "./links";
import { expandTerminalKeys, OscEventTracker, stripAnsi } from "./osc-events";
import { Osc7Tracker } from "./osc7";
import { spawnPty, shellEnvironment, type Pty } from "./pty";
import { ByteRing } from "./ring-buffer";
import { resolveCommand, resolveShell, type ResolvedShell } from "./shells";

const HISTORY_BYTES = 2 * 1024 * 1024;
/** Bytes arriving after at least this long a pause go out at once; only bursts are coalesced. */
const QUIET_MS = 8;
const FLUSH_DELAY_MS = 2;
const FLUSH_BYTES = 64 * 1024;
const MAX_FRAME_BYTES = 256 * 1024;
/** A subscriber that falls this far behind pauses the shell until it drains below the low mark. */
const PAUSE_BYTES = 4 * 1024 * 1024;
const RESUME_BYTES = 1024 * 1024;
const IDLE_LIMIT_MS = 6 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
const MAX_DIMENSION = 1000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_NAME = "Terminal";
const DEFAULT_CAPTURE_LINES = 200;
/** Shell start-up output (prompt, profile scripts) does not count as activity. */
const STARTUP_GRACE_MS = 2000;
/** Output marks a session busy this long after its last byte. */
const BUSY_LINGER_MS = 2500;
const CHANGE_COALESCE_MS = 100;

export type Push = (frame: Uint8Array) => Promise<void>;

export interface SessionNotificationEvent {
  session: SessionSummary;
  title: string;
  body: string;
}

export interface SessionExitEvent {
  session: SessionSummary;
  exitCode: number;
}

export interface SessionCommandFinishedEvent {
  session: SessionSummary;
  exitCode: number;
  durationMs: number;
}

export interface SessionManagerCallbacks {
  onChange?: (sessions: SessionSummary[]) => void;
  onNotification?: (event: SessionNotificationEvent) => void;
  onExit?: (event: SessionExitEvent) => void;
  onCommandFinished?: (event: SessionCommandFinishedEvent) => void;
}

export interface AttachInput {
  sessionId: string;
  workspaceId?: string;
  name?: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface CreateSessionInput {
  sessionId?: string;
  workspaceId?: string;
  name?: string;
  agentId?: string;
  agentTitle?: string;
  cwd: string;
  cols?: number;
  rows?: number;
  command?: string;
  args?: string[];
  initialInput?: string;
  /** Environment variables added to (or overriding) the shell's environment. */
  env?: Record<string, string>;
}
export interface CaptureOptions {
  lines?: number;
  stripAnsi?: boolean;
}

export interface CaptureResult {
  ok: boolean;
  text: string;
  totalLines: number;
}

/**
 * One consumer of a session. At most one `push` is outstanding: bytes that arrive meanwhile queue
 * up and go out merged in the next frame, so a slow client costs memory, not message count.
 */
class Subscriber {
  private queue: Uint8Array[] = [];
  private queued = 0;
  private head: Uint8Array | null = null;
  private tail: Uint8Array | null = null;
  private sending = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private lastSent = 0;

  constructor(
    private readonly push: Push,
    private readonly onBacklogChange: () => void,
  ) {}

  get backlog(): number {
    return this.queued;
  }

  /** Sends `first` (the replay frame) before any output. */
  start(first: Uint8Array): void {
    this.head = first;
    this.pump();
  }

  write(chunk: Uint8Array): void {
    if (this.closed) return;
    const idle = !this.sending && this.queued === 0 && Date.now() - this.lastSent >= QUIET_MS;
    this.queue.push(chunk);
    this.queued += chunk.byteLength;
    this.onBacklogChange();
    if (idle || this.queued >= FLUSH_BYTES) this.pump();
    else if (this.timer === undefined) this.timer = setTimeout(() => this.pump(), FLUSH_DELAY_MS);
  }

  /** Sends the exit frame once the queued output has drained. */
  finish(exitCode: number): void {
    if (this.closed) return;
    this.tail = encodeExitFrame(exitCode);
    this.pump();
  }

  close(): void {
    this.closed = true;
    this.queue = [];
    this.queued = 0;
    this.head = null;
    this.tail = null;
    this.clearTimer();
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private nextFrame(): Uint8Array | null {
    if (this.head) {
      const frame = this.head;
      this.head = null;
      return frame;
    }
    if (this.queued > 0) return this.takeOutput();
    const frame = this.tail;
    this.tail = null;
    return frame;
  }

  /** Merges queued chunks, up to MAX_FRAME_BYTES, into one Output frame. */
  private takeOutput(): Uint8Array {
    const size = Math.min(this.queued, MAX_FRAME_BYTES);
    const frame = new Uint8Array(1 + size);
    frame[0] = TerminalOpcode.Output;
    let offset = 1;
    while (offset < 1 + size) {
      const chunk = this.queue[0];
      const take = Math.min(chunk.byteLength, 1 + size - offset);
      frame.set(take === chunk.byteLength ? chunk : chunk.subarray(0, take), offset);
      offset += take;
      if (take === chunk.byteLength) this.queue.shift();
      else this.queue[0] = chunk.subarray(take);
    }
    this.queued -= size;
    return frame;
  }

  private pump(): void {
    this.clearTimer();
    if (this.sending || this.closed) return;
    const frame = this.nextFrame();
    if (!frame) return;
    this.sending = true;
    this.lastSent = Date.now();
    this.onBacklogChange();
    this.push(frame).then(
      () => this.sent(),
      () => this.sent(),
    );
  }

  private sent(): void {
    this.sending = false;
    this.lastSent = Date.now();
    this.pump();
    this.onBacklogChange();
  }
}

interface SessionHooks {
  /** The session left the manager's map because its shell exited. */
  onEnded: (session: Session) => void;
  /** Title or busy state changed. Fires at output rate, so the manager coalesces it. */
  onChanged: () => void;
  onNotification: (event: SessionNotificationEvent) => void;
  onExit: (event: SessionExitEvent) => void;
  onCommandFinished: (event: SessionCommandFinishedEvent) => void;
}

interface SessionInit {
  id: string;
  pty: Pty;
  cols: number;
  rows: number;
  startCwd: string;
  workspaceId: string | null;
  name: string | null;
  agentId: string | null;
  agentTitle: string | null;
  shellId: string;
}

function basenameOf(directory: string): string {
  const trimmed = directory.replace(/[\\/]+$/, "");
  if (!trimmed) return directory;
  const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return sep >= 0 ? trimmed.slice(sep + 1) : trimmed;
}

/** Strips noisy full-path Windows/POSIX shell executables from OSC window titles. */
function cleanOscTitle(raw: string | null, shellId: string): string | null {
  if (!raw) return null;
  let cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^Administrator:\s*/i, "").trim();
  if (/^(?:[A-Za-z]:\\|\/)/.test(cleaned) && /\.(?:exe|cmd|bat)$/i.test(cleaned)) {
    cleaned = basenameOf(cleaned).replace(/\.(?:exe|cmd|bat)$/i, "");
  }
  // Treat bare shell names like "pwsh", "Windows PowerShell", "bash", "cmd" as generic.
  if (
    cleaned.toLowerCase() === shellId.toLowerCase() ||
    /^(?:windows\s+powershell|powershell(?:\s+\d+)?|command\s+prompt|cmd|pwsh|bash|zsh|fish|sh|nu)$/i.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

/** Derives a compact display title from OSC title, explicit name, agent, directory, and shell. */
export function formatSessionDisplayTitle(input: {
  title: string | null;
  name: string;
  named: boolean;
  agentTitle: string | null;
  cwd: string;
  shellId: string;
}): string {
  const folder = basenameOf(input.cwd);
  const osc = cleanOscTitle(input.title, input.shellId);
  const explicit = input.named && input.name !== DEFAULT_NAME ? input.name : null;
  const agent = input.agentTitle?.trim() || null;
  const primary = osc ?? explicit;

  if (primary) {
    if (agent && !primary.toLowerCase().includes(agent.toLowerCase())) return `${primary} · ${agent}`;
    if (folder && !primary.toLowerCase().includes(folder.toLowerCase())) return `${primary} · ${folder}`;
    return primary;
  }
  if (agent) {
    return folder ? `${agent} · ${folder}` : agent;
  }
  return folder ? `${input.shellId} · ${folder}` : input.shellId;
}
/** `setTimeout` handles are Node timers at runtime, but the lib types here are DOM-style. */
function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
}

class Session {
  private readonly history = new ByteRing(HISTORY_BYTES);
  private readonly subscribers = new Set<Subscriber>();
  private paused = false;
  private cols: number;
  private rows: number;
  private ended = false;
  private killed = false;
  private readonly osc7 = new Osc7Tracker();
  private readonly pty: Pty;
  private activeUntil = 0;
  private busyTimer: ReturnType<typeof setTimeout> | undefined;
  readonly id: string;
  readonly startCwd: string;
  readonly shellId: string;
  readonly agentId: string | null;
  readonly agentTitle: string | null;
  readonly createdAt = Date.now();
  readonly oscEvents: OscEventTracker;
  workspaceId: string | null;
  name: string;
  lastActivityAt = this.createdAt;
  busy = false;
  /** When the last subscriber left (or the session started unattached); `null` while attached. */
  idleSince: number | null = this.createdAt;
  private named: boolean;

  constructor(
    init: SessionInit,
    private readonly hooks: SessionHooks,
  ) {
    this.id = init.id;
    this.pty = init.pty;
    this.cols = init.cols;
    this.rows = init.rows;
    this.startCwd = init.startCwd;
    this.shellId = init.shellId;
    this.workspaceId = init.workspaceId;
    this.agentId = init.agentId;
    this.agentTitle = init.agentTitle;
    const initialName = init.name?.trim() ?? "";
    this.named = initialName.length > 0;
    this.name = this.named ? initialName : DEFAULT_NAME;
    this.oscEvents = new OscEventTracker({
      onNotification: (title, body) =>
        hooks.onNotification({ session: this.summary(), title: title || this.name, body }),
      onCommandFinished: (exitCode, durationMs) =>
        hooks.onCommandFinished({ session: this.summary(), exitCode, durationMs }),
      onChange: () => {
        this.refreshBusy();
        hooks.onChanged();
      },
    });
    init.pty.onData((data) => this.handleData(data));
    init.pty.onExit(({ exitCode }) => this.handleExit(exitCode));
  }

  get attachedCount(): number {
    return this.subscribers.size;
  }

  get cwd(): string {
    return this.osc7.cwd ?? this.startCwd;
  }

  summary(): SessionSummary {
    const cwd = this.cwd;
    const title = this.oscEvents.title;
    return {
      id: this.id,
      workspaceId: this.workspaceId,
      cwd,
      name: this.name,
      title,
      displayTitle: formatSessionDisplayTitle({
        title,
        name: this.name,
        named: this.named,
        agentTitle: this.agentTitle,
        cwd,
        shellId: this.shellId,
      }),
      agentId: this.agentId,
      agentTitle: this.agentTitle,
      shellId: this.shellId,
      cols: this.cols,
      rows: this.rows,
      running: !this.ended,
      busy: this.busy,
      attachedCount: this.subscribers.size,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
    };
  }
  /** Fills in the workspace and name when the session was created without them. Returns whether anything changed. */
  adopt(workspaceId: string | undefined, name: string | undefined): boolean {
    let changed = false;
    if (this.workspaceId === null && workspaceId) {
      this.workspaceId = workspaceId;
      changed = true;
    }
    const trimmed = name?.trim();
    if (!this.named && trimmed) {
      this.name = trimmed;
      this.named = true;
      changed = true;
    }
    return changed;
  }

  /** Recent output as text, newest `options.lines` lines (default 200). */
  capture(options: CaptureOptions = {}): CaptureResult {
    const bytes = new Uint8Array(this.history.byteLength);
    const copied = this.history.copyTo(bytes, 0);
    let text = Buffer.from(bytes.buffer, 0, copied).toString("utf8");
    if (options.stripAnsi !== false) text = stripAnsi(text);
    const lines = text.split("\n");
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    const wanted = Math.max(1, Math.trunc(options.lines ?? DEFAULT_CAPTURE_LINES));
    const tail = lines.length > wanted ? lines.slice(lines.length - wanted) : lines;
    return { ok: true, text: tail.join("\n"), totalLines: lines.length };
  }

  /** Directories the link resolver tries before the workspace directory. */
  linkContext(workspaceDir: string): LinkContext {
    return { cwd: this.osc7.cwd, startCwd: this.startCwd, workspaceDir };
  }

  /** Adds text to the scrollback as if the shell had printed it; the first attach replays it. */
  announce(text: string): void {
    this.handleData(Buffer.from(text, "utf8"));
  }

  attach(push: Push): () => void {
    const subscriber = new Subscriber(push, () => this.updateFlow());
    const replay = new Uint8Array(1 + this.history.byteLength);
    replay[0] = TerminalOpcode.Replay;
    const copied = this.history.copyTo(replay, 1);
    this.subscribers.add(subscriber);
    this.idleSince = null;
    subscriber.start(copied === this.history.byteLength ? replay : replay.slice(0, 1 + copied));
    return () => {
      subscriber.close();
      this.subscribers.delete(subscriber);
      if (this.subscribers.size === 0) this.idleSince = Date.now();
      this.updateFlow();
    };
  }

  write(data: string): boolean {
    if (this.ended) return false;
    try {
      this.pty.write(data);
      this.lastActivityAt = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  resize(cols: number, rows: number): boolean {
    if (this.ended) return false;
    const nextCols = clampDimension(cols);
    const nextRows = clampDimension(rows);
    if (nextCols === this.cols && nextRows === this.rows) return true;
    try {
      this.pty.resize(nextCols, nextRows);
    } catch {
      return false;
    }
    this.cols = nextCols;
    this.rows = nextRows;
    return true;
  }

  /** Stops the shell. `handleExit` still tells the subscribers. */
  kill(): void {
    if (this.ended) return;
    this.killed = true;
    try {
      this.pty.kill();
    } catch {
      // The process already exited.
    }
  }

  /** Stops the shell and drops the subscribers without telling them. */
  dispose(): void {
    this.ended = true;
    this.clearBusyTimer();
    for (const subscriber of this.subscribers) subscriber.close();
    this.subscribers.clear();
    try {
      this.pty.kill();
    } catch {
      // The process already exited.
    }
  }

  private handleData(data: string | Uint8Array): void {
    if (this.ended) return;
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    this.history.append(bytes);
    if (bytes.byteLength > 0) this.noteOutput();
    const prevCwd = this.osc7.cwd;
    this.osc7.feed(bytes);
    if (this.osc7.cwd !== prevCwd) this.hooks.onChanged();
    this.oscEvents.feed(bytes);
    for (const subscriber of this.subscribers) subscriber.write(bytes);
  }

  /** Output marks the session busy for BUSY_LINGER_MS, except while the shell is still starting. */
  private noteOutput(): void {
    const now = Date.now();
    this.lastActivityAt = now;
    if (now - this.createdAt < STARTUP_GRACE_MS) return;
    this.activeUntil = now + BUSY_LINGER_MS;
    this.refreshBusy();
  }

  private refreshBusy(): void {
    const next = this.oscEvents.commandRunning || Date.now() < this.activeUntil;
    if (next !== this.busy) {
      this.busy = next;
      this.hooks.onChanged();
    }
    if (this.busy && !this.oscEvents.commandRunning) this.armBusyTimer();
  }

  private armBusyTimer(): void {
    if (this.busyTimer !== undefined || this.ended) return;
    this.busyTimer = setTimeout(
      () => {
        this.busyTimer = undefined;
        this.refreshBusy();
      },
      Math.max(1, this.activeUntil - Date.now()),
    );
    unrefTimer(this.busyTimer);
  }

  private clearBusyTimer(): void {
    clearTimeout(this.busyTimer);
    this.busyTimer = undefined;
  }

  private handleExit(exitCode: number): void {
    if (this.ended) return;
    this.ended = true;
    this.clearBusyTimer();
    this.busy = false;
    this.hooks.onEnded(this);
    if (!this.killed) this.hooks.onExit({ session: this.summary(), exitCode });
    for (const subscriber of this.subscribers) subscriber.finish(exitCode);
    this.subscribers.clear();
  }

  private updateFlow(): void {
    if (this.ended) return;
    let worst = 0;
    for (const subscriber of this.subscribers) worst = Math.max(worst, subscriber.backlog);
    if (!this.paused && worst > PAUSE_BYTES) {
      this.paused = true;
      this.pty.pause();
    } else if (this.paused && worst < RESUME_BYTES) {
      this.paused = false;
      this.pty.resume();
    }
  }
}

function clampDimension(value: number): number {
  return Math.min(MAX_DIMENSION, Math.max(1, Math.trunc(value)));
}

async function resolveCwd(cwd: string): Promise<string> {
  try {
    if ((await stat(cwd)).isDirectory()) return cwd;
  } catch {
    // Missing or unreadable: use the home directory.
  }
  return homedir();
}

function normalizeDirectory(directory: string): string {
  const normalized = path.resolve(directory).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export type ReadSettings = () => Promise<{ values: TerminalSettings; problem?: string }>;

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly creating = new Map<string, Promise<Session>>();
  private readonly listeners = new Set<(sessions: SessionSummary[]) => void>();
  private readonly hooks: SessionHooks;
  private sweeper: ReturnType<typeof setInterval> | undefined;
  private changeTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly readSettings: ReadSettings,
    private readonly callbacks: SessionManagerCallbacks = {},
  ) {
    this.hooks = {
      onEnded: (ended) => {
        if (this.sessions.get(ended.id) !== ended) return;
        this.sessions.delete(ended.id);
        this.emitChange();
      },
      onChanged: () => this.scheduleChange(),
      onNotification: (event) => this.callbacks.onNotification?.(event),
      onExit: (event) => this.callbacks.onExit?.(event),
      onCommandFinished: (event) => this.callbacks.onCommandFinished?.(event),
    };
  }

  /** Attaches `push` to the session, creating the shell on first use. Resolves to the detach function. */
  async attach(input: AttachInput, push: Push): Promise<() => void> {
    let session = this.sessions.get(input.sessionId);
    if (session) {
      session.resize(input.cols, input.rows);
      session.adopt(input.workspaceId, input.name);
    } else {
      session = await this.spawn({
        sessionId: input.sessionId,
        workspaceId: input.workspaceId,
        name: input.name,
        cwd: input.cwd,
        cols: input.cols,
        rows: input.rows,
      });
      session.adopt(input.workspaceId, input.name);
    }
    const detach = session.attach(push);
    this.emitChange();
    return () => {
      detach();
      if (!this.disposed) this.emitChange();
    };
  }

  /** Starts a shell (or `input.command`) without attaching a panel to it. */
  async createSession(input: CreateSessionInput): Promise<SessionSummary> {
    const sessionId = input.sessionId ?? randomUUID();
    if (this.sessions.has(sessionId) || this.creating.has(sessionId)) {
      throw new Error(`A terminal session with id ${sessionId} already exists`);
    }
    const session = await this.spawn({ ...input, sessionId });
    if (input.initialInput) session.write(input.initialInput);
    this.emitChange();
    return session.summary();
  }

  listSessions(filter?: { workspaceId?: string; cwd?: string }): SessionSummary[] {
    const cwd = filter?.cwd ? normalizeDirectory(filter.cwd) : null;
    const result: SessionSummary[] = [];
    for (const session of this.sessions.values()) {
      if (filter?.workspaceId !== undefined && session.workspaceId !== filter.workspaceId) continue;
      if (cwd !== null && normalizeDirectory(session.cwd) !== cwd && normalizeDirectory(session.startCwd) !== cwd) {
        continue;
      }
      result.push(session.summary());
    }
    return result;
  }

  getSession(sessionId: string): SessionSummary | null {
    return this.sessions.get(sessionId)?.summary() ?? null;
  }

  /** Calls `listener` now with the current sessions and again after every change. */
  subscribeSessions(listener: (sessions: SessionSummary[]) => void): () => void {
    this.listeners.add(listener);
    this.notify(listener, this.listSessions());
    return () => {
      this.listeners.delete(listener);
    };
  }

  write(sessionId: string, data: string): boolean {
    return this.sessions.get(sessionId)?.write(data) ?? false;
  }

  /** Sends key tokens such as `Enter` or `C-c`; text that is not an exact token goes through unchanged. */
  sendKeys(sessionId: string, keys: string, literal?: boolean): boolean {
    return this.write(sessionId, expandTerminalKeys(keys, literal));
  }

  capture(sessionId: string, options?: CaptureOptions): CaptureResult {
    return this.sessions.get(sessionId)?.capture(options) ?? { ok: false, text: "", totalLines: 0 };
  }

  resize(sessionId: string, cols: number, rows: number): boolean {
    return this.sessions.get(sessionId)?.resize(cols, rows) ?? false;
  }

  linkContext(sessionId: string, workspaceDir: string): LinkContext {
    return this.sessions.get(sessionId)?.linkContext(workspaceDir) ?? { workspaceDir };
  }

  kill(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    session.kill();
    this.emitChange();
    return true;
  }

  /** Kills every session of `workspaceId` and returns how many there were. */
  killWorkspace(workspaceId: string): number {
    let killed = 0;
    for (const [id, session] of this.sessions) {
      if (session.workspaceId !== workspaceId) continue;
      this.sessions.delete(id);
      session.kill();
      killed++;
    }
    if (killed > 0) this.emitChange();
    return killed;
  }

  /** Kills every shell and stops the idle sweep. */
  dispose(): void {
    this.disposed = true;
    clearInterval(this.sweeper);
    this.sweeper = undefined;
    clearTimeout(this.changeTimer);
    this.changeTimer = undefined;
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
    this.listeners.clear();
  }

  /** Joins a spawn already in flight for the same id, so concurrent attaches share one shell. */
  private async spawn(input: CreateSessionInput & { sessionId: string }): Promise<Session> {
    const existing = this.sessions.get(input.sessionId);
    if (existing) return existing;
    let pending = this.creating.get(input.sessionId);
    if (!pending) {
      pending = this.create(input).finally(() => this.creating.delete(input.sessionId));
      this.creating.set(input.sessionId, pending);
    }
    return pending;
  }

  private async create(input: CreateSessionInput & { sessionId: string }): Promise<Session> {
    const cols = clampDimension(input.cols ?? DEFAULT_COLS);
    const rows = clampDimension(input.rows ?? DEFAULT_ROWS);
    const explicit = input.command?.trim();
    const [settings, cwd] = await Promise.all([this.readSettings(), resolveCwd(input.cwd)]);
    let shell: ResolvedShell;
    if (explicit) {
      shell = { file: (await resolveCommand(explicit)) ?? explicit, args: input.args ?? [], id: "custom" };
    } else {
      shell = await resolveShell(settings.values);
    }
    if (this.disposed) throw new Error("The terminal plugin is stopping");
    const pty = await spawnPty(shell.file, shell.args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: input.env ? { ...shellEnvironment(), ...input.env } : shellEnvironment(),
      encoding: null,
    });
    if (this.disposed) {
      pty.kill();
      throw new Error("The terminal plugin is stopping");
    }
    const session = new Session(
      {
        id: input.sessionId,
        pty,
        cols,
        rows,
        startCwd: cwd,
        workspaceId: input.workspaceId ?? null,
        name: input.name ?? null,
        agentId: input.agentId ?? null,
        agentTitle: input.agentTitle?.trim() || null,
        shellId: shell.id,
      },
      this.hooks,
    );
    const notice = explicit ? "" : [settings.problem, shell.notice].filter(Boolean).join("");
    if (notice) session.announce(notice);
    this.sessions.set(input.sessionId, session);
    this.startSweeper();
    return session;
  }

  private emitChange(): void {
    clearTimeout(this.changeTimer);
    this.changeTimer = undefined;
    if (this.disposed) return;
    const snapshot = this.listSessions();
    try {
      this.callbacks.onChange?.(snapshot);
    } catch {
      // A failing observer must not break the PTY data path.
    }
    for (const listener of this.listeners) this.notify(listener, snapshot);
  }

  /** Title and busy changes arrive at output rate: batch them. */
  private scheduleChange(): void {
    if (this.changeTimer !== undefined || this.disposed) return;
    this.changeTimer = setTimeout(() => this.emitChange(), CHANGE_COALESCE_MS);
    unrefTimer(this.changeTimer);
  }

  private notify(listener: (sessions: SessionSummary[]) => void, sessions: SessionSummary[]): void {
    try {
      listener(sessions);
    } catch {
      // A failing subscriber must not break the others.
    }
  }

  private startSweeper(): void {
    if (this.sweeper !== undefined) return;
    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    unrefTimer(this.sweeper);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (session.idleSince !== null && now - session.idleSince >= IDLE_LIMIT_MS) this.kill(id);
    }
  }
}

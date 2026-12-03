import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext, PluginTerminalCreateRequest } from "@getpaseo/plugin/server";
import {
  LAUNCH_LOST,
  TAKEOVER_BYPASS_ENV,
  takeoverClaim,
  takeoverLaunches,
  type TakeoverLaunch,
} from "../shared/takeover";
import type { TerminalSettings } from "../shared/settings";
import type { SessionManager } from "./sessions";

/** An unclaimed launch (staged, or published to clients) expires after this long. */
export const LAUNCH_TTL_MS = 30_000;
const SWEEP_INTERVAL_MS = 10_000;
/** How long a connected wrapper may take to send its token, and how long it waits for the answer. */
const CONNECTION_TIMEOUT_MS = 5_000;
/** Asking the daemon which Paseo terminal was just created must not stall the user's terminal. */
const NATIVE_LOOKUP_TIMEOUT_MS = 800;

export const ENDPOINT_ENV = "PASEO_GHOSTTY_ENDPOINT";
export const TOKEN_ENV = "PASEO_GHOSTTY_TOKEN";

/** The wrapper's token: an id for lookup and a secret that is compared in constant time. */
const ID_BYTES = 8;
const SECRET_BYTES = 32;
/** Tokens have a fixed length (`id` then `secret`, both hex), so the wire needs no framing. */
export const TOKEN_LENGTH = (ID_BYTES + SECRET_BYTES) * 2;
const ACK = "K";
const NACK = "N";

/**
 * Runs in the terminal Paseo starts, as `node -e <script> <command> <args...>` with
 * `ELECTRON_RUN_AS_NODE=1`. It sends the token to the plugin's endpoint and exits 0 on an
 * acknowledgement. The plugin acknowledges only after a client has been offered the launch.
 * Without one (no token, endpoint unreachable, bad token, no answer within 5 s) it runs the
 * original command in place, so the Paseo terminal still works. The script contains no double
 * quote, backslash or newline, which keeps it intact through Windows argument quoting.
 */
export const WRAPPER_SCRIPT = [
  `const n=require('net'),c=require('child_process'),e=process.env,t=e.${TOKEN_ENV},p=e.${ENDPOINT_ENV},a=process.argv.slice(1);`,
  `delete e.ELECTRON_RUN_AS_NODE;delete e.${TOKEN_ENV};delete e.${ENDPOINT_ENV};`,
  "let d=0;",
  "const run=()=>{if(d++)return;if(!a.length)process.exit(1);process.on('SIGINT',()=>{});",
  "const k=c.spawn(a[0],a.slice(1),{stdio:'inherit',env:e,shell:process.platform==='win32'&&/[.](cmd|bat)$/i.test(a[0])});",
  "k.on('error',x=>{console.error(String(x));process.exit(127)});k.on('exit',o=>process.exit(o===null?1:o))};",
  "if(!t||!p)run();else{const s=n.connect(p),m=setTimeout(()=>{s.destroy();run()},5000);",
  "s.on('connect',()=>s.write(t));",
  `s.on('data',b=>{clearTimeout(m);if(b[0]===${ACK.charCodeAt(0)})process.exit(0);s.destroy();run()});`,
  "s.on('error',()=>{clearTimeout(m);run()});",
  "s.on('close',()=>{clearTimeout(m);run()})}",
].join("");

/** What the plugin needs to start the Ghostty session. Stays on the daemon. */
export interface StagedLaunch {
  workspaceId: string;
  cwd: string;
  name: string | null;
  command: string | null;
  args: readonly string[];
  input: string | null;
  env: Record<string, string>;
  /** Resolves to the id of the Paseo terminal this launch replaces, or null when unknown. */
  locateNative?: () => Promise<string | null>;
}

interface StagedEntry {
  launch: StagedLaunch;
  secretHash: Buffer;
  expiresAt: number;
}

interface PublishedEntry {
  launch: StagedLaunch;
  expiresAt: number;
}

type Deliver = (launch: TakeoverLaunch) => void;

export type ClaimResult =
  | { ok: true; launch: StagedLaunch }
  | { ok: false; error: string };

export interface BrokerOptions {
  ttlMs?: number;
  now?: () => number;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * Holds launches between the hook that stages them and the client that claims them. A staged
 * launch becomes claimable only when the wrapper redeems its token while a client is watching the
 * workspace. The first claim consumes it.
 */
export class TakeoverBroker {
  private readonly staged = new Map<string, StagedEntry>();
  private readonly published = new Map<string, PublishedEntry>();
  /** Claimed launch ids, so a late claim says "already opened" instead of "unknown". */
  private readonly claimed = new Map<string, number>();
  private readonly viewers = new Map<string, Set<Deliver>>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: BrokerOptions = {}) {
    this.ttlMs = options.ttlMs ?? LAUNCH_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  /** Registers a client that has `workspaceId` on screen. Returns the function that removes it. */
  addViewer(workspaceId: string, deliver: Deliver): () => void {
    let set = this.viewers.get(workspaceId);
    if (!set) {
      set = new Set();
      this.viewers.set(workspaceId, set);
    }
    set.add(deliver);
    return () => {
      const current = this.viewers.get(workspaceId);
      if (!current) return;
      current.delete(deliver);
      if (current.size === 0) this.viewers.delete(workspaceId);
    };
  }

  hasViewer(workspaceId: string): boolean {
    return (this.viewers.get(workspaceId)?.size ?? 0) > 0;
  }

  /** Stores a launch and returns the one-use token the wrapper must present. */
  stage(launch: StagedLaunch): string {
    this.sweep();
    let id: string;
    do {
      id = randomBytes(ID_BYTES).toString("hex");
    } while (this.staged.has(id));
    const secret = randomBytes(SECRET_BYTES).toString("hex");
    this.staged.set(id, {
      launch,
      secretHash: sha256(secret),
      expiresAt: this.now() + this.ttlMs,
    });
    return id + secret;
  }

  /**
   * Checks the token, offers the launch to every client watching its workspace and returns whether
   * there was one. A token works once: a wrong secret does not consume it, a right one always does.
   */
  async redeem(token: string): Promise<boolean> {
    this.sweep();
    if (token.length !== TOKEN_LENGTH) return false;
    const id = token.slice(0, ID_BYTES * 2);
    const entry = this.staged.get(id);
    if (!entry) return false;
    if (!timingSafeEqual(sha256(token.slice(ID_BYTES * 2)), entry.secretHash)) return false;
    this.staged.delete(id);
    const { launch } = entry;
    const watchers = this.viewers.get(launch.workspaceId);
    if (!watchers || watchers.size === 0) return false;
    let nativeTerminalId: string | null = null;
    try {
      nativeTerminalId = (await launch.locateNative?.()) ?? null;
    } catch {
      // Without the id the client leaves Paseo's exited tab alone.
    }
    const launchId = randomBytes(ID_BYTES * 2).toString("hex");
    this.published.set(launchId, { launch, expiresAt: this.now() + this.ttlMs });
    const event: TakeoverLaunch = {
      launchId,
      workspaceId: launch.workspaceId,
      cwd: launch.cwd,
      name: launch.name,
      nativeTerminalId,
    };
    for (const deliver of [...watchers]) {
      try {
        deliver(event);
      } catch {
        // One failing client must not hide the launch from the others.
      }
    }
    return true;
  }

  /** The first claim of a published launch wins; every other claim fails. */
  claim(launchId: string): ClaimResult {
    this.sweep();
    const entry = this.published.get(launchId);
    if (!entry) return { ok: false, error: LAUNCH_LOST };
    this.published.delete(launchId);
    this.claimed.set(launchId, this.now() + this.ttlMs);
    return { ok: true, launch: entry.launch };
  }

  /** Makes a claimed launch claimable again, after its session failed to start. */
  release(launchId: string, launch: StagedLaunch): void {
    this.claimed.delete(launchId);
    this.published.set(launchId, { launch, expiresAt: this.now() + this.ttlMs });
  }

  /** Drops every launch whose time ran out. */
  sweep(): void {
    const now = this.now();
    for (const [id, entry] of this.staged) if (entry.expiresAt <= now) this.staged.delete(id);
    for (const [id, entry] of this.published) if (entry.expiresAt <= now) this.published.delete(id);
    for (const [id, expiresAt] of this.claimed) if (expiresAt <= now) this.claimed.delete(id);
  }

  clear(): void {
    this.staged.clear();
    this.published.clear();
    this.claimed.clear();
    this.viewers.clear();
  }
}

export interface LaunchEndpoint {
  /** A Windows named pipe path or a unix socket path. Goes to the wrapper in its environment. */
  readonly address: string;
  close(): Promise<void>;
}

/**
 * Listens on a private local endpoint: a Windows named pipe with a random name, or a unix socket
 * inside a temp directory that only the current user can enter. Each connection sends one token
 * and receives one byte, `K` when `redeem` accepted it and `N` otherwise.
 */
export async function startLaunchEndpoint(redeem: (token: string) => Promise<boolean>): Promise<LaunchEndpoint> {
  let directory: string | null = null;
  let address: string;
  if (process.platform === "win32") {
    address = `\\\\.\\pipe\\paseo-ghostty-${randomBytes(16).toString("hex")}`;
  } else {
    directory = mkdtempSync(path.join(tmpdir(), "paseo-ghostty-"));
    chmodSync(directory, 0o700);
    address = path.join(directory, "launch.sock");
  }
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(CONNECTION_TIMEOUT_MS, () => socket.destroy());
    let received = Buffer.alloc(0);
    let handled = false;
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      received = Buffer.concat([received, chunk]);
      if (received.length < TOKEN_LENGTH) return;
      handled = true;
      const token = received.subarray(0, TOKEN_LENGTH).toString("latin1");
      redeem(token).then(
        (ok) => socket.end(ok ? ACK : NACK),
        () => socket.end(NACK),
      );
    });
  });
  const cleanDirectory = () => {
    if (directory) rmSync(directory, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(address, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (directory) chmodSync(address, 0o600);
  } catch (cause) {
    server.close();
    cleanDirectory();
    throw cause;
  }
  server.unref();
  return {
    address,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          cleanDirectory();
          resolve();
        });
      }),
  };
}

/** Whether the takeover applies to this request. The setting and a watching client are checked separately. */
export function isTakeoverCandidate(request: Pick<PluginTerminalCreateRequest, "source" | "env" | "wrap">): boolean {
  if (request.source !== "client") return false;
  if (request.env[TAKEOVER_BYPASS_ENV] === "1") return false;
  // A wrap from another plugin cannot be replaced: a later hook may only keep or omit it.
  return request.wrap === undefined;
}

type TerminalIds = (workspaceId: string) => Promise<Set<string>>;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (cause) => {
        clearTimeout(timer);
        reject(cause);
      },
    );
  });
}

export interface TakeoverDependencies {
  broker?: TakeoverBroker;
  /** Defaults to `startLaunchEndpoint`. */
  startEndpoint?: typeof startLaunchEndpoint;
  /** The executable that runs the wrapper script. Defaults to `process.execPath`. */
  execPath?: string;
  warn?: (message: string) => void;
}

/**
 * Wires the takeover of Paseo's Terminal button into the plugin: the `terminal.create.before` hook,
 * the launch subscription and the claim RPC. Returns the function that undoes all of it.
 *
 * Flow: the hook (setting on, source `client`, no bypass, no other wrap, a client watching the
 * workspace) stages the launch and rewrites the terminal to run {@link WRAPPER_SCRIPT}. The wrapper
 * presents its token on the private endpoint. The plugin then publishes the launch to the clients
 * watching the workspace and acknowledges. One client's tab claims the launch, which creates the
 * Ghostty session. Everything else about the terminal stays Paseo's.
 */
export function registerTakeover(
  server: PluginServerContext,
  sessions: SessionManager,
  readValues: () => Promise<TerminalSettings>,
  dependencies: TakeoverDependencies = {},
): PluginCleanup {
  const broker = dependencies.broker ?? new TakeoverBroker();
  const startEndpoint = dependencies.startEndpoint ?? startLaunchEndpoint;
  const execPath = dependencies.execPath ?? process.execPath;
  const warn = dependencies.warn ?? ((message: string) => console.warn(`[ghostty] ${message}`));
  let disposed = false;
  let endpoint: Promise<LaunchEndpoint | null> | undefined;
  let lookupBroken = false;

  // The endpoint is created on first use. When that fails, terminals stay Paseo's own.
  const getEndpoint = (): Promise<LaunchEndpoint | null> => {
    endpoint ??= startEndpoint((token) => broker.redeem(token)).then(
      (started) => started,
      (cause) => {
        warn(
          `terminal takeover is unavailable, Paseo keeps its own terminals: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
        return null;
      },
    );
    return endpoint;
  };

  const sweeper = setInterval(() => broker.sweep(), SWEEP_INTERVAL_MS);
  (sweeper as unknown as { unref?: () => void }).unref?.();

  server.handle(takeoverLaunches, async ({ workspaceId }, { push, signal }) => {
    const remove = broker.addViewer(workspaceId, (launch) => {
      push(launch).catch(() => {
        // The client left mid-push.
      });
    });
    await new Promise<void>((resolve) => {
      const done = () => {
        remove();
        resolve();
      };
      if (signal.aborted) done();
      else signal.addEventListener("abort", done, { once: true });
    });
  });

  server.handle(takeoverClaim, async ({ launchId, sessionId }) => {
    const claimed = broker.claim(launchId);
    if (!claimed.ok) return claimed;
    const { launch } = claimed;
    try {
      await sessions.createSession({
        sessionId,
        workspaceId: launch.workspaceId,
        name: launch.name ?? undefined,
        cwd: launch.cwd,
        command: launch.command ?? undefined,
        args: [...launch.args],
        initialInput: launch.input === null ? undefined : /[\r\n]$/.test(launch.input) ? launch.input : `${launch.input}\r`,
        env: launch.env,
      });
    } catch (cause) {
      // Let another watching tab try instead of losing the terminal.
      broker.release(launchId, launch);
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
    return { ok: true };
  });

  const removeHook = server.addHook("terminal.create.before", async ({ request }, context) => {
    if (disposed || !isTakeoverCandidate(request)) return;
    try {
      const values = await readValues();
      if (!values.showHeaderButton || !values.takeoverPaseoTerminal) return;
      if (!broker.hasViewer(request.workspaceId)) return;
      const listening = await getEndpoint();
      if (!listening) return;

      const listIds: TerminalIds = async (workspaceId) => {
        const result = await context.paseo.terminals.list({ workspaceId });
        return new Set(result.entries.map((entry) => entry.id));
      };
      let locateNative: StagedLaunch["locateNative"];
      if (!lookupBroken) {
        try {
          const before = await withTimeout(listIds(request.workspaceId), NATIVE_LOOKUP_TIMEOUT_MS);
          locateNative = async () => {
            const after = await withTimeout(listIds(request.workspaceId), NATIVE_LOOKUP_TIMEOUT_MS);
            const created = [...after].filter((id) => !before.has(id));
            return created.length === 1 ? created[0] : null;
          };
        } catch {
          // Listing from inside the hook can stall the daemon. Stop trying after the first failure.
          lookupBroken = true;
        }
      }

      const token = broker.stage({
        workspaceId: request.workspaceId,
        cwd: request.cwd,
        name: request.name,
        command: request.command,
        args: request.args,
        input: request.input,
        env: { ...request.env },
        locateNative,
      });
      return {
        ...request,
        env: {
          ...request.env,
          ELECTRON_RUN_AS_NODE: "1",
          [ENDPOINT_ENV]: listening.address,
          [TOKEN_ENV]: token,
        },
        wrap: [execPath, "-e", WRAPPER_SCRIPT],
      };
    } catch (cause) {
      warn(`terminal takeover skipped: ${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
  });

  return () => {
    disposed = true;
    removeHook();
    clearInterval(sweeper);
    broker.clear();
    void endpoint?.then((started) => started?.close());
  };
}

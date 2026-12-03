/// <reference types="node" />
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

/**
 * The part of node-pty this plugin uses. `encoding: null` makes `onData` yield Buffers on POSIX;
 * the Windows backend always delivers utf8-decoded strings (it never splits a character).
 */
export interface Pty {
  readonly pid: number;
  onData(listener: (data: string | Uint8Array) => void): unknown;
  onExit(listener: (event: { exitCode: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(): void;
}

interface PtyOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
  encoding: null;
}

interface PtyModule {
  spawn(file: string, args: string[], options: PtyOptions): Pty;
}

type WorkerEvent =
  | { type: "loaded" }
  | { type: "ready"; pid: number }
  | { type: "data"; data: string; encoding: "utf8" | "base64" }
  | { type: "exit"; exitCode: number }
  | { type: "error"; message: string };

const PLUGIN_ID = "paseo-ghostty-terminal";

/**
 * The daemon bundles `index.server.ts` with esbuild and evaluates the bundle with its own
 * `require`, so a bundled node-pty could not find its `.node` binaries or worker script. Load it
 * from the plugin directory at runtime instead, through a `createRequire` the bundler cannot see.
 */
function pluginDirectories(): string[] {
  const home = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
  const found: string[] = [];
  const override = process.env.PASEO_GHOSTTY_TERMINAL_DIR;
  if (override) found.push(override);
  try {
    const config = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: unknown }>;
    };
    const configured = config.plugins?.[PLUGIN_ID]?.path;
    if (typeof configured === "string") found.push(configured);
  } catch {
    // No readable config: fall through to the managed install directory.
  }
  const managed = path.join(home, "plugins", PLUGIN_ID);
  if (existsSync(managed)) {
    for (const version of readdirSync(managed)) {
      const base = path.join(managed, version);
      found.push(
        path.join(base, "checkout"),
        path.join(base, "node_modules", PLUGIN_ID),
        path.join(base, "node_modules", "ghosty-terminal"),
        base,
      );
    }
  }
  return found;
}

class PtyRuntimeUnavailableError extends Error {}

function installedNode(directory: string): string | undefined {
  try {
    return readFileSync(path.join(directory, "node_modules", "node-pty", "ghosty-node-path"), "utf8").trim() || undefined;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
  }
}

export async function spawnPty(file: string, args: string[], options: PtyOptions): Promise<Pty> {
  const directory = pluginDirectories().find((candidate) =>
    existsSync(path.join(candidate, "node_modules", "node-pty", "package.json")),
  );
  if (!directory) throw new Error(`node-pty is not installed for ${PLUGIN_ID}. Run "npm install" in the plugin directory.`);
  if (!process.versions.electron) {
    const load = createRequire(path.join(directory, "package.json"));
    return (load("node-pty") as PtyModule).spawn(file, args, options);
  }

  // Electron may enforce library validation or use a different native module ABI.
  const recorded = installedNode(directory);
  const runtimes = recorded ? [recorded, "node"] : ["node"];
  const failures: string[] = [];
  for (const node of runtimes) {
    try {
      return await spawnPtyWorker(node, directory, file, args, options);
    } catch (cause) {
      if (!(cause instanceof PtyRuntimeUnavailableError)) throw cause;
      failures.push(`${node}: ${cause.message}`);
    }
  }
  throw new Error(`Ghosty could not load node-pty with an available Node runtime. Rebuild or reinstall Ghosty Terminal with the current Node. ${failures.join("; ")}`);
}

async function spawnPtyWorker(
  node: string,
  directory: string,
  file: string,
  args: string[],
  options: PtyOptions,
): Promise<Pty> {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const worker = spawn(node, [path.join(directory, "server", "pty-worker.cjs")], {
    env,
    // The bundled Electron and system Node can use different V8 serialization versions.
    serialization: "json",
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    windowsHide: true,
  });
  const events = new EventEmitter();
  let shellRequested = false;
  let running = false;
  let failed = false;
  let ended = false;
  const send = (message: object) => {
    if (worker.connected) worker.send(message, () => {});
  };
  const exit = (exitCode: number) => {
    if (ended) return;
    ended = true;
    events.emit("exit", { exitCode });
  };
  return await new Promise<Pty>((resolve, reject) => {
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      clearTimeout(startup);
      if (running) exit(1);
      else reject(shellRequested ? error : new PtyRuntimeUnavailableError(error.message, { cause: error }));
      if (worker.connected) worker.disconnect();
      if (!shellRequested) worker.kill();
    };
    const startup = setTimeout(() => fail(new Error("Timed out starting the Ghosty PTY worker")), 10000);
    worker.on("error", fail);
    worker.on("exit", (code) => {
      if (!running) fail(new Error(`Ghosty PTY worker exited before starting the shell (code ${code})`));
      else exit(code ?? 1);
    });
    worker.on("message", (message: WorkerEvent) => {
      if (failed) return;
      switch (message.type) {
        case "loaded":
          // Once the shell is requested, retrying could run the user's command twice.
          shellRequested = true;
          send({ type: "start", file, args, options });
          break;
        case "ready":
          clearTimeout(startup);
          running = true;
          resolve({
            pid: message.pid,
            onData: (listener) => events.on("data", listener),
            onExit: (listener) => events.on("exit", listener),
            write: (data) => send({ type: "write", data }),
            resize: (cols, rows) => send({ type: "resize", cols, rows }),
            pause: () => send({ type: "pause" }),
            resume: () => send({ type: "resume" }),
            kill: () => send({ type: "kill" }),
          });
          break;
        case "data":
          events.emit("data", message.encoding === "base64" ? Buffer.from(message.data, "base64") : message.data);
          break;
        case "exit":
          exit(message.exitCode);
          break;
        case "error":
          fail(new Error(message.message));
          break;
      }
    });
    send({ type: "load" });
  });
}

export function shellEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  // The daemon runs inside Electron; this flag would turn Electron apps launched from the shell into Node.
  delete env.ELECTRON_RUN_AS_NODE;
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "ghosty-terminal";
  return env;
}

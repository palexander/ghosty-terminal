import { spawn } from "node:child_process";
import type { PluginServerContext, PluginTerminalCreateRequest } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it } from "vitest";
import { terminalSettings } from "../shared/settings";
import { LAUNCH_LOST, takeoverClaim, takeoverLaunches, type TakeoverLaunch } from "../shared/takeover";
import type { SessionManager } from "../server/sessions";
import {
  ENDPOINT_ENV,
  isTakeoverCandidate,
  LAUNCH_TTL_MS,
  type LaunchEndpoint,
  registerTakeover,
  startLaunchEndpoint,
  TakeoverBroker,
  TOKEN_ENV,
  TOKEN_LENGTH,
  WRAPPER_SCRIPT,
  type StagedLaunch,
} from "../server/takeover";

const WORKSPACE = "ws-1";

function staged(overrides: Partial<StagedLaunch> = {}): StagedLaunch {
  return {
    workspaceId: WORKSPACE,
    cwd: "C:/work/app",
    name: "Terminal",
    command: null,
    args: [],
    input: null,
    env: { FOO: "bar" },
    ...overrides,
  };
}

function clock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => void (now += ms) };
}

describe("TakeoverBroker", () => {
  it("publishes a redeemed launch to the clients watching its workspace, and the first claim wins", async () => {
    const broker = new TakeoverBroker();
    const seen: TakeoverLaunch[] = [];
    const other: TakeoverLaunch[] = [];
    broker.addViewer(WORKSPACE, (launch) => seen.push(launch));
    broker.addViewer("elsewhere", (launch) => other.push(launch));

    const token = broker.stage(staged({ locateNative: async () => "native-7" }));
    expect(token).toHaveLength(TOKEN_LENGTH);
    expect(await broker.redeem(token)).toBe(true);

    expect(other).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ workspaceId: WORKSPACE, cwd: "C:/work/app", name: "Terminal", nativeTerminalId: "native-7" });

    const first = broker.claim(seen[0].launchId);
    expect(first).toMatchObject({ ok: true, launch: { env: { FOO: "bar" } } });
    expect(broker.claim(seen[0].launchId)).toEqual({ ok: false, error: LAUNCH_LOST });
    expect(broker.claim("never-published")).toEqual({ ok: false, error: LAUNCH_LOST });
  });

  it("rejects a wrong secret without consuming the token, and a good token only works once", async () => {
    const broker = new TakeoverBroker();
    const seen: TakeoverLaunch[] = [];
    broker.addViewer(WORKSPACE, (launch) => seen.push(launch));
    const token = broker.stage(staged());

    const forged = token.slice(0, TOKEN_LENGTH - 1) + (token.endsWith("0") ? "1" : "0");
    expect(await broker.redeem(forged)).toBe(false);
    expect(await broker.redeem("short")).toBe(false);
    expect(await broker.redeem("0".repeat(TOKEN_LENGTH))).toBe(false);
    expect(seen).toEqual([]);

    expect(await broker.redeem(token)).toBe(true);
    expect(await broker.redeem(token)).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it("refuses when nobody watches the workspace, and publishes nothing", async () => {
    const broker = new TakeoverBroker();
    const stop = broker.addViewer(WORKSPACE, () => {});
    expect(broker.hasViewer(WORKSPACE)).toBe(true);
    const token = broker.stage(staged());
    stop();
    expect(broker.hasViewer(WORKSPACE)).toBe(false);
    expect(await broker.redeem(token)).toBe(false);
  });

  it("expires unclaimed tokens and unclaimed launches", async () => {
    const time = clock();
    const broker = new TakeoverBroker({ now: time.now });
    const seen: TakeoverLaunch[] = [];
    broker.addViewer(WORKSPACE, (launch) => seen.push(launch));

    const stale = broker.stage(staged());
    time.advance(LAUNCH_TTL_MS + 1);
    expect(await broker.redeem(stale)).toBe(false);

    const fresh = broker.stage(staged());
    expect(await broker.redeem(fresh)).toBe(true);
    time.advance(LAUNCH_TTL_MS + 1);
    expect(broker.claim(seen[0].launchId)).toEqual({ ok: false, error: LAUNCH_LOST });
  });

  it("makes a released launch claimable again", async () => {
    const broker = new TakeoverBroker();
    const seen: TakeoverLaunch[] = [];
    broker.addViewer(WORKSPACE, (launch) => seen.push(launch));
    await broker.redeem(broker.stage(staged()));
    const claimed = broker.claim(seen[0].launchId);
    if (!claimed.ok) throw new Error("expected the first claim to win");
    broker.release(seen[0].launchId, claimed.launch);
    expect(broker.claim(seen[0].launchId).ok).toBe(true);
  });

  it("still publishes when looking up the Paseo terminal fails", async () => {
    const broker = new TakeoverBroker();
    const seen: TakeoverLaunch[] = [];
    broker.addViewer(WORKSPACE, (launch) => seen.push(launch));
    const token = broker.stage(
      staged({
        locateNative: async () => {
          throw new Error("daemon stalled");
        },
      }),
    );
    expect(await broker.redeem(token)).toBe(true);
    expect(seen[0].nativeTerminalId).toBeNull();
  });
});

describe("isTakeoverCandidate", () => {
  const base = { source: "client", env: {}, wrap: undefined } as const;

  it("takes only terminals that clients start", () => {
    expect(isTakeoverCandidate(base)).toBe(true);
    for (const source of ["agent", "script", "worktree"] as const) {
      expect(isTakeoverCandidate({ ...base, source })).toBe(false);
    }
  });

  it("honours the bypass variable only when it is exactly 1", () => {
    expect(isTakeoverCandidate({ ...base, env: { PASEO_GHOSTTY_BYPASS: "1" } })).toBe(false);
    expect(isTakeoverCandidate({ ...base, env: { PASEO_GHOSTTY_BYPASS: "0" } })).toBe(true);
  });

  it("leaves a terminal that another plugin already wrapped", () => {
    expect(isTakeoverCandidate({ ...base, wrap: ["/usr/bin/other"] })).toBe(false);
  });
});

type Hook = (
  payload: { request: PluginTerminalCreateRequest },
  context: { paseo: unknown; signal: AbortSignal },
) => Promise<(PluginTerminalCreateRequest & { wrap?: readonly string[] }) | void>;
type Handler = (input: never, context: never) => unknown;

function terminalRequest(overrides: Partial<PluginTerminalCreateRequest> = {}): PluginTerminalCreateRequest {
  return {
    workspaceId: WORKSPACE,
    cwd: "C:/work/app",
    source: "client",
    name: "Terminal",
    command: null,
    args: [],
    input: null,
    env: { FOO: "bar" },
    ...overrides,
  };
}

interface Harness {
  hook: Hook;
  handlers: Map<string, Handler>;
  created: Record<string, unknown>[];
  warnings: string[];
  dispose: () => void;
  broker: TakeoverBroker;
  context: { paseo: unknown; signal: AbortSignal };
}

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function harness(options: {
  enabled?: boolean;
  showHeaderButton?: boolean;
  startEndpoint?: typeof startLaunchEndpoint;
  terminalIds?: () => string[];
} = {}): Harness {
  const handlers = new Map<string, Handler>();
  let hook: Hook | undefined;
  const server = {
    addHook(name: string, handler: Hook) {
      if (name === "terminal.create.before") hook = handler;
      return () => {};
    },
    handle(contract: { name: string }, handler: Handler) {
      handlers.set(contract.name, handler);
    },
  } as unknown as PluginServerContext;
  const created: Record<string, unknown>[] = [];
  const sessions = {
    async createSession(input: Record<string, unknown>) {
      created.push(input);
      return {};
    },
  } as unknown as SessionManager;
  const values = terminalSettings.schema.parse({
    showHeaderButton: options.showHeaderButton,
    takeoverPaseoTerminal: options.enabled ?? true,
  });
  const broker = new TakeoverBroker();
  const warnings: string[] = [];
  const dispose = registerTakeover(server, sessions, async () => values, {
    broker,
    startEndpoint: options.startEndpoint,
    warn: (message) => warnings.push(message),
  });
  disposers.push(dispose);
  if (!hook) throw new Error("the hook was not registered");
  const context = {
    paseo: { terminals: { list: async () => ({ entries: (options.terminalIds?.() ?? []).map((id) => ({ id })) }) } },
    signal: new AbortController().signal,
  };
  return { hook, handlers, created, warnings, dispose, broker, context };
}

describe("registerTakeover hook", () => {
  it("does nothing while the setting is off (the default)", async () => {
    expect(terminalSettings.schema.parse({}).takeoverPaseoTerminal).toBe(false);
    const h = harness({ enabled: false });
    h.broker.addViewer(WORKSPACE, () => {});
    expect(await h.hook({ request: terminalRequest() }, h.context)).toBeUndefined();
  });

  it("pauses takeover when the header button is hidden", async () => {
    const h = harness({ showHeaderButton: false });
    h.broker.addViewer(WORKSPACE, () => {});
    expect(await h.hook({ request: terminalRequest() }, h.context)).toBeUndefined();
  });

  it("does nothing for agent, script and worktree terminals, bypassed requests and unwatched workspaces", async () => {
    const h = harness();
    h.broker.addViewer(WORKSPACE, () => {});
    for (const source of ["agent", "script", "worktree"] as const) {
      expect(await h.hook({ request: terminalRequest({ source }) }, h.context)).toBeUndefined();
    }
    expect(
      await h.hook({ request: terminalRequest({ env: { PASEO_GHOSTTY_BYPASS: "1" } }) }, h.context),
    ).toBeUndefined();
    expect(await h.hook({ request: terminalRequest({ workspaceId: "other" }) }, h.context)).toBeUndefined();
  });

  it("wraps a client terminal in the wrapper script and keeps the request otherwise", async () => {
    const h = harness();
    h.broker.addViewer(WORKSPACE, () => {});
    const result = await h.hook({ request: terminalRequest() }, h.context);
    if (!result) throw new Error("expected the terminal to be wrapped");
    expect(result.wrap).toEqual([process.execPath, "-e", WRAPPER_SCRIPT]);
    expect(result.cwd).toBe("C:/work/app");
    expect(result.env).toMatchObject({ FOO: "bar", ELECTRON_RUN_AS_NODE: "1" });
    expect(result.env[TOKEN_ENV]).toHaveLength(TOKEN_LENGTH);
    expect(result.env[ENDPOINT_ENV]).toBeTruthy();
  });

  it("falls back to Paseo's terminal, and logs once, when the endpoint cannot be created", async () => {
    const h = harness({
      startEndpoint: async () => {
        throw new Error("EACCES");
      },
    });
    h.broker.addViewer(WORKSPACE, () => {});
    expect(await h.hook({ request: terminalRequest() }, h.context)).toBeUndefined();
    expect(await h.hook({ request: terminalRequest() }, h.context)).toBeUndefined();
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain("EACCES");
  });

  it("claims through the RPC with the launch's own data, once", async () => {
    const h = harness({ terminalIds: () => [] });
    const seen: TakeoverLaunch[] = [];
    h.broker.addViewer(WORKSPACE, (launch) => seen.push(launch));
    const wrapped = await h.hook(
      {
        request: terminalRequest({
          command: "pwsh",
          args: ["-NoLogo"],
          input: "npm test",
          env: { FOO: "bar" },
        }),
      },
      h.context,
    );
    if (!wrapped) throw new Error("expected the terminal to be wrapped");
    expect(await h.broker.redeem(wrapped.env[TOKEN_ENV])).toBe(true);

    const claim = h.handlers.get(takeoverClaim.name) as unknown as (input: {
      launchId: string;
      sessionId: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    expect(await claim({ launchId: seen[0].launchId, sessionId: "s1" })).toEqual({ ok: true });
    expect(await claim({ launchId: seen[0].launchId, sessionId: "s2" })).toEqual({ ok: false, error: LAUNCH_LOST });

    expect(h.created).toHaveLength(1);
    expect(h.created[0]).toEqual({
      sessionId: "s1",
      workspaceId: WORKSPACE,
      name: "Terminal",
      cwd: "C:/work/app",
      command: "pwsh",
      args: ["-NoLogo"],
      initialInput: "npm test\r",
      // The request's own overrides only: nothing of the wrapper's.
      env: { FOO: "bar" },
    });
  });

  it("subscribes a client as a viewer until it unsubscribes", async () => {
    const h = harness();
    const subscribe = h.handlers.get(takeoverLaunches.name) as unknown as (
      input: { workspaceId: string },
      context: { push: (launch: TakeoverLaunch) => Promise<void>; signal: AbortSignal },
    ) => Promise<void>;
    const controller = new AbortController();
    const pushed: TakeoverLaunch[] = [];
    const finished = subscribe(
      { workspaceId: WORKSPACE },
      { push: async (launch) => void pushed.push(launch), signal: controller.signal },
    );
    expect(h.broker.hasViewer(WORKSPACE)).toBe(true);
    controller.abort();
    await finished;
    expect(h.broker.hasViewer(WORKSPACE)).toBe(false);
  });
});

function runWrapper(env: Record<string, string>, wrap: readonly string[], command: string[]) {
  return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(wrap[0], [...wrap.slice(1), ...command], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => void (stdout += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
  });
}

describe("wrapper script against the real endpoint", () => {
  // The terminal command the wrapper runs when it is not acknowledged: prints a marker, exits 7.
  const fallbackCommand = [process.execPath, "-e", "console.log('fallback ran');process.exit(7)"];

  it("exits 0 on an acknowledgement and does not run the original command", async () => {
    const h = harness();
    const seen: TakeoverLaunch[] = [];
    h.broker.addViewer(WORKSPACE, (launch) => seen.push(launch));
    const wrapped = await h.hook({ request: terminalRequest() }, h.context);
    if (!wrapped?.wrap) throw new Error("expected the terminal to be wrapped");

    const result = await runWrapper(wrapped.env, wrapped.wrap, fallbackCommand);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("fallback ran");
    expect(seen).toHaveLength(1);
  }, 20_000);

  it("runs the original command with a non-zero exit for a bad token, and publishes nothing", async () => {
    const h = harness();
    const seen: TakeoverLaunch[] = [];
    h.broker.addViewer(WORKSPACE, (launch) => seen.push(launch));
    const wrapped = await h.hook({ request: terminalRequest() }, h.context);
    if (!wrapped?.wrap) throw new Error("expected the terminal to be wrapped");

    const env = { ...wrapped.env, [TOKEN_ENV]: "0".repeat(TOKEN_LENGTH) };
    const result = await runWrapper(env, wrapped.wrap, fallbackCommand);
    expect(result.code).toBe(7);
    expect(result.stdout).toContain("fallback ran");
    expect(seen).toEqual([]);
  }, 20_000);

  it("runs the original command when the token is good but nobody watches any more", async () => {
    const h = harness();
    const stop = h.broker.addViewer(WORKSPACE, () => {});
    const wrapped = await h.hook({ request: terminalRequest() }, h.context);
    if (!wrapped?.wrap) throw new Error("expected the terminal to be wrapped");
    stop();

    const result = await runWrapper(wrapped.env, wrapped.wrap, fallbackCommand);
    expect(result.code).toBe(7);
    expect(result.stdout).toContain("fallback ran");
  }, 20_000);

  it("runs the original command when the endpoint is unreachable", async () => {
    let started: LaunchEndpoint | undefined;
    const h = harness({
      startEndpoint: async (redeem) => {
        started = await startLaunchEndpoint(redeem);
        return started;
      },
    });
    h.broker.addViewer(WORKSPACE, () => {});
    const wrapped = await h.hook({ request: terminalRequest() }, h.context);
    if (!wrapped?.wrap || !started) throw new Error("expected the terminal to be wrapped");
    await started.close();

    const result = await runWrapper(wrapped.env, wrapped.wrap, fallbackCommand);
    expect(result.code).toBe(7);
    expect(result.stdout).toContain("fallback ran");
  }, 20_000);
});

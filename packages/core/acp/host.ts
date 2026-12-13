/**
 * The resident ACP processes.
 *
 * One process lives per ACP conversation, spawned inside the agent's
 * machine through its MachineRunner (the same way machine-scoped MCP
 * servers are started — see mcp/machine.ts). `session/update`
 * notifications and `session/request_permission` requests are routed to
 * the registered handler of the `sessionId` they carry.
 *
 * A process is disposable: an idle timer stops it when nothing has asked
 * it for work, a crash marks it dead, and the next request spawns a fresh
 * one. The remote session id outlives it — the caller re-binds it with
 * `session/resume`/`session/load` (or a fresh `session/new`) when
 * {@link AcpHost.epoch} changes. An agent that can do neither keeps its
 * only copy in-process and is pinned with {@link AcpHost.setKeepAlive}.
 */

import { errorMessage } from "../errors.ts";
import { isRecord } from "../fs.ts";
import type { MachineRunner } from "../mcp/machine.ts";
import { inheritedEnv, spawnProcess } from "../process.ts";
import { sleep, withTimeoutError } from "../shared/misc.ts";
import { type AcpChild, AcpPeer } from "./jsonrpc.ts";

/** The quiet time after which a host's process is stopped. A respawn is a
 * `session/load` away (ids survive it), so the timer exists only to give
 * back the ~50 MB a dormant agent holds. */
export const ACP_IDLE_STOP_MS = 12 * 60 * 1000;

/** Longest the process handshake (`initialize`) and session setup calls
 * (`session/new`/`session/load`) may take — same budget the probe gives a
 * cold agent start. */
export const ACP_SETUP_TIMEOUT_MS = 30_000;

/** Grace for a killed child to exit before the host forgets it. */
const KILL_GRACE_MS = 2_000;

/** What one scope spawns when it needs a process. `machine` marks the
 * command as running inside an agent's container: the runner builds the
 * `podman exec` line and maps the cwd/env into the machine. */
export interface AcpSpawnSpec {
  command: string[];
  env: Record<string, string>;
  cwd: string;
  machine?: MachineRunner;
}

/** The spawn seam tests replace (a fake child instead of a process). */
export type AcpSpawnFn = (spec: AcpSpawnSpec) => AcpChild;

const defaultSpawn: AcpSpawnFn = (spec) => {
  if (spec.machine === undefined) {
    return spawnProcess(spec.command, {
      cwd: spec.cwd,
      env: inheritedEnv(spec.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }) as AcpChild;
  }
  // The podman exec client is a host process: its own environment is the
  // host's, and the command/cwd/env it wraps are the machine's.
  const cmd = spec.machine.process(spec.command, {
    env: spec.env,
    cwd: spec.cwd,
  });
  return spawnProcess([cmd.file, ...cmd.args], {
    env: inheritedEnv(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  }) as AcpChild;
};

/** The `initialize` request every process answers once. */
const CLIENT_INFO = { name: "lumisca-agent", version: "0" };

/** What a session the runner bound receives from the process it lives
 * on: its own updates, and its own server→client requests. */
export interface AcpSessionHandler {
  /** One `session/update` payload for this session. */
  update(update: unknown): void;
  /** A server→client request for this session; undefined answers
   * MethodNotFound (a capability the client does not offer). */
  request?(method: string, params: unknown): Promise<unknown>;
}

/** The wire methods this host speaks. */
const METHOD_INITIALIZE = "initialize";
const METHOD_SESSION_NEW = "session/new";
const METHOD_SESSION_LOAD = "session/load";
const METHOD_SESSION_RESUME = "session/resume";
const METHOD_SESSION_DELETE = "session/delete";
const METHOD_SESSION_PROMPT = "session/prompt";
const METHOD_SESSION_CANCEL = "session/cancel";
const METHOD_SET_CONFIG = "session/set_config_option";
const METHOD_SET_MODE = "session/set_mode";
const METHOD_UPDATE = "session/update";

/** The capabilities one initialized process advertised, parsed from the
 * `initialize` result. `loadSession` / `resume` / `delete` decide how a
 * stored remote session id can be re-bound (or cleaned up) after a
 * respawn; an agent with none of them keeps its only copy of the
 * conversation in the live process (see {@link AcpHost.setKeepAlive}). */
export interface AcpHostCapabilities {
  loadSession: boolean;
  resume: boolean;
  delete: boolean;
  authMethods: Array<{ id: string; name: string; description?: string }>;
  agentInfo?: { name?: string; title?: string; version?: string };
}

/** Parse the `initialize` result into the capability flags the callers
 * branch on. Missing or malformed fields read as "not supported". */
export function capabilitiesOf(initializeResult: unknown): AcpHostCapabilities {
  const result = isRecord(initializeResult) ? initializeResult : {};
  const agent = isRecord(result.agentCapabilities)
    ? result.agentCapabilities
    : {};
  const sessions = isRecord(agent.sessionCapabilities)
    ? agent.sessionCapabilities
    : {};
  const authMethods = Array.isArray(result.authMethods)
    ? result.authMethods.flatMap((entry) => {
        if (!isRecord(entry) || typeof entry.id !== "string") return [];
        return [
          {
            id: entry.id,
            name: typeof entry.name === "string" ? entry.name : entry.id,
            ...(typeof entry.description === "string"
              ? { description: entry.description }
              : {}),
          },
        ];
      })
    : [];
  const info = isRecord(result.agentInfo) ? result.agentInfo : undefined;
  return {
    loadSession: agent.loadSession === true,
    // The session capabilities are advertised as empty objects; a plain
    // `true` is tolerated for agents that send a boolean instead.
    resume: sessions.resume === true || isRecord(sessions.resume),
    delete: sessions.delete === true || isRecord(sessions.delete),
    authMethods,
    ...(info !== undefined
      ? {
          agentInfo: {
            ...(typeof info.name === "string" ? { name: info.name } : {}),
            ...(typeof info.title === "string" ? { title: info.title } : {}),
            ...(typeof info.version === "string"
              ? { version: info.version }
              : {}),
          },
        }
      : {}),
  };
}

/** One scope's process: spawn lazily, reuse across sessions, stop when
 * idle, respawn on demand. All state transitions are funneled through
 * `ready`, so a prompt racing an idle stop or a crash still lands on one
 * coherent process (or its fresh replacement). */
export class AcpHost {
  private child: AcpChild | undefined;
  private peer: AcpPeer | undefined;
  /** In-flight spawn+initialize; concurrent callers share it. */
  private starting: Promise<void> | undefined;
  /** Spawn generation: +1 per process start. A caller that bound remote
   * sessions on an older generation must re-bind them (the new process
   * forgot everything). */
  epoch = 0;
  /** Whether the last process exited on its own (crash): the reason a
   * session's next request re-binds rather than trusting `sessionId`. */
  private crashed = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly handlers = new Map<string, AcpSessionHandler>();
  private specSignature = "";
  /** What the live process advertised in its `initialize` answer; replaced
   * on every spawn, absent before the first handshake. */
  private initCapabilities: AcpHostCapabilities | undefined;
  /** An agent that can neither load nor resume a session keeps its only
   * copy of the conversation in the live process: the idle stop would
   * throw that copy away, so the caller pins the process instead. */
  private keepAlive = false;
  /** Incremented by every stop(): a start() that was racing a stop sees a
   * different value after its awaits and tears down instead of leaking a
   * process nothing owns. */
  private stopEpoch = 0;
  /** True while a prompt turn is in flight: the idle stop must not kill a
   * process in the middle of the work it is waiting for. */
  private busy = false;
  /** Tail of the child's stderr, drained so a chatty agent cannot block on
   * a full pipe and surfaced with a failed turn. */
  private stderrTail = "";
  private stderrReader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  constructor(
    private readonly spawn: AcpSpawnFn,
    private spec: AcpSpawnSpec,
  ) {
    this.specSignature = signatureOf(spec);
  }

  /** Update the spawn spec (a registration changed command, args or env).
   * A running process built on the old spec is stopped so the next request
   * lands on the new one. */
  retarget(spec: AcpSpawnSpec): void {
    const next = signatureOf(spec);
    if (next === this.specSignature) return;
    this.spec = spec;
    this.specSignature = next;
    void this.stop();
  }

  /** The process, spawned and initialized. Concurrent calls share one
   * startup; a process that died or was stopped is replaced. */
  async ensure(): Promise<void> {
    if (this.starting !== undefined) return await this.starting;
    this.starting = this.start();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async start(): Promise<void> {
    if (this.peer !== undefined && !this.crashed) return;
    await this.stop();
    const epoch = this.stopEpoch;
    await this.spec.machine?.ready?.();
    if (this.stopEpoch !== epoch) {
      throw new Error("the ACP process was stopped while starting");
    }
    const child = this.spawn(this.spec);
    if (this.stopEpoch !== epoch) {
      try {
        child.kill();
        child.unref?.();
      } catch {
        // The racing stop already killed it.
      }
      throw new Error("the ACP process was stopped while starting");
    }
    this.stderrTail = "";
    this.drainStderr(child);
    const peer = new AcpPeer(child, {
      onNotification: (method, params) => this.deliver(method, params),
      onRequest: (method, params) => this.route(method, params),
    });
    // A process that dies by itself marks the generation dead: pending
    // calls reject through the peer, and the next ensure() respawns.
    void peer.closed.then(() => {
      if (this.peer === peer) this.crashed = true;
    });
    this.child = child;
    this.peer = peer;
    try {
      const result = await withTimeoutError(
        peer.request(METHOD_INITIALIZE, {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: CLIENT_INFO,
        }),
        ACP_SETUP_TIMEOUT_MS,
        () => new Error("the agent did not answer initialize in time"),
      );
      this.initCapabilities = capabilitiesOf(result);
    } catch (error) {
      // A half-open process is worse than none: kill it so the next call
      // starts clean instead of queueing onto a wedged handshake.
      await this.stop();
      throw error;
    }
    this.crashed = false;
    this.epoch += 1;
    this.armIdle();
  }

  /** One JSON-RPC request on the live process (the idle timer is activity
   * fed). */
  private async call<T>(method: string, params: unknown): Promise<T> {
    await this.ensure();
    this.armIdle();
    const peer = this.peer;
    if (peer === undefined) {
      throw new Error("the ACP process was stopped");
    }
    return await peer.request<T>(method, params);
  }

  /** One setup call with the cold-start budget (new/load can make the
   * agent open its own config before answering). */
  private async setupCall<T>(method: string, params: unknown): Promise<T> {
    return await withTimeoutError(
      this.call(method, params),
      ACP_SETUP_TIMEOUT_MS,
      () => new Error(`the agent did not answer ${method} in time`),
    );
  }

  /** What the live process advertised in `initialize`, or undefined before
   * the first handshake. */
  get capabilities(): AcpHostCapabilities | undefined {
    return this.initCapabilities;
  }

  /** Tail of the live child's stderr, for a failure report. */
  get stderr(): string {
    return this.stderrTail;
  }

  private drainStderr(child: AcpChild): void {
    const stream = child.stderr;
    if (stream === undefined) return;
    void (async () => {
      const reader = stream.getReader();
      this.stderrReader = reader;
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          this.stderrTail = (
            this.stderrTail + decoder.decode(value, { stream: true })
          ).slice(-8192);
        }
      } catch {
        // A killed child tears its pipe down mid-read.
      } finally {
        if (this.stderrReader === reader) this.stderrReader = undefined;
      }
    })();
  }

  /** Pin the process: with `on` the idle timer stops applying. Use it when
   * the agent keeps the only copy of a conversation in-process (no
   * load/resume), where an idle stop would lose it. */
  setKeepAlive(on: boolean): void {
    this.keepAlive = on;
    if (on && this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  /** `session/new` → the fresh remote session's id, plus the modes and
   * config options the agent reports for it. */
  async newSession(cwd: string): Promise<{
    sessionId: string;
    modes?: unknown;
    configOptions?: unknown;
  }> {
    const result = await this.setupCall<unknown>(METHOD_SESSION_NEW, {
      cwd,
      mcpServers: [],
    });
    if (isRecord(result) && typeof result.sessionId === "string") {
      return {
        sessionId: result.sessionId,
        ...(result.modes !== undefined ? { modes: result.modes } : {}),
        ...(result.configOptions !== undefined
          ? { configOptions: result.configOptions }
          : {}),
      };
    }
    throw new Error("session/new returned no sessionId");
  }

  /** `session/load` of an id the process already knows. Rejects with the
   * agent's error (devin: -32016 "session not found") when it does not —
   * the caller starts a new session then. */
  async loadSession(sessionId: string, cwd: string): Promise<void> {
    await this.setupCall(METHOD_SESSION_LOAD, {
      sessionId,
      cwd,
      mcpServers: [],
    });
  }

  /** `session/resume` of an id the agent advertises as resumable. */
  async resumeSession(sessionId: string, cwd: string): Promise<void> {
    await this.setupCall(METHOD_SESSION_RESUME, {
      sessionId,
      cwd,
      mcpServers: [],
    });
  }

  /** `session/delete`, best effort and only when the agent advertised the
   * capability — an agent without it has nothing to delete remotely. */
  async deleteSession(sessionId: string): Promise<void> {
    if (this.initCapabilities?.delete !== true) return;
    try {
      await this.setupCall(METHOD_SESSION_DELETE, { sessionId });
    } catch {
      // Deleting is housekeeping; a refusal must not fail the caller.
    }
  }

  /** Apply a session mode: `session/set_config_option` with the `mode`
   * config id is the newer wire; `session/set_mode` is what agents that
   * predate configOptions answer. A rejected first attempt falls back. */
  async setMode(sessionId: string, modeId: string): Promise<void> {
    try {
      await this.call(METHOD_SET_CONFIG, {
        sessionId,
        configId: "mode",
        value: modeId,
      });
    } catch {
      await this.call(METHOD_SET_MODE, { sessionId, modeId });
    }
  }

  /** `session/prompt` → the agent's stop reason and usage. The streamed
   * updates arrive through the session's registered handler while this
   * awaits; `timeoutMs` bounds the whole turn when given. */
  async prompt(
    sessionId: string,
    text: string,
    options: { timeoutMs?: number } = {},
  ): Promise<{ stopReason: string; usage?: unknown }> {
    this.busy = true;
    try {
      const request = this.call<unknown>(METHOD_SESSION_PROMPT, {
        sessionId,
        prompt: [{ type: "text", text }],
      });
      const result =
        options.timeoutMs === undefined
          ? await request
          : await withTimeoutError(
              request,
              options.timeoutMs,
              () =>
                new Error(
                  `the agent did not finish the prompt within ${Math.round(
                    options.timeoutMs! / 1000,
                  )} s`,
                ),
            );
      return {
        stopReason:
          isRecord(result) && typeof result.stopReason === "string"
            ? result.stopReason
            : "end_turn",
        ...(isRecord(result) && result.usage !== undefined
          ? { usage: result.usage }
          : {}),
      };
    } catch (error) {
      // A timed-out prompt leaves a request the peer will never answer;
      // the process is no longer trustworthy, so stop it and let the next
      // call bind a fresh one.
      if (
        options.timeoutMs !== undefined &&
        errorMessage(error).includes("did not finish the prompt within")
      ) {
        this.cancel(sessionId);
        await this.stop();
      }
      throw error;
    } finally {
      this.busy = false;
      this.armIdle();
    }
  }

  /** `session/cancel` — the pending prompt then answers "cancelled". */
  cancel(sessionId: string): void {
    this.peer?.notify(METHOD_SESSION_CANCEL, { sessionId });
  }

  /** Route this remote session's updates and requests to its handler. */
  register(sessionId: string, handler: AcpSessionHandler): void {
    this.handlers.set(sessionId, handler);
  }

  unregister(sessionId: string): void {
    this.handlers.delete(sessionId);
  }

  /** Whether the current process is gone (crashed or never started): a
   * caller whose session was bound before must re-bind on the new one. */
  get needsRebind(): boolean {
    return this.crashed || this.peer === undefined;
  }

  /** Stop the process; session registrations survive (their ids may load
   * again on the respawned process). */
  async stop(): Promise<void> {
    this.stopEpoch += 1;
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const child = this.child;
    const peer = this.peer;
    this.child = undefined;
    this.peer = undefined;
    if (peer === undefined || child === undefined) return;
    peer.close();
    try {
      void this.stderrReader?.cancel().catch(() => {});
    } catch {
      // Already closed.
    }
    try {
      child.stdin.end();
    } catch {
      // stdin of an already-dead child throws; the kill covers it.
    }
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    await Promise.race([child.exited, sleep(KILL_GRACE_MS)]).catch(() => {});
    // A child that ignored TERM must not outlive the session. SIGKILL is
    // safe on a process that already exited; the catch covers that case.
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    // Bun keeps the process alive for a spawned child even after it exited;
    // an ACP process is disposable, so detach the handle from the loop.
    try {
      child.unref?.();
    } catch {
      // Already gone.
    }
  }

  private armIdle(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    // A prompt that was still unwinding when stop() ran would otherwise
    // arm a timer after the process is already gone.
    if (this.peer === undefined || this.keepAlive || this.busy) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      void this.stop();
    }, ACP_IDLE_STOP_MS);
    // The timer must not keep an otherwise-finished process alive.
    (this.idleTimer as { unref?: () => void }).unref?.();
  }

  /** `session/update` → the session's handler. */
  private deliver(method: string, params: unknown): void {
    if (method !== METHOD_UPDATE || !isRecord(params)) return;
    if (typeof params.sessionId !== "string") return;
    this.handlers.get(params.sessionId)?.update(params.update);
  }

  /** A server→client request → the session's handler. */
  private async route(method: string, params: unknown): Promise<unknown> {
    const sessionId =
      isRecord(params) && typeof params.sessionId === "string"
        ? params.sessionId
        : undefined;
    const handler =
      sessionId === undefined ? undefined : this.handlers.get(sessionId);
    if (handler?.request === undefined) return undefined;
    return await handler.request(method, params);
  }
}

function signatureOf(spec: AcpSpawnSpec): string {
  return JSON.stringify({
    command: spec.command,
    env: spec.env,
    cwd: spec.cwd,
    machine: spec.machine !== undefined,
  });
}

/** The processes of every scope, indexed by scope key. A pool is what the
 * core owns: one per process, closed with it. */
export class AcpHostPool {
  private readonly hosts = new Map<string, AcpHost>();

  constructor(private readonly spawn: AcpSpawnFn = defaultSpawn) {}

  /** The host of `scope`, spawned per its latest spec. A spec change
   * retargets the live host (its old process is stopped). */
  host(scope: string, spec: AcpSpawnSpec): AcpHost {
    let host = this.hosts.get(scope);
    if (host === undefined) {
      host = new AcpHost(this.spawn, spec);
      this.hosts.set(scope, host);
    } else {
      host.retarget(spec);
    }
    return host;
  }

  /** Kill every scope's process (core shutdown). */
  async stopAll(): Promise<void> {
    const hosts = [...this.hosts.values()];
    this.hosts.clear();
    await Promise.all(hosts.map((host) => host.stop()));
  }

  /** Stop and forget one scope's host (its owner went away). */
  async stop(scope: string): Promise<void> {
    const host = this.hosts.get(scope);
    if (host === undefined) return;
    this.hosts.delete(scope);
    await host.stop();
  }
}

/** The test seam's own spawn injection point. */
export type { AcpChild };

/**
 * The resident ACP processes.
 *
 * One harness process lives per scope — `server` (spawned on the Lumisca
 * host) or `agent:<personaId>` (spawned inside that agent's container via
 * its MachineRunner, the same way machine-scoped MCP servers are started —
 * see mcp/machine.ts). Every Lumisca session multiplexes its own remote
 * sessions over the scope's single process: `session/update`
 * notifications and `session/request_permission` requests are routed to
 * the registered handler of the `sessionId` they carry.
 *
 * A host's process is disposable: an idle timer stops it when nothing has
 * asked it for work, a crash marks it dead, and the next request spawns a
 * fresh one. The sessions' ids outlive it — the caller re-binds them with
 * `session/load` (or a fresh `session/new`) when {@link AcpHost.epoch}
 * changes, so a restart never loses the remote conversation.
 */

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
const METHOD_SESSION_PROMPT = "session/prompt";
const METHOD_SESSION_CANCEL = "session/cancel";
const METHOD_SET_CONFIG = "session/set_config_option";
const METHOD_UPDATE = "session/update";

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

  constructor(
    private readonly spawn: AcpSpawnFn,
    private spec: AcpSpawnSpec,
  ) {
    this.specSignature = signatureOf(spec);
  }

  /** Update the spawn spec (a harness edit changed command/env/placement).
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
    await this.spec.machine?.ready?.();
    const child = this.spawn(this.spec);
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
      await withTimeoutError(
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
    return await this.peer!.request<T>(method, params);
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

  /** `session/new` → the fresh remote session's id. */
  async newSession(cwd: string): Promise<string> {
    const result = await this.setupCall<unknown>(METHOD_SESSION_NEW, {
      cwd,
      mcpServers: [],
    });
    if (isRecord(result) && typeof result.sessionId === "string") {
      return result.sessionId;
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

  /** `session/set_config_option` — applied per prompt by the caller; a
   * rejected value surfaces as that call's failure. */
  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    await this.call(METHOD_SET_CONFIG, { sessionId, configId, value });
  }

  /** `session/prompt` → the agent's stop reason. The streamed updates
   * arrive through the session's registered handler while this awaits. */
  async prompt(
    sessionId: string,
    text: string,
  ): Promise<{ stopReason: string }> {
    const result = await this.call<unknown>(METHOD_SESSION_PROMPT, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    return {
      stopReason:
        isRecord(result) && typeof result.stopReason === "string"
          ? result.stopReason
          : "end_turn",
    };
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
  }

  private armIdle(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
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
}

/** The test seam's own spawn injection point. */
export type { AcpChild };

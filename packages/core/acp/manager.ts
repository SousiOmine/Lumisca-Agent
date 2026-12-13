/**
 * AcpHub: the session-level owner of everything ACP.
 *
 * It joins three stores (the agent's registrations, this session's
 * conversation map, the live process pool) and the surfaces the tools
 * need: the AskHub for "ask" permission cards and the notification sink
 * the session agent injects into the transcript.
 *
 * One conversation = one ACP session of one agent process. A conversation
 * runs one prompt turn at a time; a follow-up sent while a turn is live
 * is queued and reported with its queue position. The run itself is
 * asynchronous: acp_task returns the task id immediately and the outcome
 * lands as a "[Task ...]" notification.
 */

import { isAbsolute, join } from "node:path";
import type { NotificationPayload } from "../ai/notification.ts";
import { CoreError, errorMessage } from "../errors.ts";
import { isRecord } from "../fs.ts";
import type { MachineRunner } from "../mcp/machine.ts";
import type { Tool } from "../ports/tool.ts";
import type { SettingsRepo } from "../settings/repo.ts";
import type { Locale } from "../shared/mod.ts";
import { createAcpTools } from "../tools/acp.ts";
import type { AskHub } from "../tools/ask.ts";
import type { VmExec } from "../vm/container.ts";
import { shellQuote } from "../vm/quote.ts";
import type { AcpAgentAuth, AcpAgentCapabilities } from "./agents.ts";
import {
  type AcpAgentInput,
  type AcpAgentRecord,
  AcpAgentStore,
  type AcpAgentView,
  acpAgentView,
} from "./agents.ts";
import {
  type AcpConversationRecord,
  AcpConversationStore,
} from "./conversations.ts";
import {
  type AcpHost,
  type AcpHostCapabilities,
  AcpHostPool,
  type AcpSessionHandler,
  type AcpSpawnFn,
  type AcpSpawnSpec,
} from "./host.ts";
import { acpPermissionText } from "./permission.ts";

/** Time the "ask" permission card waits before answering the agent with
 * "cancelled" — an unanswered prompt must not leave the agent's tool call
 * open forever. */
export const ACP_PERMISSION_ASK_TIMEOUT_MS = 10 * 60 * 1000;

/** Grace between `session/cancel` and marking the run aborted when the
 * agent's prompt answer does not come back. */
export const ACP_CANCEL_GRACE_MS = 10_000;

/** Longest acp_status wait=true blocks. */
export const ACP_STATUS_WAIT_MAX_SEC = 300;

/** Cap on the notification body a finished run produces. */
const ACP_NOTIFY_BODY_MAX = 8192;

/** Tool activity entries one run keeps for acp_status. */
const ACP_MAX_TOOL_ENTRIES = 20;

/** Finished task snapshots kept for status lookups. */
const ACP_FINISHED_RUNS_MAX = 500;

/** Whether a failure text says the agent wants a sign-in. Narrow on
 * purpose: matching bare "auth" would catch "author"/"authorisation". */
const AUTH_FAILURE_PATTERN =
  /\b401\b|unauthorized|authenticat|not logged in|not signed in|log[- ]?in|sign[- ]?in/i;

export function isAcpAuthFailure(text: string): boolean {
  return AUTH_FAILURE_PATTERN.test(text);
}

export type AcpRunStatus =
  | "idle"
  | "queued"
  | "running"
  | "finished"
  | "failed"
  | "aborted";

/** One turn's snapshot, as acp_task/acp_send/acp_status/acp_cancel report
 * it. */
export interface AcpRunInfo {
  /** The turn's id (acp-N). Absent on the "idle" snapshot a session with
   * no run yet produces. */
  taskId?: string;
  /** The ACP conversation id (what acp_send/acp_status address as
   * `session`). */
  sessionId: string;
  /** The registered agent's name. */
  agent: string;
  status: AcpRunStatus;
  /** The agent's streamed text so far / in full. */
  text: string;
  /** The last tool activities the agent reported (up to 20). */
  lastTools: string[];
  stopReason?: string;
  error?: string;
  /** Set on a queued send: prompts ahead of this one. */
  queuedAhead?: number;
  warning?: string;
  usage?: unknown;
  startedAt?: number;
  finishedAt?: number;
}

export interface AcpRegisterResult {
  agent: AcpAgentView & { commandExists: boolean };
  verified: boolean;
}

export interface AcpStartInput {
  agent: string;
  prompt: string;
  description?: string;
  cwd?: string;
  mode?: string;
  /** Conversation id to continue; absent = a fresh ACP session. */
  session?: string;
}

export interface AcpSendInput {
  session: string;
  message: string;
}

export interface AcpStatusInput {
  task?: string;
  session?: string;
  wait?: boolean;
  timeoutSec?: number;
  /** The caller's run abort: a wait must not outlive the tool call. */
  signal?: AbortSignal;
}

export interface AcpCancelInput {
  task?: string;
  session?: string;
}

interface AcpRun {
  id: string;
  conversationId: string;
  agentId: string;
  agentName: string;
  description?: string;
  mode?: string;
  status: Exclude<AcpRunStatus, "idle">;
  text: string;
  tools: { id: string; title: string; status?: string }[];
  stopReason?: string;
  error?: string;
  warning?: string;
  usage?: unknown;
  startedAt: number;
  finishedAt?: number;
  cancelRequested: boolean;
  /** The grace timer set by cancel(); cleared when the run settles. */
  cancelTimer?: ReturnType<typeof setTimeout>;
  settled: Promise<void>;
  settle: () => void;
}

interface AcpQueueEntry {
  run: AcpRun;
  text: string;
}

/** One conversation's live state: its host, its binding, the run in
 * flight and the queue behind it. */
interface ConvState {
  conversationId: string;
  host: AcpHost;
  /** The external session id bound on the live process and the epoch it
   * was bound on; a respawn (new epoch) forces a re-bind. */
  bound?: { externalId: string; epoch: number };
  /** In-flight ensureBound; concurrent callers share it. */
  binding?: Promise<{ warning?: string }>;
  running?: AcpRun;
  /** A cancelled run's process is being stopped: the queue must not start
   * on a host that is going away. */
  stopping?: boolean;
  queue: AcpQueueEntry[];
  /** session/load replays updates of the whole remote session; they are
   * history, not live output, so the handler drops them while a bind is
   * in progress. */
  suppressUpdates: boolean;
  /** session/load keeps replaying until the next prompt; hold the
   * suppression until the turn actually starts. */
  suppressUntilPrompt?: boolean;
  permissionSeq: number;
  handler: AcpSessionHandler;
}

export interface AcpHubOptions {
  sessionId: string;
  agentId: string;
  defaultCwd: string;
  machine: MachineRunner;
  exec: VmExec;
  settings: SettingsRepo;
  locale: Locale;
  ask?: AskHub;
  spawn?: AcpSpawnFn;
  /** Grace after session/cancel before the process is stopped; test seam. */
  cancelGraceMs?: number;
}

export class AcpHub {
  private readonly agents: AcpAgentStore;
  private readonly conversations: AcpConversationStore;
  private readonly pool: AcpHostPool;
  private readonly cancelGraceMs: number;
  private readonly convs = new Map<string, ConvState>();
  private readonly runs = new Map<string, AcpRun>();
  private taskSeq = 0;
  private ask: AskHub | undefined;
  /** Permission cards currently waiting on the ask hub, so a rebuild or a
   * hub close retracts them instead of leaving a dead card. */
  private readonly permissionIds = new Set<string>();
  private locale: Locale;
  private notify: ((payload: NotificationPayload) => void) | null = null;
  private closed = false;

  constructor(private readonly options: AcpHubOptions) {
    this.agents = new AcpAgentStore(options.settings, options.agentId);
    this.conversations = new AcpConversationStore(
      options.settings,
      options.sessionId,
    );
    this.pool = new AcpHostPool(options.spawn);
    this.cancelGraceMs = options.cancelGraceMs ?? ACP_CANCEL_GRACE_MS;
    this.ask = options.ask;
    this.locale = options.locale;
  }

  tools(): Tool[] {
    return createAcpTools(this);
  }

  setAsk(ask: AskHub | null): void {
    const next = ask ?? undefined;
    if (this.ask !== undefined && this.ask !== next) {
      for (const id of this.permissionIds) this.ask.cancel(id);
      this.permissionIds.clear();
    }
    this.ask = next;
  }

  setLocale(locale: Locale): void {
    this.locale = locale;
  }

  setNotify(notify: ((payload: NotificationPayload) => void) | null): void {
    this.notify = notify;
  }

  // ---- registration -------------------------------------------------------

  /** Whether the record's command resolves inside the machine: an
   * absolute path must exist and be executable, a bare name must be on
   * the login shell's PATH (the ACP process runs through `bash -lc` for
   * the same reason). */
  private async commandExists(command: string): Promise<boolean> {
    try {
      // A stopped machine cannot answer podman exec; wake it before the
      // check, the same way the spawn path does before its first call.
      await this.options.machine.ready?.();
      const probe = command.includes("/")
        ? ["test", "-x", command]
        : ["bash", "-lc", `command -v ${shellQuote(command)}`];
      const result = await this.options.exec(probe, { timeoutMs: 15_000 });
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  /** ACP requires an absolute session cwd; a relative one is resolved
   * against the machine's working folder, like a workspace path. */
  private absoluteCwd(path: string): string {
    return isAbsolute(path) ? path : join(this.options.defaultCwd, path);
  }

  /** The spawn spec of one registration: the ACP command wrapped in a
   * login shell so PATH matches what `command -v` reported. */
  private specOf(
    record: Pick<AcpAgentRecord, "command" | "args" | "env">,
    cwd: string,
  ): AcpSpawnSpec {
    const args = record.args.map((arg) => arg.replaceAll("{cwd}", cwd));
    const line = [record.command, ...args].map(shellQuote).join(" ");
    return {
      command: ["bash", "-lc", `exec ${line}`],
      env: record.env,
      cwd,
      machine: this.options.machine,
    };
  }

  /** Add or update a registration. A failed command check saves nothing;
   * verification runs initialize + session/new on a throwaway process;
   * an agent that answers with a sign-in requirement is saved anyway so
   * the user can fix it and re-check. */
  async register(
    input: AcpAgentInput & { verify?: boolean },
  ): Promise<AcpRegisterResult> {
    this.assertOpen();
    AcpAgentStore.validate(input);
    if (!(await this.commandExists(input.command))) {
      throw new CoreError(
        `acp_register: the command "${input.command}" was not found in ` +
          "this agent's machine. Install it first, or check the name.",
        "invalid",
      );
    }
    const verify = input.verify !== false;
    let capabilities: AcpAgentCapabilities | undefined;
    let auth: AcpAgentAuth = "unknown";
    if (verify) {
      // Verify the command line that upsert will actually save: an update
      // may omit args/env/cwd, and those are taken from the stored record.
      // upsert matches by name, not by id: the probe must verify the same
      // record that will be replaced even when a slug collides with an id.
      const existing = this.agents
        .list()
        .find(
          (entry) =>
            entry.name.toLowerCase() === input.name.trim().toLowerCase(),
        );
      const cwd = this.absoluteCwd(
        input.cwd?.trim() || existing?.cwd || this.options.defaultCwd,
      );
      const spec = this.specOf(
        {
          command: input.command.trim(),
          args: input.args ?? existing?.args ?? [],
          env: input.env ?? existing?.env ?? {},
        },
        cwd,
      );
      // A throwaway pool so the probe uses the same spawn path as a real
      // conversation (machine exec or the test's fake child).
      const probe = new AcpHostPool(this.options.spawn);
      const host = probe.host("register", spec);
      try {
        try {
          await host.ensure();
        } catch (error) {
          throw new CoreError(
            `acp_register: the agent did not complete the ACP ` +
              `handshake: ${errorMessage(error)}. Nothing was saved.`,
            "invalid",
          );
        }
        const caps = host.capabilities;
        try {
          const session = await host.newSession(cwd);
          capabilities = capabilitiesForStore(caps, session);
          auth = "ok";
          await host.deleteSession(session.sessionId);
        } catch (error) {
          const message = errorMessage(error);
          if (isAcpAuthFailure(message)) {
            capabilities = capabilitiesForStore(caps, undefined);
            auth = "required";
          } else {
            throw new CoreError(
              `acp_register: the agent answered session/new with an ` +
                `error: ${message}. Nothing was saved.`,
              "invalid",
            );
          }
        }
      } finally {
        await probe.stopAll();
      }
    }
    const record = this.agents.upsert(input);
    if (capabilities !== undefined) {
      this.agents.saveCapabilities(record.id, capabilities, auth);
    }
    const stored = this.agents.get(record.id) ?? record;
    return {
      agent: { ...acpAgentView(stored), commandExists: true },
      verified: verify,
    };
  }

  /** The registrations with a fresh command-existence check. */
  async list(): Promise<(AcpAgentView & { commandExists: boolean })[]> {
    this.assertOpen();
    return await Promise.all(
      this.agents.list().map(async (record) => ({
        ...acpAgentView(record),
        commandExists: await this.commandExists(record.command),
      })),
    );
  }

  /** Remove one registration: its runs settle as aborted, its processes
   * stop, its conversation bindings go away. */
  remove(nameOrId: string): void {
    this.assertOpen();
    const record = this.requireAgent(nameOrId);
    this.agents.remove(record.id);
    const conversations = this.conversations
      .list()
      .filter((conversation) => conversation.agentId === record.id);
    this.conversations.removeForAgent(record.id);
    for (const conversation of conversations) {
      const state = this.convs.get(conversation.id);
      if (state === undefined) continue;
      this.abortConversation(state, `agent "${record.name}" was removed`);
      this.convs.delete(conversation.id);
      // A delete-capable agent forgets its copy of the session too;
      // then the process goes. Best effort, fire and forget.
      void (async () => {
        try {
          if (state.bound !== undefined) {
            await state.host.deleteSession(state.bound.externalId);
          }
        } catch {
          // Deleting is housekeeping.
        }
        await this.pool.stop("acp:" + conversation.id);
      })();
    }
  }

  // ---- runs --------------------------------------------------------------

  private requireAgent(nameOrId: string): AcpAgentRecord {
    const record = this.agents.find(nameOrId);
    if (record === undefined) {
      const names =
        this.agents
          .list()
          .map((entry) => entry.name)
          .join(", ") || "(none)";
      throw new CoreError(
        `No ACP agent "${nameOrId}" is registered (${names}). ` +
          "Use acp_list to see the registrations, acp_register to add one.",
        "not_found",
      );
    }
    return record;
  }

  private requireConversation(id: string): AcpConversationRecord {
    const conversation = this.conversations.get(id);
    if (conversation === undefined) {
      throw new CoreError(
        `Unknown ACP session "${id}". Use acp_task without a session to ` +
          "start a new one.",
        "not_found",
      );
    }
    return conversation;
  }

  /** The live state of one conversation, created on first use. The spawn
   * spec is (re)applied every time so a re-registered agent retargets the
   * pooled host. */
  private stateFor(
    conversation: AcpConversationRecord,
    record: AcpAgentRecord,
  ): ConvState {
    let state = this.convs.get(conversation.id);
    const spec = this.specOf(record, conversation.cwd);
    if (state === undefined) {
      const host = this.pool.host("acp:" + conversation.id, spec);
      state = {
        conversationId: conversation.id,
        host,
        queue: [],
        suppressUpdates: false,
        permissionSeq: 0,
        handler: this.makeHandler(conversation.id),
      };
      this.convs.set(conversation.id, state);
    } else if (
      state.running === undefined &&
      state.binding === undefined &&
      state.stopping !== true
    ) {
      // A registration edit retargets only an idle conversation: stopping
      // the process here would kill the turn that is still running.
      this.pool.host("acp:" + conversation.id, spec);
    }
    return state;
  }

  private makeHandler(conversationId: string): AcpSessionHandler {
    return {
      update: (update) => this.onUpdate(conversationId, update),
      request: (method, params) =>
        method === "session/request_permission"
          ? this.answerPermission(conversationId, params)
          : Promise.resolve(undefined),
    };
  }

  /** session/update → the running turn's text and tool log. */
  private onUpdate(conversationId: string, update: unknown): void {
    const state = this.convs.get(conversationId);
    const run = state?.running;
    if (
      state === undefined ||
      state.suppressUpdates ||
      run === undefined ||
      !isRecord(update) ||
      typeof update.sessionUpdate !== "string"
    ) {
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = update.content;
      if (
        isRecord(content) &&
        content.type === "text" &&
        typeof content.text === "string"
      ) {
        run.text += content.text;
      }
      return;
    }
    if (
      update.sessionUpdate !== "tool_call" &&
      update.sessionUpdate !== "tool_call_update"
    ) {
      return;
    }
    const id =
      typeof update.toolCallId === "string" ? update.toolCallId : "tool";
    const existing = run.tools.find((entry) => entry.id === id);
    const title =
      typeof update.title === "string" && update.title.trim() !== ""
        ? update.title.trim()
        : (existing?.title ?? id);
    const status =
      typeof update.status === "string" ? update.status : existing?.status;
    const entry = {
      id,
      title,
      ...(status !== undefined ? { status } : {}),
    };
    const index = run.tools.findIndex((candidate) => candidate.id === id);
    if (index >= 0) {
      run.tools[index] = entry;
    } else {
      run.tools.push(entry);
      if (run.tools.length > ACP_MAX_TOOL_ENTRIES) {
        run.tools.splice(0, run.tools.length - ACP_MAX_TOOL_ENTRIES);
      }
    }
  }

  /**
   * Bind the conversation to the process: reuse the live binding when it
   * is still valid, else re-attach the stored remote session (resume →
   * load → new) or start a fresh one. The handler is registered before
   * load/resume so replayed updates route correctly — and suppressed,
   * because replayed chunks are history, not live output.
   */
  private ensureBound(
    state: ConvState,
    conversation: AcpConversationRecord,
    record: AcpAgentRecord,
    mode: string | undefined,
  ): Promise<{ warning?: string }> {
    if (
      state.bound !== undefined &&
      state.bound.epoch === state.host.epoch &&
      !state.host.needsRebind &&
      conversation.externalId === state.bound.externalId
    ) {
      const desired = mode ?? conversation.mode ?? record.mode;
      if (desired !== undefined && desired !== conversation.mode) {
        return this.applyMode(
          state,
          conversation,
          state.bound.externalId,
          desired,
        );
      }
      return Promise.resolve({});
    }
    if (state.binding !== undefined) return state.binding;
    state.binding = this.bind(state, conversation, record, mode).finally(() => {
      state.binding = undefined;
    });
    return state.binding;
  }

  /** Apply a mode on an already-bound session. A change made through
   * acp_task must not be dropped just because the process stayed warm. */
  private async applyMode(
    state: ConvState,
    conversation: AcpConversationRecord,
    externalId: string,
    mode: string,
  ): Promise<{ warning?: string }> {
    try {
      await state.host.setMode(externalId, mode);
      this.conversations.saveMode(conversation.id, mode);
      conversation.mode = mode;
      return {};
    } catch (error) {
      return {
        warning: `the mode "${mode}" was rejected: ${errorMessage(error)}`,
      };
    }
  }

  private async bind(
    state: ConvState,
    conversation: AcpConversationRecord,
    record: AcpAgentRecord,
    mode: string | undefined,
  ): Promise<{ warning?: string }> {
    await state.host.ensure();
    const caps: AcpHostCapabilities = state.host.capabilities ?? {
      loadSession: false,
      resume: false,
      delete: false,
      authMethods: [],
    };
    let warning: string | undefined;
    state.suppressUpdates = true;
    state.suppressUntilPrompt = false;
    try {
      let externalId = conversation.externalId;
      if (externalId !== undefined && caps.resume) {
        state.host.register(externalId, state.handler);
        try {
          await state.host.resumeSession(externalId, conversation.cwd);
        } catch (resumeError) {
          if (caps.loadSession) {
            try {
              await state.host.loadSession(externalId, conversation.cwd);
              state.suppressUntilPrompt = true;
            } catch {
              warning = `the stored session could not be re-attached: ${errorMessage(resumeError)}; a new session was started`;
              externalId = await this.freshSession(state, conversation);
            }
          } else {
            warning = `the stored session could not be resumed: ${errorMessage(resumeError)}; a new session was started`;
            externalId = await this.freshSession(state, conversation);
          }
        }
      } else if (externalId !== undefined && caps.loadSession) {
        state.host.register(externalId, state.handler);
        try {
          await state.host.loadSession(externalId, conversation.cwd);
          state.suppressUntilPrompt = true;
        } catch (error) {
          warning = `the stored session could not be loaded: ${errorMessage(error)}; a new session was started`;
          externalId = await this.freshSession(state, conversation);
        }
      } else {
        if (externalId !== undefined) {
          warning =
            "the agent cannot re-attach a stored session; a new session was started";
        }
        externalId = await this.freshSession(state, conversation);
      }
      state.host.register(externalId, state.handler);
      const applyMode = mode ?? conversation.mode ?? record.mode;
      if (applyMode !== undefined) {
        const applied = await this.applyMode(
          state,
          conversation,
          externalId,
          applyMode,
        );
        if (applied.warning !== undefined) {
          warning =
            (warning !== undefined ? `${warning}; ` : "") + applied.warning;
        }
      }
      // An agent that can neither load nor resume keeps the conversation
      // only in the live process: the idle stop must not kill it. Reset the
      // pin when an updated handshake proves the session can be re-attached.
      state.host.setKeepAlive(!caps.loadSession && !caps.resume);
      const previous = state.bound?.externalId;
      state.bound = { externalId, epoch: state.host.epoch };
      if (previous !== undefined && previous !== externalId) {
        state.host.unregister(previous);
      }
      if (conversation.externalId !== externalId) {
        this.conversations.saveExternalId(conversation.id, externalId);
        conversation.externalId = externalId;
      }
      this.agents.touch(record.id);
      return warning !== undefined ? { warning } : {};
    } finally {
      state.suppressUpdates = state.suppressUntilPrompt === true;
    }
  }

  /** session/new + the mode/config catalog it reports persisted onto the
   * agent record (capabilities of the last handshake). */
  private async freshSession(
    state: ConvState,
    conversation: AcpConversationRecord,
  ): Promise<string> {
    const session = await state.host.newSession(conversation.cwd);
    return session.sessionId;
  }

  // ---- the public run surface ---------------------------------------------

  /** acp_task: resolve the agent, resolve-or-create the conversation,
   * bind it, and start the turn in the background. */
  async start(input: AcpStartInput): Promise<AcpRunInfo> {
    this.assertOpen();
    const record = this.requireAgent(input.agent);
    if (!(await this.commandExists(record.command))) {
      throw new CoreError(
        `The command "${record.command}" of ACP agent "${record.name}" ` +
          "was not found in the machine.",
        "unavailable",
      );
    }
    let conversation: AcpConversationRecord;
    if (input.session !== undefined) {
      conversation = this.requireConversation(input.session);
      if (conversation.agentId !== record.id) {
        throw new CoreError(
          `ACP session "${input.session}" belongs to agent ` +
            `"${conversation.agentId}", not "${record.name}".`,
          "invalid",
        );
      }
    } else {
      const cwd = this.absoluteCwd(
        input.cwd?.trim() || record.cwd || this.options.defaultCwd,
      );
      conversation = this.conversations.create(record.id, cwd);
    }
    this.conversations.touch(conversation.id);
    this.agents.touch(record.id);
    const state = this.stateFor(conversation, record);
    if (state.running !== undefined || state.binding !== undefined) {
      return this.enqueue(
        state,
        record,
        input.prompt,
        input.description,
        input.mode,
      );
    }
    // A bind failure surfaces as this call's error — no task is started.
    // A queued send still gets its own attempt (and its own failure).
    let bound: { warning?: string };
    try {
      bound = await this.ensureBound(state, conversation, record, input.mode);
    } catch (error) {
      this.pump(state);
      throw error;
    }
    // Another parallel tool call may have passed the gate while this one
    // was awaiting the bind: the remote session allows one prompt at a
    // time, so this call queues instead of starting a second.
    if (
      state.running !== undefined ||
      state.binding !== undefined ||
      state.stopping === true
    ) {
      return this.enqueue(
        state,
        record,
        input.prompt,
        input.description,
        input.mode,
      );
    }
    const run = this.newRun(
      conversation,
      record,
      input.description,
      input.mode,
    );
    if (bound.warning !== undefined) run.warning = bound.warning;
    state.running = run;
    void this.drive(state, run, record, input.prompt);
    return this.infoOf(run);
  }

  /** acp_send: a follow-up on an existing conversation; queues when a
   * turn is live. */
  async send(input: AcpSendInput): Promise<AcpRunInfo> {
    this.assertOpen();
    const conversation = this.requireConversation(input.session);
    const record = this.requireAgent(conversation.agentId);
    this.conversations.touch(conversation.id);
    const state = this.stateFor(conversation, record);
    if (state.running !== undefined || state.binding !== undefined) {
      return this.enqueue(state, record, input.message, undefined, undefined);
    }
    let bound: { warning?: string };
    try {
      bound = await this.ensureBound(state, conversation, record, undefined);
    } catch (error) {
      this.pump(state);
      throw error;
    }
    if (
      state.running !== undefined ||
      state.binding !== undefined ||
      state.stopping === true
    ) {
      return this.enqueue(state, record, input.message, undefined, undefined);
    }
    const run = this.newRun(conversation, record, undefined, undefined);
    if (bound.warning !== undefined) run.warning = bound.warning;
    state.running = run;
    void this.drive(state, run, record, input.message);
    return this.infoOf(run);
  }

  private enqueue(
    state: ConvState,
    record: AcpAgentRecord,
    text: string,
    description: string | undefined,
    mode: string | undefined,
  ): AcpRunInfo {
    const conversation = this.conversations.get(state.conversationId);
    if (conversation === undefined) {
      throw new CoreError(
        `Unknown ACP session "${state.conversationId}".`,
        "not_found",
      );
    }
    const run = this.newRun(conversation, record, description, mode);
    run.status = "queued";
    state.queue.push({ run, text });
    return { ...this.infoOf(run), queuedAhead: state.queue.length - 1 };
  }

  /** acp_status. */
  async status(input: AcpStatusInput): Promise<AcpRunInfo> {
    this.assertOpen();
    if ((input.task !== undefined) === (input.session !== undefined)) {
      throw new CoreError(
        "acp_status needs exactly one of task or session.",
        "invalid",
      );
    }
    let run: AcpRun | undefined;
    let sessionId: string;
    if (input.task !== undefined) {
      run = this.runs.get(input.task);
      if (run === undefined) {
        throw new CoreError(`Unknown ACP task "${input.task}".`, "not_found");
      }
      sessionId = run.conversationId;
    } else {
      const conversation = this.requireConversation(input.session!);
      sessionId = conversation.id;
      const state = this.convs.get(sessionId);
      run =
        state?.running ?? state?.queue[0]?.run ?? this.latestRunOf(sessionId);
      if (run === undefined) {
        const record = this.agents.get(conversation.agentId);
        return {
          sessionId,
          agent: record?.name ?? conversation.agentId,
          status: "idle",
          text: "",
          lastTools: [],
        };
      }
    }
    if (
      input.wait === true &&
      (run.status === "running" || run.status === "queued")
    ) {
      const waitMs =
        Math.min(
          input.timeoutSec ?? ACP_STATUS_WAIT_MAX_SEC,
          ACP_STATUS_WAIT_MAX_SEC,
        ) * 1000;
      await this.waitForSettled(run, waitMs, input.signal);
    }
    return this.infoOf(run);
  }

  private waitForSettled(
    run: AcpRun,
    waitMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        new CoreError(`Cancelled while waiting for ${run.id}`, "unavailable"),
      );
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const finish = () => {
        if (cleanup()) resolve();
      };
      const onAbort = () => {
        if (cleanup()) {
          reject(
            new CoreError(
              `Cancelled while waiting for ${run.id}`,
              "unavailable",
            ),
          );
        }
      };
      const timer = setTimeout(finish, waitMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      void run.settled.then(finish);
    });
  }

  /** acp_cancel: drop the queue, cancel the live turn. */
  cancel(input: AcpCancelInput): AcpRunInfo {
    this.assertOpen();
    if ((input.task !== undefined) === (input.session !== undefined)) {
      throw new CoreError(
        "acp_cancel needs exactly one of task or session.",
        "invalid",
      );
    }
    let state: ConvState | undefined;
    let run: AcpRun | undefined;
    let sessionId: string | undefined;
    if (input.task !== undefined) {
      run = this.runs.get(input.task);
      if (run === undefined) {
        throw new CoreError(`Unknown ACP task "${input.task}".`, "not_found");
      }
      sessionId = run.conversationId;
      state = this.convs.get(sessionId);
    } else {
      const conversation = this.requireConversation(input.session!);
      sessionId = conversation.id;
      state = this.convs.get(sessionId);
      run = state?.running ?? state?.queue[0]?.run;
    }
    if (state !== undefined) {
      for (const entry of state.queue.splice(0)) {
        this.finishRun(entry.run, "aborted", undefined);
      }
    }
    if (run === undefined || state === undefined) {
      return {
        sessionId: sessionId ?? "",
        agent: "",
        status: "idle",
        text: "",
        lastTools: [],
      };
    }
    if (run.status === "running") {
      run.cancelRequested = true;
      const externalId = state.bound?.externalId;
      if (externalId !== undefined) state.host.cancel(externalId);
      // A wedged prompt may never answer the cancel. The process is no
      // longer usable: stop it, which rejects the pending prompt, then pump
      // the queue. Killing forfeits a non-resumable remote session, but a
      // wedged agent has already lost it.
      run.cancelTimer = setTimeout(() => {
        run.cancelTimer = undefined;
        this.finishRun(run, "aborted", "cancelled");
        if (state.running === run) {
          state.stopping = true;
          void state.host.stop().finally(() => {
            state.stopping = false;
            if (state.running === run) state.running = undefined;
            this.pump(state);
          });
        }
      }, this.cancelGraceMs);
      (run.cancelTimer as { unref?: () => void }).unref?.();
    }
    return this.infoOf(run);
  }

  // ---- driving -------------------------------------------------------------

  private newRun(
    conversation: AcpConversationRecord,
    record: AcpAgentRecord,
    description: string | undefined,
    mode: string | undefined,
  ): AcpRun {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const run: AcpRun = {
      id: `acp-${++this.taskSeq}`,
      conversationId: conversation.id,
      agentId: record.id,
      agentName: record.name,
      ...(description !== undefined ? { description } : {}),
      ...(mode !== undefined ? { mode } : {}),
      status: "running",
      text: "",
      tools: [],
      startedAt: Date.now(),
      cancelRequested: false,
      settled,
      settle,
    };
    this.runs.set(run.id, run);
    this.pruneRuns();
    return run;
  }

  /** One prompt turn: bind (a no-op when still bound), prompt, settle. */
  private async drive(
    state: ConvState,
    run: AcpRun,
    record: AcpAgentRecord,
    text: string,
  ): Promise<void> {
    try {
      const conversation = this.conversations.get(run.conversationId);
      if (conversation === undefined) {
        this.finishRun(run, "failed", "the conversation was removed");
        return;
      }
      const bound = await this.ensureBound(
        state,
        conversation,
        record,
        run.mode,
      );
      if (bound.warning !== undefined) run.warning = bound.warning;
      if (run.cancelRequested) {
        this.finishRun(run, "aborted", undefined);
        return;
      }
      state.suppressUpdates = false;
      state.suppressUntilPrompt = false;
      const externalId = state.bound!.externalId;
      // Re-read the record: a re-register during the bind may have changed
      // the timeout/policy.
      const current = this.agents.get(record.id) ?? record;
      const result = await state.host.prompt(externalId, text, {
        timeoutMs: current.timeoutSec * 1000,
      });
      run.stopReason = result.stopReason;
      run.usage = result.usage;
      if (run.cancelRequested || result.stopReason === "cancelled") {
        this.finishRun(run, "aborted", undefined);
      } else if (result.stopReason === "end_turn") {
        this.finishRun(run, "finished", undefined);
      } else if (result.stopReason === "refusal") {
        this.finishRun(run, "failed", "the agent refused the request");
      } else {
        this.finishRun(
          run,
          "failed",
          `the agent stopped with stopReason "${result.stopReason}"`,
        );
      }
    } catch (error) {
      const detail = errorMessage(error);
      const stderr = state.host.stderr.trim();
      this.finishRun(
        run,
        run.cancelRequested ? "aborted" : "failed",
        stderr !== "" ? `${detail}\n${stderr}` : detail,
      );
    } finally {
      if (state.running === run && state.stopping !== true) {
        state.running = undefined;
        this.pump(state);
      }
    }
  }

  /** Start the next queued prompt, if any. */
  private pump(state: ConvState): void {
    if (this.closed || state.stopping === true || state.running !== undefined) {
      return;
    }
    const next = state.queue.shift();
    if (next === undefined) return;
    const record = this.agents.get(next.run.agentId);
    if (record === undefined) {
      this.finishRun(next.run, "aborted", "the agent was removed");
      this.pump(state);
      return;
    }
    next.run.status = "running";
    next.run.startedAt = Date.now();
    state.running = next.run;
    void this.drive(state, next.run, record, next.text);
  }

  private finishRun(run: AcpRun, status: AcpRun["status"], error?: string) {
    if (
      run.status === "finished" ||
      run.status === "failed" ||
      run.status === "aborted"
    ) {
      return;
    }
    run.status = status;
    if (run.cancelTimer !== undefined) {
      clearTimeout(run.cancelTimer);
      run.cancelTimer = undefined;
    }
    if (error !== undefined) run.error = error;
    if (status === "failed" && error !== undefined) {
      this.agents.saveError(run.agentId, error);
    }
    run.finishedAt = Date.now();
    run.settle();
    this.notifyRun(run);
  }

  private abortConversation(state: ConvState, reason: string): void {
    for (const entry of state.queue.splice(0)) {
      this.finishRun(entry.run, "aborted", reason);
    }
    if (state.running !== undefined) {
      this.finishRun(state.running, "aborted", reason);
      state.running = undefined;
    }
  }

  /** Keep the task map bounded; finished snapshots older than the cap go. */
  private pruneRuns(): void {
    if (this.runs.size <= ACP_FINISHED_RUNS_MAX) return;
    const finished = [...this.runs.values()]
      .filter(
        (run) =>
          run.status === "finished" ||
          run.status === "failed" ||
          run.status === "aborted",
      )
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const run of finished.slice(
      0,
      this.runs.size - ACP_FINISHED_RUNS_MAX,
    )) {
      this.runs.delete(run.id);
    }
  }

  private latestRunOf(conversationId: string): AcpRun | undefined {
    let latest: AcpRun | undefined;
    for (const run of this.runs.values()) {
      if (run.conversationId !== conversationId) continue;
      if (latest === undefined || run.startedAt > latest.startedAt) {
        latest = run;
      }
    }
    return latest;
  }

  private infoOf(run: AcpRun): AcpRunInfo {
    return {
      taskId: run.id,
      sessionId: run.conversationId,
      agent: run.agentName,
      status: run.status,
      text: run.text,
      lastTools: run.tools.map((entry) =>
        entry.status === undefined
          ? entry.title
          : `${entry.title} (${entry.status})`,
      ),
      ...(run.stopReason !== undefined ? { stopReason: run.stopReason } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
      ...(run.warning !== undefined ? { warning: run.warning } : {}),
      ...(run.usage !== undefined ? { usage: run.usage } : {}),
      startedAt: run.startedAt,
      ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    };
  }

  // ---- permission ---------------------------------------------------------

  /** The agent's `session/request_permission` handler: the policy picks
   * the matching option kind; "ask" puts the question card up and races a
   * 10-minute timeout. */
  private async answerPermission(
    conversationId: string,
    params: unknown,
  ): Promise<unknown> {
    const state = this.convs.get(conversationId);
    const conversation = this.conversations.get(conversationId);
    const record =
      conversation === undefined
        ? undefined
        : this.agents.get(conversation.agentId);
    const options = (
      isRecord(params) && Array.isArray(params.options) ? params.options : []
    ).filter(isRecord);
    const optionId = (option: unknown): string | undefined =>
      isRecord(option) && typeof option.optionId === "string"
        ? option.optionId
        : undefined;
    const selected = (option: unknown) => {
      const id = optionId(option);
      return id === undefined
        ? { outcome: { outcome: "cancelled" } }
        : { outcome: { outcome: "selected", optionId: id } };
    };
    const cancelled = { outcome: { outcome: "cancelled" } };
    if (record === undefined) return cancelled;
    const byKind = (kind: string) =>
      options.find((option) => option.kind === kind);
    if (record.permission === "allow") {
      return selected(
        byKind("allow_once") ?? byKind("allow_always") ?? options[0],
      );
    }
    if (record.permission === "deny") {
      const reject = byKind("reject_once") ?? byKind("reject_always");
      // A last-option fallback would grant when the agent lists only allow
      // options: the policy is a deny, so an unrepresentable denial is a
      // cancelled request, never an allow.
      return reject === undefined ? cancelled : selected(reject);
    }
    // "ask": the user picks by option name; silence or a non-option answer
    // is a deny.
    const ask = this.ask;
    if (ask === undefined) return cancelled;
    const toolCall = isRecord(params) ? params.toolCall : undefined;
    const seq = (state?.permissionSeq ?? 0) + 1;
    if (state !== undefined) state.permissionSeq = seq;
    const taskId = state?.running?.id ?? "idle";
    const toolCallId = `acp:${taskId}:${seq}`;
    this.permissionIds.add(toolCallId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answers = await Promise.race([
        ask.ask(toolCallId, [
          {
            id: "permission",
            header: record.name,
            question: acpPermissionText(toolCall, this.locale),
            options: options
              .filter((option) => typeof option.name === "string")
              .map((option) => ({ label: option.name as string })),
          },
        ]),
        new Promise<null>((resolve) => {
          timer = setTimeout(
            () => resolve(null),
            ACP_PERMISSION_ASK_TIMEOUT_MS,
          );
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
      if (answers === null) {
        ask.cancel(toolCallId);
        return cancelled;
      }
      const value = answers?.[0]?.values[0];
      const picked = options.find((option) => option.name === value);
      return picked === undefined ? cancelled : selected(picked);
    } catch {
      return cancelled;
    } finally {
      this.permissionIds.delete(toolCallId);
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // ---- notifications ------------------------------------------------------

  /** The completion notification: "[Task ...]" like a sub-agent's, with
   * the session id for the follow-up. */
  private notifyRun(run: AcpRun): void {
    const notify = this.notify;
    if (notify === null || notify === undefined) return;
    const duration = Math.max(
      0,
      Math.round(((run.finishedAt ?? Date.now()) - run.startedAt) / 1000),
    );
    let title: string;
    let status: NotificationPayload["status"];
    if (run.status === "finished") {
      title = `[Task ${run.id} finished (${run.agentName}) after ${duration}s]`;
      status = "success";
    } else if (run.status === "aborted") {
      title = `[Task ${run.id} was aborted (${run.agentName})]`;
      status = "neutral";
    } else {
      title = `[Task ${run.id} failed (${run.agentName}) after ${duration}s]`;
      status = "error";
    }
    const bodyText =
      run.status === "finished"
        ? run.text
        : (run.error ?? "").length > 0
          ? `${run.error}${run.text.trim() !== "" ? `\n\n${run.text}` : ""}`
          : run.text;
    const tail = `Session: ${run.conversationId}. Continue with acp_send.`;
    const joined =
      bodyText.trim() !== "" ? `${bodyText.trim()}\n\n${tail}` : tail;
    const body =
      joined.length <= ACP_NOTIFY_BODY_MAX
        ? joined
        : `${joined.slice(0, ACP_NOTIFY_BODY_MAX)}…`;
    notify({ kind: "task", title, body, status });
  }

  // ---- lifecycle -----------------------------------------------------------

  private assertOpen(): void {
    if (this.closed) {
      throw new CoreError("the ACP hub is closed", "unavailable");
    }
  }

  /** Settle everything as aborted and stop every process. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.notify = null;
    if (this.ask !== undefined) {
      for (const id of this.permissionIds) this.ask.cancel(id);
    }
    this.permissionIds.clear();
    this.ask = undefined;
    for (const state of this.convs.values()) {
      this.abortConversation(state, "the session was closed");
    }
    this.convs.clear();
    await this.pool.stopAll();
  }
}

/** The capabilities record a registration stores: the handshake flags
 * plus the mode/config catalog session/new reported (absent on the
 * sign-in path, which never got that far). */
function capabilitiesForStore(
  caps: AcpHostCapabilities | undefined,
  session: { modes?: unknown; configOptions?: unknown } | undefined,
): AcpAgentCapabilities {
  return {
    loadSession: caps?.loadSession ?? false,
    resume: caps?.resume ?? false,
    ...(caps?.authMethods !== undefined
      ? { authMethods: caps.authMethods }
      : {}),
    ...(caps?.agentInfo !== undefined ? { agentInfo: caps.agentInfo } : {}),
    ...(session?.modes !== undefined ? { modes: session.modes } : {}),
    ...(session?.configOptions !== undefined
      ? { configOptions: session.configOptions }
      : {}),
  };
}

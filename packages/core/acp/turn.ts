/**
 * Running a Lumisca session's turns on an ACP harness.
 *
 * The agent loop treats the ACP session as one stream per turn: the new
 * user content becomes a `session/prompt`, the `session/update`
 * notifications it answers with become the same StreamEvents a provider
 * call would yield — text chunks as `text_delta`, tool activity as
 * `toolcall_start`/`toolcall_result` (their results keep the tool calls
 * out of the assistant message itself, so the exchange loop sees a
 * finished turn instead of trying to run them a second time).
 *
 * Steering, abort, transcript persistence and the retry policy therefore
 * work unchanged: a prompt steered in while a turn streams waits in the
 * agent's queue and is sent as the next `session/prompt`; an abort sends
 * `session/cancel` and the partial text stays.
 *
 * Permissions arrive as agent→client `session/request_permission`
 * requests and are shown through the session's ask hub — the same
 * question card the ask tool produces. Nobody answers within the timeout
 * (or the run aborts) and the request is refused, never allowed.
 */

import type { Model } from "../ai/catalog.ts";
import {
  createAssistantMessageEventStream,
  type PushableAssistantMessageEventStream,
} from "../ai/event-stream.ts";
import { pendingAssistant } from "../ai/message-factory.ts";
import type {
  AssistantMessageEventStream,
  StreamOptions,
  StreamRequest,
} from "../ai/transport.ts";
import type {
  AssistantMessage,
  LlmMessage,
  StopReason,
} from "../domain/message.ts";
import type { Api } from "../domain/model.ts";
import { CoreError, errorMessage } from "../errors.ts";
import { isRecord } from "../fs.ts";
import { createLogger } from "../log.ts";
import type { MachineRunner } from "../mcp/machine.ts";
import { acpHarnessIdOf } from "../shared/acp.ts";
import { sleep } from "../shared/misc.ts";
import type { AskQuestion } from "../shared/mod.ts";
import type { AskHub } from "../tools/ask.ts";
import { isAuthFailure } from "./auth.ts";
import type { AcpHost, AcpHostPool } from "./host.ts";
import { thinkingOptionOf } from "./provider.ts";
import type { AcpHarnessRecord } from "./store.ts";

const log = createLogger("acp");

/** Headless default for a permission request nobody answers: refuse. */
export const PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;

/** How much of the transcript a recovered session is told (see bind): the
 * last exchanges, each truncated. */
const RECAP_MESSAGES = 10;
const RECAP_CHARS = 600;

/** What the runner needs from the session it serves. Function-based like
 * the other session seams: a harness's record and the machine can change
 * while the session lives, so nothing is captured. */
export interface AcpTurnDeps {
  /** The stored harness record (command/env/placement/catalog); the turn
   * fails cleanly when it is gone (harness deleted). */
  harness(harnessId: string): AcpHarnessRecord | undefined;
  /** The scope's resident processes. */
  hosts: AcpHostPool;
  /** The machine this session runs inside (persona id + its runner), or
   * undefined when the session works on the host. `runner` is undefined
   * when the machine cannot run processes right now — an "agent"-placed
   * harness then fails the turn rather than silently landing on the host
   * (it would see the host filesystem, out of the sandbox). */
  machine(): { id: string; runner: MachineRunner | undefined } | undefined;
  /** The session's ask hub: permission requests surface as questions. */
  ask: AskHub;
  /** The working directory `session/new`/`session/load` are told:
   * `machine` — a path inside the agent's container; `server` — a host
   * path. */
  cwd(scope: "agent" | "server"): string;
  /** The preamble a brand-new remote session's first prompt leads with
   * (persona + language instruction); undefined when there is none. */
  preamble(): string | undefined;
  /** The remote session ids persisted for this session's providers. */
  storedSessions(): Record<string, string>;
  /** Persist the remote session id this run opened. */
  saveSession(providerId: string, acpSessionId: string): void;
  /** The localized failure for a gone harness. */
  harnessMissing(): string;
  /** The localized failure for an "agent"-placed harness whose machine
   * cannot run it. */
  machineMissing(): string;
  /** One line naming what a permission request wants to do (see
   * acp/permission.ts — devin sends toolCalls without titles). */
  permissionText(toolCall: unknown): string;
  /** The localized failure for a run the agent refused because it is not
   * signed in: names the harness and the sign-in command. */
  signInRequired(record: AcpHarnessRecord): string;
  /** How long a permission request waits for an answer before refusing
   * (injectable for tests). */
  permissionTimeoutMs?: number;
}

interface BoundSession {
  providerId: string;
  host: AcpHost;
  acpSessionId: string;
  /** A fresh remote session that never saw this conversation: the next
   * prompt carries the recap of the transcript. */
  needsRecap: boolean;
  /** How far into the transcript the remote has been prompted: prompts
   * already sent (cancelled ones included — the remote saw them) are
   * never re-sent, and a load that proved the remote kept its history
   * starts at the current tail (`"loaded"`). */
  sentCount: number | "loaded";
  /** `session/load` replays the remote history as updates: updates are
   * swallowed while true (the transcript already has them). */
  loading: boolean;
  /** The stream the current turn pushes events into; updates arrive
   * outside the turn's await chain, so the handler writes through this. */
  out: PushableAssistantMessageEventStream | undefined;
  /** The tool calls the agent reported (id → name), for the end events. */
  tools: Map<string, { name: string }>;
  /** The text the current turn has streamed so far — the done message
   * carries it (a stream's final message holds the full content). */
  text: string;
  /** The last usage_update's counters, for the done message. */
  usage?: { used: number; size?: number };
}

/** The turn runner of one session agent: binds the remote session once,
 * then answers each `session/prompt` the exchange loop asks for. */
export class AcpTurnRunner {
  private bound: BoundSession | undefined;
  /** A brand-new remote session's first prompt leads with this (see
   * AcpTurnDeps.preamble). */
  private preamblePending: string | undefined;
  private closed = false;

  constructor(
    private readonly sessionId: string,
    private readonly deps: AcpTurnDeps,
  ) {}

  /** The StreamFn the agent loop calls per turn. Only reaches here for
   * `acp:` models — the session's dispatch keeps every other provider on
   * the normal transport. */
  stream(
    model: Model<Api>,
    context: StreamRequest,
    options?: StreamOptions,
  ): AssistantMessageEventStream {
    const out = createAssistantMessageEventStream();
    void this.drive(out, model, context, options).catch((error) => {
      out.push({ type: "error", errorMessage: errorMessage(error) });
      out.end();
    });
    return out;
  }

  /** The session's agent is gone: unregister the remote session's routing
   * (a later reopen binds fresh). */
  dispose(): void {
    this.closed = true;
    const bound = this.bound;
    this.bound = undefined;
    if (bound !== undefined) {
      bound.host.unregister(bound.acpSessionId);
      bound.out = undefined;
    }
  }

  private async drive(
    out: PushableAssistantMessageEventStream,
    model: Model<Api>,
    context: StreamRequest,
    options?: StreamOptions,
  ): Promise<void> {
    const harnessId = acpHarnessIdOf(model.provider);
    const record =
      harnessId === undefined ? undefined : this.deps.harness(harnessId);
    if (harnessId === undefined || record === undefined) {
      out.push({ type: "error", errorMessage: this.deps.harnessMissing() });
      out.end();
      return;
    }
    let bound: BoundSession | undefined;
    const onAbort = () => {
      if (bound !== undefined) bound.host.cancel(bound.acpSessionId);
    };
    options?.signal?.addEventListener("abort", onAbort);
    try {
      bound = await this.bind(model.provider, record);
      await this.applyConfig(bound, record, model, context);

      const prompt = this.promptText(bound, context);
      bound.text = "";
      bound.out = out;
      const result = await this.promptOnce(bound, prompt.text);
      // The remote saw these messages (a cancelled prompt included), so
      // they leave the unseen set; a failed prompt stays unseen and the
      // next turn sends it again.
      bound.sentCount = prompt.seen;
      const assistant: AssistantMessage = {
        ...pendingAssistant(model),
        content: bound.text === "" ? [] : [{ type: "text", text: bound.text }],
        stopReason: stopReasonOf(result.stopReason),
        ...(result.stopReason === "refusal"
          ? { errorMessage: "The agent refused the request" }
          : {}),
        ...(bound.usage !== undefined
          ? {
              usage: {
                input: bound.usage.used,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
            }
          : {}),
      };
      out.push({ type: "done", message: assistant });
    } catch (error) {
      // A refusal whose text says the agent is not signed in names the
      // harness and its sign-in line instead of the protocol detail.
      const raw = errorMessage(error);
      out.push({
        type: "error",
        errorMessage: isAuthFailure(raw)
          ? this.deps.signInRequired(record)
          : raw,
      });
    } finally {
      options?.signal?.removeEventListener("abort", onAbort);
      // A turn abandoned on abort can still be unwinding while the next
      // one already claimed the stream — clear only our own.
      if (bound !== undefined && bound.out === out) bound.out = undefined;
      out.end();
    }
  }

  /** `session/prompt` with one restart after losing the process or the
   * remote session: the process is respawned and the session re-bound
   * (`session/load`, or fresh + recap) before the text is sent again.
   * Every other failure surfaces as the turn's error. */
  private async promptOnce(
    bound: BoundSession,
    text: string,
  ): Promise<{ stopReason: string }> {
    try {
      return await bound.host.prompt(bound.acpSessionId, text);
    } catch (error) {
      const lostProcess = bound.host.needsRebind;
      const lostSession = isUnknownSessionError(error);
      if ((!lostProcess && !lostSession) || this.closed) throw error;
      log.debug(
        `session ${this.sessionId}: prompt lost ` +
          `(${lostProcess ? "process" : "remote session"}), rebinding`,
      );
      const record = this.deps.harness(acpHarnessIdOf(bound.providerId)!);
      if (record === undefined) throw error;
      await this.rebind(bound, record);
      return await bound.host.prompt(bound.acpSessionId, text);
    }
  }

  /** Ensure the remote session exists and is routed: load the stored one,
   * or open a new one (the persona preamble, and — when the stored id was
   * refused — a recap of the transcript, go into its first prompt). */
  private async bind(
    providerId: string,
    record: AcpHarnessRecord,
  ): Promise<BoundSession> {
    const bound = this.bound;
    if (bound !== undefined && !bound.host.needsRebind) return bound;
    if (bound !== undefined) bound.host.unregister(bound.acpSessionId);

    const scope = this.scopeOf(record);
    const host = this.deps.hosts.host(scope, this.specOf(record, scope));
    await host.ensure();

    const next: BoundSession = {
      providerId,
      host,
      acpSessionId: "",
      needsRecap: false,
      sentCount: 0,
      loading: false,
      out: undefined,
      tools: bound?.tools ?? new Map(),
      text: "",
      ...(bound?.usage !== undefined ? { usage: bound.usage } : {}),
    };
    const handler = {
      update: (update: unknown) => this.pushUpdate(next, update),
      request: (method: string, params: unknown) =>
        this.answerRequest(method, params),
    };
    const stored = this.deps.storedSessions()[providerId];
    let fresh = false;
    if (stored !== undefined) {
      // Load replays the history as updates while its request is open, so
      // the handler must already answer for the id being loaded.
      next.loading = true;
      host.register(stored, handler);
      try {
        await host.loadSession(
          stored,
          this.deps.cwd(scope === "server" ? "server" : "agent"),
        );
        next.acpSessionId = stored;
        // The remote kept its history: only the current prompt cycle
        // (everything since its last answer) is still unseen.
        next.sentCount = "loaded";
      } catch {
        // The remote session is gone (remote GC): a fresh one takes over,
        // told what it missed.
        host.unregister(stored);
        next.acpSessionId = await host.newSession(
          this.deps.cwd(scope === "server" ? "server" : "agent"),
        );
        host.register(next.acpSessionId, handler);
        next.needsRecap = true;
        next.sentCount = "loaded";
        fresh = true;
        this.deps.saveSession(providerId, next.acpSessionId);
      } finally {
        next.loading = false;
      }
    } else {
      next.acpSessionId = await host.newSession(
        this.deps.cwd(scope === "server" ? "server" : "agent"),
      );
      host.register(next.acpSessionId, handler);
      this.deps.saveSession(providerId, next.acpSessionId);
      fresh = true;
    }
    if (fresh) {
      // A remote session the harness just opened knows nothing of the
      // persona; the first prompt introduces it.
      this.preamblePending = this.deps.preamble();
    }
    this.bound = next;
    return next;
  }

  /** Re-bind after losing the process or the remote session: load the id
   * again (the remote store is the agent's, not the process's — a respawn
   * may still know it), or open a new one with the recap pending. */
  private async rebind(
    bound: BoundSession,
    record: AcpHarnessRecord,
  ): Promise<void> {
    bound.host.unregister(bound.acpSessionId);
    const scope = this.scopeOf(record);
    const host = this.deps.hosts.host(scope, this.specOf(record, scope));
    bound.host = host;
    await host.ensure();
    const handler = {
      update: (update: unknown) => this.pushUpdate(bound, update),
      request: (method: string, params: unknown) =>
        this.answerRequest(method, params),
    };
    bound.loading = true;
    host.register(bound.acpSessionId, handler);
    try {
      await host.loadSession(
        bound.acpSessionId,
        this.deps.cwd(scope === "server" ? "server" : "agent"),
      );
      bound.sentCount = "loaded";
    } catch {
      host.unregister(bound.acpSessionId);
      bound.acpSessionId = await host.newSession(
        this.deps.cwd(scope === "server" ? "server" : "agent"),
      );
      host.register(bound.acpSessionId, handler);
      bound.needsRecap = true;
      bound.sentCount = "loaded";
      this.deps.saveSession(bound.providerId, bound.acpSessionId);
    } finally {
      bound.loading = false;
    }
  }

  /** Where this record's process lives: inside the session's machine for
   * "agent" placement when the session has one, on the host otherwise —
   * the harness runs where the conversation's tools run. */
  private scopeOf(record: AcpHarnessRecord): string {
    const machine = this.deps.machine();
    return record.placement === "agent" && machine !== undefined
      ? `agent:${machine.id}`
      : "server";
  }

  private specOf(record: AcpHarnessRecord, scope: string) {
    const agent = scope.startsWith("agent:");
    const runner = agent ? this.deps.machine()?.runner : undefined;
    if (agent && runner === undefined) {
      throw new CoreError(this.deps.machineMissing(), "unavailable");
    }
    return {
      command: [record.command, ...record.args],
      env: record.env,
      cwd: this.deps.cwd(agent ? "agent" : "server"),
      ...(runner !== undefined ? { machine: runner } : {}),
    };
  }

  /** `session/set_config_option` before every prompt: the session's
   * model, the harness's stored defaults, and the run's thinking level
   * mapped onto the agent's thought_level option. A value the option does
   * not list is never sent; a refused non-model option is logged, not
   * fatal. */
  private async applyConfig(
    bound: BoundSession,
    record: AcpHarnessRecord,
    model: Model<Api>,
    context: StreamRequest,
  ): Promise<void> {
    const options = record.catalog?.configOptions ?? [];
    const calls: Array<{ configId: string; value: string; required: boolean }> =
      [
        {
          configId: record.catalog?.modelOptionId ?? "model",
          value: model.id,
          required: true,
        },
      ];
    for (const [configId, value] of Object.entries(record.configDefaults)) {
      const option = options.find((o) => o.id === configId);
      if (option?.values.some((v) => v.value === value) === true) {
        calls.push({ configId, value, required: false });
      }
    }
    const thinkingOption = thinkingOptionOf(options);
    const thinkingValue =
      context.thinkingLevel === undefined
        ? undefined
        : model.thinkingLevelMap?.[context.thinkingLevel];
    if (
      thinkingOption !== undefined &&
      thinkingValue !== undefined &&
      thinkingValue !== null
    ) {
      calls.push({
        configId: thinkingOption.id,
        value: thinkingValue,
        required: false,
      });
    }
    for (const call of calls) {
      try {
        await bound.host.setConfigOption(
          bound.acpSessionId,
          call.configId,
          call.value,
        );
      } catch (error) {
        if (call.required) throw error;
        log.debug(
          `session ${this.sessionId}: config ${call.configId} refused: ${errorMessage(error)}`,
        );
      }
    }
  }

  /** The text of this prompt and the transcript depth it covers: the
   * persona preamble or the recap a fresh remote session needs, then
   * every message the remote has not seen yet (`sentCount` — steered
   * notifications and context rows included). `seen` is committed only
   * once the prompt went out. */
  private promptText(
    bound: BoundSession,
    context: StreamRequest,
  ): { text: string; seen: number } {
    const messages = context.messages;
    const parts: string[] = [];
    if (this.preamblePending !== undefined) {
      parts.push(this.preamblePending);
      this.preamblePending = undefined;
    }
    let from = bound.sentCount;
    if (from === "loaded") from = tailStart(messages);
    // A rewind shrank the transcript behind the count: the new prompt
    // cycle is still owed to the remote.
    if (from > messages.length) from = tailStart(messages);
    if (bound.needsRecap) {
      bound.needsRecap = false;
      // The remote lost the transcript: a compact history, then the
      // current prompt cycle verbatim.
      const recap = recapText(messages.slice(0, from));
      if (recap !== undefined) parts.push(recap);
    }
    parts.push(messagesText(messages.slice(from)));
    return {
      text: parts.filter((part) => part !== "").join("\n\n"),
      seen: messages.length,
    };
  }

  /** One `session/update` payload → the StreamEvents it carries. */
  private pushUpdate(bound: BoundSession, update: unknown): void {
    if (!isRecord(update) || bound.loading || bound.out === undefined) return;
    const out = bound.out;
    if (update.sessionUpdate === "agent_message_chunk") {
      const text = textContentOf(update.content);
      if (text !== "") {
        bound.text += text;
        out.push({ type: "text_delta", delta: text });
      }
      return;
    }
    if (update.sessionUpdate === "tool_call") {
      const toolCallId = stringOf(update.toolCallId);
      // Some agents repeat the tool_call update instead of sending
      // tool_call_update: a known id is progress, not a new call.
      if (toolCallId === undefined || bound.tools.has(toolCallId)) return;
      const name = stringOf(update.title) ?? stringOf(update.kind) ?? "tool";
      bound.tools.set(toolCallId, { name });
      out.push({
        type: "toolcall_start",
        toolCallId,
        toolName: name,
        args: isRecord(update.rawInput) ? update.rawInput : {},
      });
      return;
    }
    if (update.sessionUpdate === "tool_call_update") {
      const toolCallId = stringOf(update.toolCallId);
      if (toolCallId === undefined) return;
      const status = stringOf(update.status);
      if (status !== "completed" && status !== "failed") return;
      const known = bound.tools.get(toolCallId);
      const name = stringOf(update.title) ?? known?.name ?? "tool";
      bound.tools.delete(toolCallId);
      out.push({
        type: "toolcall_result",
        toolCallId,
        toolName: name,
        content: [{ type: "text", text: name }],
        isError: status === "failed",
      });
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      const used = typeof update.used === "number" ? update.used : undefined;
      if (used !== undefined) {
        bound.usage = {
          used,
          ...(typeof update.size === "number" ? { size: update.size } : {}),
        };
      }
    }
    // agent_thought_chunk, plan, config_option_update and the rest carry
    // nothing the conversation shows.
  }

  /** A server→client request for this session: permission is the only one
   * answered; everything else declines (no fs/terminal capabilities). */
  private async answerRequest(
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (method !== "session/request_permission") return undefined;
    return await this.answerPermission(params);
  }

  /** `session/request_permission` through the ask hub: the options become
   * the question's choices (the answer's label maps back to `optionId`);
   * a free-text answer, an unanswered timeout, or a torn-down run refuses
   * — silence is never consent. */
  private async answerPermission(params: unknown): Promise<unknown> {
    const cancelled = { outcome: { outcome: "cancelled" } };
    if (!isRecord(params)) return cancelled;
    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const options = rawOptions.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.optionId !== "string") return [];
      return [
        {
          optionId: entry.optionId,
          name: typeof entry.name === "string" ? entry.name : entry.optionId,
          kind: typeof entry.kind === "string" ? entry.kind : undefined,
        },
      ];
    });
    if (options.length === 0) return cancelled;
    const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
    const askId = `acp-${
      typeof toolCall.toolCallId === "string"
        ? toolCall.toolCallId
        : crypto.randomUUID()
    }`;
    const question: AskQuestion = {
      id: "permission",
      question: this.deps.permissionText(params.toolCall),
      options: options.map((option) => ({ label: option.name })),
    };
    const reject = options.find((option) => option.kind === "reject_once");
    try {
      const picked = await this.ask(askId, question, reject?.name);
      const option = options.find((entry) => entry.name === picked);
      return {
        outcome:
          option === undefined
            ? cancelled
            : { outcome: "selected", optionId: option.optionId },
      };
    } catch {
      // The run was torn down under the ask (abort, close): refuse.
      return cancelled;
    }
  }

  /** hub.ask + the headless default: when nothing answers in time, settle
   * the card with the reject choice (so a (re)connecting client stops
   * offering it) and answer with it. Returns the chosen label. */
  private async ask(
    askId: string,
    question: AskQuestion,
    rejectLabel: string | undefined,
  ): Promise<string | undefined> {
    const pending = this.deps.ask.ask(askId, [question]);
    const timeout = this.deps.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS;
    const timed = await Promise.race([
      pending.then(
        (answers) =>
          ({
            picked: answers
              .find((answer) => answer.id === question.id)
              ?.values.at(0),
          }) as const,
      ),
      sleep(timeout).then(() => ({ timeout: true }) as const),
    ]);
    if (!("timeout" in timed)) return timed.picked;
    // Answer the question ourselves so the card settles; the agent gets
    // the reject option (or the request is cancelled when none exists).
    if (rejectLabel !== undefined) {
      try {
        this.deps.ask.answer(askId, [
          { id: question.id, values: [rejectLabel] },
        ]);
      } catch {
        // Already answered or torn down — either way it is settled.
      }
    }
    await pending.catch(() => {});
    return rejectLabel;
  }
}

// ---- payload reading -----------------------------------------------------------

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The text of one content block (`{type:"text", text}`). */
function textContentOf(content: unknown): string {
  if (!isRecord(content)) return "";
  return typeof content.text === "string" ? content.text : "";
}

/** A prompt failure that says the agent forgot the session — the id is
 * stored nowhere the process can see it (devin's -32016). */
function isUnknownSessionError(error: unknown): boolean {
  return /session.*not found|unknown session/i.test(errorMessage(error));
}

/** Where the current prompt cycle starts: right after the transcript's
 * last assistant/toolResult message (0 when it has none). */
function tailStart(messages: readonly LlmMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i]!.role;
    if (role === "assistant" || role === "toolResult") return i + 1;
  }
  return 0;
}

/** One prompt text out of the given messages. Replies the remote itself
 * produced (assistant/toolResult) are never echoed back to it. */
function messagesText(messages: readonly LlmMessage[]): string {
  const texts: string[] = [];
  for (const message of messages) {
    if (message.role === "assistant" || message.role === "toolResult") {
      continue;
    }
    const text = messageText(message);
    if (text !== "") texts.push(text);
  }
  return texts.join("\n\n");
}

/** The text of one LLM-view message (its content may be a string or
 * blocks; non-text blocks — images — are a Stage C concern and skipped). */
function messageText(message: LlmMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  return content
    .filter(
      (block): block is { type: "text"; text: string } => block.type === "text",
    )
    .map((block) => block.text)
    .join("\n");
}

/** The "what you missed" a fresh remote session is told after a load
 * failure: the transcript's tail, one line per message, truncated. */
function recapText(messages: readonly LlmMessage[]): string | undefined {
  const lines: string[] = [];
  for (const message of messages.slice(-RECAP_MESSAGES)) {
    const text = messageText(message).replaceAll("\n", " ").trim();
    if (text === "") continue;
    lines.push(
      `${message.role}: ${
        text.length > RECAP_CHARS ? `${text.slice(0, RECAP_CHARS)}…` : text
      }`,
    );
  }
  if (lines.length === 0) return undefined;
  return (
    "[Context: this conversation continued from an earlier session that " +
    "was lost. Its recent history, summarized:]\n" +
    lines.join("\n")
  );
}

/** ACP's stop reasons onto the transcript's. */
function stopReasonOf(stopReason: string): StopReason {
  switch (stopReason) {
    case "cancelled":
      return "aborted";
    case "max_tokens":
      return "length";
    case "refusal":
      return "error";
    default:
      return "stop";
  }
}

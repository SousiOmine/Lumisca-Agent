import { test } from "bun:test";
import type {
  AgentMessage,
  Api,
  AssistantMessage,
  Model,
  StreamFn,
  TextContent,
} from "@lumisca/core";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@lumisca/core";
import { assert, assertEquals } from "@std/assert";
import { WORK_COMPACTION_STYLE } from "../ai/compaction-style.ts";
import {
  MAX_EMPTY_RESPONSE_RETRIES,
  MAX_RATE_LIMIT_RETRIES,
} from "../ai/retry-policy.ts";
import type { StreamOptions } from "../ai/transport.ts";
import type { ClientEvent } from "../domain/event.ts";
import type { NotificationMessage } from "../domain/message.ts";
import { object, type Tool } from "../ports/tool.ts";
import { createShareProvider } from "../share/context.ts";
import type { FolderGrant } from "../share/grant.ts";
import { grantOf } from "../share/test-utils.ts";
import { contentText } from "../shared/mod.ts";
import { AskHub } from "../tools/ask.ts";
import type {
  BackgroundCommandDone,
  BackgroundProcessManager,
} from "../tools/background.ts";
import { MAX_APP_CARD_RETRIES } from "./app-card-repair.ts";
import { ROUTINE_SILENCE_GUIDANCE } from "./routine-guidance.ts";
import type { SessionAgentOptions } from "./session-agent.ts";
import { SessionAgent } from "./session-agent.ts";
import { NO_RESPONSE } from "./silent-reply.ts";

/** A tool that succeeds immediately; a tool call keeps the loop going, so
 * a vacant response after a tool call exercises the counter reset. */
const mockTool: Tool = {
  name: "mock_tool",
  label: "Mock",
  description: "Mock tool for tests.",
  parameters: object({}),
  execute: () =>
    Promise.resolve({
      content: [{ type: "text", text: "ok" }],
      details: {},
    }),
};

/** A stream function that serves the given responses, one per LLM call. */
function streamSequence(responses: AssistantMessage[]): StreamFn {
  let index = 0;
  return () => {
    const stream = createAssistantMessageEventStream();
    const message = responses[index++]!;
    stream.push({ type: "start", partial: message });
    stream.end(message);
    return stream;
  };
}

function makeAgent(
  streamFn: StreamFn,
  tools: Tool[] = [],
  onEvent: (event: ClientEvent) => void = () => {},
  extra: {
    rateLimitRetrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    model?: Model<Api>;
    /** The compaction tuning the agent reads (see
     * context-compaction.ts); the default model documents a window, so a
     * test that expects compaction must supply a workable reservation. */
    compactionPolicy?: SessionAgentOptions["compactionPolicy"];
    /** A background-process manager double whose exit listener the test
     * fires (see fakeBackgroundManager). */
    backgroundManager?: SessionAgentOptions["backgroundManager"];
    /** The idle-compaction rule (see SessionAgentOptions.idleCompaction);
     * tests shorten the period so the timer fires without waiting. */
    idleCompaction?: SessionAgentOptions["idleCompaction"];
    /** History to open the agent with (a conversation that already has one:
     * the idle timer measures the gap since its newest message). */
    messages?: AgentMessage[];
    /** A fast model, so the first prompt can name the session (see
     * TitleScheduler) — unless `titleGeneration` says otherwise. */
    fastModel?: SessionAgentOptions["fastModel"];
    titleGeneration?: SessionAgentOptions["titleGeneration"];
    renameSession?: SessionAgentOptions["renameSession"];
    contextProviders?: SessionAgentOptions["contextProviders"];
  } = {},
): SessionAgent {
  return new SessionAgent({
    sessionId: "s1",
    agentId: "a1",
    systemPrompt: "You are a test agent.",
    model:
      extra.model ?? ({ id: "test", name: "test" } as unknown as Model<Api>),
    tools,
    streamFn,
    compactionStyle: WORK_COMPACTION_STYLE,
    messageRepo: {
      append: (_sessionId, message) => ({
        id: "id",
        agentId: _sessionId,
        role: message.role,
        message,
        timestamp: message.timestamp,
      }),
      list: () => [],
      listMessages: () => [],
      listBetween: () => [],
      deleteFrom: () => {},
      insertAt: (_sessionId, index, message) => {
        void index;
        return {
          id: "id",
          agentId: _sessionId,
          role: message.role,
          message,
          timestamp: message.timestamp,
        };
      },
      listModelView: () => [],
      listWindow: () => [],
      positionOf: () => undefined,
      count: () => 0,
      usageRows: () => [],
      newestConversationRows: () => [],
      pruneCondensed: () => ({ changed: 0, freedBytes: 0 }),
    },
    onEvent,
    askHub: new AskHub("s1", () => {}),
    renameSession: () => {},
    ...extra,
  });
}

/** The retry notifications queued into the transcript (kind "retry"). */
function retryNotifications(messages: AgentMessage[]): NotificationMessage[] {
  return messages.filter(
    (m): m is NotificationMessage =>
      m.role === "notification" && m.kind === "retry",
  );
}

/** A card that the parser refuses: `version` is not 1. */
const INVALID_APP_CARD = '```ui\n{"version":2}\n```';

/** A minimal card that the parser accepts. */
const VALID_APP_CARD =
  "```ui\n" +
  JSON.stringify({
    version: 1,
    state: {},
    root: "screen",
    elements: {
      screen: { type: "Screen", children: ["h"] },
      h: { type: "Heading", props: { text: "Hi" } },
    },
  }) +
  "\n```";

/** Poll until `condition` holds (throws on timeout so a missed delivery
 * fails the test instead of hanging it). */
async function waitFor(
  condition: () => boolean,
  what: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * A stream function shaped like the real transport around aborts: a call
 * with an already-aborted signal fails immediately (the provider never
 * starts), and the FIRST call holds its response until the signal fires
 * (a provider that ends the stream when the client cancels). Later calls
 * answer immediately. The faux provider ignores signals, so this is what
 * exercises the abort/rewind paths.
 */
function abortAwareStreamFn(answers: string[]): {
  streamFn: StreamFn;
  calls: () => number;
} {
  let calls = 0;
  const streamFn: StreamFn = (_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    if (options?.signal?.aborted === true) {
      stream.push({
        type: "error",
        errorMessage: "The signal has been aborted",
      });
      stream.end();
      return stream;
    }
    const index = calls++;
    const message = fauxAssistantMessage(answers[index] ?? "answer");
    const finish = () => {
      stream.push({ type: "start", partial: message });
      stream.end(message);
    };
    if (index === 0) {
      options?.signal?.addEventListener("abort", finish, { once: true });
    } else {
      finish();
    }
    return stream;
  };
  return { streamFn, calls: () => calls };
}

/** Text of every transcript message that carries content (the tests use
 * text-only messages). */
function textsOf(messages: AgentMessage[]): string[] {
  return messages
    .filter(
      (m): m is Extract<AgentMessage, { content: unknown }> => "content" in m,
    )
    .map((m) => contentText(m.content as never));
}

test("stream calls carry the session id (conversation affinity)", async () => {
  const seen: (StreamOptions | undefined)[] = [];
  const base = streamSequence([fauxAssistantMessage("hi")]);
  const streamFn: StreamFn = (model, context, options) => {
    seen.push(options);
    return base(model, context, options);
  };
  const agent = makeAgent(streamFn);
  await agent.prompt("hello");

  assertEquals(seen.length, 1);
  assertEquals(seen[0]?.sessionId, "s1");
});

// `hasNoVisibleOutput` / `isSilentErrorResponse` / `buildRetryNotification`
// are ai/retry-policy.ts's own functions: their cases live in
// ai/retry-policy_test.ts. The run-level behaviour below (a vacant turn
// being retried, a silent error restarting, the budgets) is what this
// file has to prove.

/** The stream-disconnection turn observed with deepseek-v4-flash via
 * opencode-go: thinking streamed, then the stream ended without a
 * finish_reason. */
function fauxSilentError(): AssistantMessage {
  return fauxAssistantMessage([fauxThinking("...")], {
    stopReason: "error",
    errorMessage: "Stream ended without finish_reason",
  });
}

/** A 429 rate-limit turn observed via opencode-go / OpenAI: the provider
 * text carries "rate_limit_exceeded". Backoff is injected so tests stay fast. */
function fauxRateLimit(): AssistantMessage {
  return fauxAssistantMessage("", {
    stopReason: "error",
    errorMessage:
      'OpenAI API error (429): {"code":"rate_limit_exceeded","type":"rate_limit_error"} ' +
      "Rate limit exceeded. Please retry after a brief wait.",
  });
}

/** A 429 that exhausted the account's quota: must NOT be retried. */
function fauxQuotaError(): AssistantMessage {
  return fauxAssistantMessage("", {
    stopReason: "error",
    errorMessage: "insufficient_quota: you have exceeded your quota",
  });
}

/** No-delay backoff sleep for rate-limit restart tests. */
const instantSleep = (): Promise<void> => Promise.resolve();

test("a vacant response is retried within the same run", async () => {
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage(""),
      fauxAssistantMessage("Here is the answer."),
    ]),
  );
  await agent.prompt("hello");

  const messages = agent.messages;
  assertEquals(messages[0]?.role, "user");
  assertEquals(retryNotifications(messages).length, 1);
  // The final message is the retried response, after the retry notification.
  const last = messages.at(-1) as AssistantMessage;
  assertEquals(last.role, "assistant");
  assertEquals((last.content[0] as TextContent).text, "Here is the answer.");
});

test("consecutive vacant responses stop retrying after the limit", async () => {
  const { errors, onEvent } = collectSessionErrors();
  const agent = makeAgent(
    streamSequence(
      Array.from({ length: MAX_EMPTY_RESPONSE_RETRIES + 1 }, () =>
        fauxAssistantMessage(""),
      ),
    ),
    [],
    onEvent,
  );
  await agent.prompt("hello");

  const messages = agent.messages;
  // Every vacant response up to the limit is retried; the run then ends
  // normally with the final vacant response still in the transcript.
  assertEquals(retryNotifications(messages).length, MAX_EMPTY_RESPONSE_RETRIES);
  assertEquals(messages.at(-1)?.role, "assistant");
  // A run that produced nothing and has no retries left must SAY so: the
  // turn used to end silently, which reads as the agent ignoring the
  // prompt.
  assertEquals(errors.length, 1);
  assert(
    errors[0]!.includes(`${MAX_EMPTY_RESPONSE_RETRIES}`),
    `error: ${errors[0]}`,
  );
});

test("a tool call resets the retry counter within a run", async () => {
  // vacant → retry → tool call (resets the counter) → vacant → retry →
  // vacant → retry → vacant → retry → vacant (stop): four retries total.
  // Without the reset the tool call would not reset, and the counter would
  // hit the limit one response earlier (three retries total).
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage(""),
      fauxAssistantMessage([fauxToolCall("mock_tool", {})]),
      fauxAssistantMessage(""),
      fauxAssistantMessage(""),
      fauxAssistantMessage(""),
      fauxAssistantMessage(""),
      fauxAssistantMessage("done"),
    ]),
    [mockTool],
  );
  await agent.prompt("hello");

  assertEquals(retryNotifications(agent.messages).length, 4);
});

test("the retry counter resets between runs", async () => {
  // The first run burns through the retry limit; a new prompt starts a
  // fresh run, so its vacant response is retried again.
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage(""),
      fauxAssistantMessage(""),
      fauxAssistantMessage(""),
      fauxAssistantMessage(""),
      fauxAssistantMessage(""),
      fauxAssistantMessage("done"),
    ]),
  );
  await agent.prompt("hello");
  await agent.prompt("hello again");

  assertEquals(retryNotifications(agent.messages).length, 4);
  assertEquals(agent.messages.at(-1)?.role, "assistant");
});

test("a reply whose app card does not parse is discarded and rewritten", async () => {
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage(`カードです。\n\n${INVALID_APP_CARD}`),
      fauxAssistantMessage(`直しました。\n\n${VALID_APP_CARD}`),
    ]),
    [],
    (event) => events.push(event),
  );
  await agent.prompt("カードを出して");

  const texts = textsOf(agent.messages);
  assert(
    texts.includes("カードを出して"),
    "the prompt disappeared with the failed reply",
  );
  assertEquals(
    texts.some((text) => text.includes('"version":2')),
    false,
    "the failed reply stayed in the transcript",
  );
  assert(texts.some((text) => text.includes("直しました")));

  const notices = retryNotifications(agent.messages);
  assertEquals(notices.length, 1);
  assert(notices[0]!.body.includes("spec.version"));
  assert(notices[0]!.body.includes('"version":2'));

  const discarded = events.findIndex((e) => e.type === "message_discarded");
  assert(discarded !== -1, "the client was not told to drop the reply");
  assert(
    events.slice(discarded + 1).some((e) => e.type === "message_start"),
    "the retry never started after the discard",
  );
});

test("an app card that keeps failing ends with an error, not the replies", async () => {
  const events: ClientEvent[] = [];
  const failed = Array.from({ length: MAX_APP_CARD_RETRIES + 1 }, () =>
    fauxAssistantMessage(INVALID_APP_CARD),
  );
  const agent = makeAgent(streamSequence(failed), [], (event) =>
    events.push(event),
  );
  await agent.prompt("カードを出して");

  assertEquals(
    textsOf(agent.messages).some((text) => text.includes('"version":2')),
    false,
  );
  assertEquals(retryNotifications(agent.messages).length, MAX_APP_CARD_RETRIES);
  const error = events.find((e) => e.type === "session_error");
  assert(error !== undefined, "the failure never reached the user");
  assert(error.message.includes("UI"));
});

test("a silent stream error restarts the run and recovers", async () => {
  const agent = makeAgent(
    streamSequence([fauxSilentError(), fauxAssistantMessage("Recovered.")]),
  );
  await agent.prompt("hello");

  const messages = agent.messages;
  // user, failed silent-error turn, retry notification, recovered turn.
  assertEquals(retryNotifications(messages).length, 1);
  assertEquals(messages.length, 4);
  const last = messages.at(-1) as AssistantMessage;
  assertEquals((last.content[0] as TextContent).text, "Recovered.");
});

test("silent stream errors stop restarting after the limit", async () => {
  const agent = makeAgent(
    streamSequence([
      fauxSilentError(),
      fauxSilentError(),
      fauxSilentError(),
      fauxSilentError(),
    ]),
  );
  await agent.prompt("hello");

  // Three restarts (the limit), then the fourth silent error ends the
  // exchange for good.
  assertEquals(
    retryNotifications(agent.messages).length,
    MAX_EMPTY_RESPONSE_RETRIES,
  );
  assertEquals(agent.messages.at(-1)?.role, "assistant");
});

test("the retry budget spans in-run vacancies and silent errors", async () => {
  // error → vacant → error → vacant: four outputless turns share one
  // budget; only the first three are retried.
  const agent = makeAgent(
    streamSequence([
      fauxSilentError(),
      fauxAssistantMessage(""),
      fauxSilentError(),
      fauxAssistantMessage(""),
    ]),
  );
  await agent.prompt("hello");

  assertEquals(
    retryNotifications(agent.messages).length,
    MAX_EMPTY_RESPONSE_RETRIES,
  );
  assertEquals(agent.messages.at(-1)?.role, "assistant");
});

test("an aborted silent turn is never retried", async () => {
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage("", { stopReason: "aborted" }),
      fauxAssistantMessage("should never be produced"),
    ]),
  );
  await agent.prompt("hello");

  const last = agent.messages.at(-1) as AssistantMessage;
  assertEquals(last.stopReason, "aborted");
});

test("a new user prompt resets the silent-error retry count", async () => {
  // First prompt burns through the limit; the second prompt starts a
  // fresh exchange and gets its own retries.
  const agent = makeAgent(
    streamSequence([
      fauxSilentError(),
      fauxSilentError(),
      fauxSilentError(),
      fauxSilentError(),
      fauxSilentError(),
      fauxAssistantMessage("Recovered on the third attempt."),
    ]),
  );
  await agent.prompt("hello");
  await agent.prompt("hello again");

  // First exchange: user + 4 silent errors + 3 retries. Second: user +
  // 1 silent error + 1 retry + recovered answer.
  const messages = agent.messages;
  assertEquals(messages.length, 12);
  const last = messages.at(-1) as AssistantMessage;
  assertEquals(
    (last.content[0] as TextContent).text,
    "Recovered on the third attempt.",
  );
});

test("a transient error turn with visible output continues the run", async () => {
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxText("partial answer")], {
        stopReason: "error",
        errorMessage: "connection reset",
      }),
      fauxAssistantMessage("continued answer"),
    ]),
  );
  await agent.prompt("hello");

  // The partial answer stays in the transcript and the run resumes with a
  // "continue" instruction instead of dying with the transport.
  const notifications = retryNotifications(agent.messages);
  assertEquals(notifications.length, 1);
  assertEquals(notifications[0]!.title.includes("cut off"), true);
  const last = agent.messages.at(-1) as AssistantMessage;
  assertEquals(last.stopReason, "stop");
  assertEquals((last.content[0] as TextContent).text, "continued answer");
});

test("a permanent error turn with visible output is not restarted", async () => {
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxText("partial answer")], {
        stopReason: "error",
        errorMessage: "invalid api key",
      }),
      fauxAssistantMessage("never produced"),
    ]),
  );
  await agent.prompt("hello");

  assertEquals(retryNotifications(agent.messages).length, 0);
  const last = agent.messages.at(-1) as AssistantMessage;
  assertEquals(last.stopReason, "error");
});

test("a permanent silent error is not restarted", async () => {
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxThinking("...")], {
        stopReason: "error",
        errorMessage: "Provider is not configured: amazon-bedrock",
      }),
      fauxAssistantMessage("never produced"),
    ]),
  );
  await agent.prompt("hello");

  // The unconfigured provider surfaces immediately: one failed turn, no
  // retry notifications.
  assertEquals(retryNotifications(agent.messages).length, 0);
  assertEquals(agent.messages.length, 2);
});

test("a rate-limit (429) turn restarts the run and recovers", async () => {
  const agent = makeAgent(
    streamSequence([fauxRateLimit(), fauxAssistantMessage("Recovered.")]),
    [],
    () => {},
    { rateLimitRetrySleep: instantSleep },
  );
  await agent.prompt("hello");

  const messages = agent.messages;
  // user, failed rate-limit turn, retry notification, recovered turn.
  assertEquals(retryNotifications(messages).length, 1);
  assertEquals(messages.length, 4);
  const last = messages.at(-1) as AssistantMessage;
  assertEquals((last.content[0] as TextContent).text, "Recovered.");
});

test("rate-limit turns stop restarting after the limit", async () => {
  const agent = makeAgent(
    streamSequence(
      Array.from({ length: MAX_RATE_LIMIT_RETRIES + 2 }, () => fauxRateLimit()),
    ),
    [],
    () => {},
    { rateLimitRetrySleep: instantSleep },
  );
  await agent.prompt("hello");

  // MAX_RATE_LIMIT_RETRIES restarts, then the next 429 ends the exchange.
  assertEquals(
    retryNotifications(agent.messages).length,
    MAX_RATE_LIMIT_RETRIES,
  );
  assertEquals(agent.messages.at(-1)?.role, "assistant");
});

test("quota exhaustion (non-rate) is not restarted", async () => {
  const agent = makeAgent(
    streamSequence([fauxQuotaError(), fauxAssistantMessage("never produced")]),
  );
  await agent.prompt("hello");

  // The quota error surfaces immediately: one failed turn, no retries.
  assertEquals(retryNotifications(agent.messages).length, 0);
  assertEquals(agent.messages.length, 2);
});

test("a rate-limit turn with partial output surfaces (no restart)", async () => {
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxText("partial answer")], {
        stopReason: "error",
        errorMessage:
          "OpenAI API error (429): rate_limit_exceeded Rate limit exceeded",
      }),
      fauxAssistantMessage("never produced"),
    ]),
  );
  await agent.prompt("hello");

  // Visible output means the run made progress — the turn is not restarted.
  assertEquals(retryNotifications(agent.messages).length, 0);
  const last = agent.messages.at(-1) as AssistantMessage;
  assertEquals(last.stopReason, "error");
});

test("the rate-limit budget is independent of the vacant budget", async () => {
  // MAX_RATE_LIMIT_RETRIES rate-limit turns, then a vacant turn: the vacant
  // turn is still retried because its own budget was never consumed.
  const agent = makeAgent(
    streamSequence([
      ...Array.from({ length: MAX_RATE_LIMIT_RETRIES }, () => fauxRateLimit()),
      fauxAssistantMessage(""),
      fauxAssistantMessage("done"),
    ]),
    [],
    () => {},
    { rateLimitRetrySleep: instantSleep },
  );
  await agent.prompt("hello");

  assertEquals(
    retryNotifications(agent.messages).length,
    MAX_RATE_LIMIT_RETRIES + 1,
  );
  assertEquals(agent.messages.at(-1)?.role, "assistant");
});

/** Collect the session_error events a run emits. */
function collectSessionErrors(): {
  errors: string[];
  onEvent: (event: ClientEvent) => void;
} {
  const errors: string[] = [];
  return {
    errors,
    onEvent: (event: ClientEvent) => {
      if (event.type === "session_error") errors.push(event.message);
    },
  };
}

test("an error-stopped turn emits session_error with the error text", async () => {
  const { errors, onEvent } = collectSessionErrors();
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Stream ended without finish_reason",
      }),
      fauxAssistantMessage("Recovered."),
    ]),
    [],
    onEvent,
  );
  await agent.prompt("hello");

  // The failed turn surfaces its error even though the run then recovers
  // via the silent-error restart.
  assertEquals(errors, ["Stream ended without finish_reason"]);
});

test("an error turn with partial output still surfaces session_error", async () => {
  const { errors, onEvent } = collectSessionErrors();
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxText("partial answer")], {
        stopReason: "error",
        errorMessage: "connection reset",
      }),
      fauxAssistantMessage("recovered"),
    ]),
    [],
    onEvent,
  );
  await agent.prompt("hello");

  // The failure is reported even though the run then resumes from the
  // partial answer (the banner clears on the restarted run's agent_start).
  assertEquals(errors, ["connection reset"]);
});

test("successful, vacant, and aborted turns emit no session_error", async () => {
  const { errors, onEvent } = collectSessionErrors();
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage("Hello"),
      // A vacant turn is retried in-run (followUp), not an error.
      fauxAssistantMessage(""),
      // A user-initiated stop is never an error.
      fauxAssistantMessage("", { stopReason: "aborted" }),
    ]),
    [],
    onEvent,
  );
  await agent.prompt("hello");

  assertEquals(errors, []);
});

test("a run after a stop still reaches the model", async () => {
  // The reported failure: stop (or a rewind) while the agent works, then
  // send again — the session silently stopped running because every later
  // call carried the aborted signal.
  const { streamFn, calls } = abortAwareStreamFn(["held", "after the stop"]);
  const agent = makeAgent(streamFn);

  agent.promptWhileRunning("go");
  await waitFor(() => calls() === 1, "the first model call");
  agent.abort();
  await agent.waitForIdle();

  agent.promptWhileRunning("again");
  await waitFor(() => calls() === 2, "the model call after the stop");
  assertEquals(textsOf(agent.messages).at(-1), "after the stop");
});

test("a stop while a tool never returns leaves the session usable", async () => {
  // The reported failure: a tool the abort cannot release (a silent MCP
  // server, a hung await) held the run and `isStreaming` open forever, so
  // every later prompt was queued into a session that never ran again —
  // the stop button looked like it worked and then the agent went silent.
  const events: ClientEvent[] = [];
  const stuckTool: Tool = {
    name: "stuck",
    label: "Stuck",
    description: "Never returns and ignores the abort signal.",
    parameters: object({}),
    execute: () => new Promise(() => {}),
  };
  let calls = 0;
  const streamFn: StreamFn = () => {
    const stream = createAssistantMessageEventStream();
    calls++;
    const message =
      calls === 1
        ? fauxAssistantMessage([fauxToolCall("stuck", {}, "t1")], {
            stopReason: "toolUse",
          })
        : fauxAssistantMessage("after the stop");
    stream.push({ type: "start", partial: message });
    stream.end(message);
    return stream;
  };
  const agent = makeAgent(streamFn, [stuckTool], (e) => events.push(e));

  agent.promptWhileRunning("go");
  await waitFor(() => calls === 1, "the first model call");
  await waitFor(() => agent.isStreaming, "the run to start");
  agent.abort();
  // The stop must settle the run: the tool will never return, so nothing
  // else can.
  await agent.waitForIdle();
  assertEquals(agent.isStreaming, false);
  assertEquals(events.filter((e) => e.type === "agent_end").length >= 1, true);

  agent.promptWhileRunning("again");
  await waitFor(() => calls === 2, "the model call after the stop");
  assertEquals(textsOf(agent.messages).at(-1), "after the stop");
});

test("a resend while the rewind runs starts after the truncation", async () => {
  // The reported flow: rewind during a run, edit the restored text, send.
  // The resend must not be swallowed by the aborting run (its queue is
  // dropped) nor started before the truncation (which would delete it).
  const { streamFn, calls } = abortAwareStreamFn([
    "first answer",
    "fixed answer",
  ]);
  const events: ClientEvent[] = [];
  const userTimestamps: number[] = [];
  const agent = makeAgent(streamFn, [], (event) => {
    events.push(event);
    if (event.type === "message_end" && event.message.role === "user") {
      userTimestamps.push(event.message.timestamp);
    }
  });

  agent.promptWhileRunning("go");
  await waitFor(() => calls() === 1, "the first model call");

  const rewind = agent.rewind(userTimestamps[0]!);
  agent.promptWhileRunning("go (fixed)");
  await rewind;

  await waitFor(
    () => agent.messages.at(-1)?.role === "assistant",
    "the resend's answer",
  );
  assertEquals(calls(), 2);
  // Only the resent turn survives: the rewound one (and the aborted run's
  // artifacts) are gone, and no error was reported.
  assertEquals(textsOf(agent.messages), ["go (fixed)", "fixed answer"]);
  assertEquals(
    events.filter((e) => e.type === "session_error"),
    [],
  );
});

test("a rewind names removed tool results by their call id", async () => {
  // The client keys a tool result by its tool call id — parallel results
  // can finish within the same millisecond, so role + timestamp is not a
  // unique identity (see the web's messageKey). The deletion notice must
  // name the same fields, or the tombstone goes unmatched and a later
  // resync resurrects the removed result.
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]),
    [mockTool],
    (event) => events.push(event),
  );

  await agent.prompt("go");
  await agent.rewind(agent.messages[0]!.timestamp);

  const truncated = events.filter(
    (e): e is Extract<ClientEvent, { type: "messages_truncated" }> =>
      e.type === "messages_truncated",
  );
  assertEquals(truncated.length, 1);
  const result = truncated[0]!.removed.find((m) => m.role === "toolResult");
  assertEquals(result?.toolCallId, "t1");
});

// ---- context compaction (see context-compaction.ts) ------------------------

/** A model with a window small enough that a few tool results cross the
 * pressure threshold. The threshold sits a reserve SHARE below the window
 * (see TEST_COMPACTION_POLICY), which is what the compactor resolves against
 * whatever window the model has. */
function smallWindowModel(): Model<Api> {
  return {
    id: "small",
    name: "small",
    api: "openai-completions",
    provider: "faux",
    contextWindow: 4_000,
    maxTokens: 500,
  } as Model<Api>;
}

/** The compaction tuning these tests run with, as shares of the 4K window:
 * reserve 37% (1,500 tokens) and keep 2% (100 tokens), so a handful of
 * 4,000-character tool results exercise both the threshold and the
 * retention. */
const TEST_COMPACTION_POLICY = {
  reservePercent: 37,
  keepRecentPercent: 2,
};

/** A tool whose result is big enough to cross the small window's pressure
 * threshold, so the next request would exceed it. */ const bigTool: Tool = {
  name: "mock_tool",
  label: "Mock",
  description: "Mock tool for tests.",
  parameters: object({}),
  execute: () =>
    Promise.resolve({
      content: [{ type: "text", text: "x".repeat(4000) }],
      details: {},
    }),
};

/** The summarization call's answer. It carries text DELTAS: the compactor
 * accumulates them through streamText, so a start/end-only stream (what
 * streamSequence serves for the main loop) would look like an empty
 * summary. */
function summaryResponse(text: string): AssistantMessage {
  return fauxAssistantMessage([fauxText(text)]);
}

/** A stream function that serves the given responses and emits text deltas
 * for every one of them (the compactor reads the deltas). */
function deltaStreamSequence(responses: AssistantMessage[]): {
  streamFn: StreamFn;
  calls: () => number;
} {
  let index = 0;
  const streamFn: StreamFn = () => {
    const stream = createAssistantMessageEventStream();
    const message = responses[index++] ?? fauxAssistantMessage("");
    stream.push({ type: "start", partial: message });
    for (const block of message.content) {
      if (block.type === "text") {
        stream.push({ type: "text_delta", delta: block.text });
      }
    }
    stream.end(message);
    return stream;
  };
  return { streamFn, calls: () => index };
}

/** Two large tool turns: enough history that the retention budget cannot
 * cover it all, so the oldest span is worth replacing. */
function twoBigTurns(): AssistantMessage[] {
  return [
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")]),
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t2")]),
    fauxAssistantMessage([fauxText("done")]),
  ];
}

test("compaction condenses the history before a request crosses the window", async () => {
  const { streamFn } = deltaStreamSequence([
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")]),
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t2")]),
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t3")]),
    // The summarization call runs while the fourth request is prepared,
    // before that request itself is streamed.
    summaryResponse("## Summary\n- condensed"),
    fauxAssistantMessage([fauxText("finished")]),
  ]);
  const events: ClientEvent[] = [];
  const agent = makeAgent(streamFn, [bigTool], (event) => events.push(event), {
    model: smallWindowModel(),
    compactionPolicy: () => TEST_COMPACTION_POLICY,
  });

  await agent.prompt("go");
  await agent.waitForIdle();

  // A checkpoint was INSERTED where the retained tail starts: the messages
  // it summarizes are still in the transcript (and in the database), only
  // the model's view starts later.
  const checkpointIndex = agent.messages.findIndex(
    (m) => m.role === "checkpoint",
  );
  assertEquals(checkpointIndex > 0, true);
  assertEquals(agent.messages[0]!.role, "user");
  assertEquals(agent.messages.at(-1)!.role, "assistant");
  const checkpoints = events.filter(
    (e): e is Extract<ClientEvent, { type: "messages_checkpoint" }> =>
      e.type === "messages_checkpoint",
  );
  assertEquals(checkpoints.length, 1);
  // The position travels as the identity of the message right after the
  // checkpoint: clients hold a window of the transcript, so an index would
  // not say where the row belongs in what they have.
  const afterCheckpoint = agent.messages[checkpointIndex + 1]!;
  assertEquals(checkpoints[0]!.before.role, afterCheckpoint.role);
  assertEquals(checkpoints[0]!.before.timestamp, afterCheckpoint.timestamp);
  assertEquals(checkpoints[0]!.message.role, "checkpoint");
  // The newest turn survived: the model still sees the work in progress.
  // The loop's own advisory for the repeated call (a notification appended
  // after the third identical tool call) rides at the end of that turn, so
  // the newest tool result is looked up inside the model's view (the
  // messages from the checkpoint on) rather than at a fixed offset.
  const modelView = agent.messages.slice(checkpointIndex + 1);
  assertEquals(
    modelView.some((m) => m.role === "toolResult"),
    true,
    "the newest turn's tool result must stay in the model's view",
  );
});

test("compaction keeps the transcript and the stored rows in step", async () => {
  const { streamFn } = deltaStreamSequence([
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")]),
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t2")]),
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t3")]),
    summaryResponse("## Summary\n- condensed"),
    fauxAssistantMessage([fauxText("finished")]),
  ]);
  // A repo stub mirroring the positional insert the real one performs, so
  // the transcript and the stored rows can be compared.
  const rows: AgentMessage[] = [];
  const repo = {
    append: (_sessionId: string, message: AgentMessage) => {
      rows.push(message);
      return {
        id: "id",
        agentId: _sessionId,
        role: message.role,
        message,
        timestamp: (message as { timestamp: number }).timestamp,
      };
    },
    list: () => [],
    listMessages: () => [],
    listBetween: () => [],
    deleteFrom: (_sessionId: string, index: number) => {
      rows.splice(index);
    },
    insertAt: (_sessionId: string, index: number, message: AgentMessage) => {
      rows.splice(index, 0, message);
      return {
        id: "id",
        agentId: _sessionId,
        role: message.role,
        message,
        timestamp: (message as { timestamp: number }).timestamp,
      };
    },
    listModelView: () => [],
    listWindow: () => [],
    positionOf: () => undefined,
    count: () => 0,
    usageRows: () => [],
    newestConversationRows: () => [],
    pruneCondensed: () => ({ changed: 0, freedBytes: 0 }),
  };
  const agent = new SessionAgent({
    sessionId: "s1",
    agentId: "a1",
    systemPrompt: "You are a test agent.",
    model: smallWindowModel(),
    tools: [bigTool],
    streamFn,
    compactionStyle: WORK_COMPACTION_STYLE,
    messageRepo: repo,
    onEvent: () => {},
    askHub: new AskHub("s1", () => {}),
    renameSession: () => {},
    compactionPolicy: () => TEST_COMPACTION_POLICY,
  });

  await agent.prompt("go");
  await agent.waitForIdle();

  // The insert is durable: the stored rows reproduce the in-memory
  // transcript exactly (no stale rows, no duplicates) — and nothing was
  // deleted, so the rows are the full history plus the checkpoint.
  assertEquals(
    agent.messages.some((m) => m.role === "checkpoint"),
    true,
  );
  assertEquals(rows.length, agent.messages.length);
  assertEquals(
    rows.map((m) => m.role),
    agent.messages.map((m) => m.role),
  );
  assertEquals(rows.length > 8, true);
});

test("a context overflow condenses the history and restarts the run", async () => {
  const overflow = fauxAssistantMessage("", {
    stopReason: "error",
    errorMessage:
      "Error from provider (Console Go): This model's maximum context " +
      "length is 2500 tokens. However, you requested 3000 tokens " +
      "(2500 in the messages, 500 in the completion).",
  });
  const { streamFn } = deltaStreamSequence([
    // Two tool turns whose results are big enough that the third request is
    // what the provider rejects. Both stay BELOW the pressure threshold, so
    // only the overflow path can save the run.
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")]),
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t2")]),
    overflow,
    // The forced compaction's summarization call.
    summaryResponse("## Summary\n- condensed"),
    // The restarted run's answer.
    fauxAssistantMessage([fauxText("resumed")]),
  ]);
  const events: ClientEvent[] = [];
  const agent = makeAgent(streamFn, [bigTool], (event) => events.push(event), {
    model: smallWindowModel(),
    compactionPolicy: () => TEST_COMPACTION_POLICY,
  });

  await agent.prompt("go");
  await agent.waitForIdle();

  // The overflow was recovered: a checkpoint condensed the older span, the
  // restart produced an answer, and the original error is no longer the
  // last word.
  assertEquals(
    agent.messages.some((m) => m.role === "checkpoint"),
    true,
  );
  assertEquals(
    agent.messages.filter((m) => m.role === "assistant").at(-1)?.stopReason,
    "stop",
  );
  const retries = retryNotifications(agent.messages);
  assertEquals(retries.length, 1);
  assertEquals(retries[0]!.title.includes("Context window exceeded"), true);
  assertEquals(
    events.filter((e) => e.type === "messages_checkpoint").length,
    1,
  );
});

test("a second context overflow surfaces the provider's error", async () => {
  const overflow = fauxAssistantMessage("", {
    stopReason: "error",
    errorMessage:
      "This model's maximum context length is 2500 tokens. Please reduce " +
      "the length of the messages or completion.",
  });
  const { streamFn } = deltaStreamSequence([
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")]),
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t2")]),
    overflow,
    // The forced compaction's summarization call.
    summaryResponse("## Summary\n- condensed"),
    // The restart is rejected again: compaction could not free enough.
    overflow,
  ]);
  const events: ClientEvent[] = [];
  const agent = makeAgent(streamFn, [bigTool], (event) => events.push(event), {
    model: smallWindowModel(),
    compactionPolicy: () => TEST_COMPACTION_POLICY,
  });

  await agent.prompt("go");
  await agent.waitForIdle();

  // One recovery attempt, then the provider's own error stands — the run
  // never loops on a request that cannot succeed.
  assertEquals(retryNotifications(agent.messages).length, 1);
  const errors = events.filter(
    (e): e is Extract<ClientEvent, { type: "session_error" }> =>
      e.type === "session_error",
  );
  assertEquals(errors.length > 0, true);
  assertEquals(errors.at(-1)!.message.includes("maximum context length"), true);
});

test("compaction does not run when the model documents no window", async () => {
  const { streamFn } = deltaStreamSequence(twoBigTurns());
  const agent = makeAgent(streamFn, [bigTool]);
  await agent.prompt("go");
  await agent.waitForIdle();
  assertEquals(
    agent.messages.some((m) => m.role === "checkpoint"),
    false,
  );
});

test("compactNow condenses on demand and reports the outcome", async () => {
  // Seeded history (no run): the automatic path would only fire above the
  // pressure threshold, so this is what a user's `/compact` condenses.
  const { streamFn } = deltaStreamSequence([
    summaryResponse("## Summary\n- condensed"),
  ]);
  const events: ClientEvent[] = [];
  const messages: AgentMessage[] = [
    { role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 },
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")]),
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "mock_tool",
      content: [{ type: "text", text: "x".repeat(4000) }],
      isError: false,
      timestamp: 2,
    },
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t2")]),
    {
      role: "toolResult",
      toolCallId: "t2",
      toolName: "mock_tool",
      content: [{ type: "text", text: "y".repeat(4000) }],
      isError: false,
      timestamp: 3,
    },
  ];
  const agent = new SessionAgent({
    sessionId: "s1",
    agentId: "a1",
    systemPrompt: "You are a test agent.",
    model: smallWindowModel(),
    tools: [bigTool],
    messages,
    streamFn,
    compactionStyle: WORK_COMPACTION_STYLE,
    messageRepo: {
      append: (_sessionId, message) => ({
        id: "id",
        agentId: _sessionId,
        role: message.role,
        message,
        timestamp: (message as { timestamp: number }).timestamp,
      }),
      list: () => [],
      listMessages: () => [],
      listBetween: () => [],
      deleteFrom: () => {},
      insertAt: (_sessionId, index, message) => {
        void index;
        return {
          id: "id",
          agentId: _sessionId,
          role: message.role,
          message,
          timestamp: message.timestamp,
        };
      },
      listModelView: () => [],
      listWindow: () => [],
      positionOf: () => undefined,
      count: () => 0,
      usageRows: () => [],
      newestConversationRows: () => [],
      pruneCondensed: () => ({ changed: 0, freedBytes: 0 }),
    },
    onEvent: (event) => events.push(event),
    askHub: new AskHub("s1", () => {}),
    renameSession: () => {},
    compactionPolicy: () => TEST_COMPACTION_POLICY,
  });

  const result = await agent.compactNow();
  assertEquals(result !== undefined, true);
  assertEquals(result!.summarized.length, 3);
  // Nothing was deleted: the checkpoint sits at the cut, the summarized
  // messages are still there, and the newest unit is still visible to the
  // model.
  assertEquals(agent.messages[0]!.role, "user");
  assertEquals(agent.messages[3]!.role, "checkpoint");
  assertEquals(agent.messages.at(-1)!.role, "toolResult");
  assertEquals(
    events.filter((e) => e.type === "messages_checkpoint").length,
    1,
  );
});

test("compactNow reports nothing when no safe span exists", async () => {
  const { streamFn } = deltaStreamSequence([
    fauxAssistantMessage([fauxText("ok")]),
  ]);
  const agent = makeAgent(streamFn, [], () => {}, {
    model: smallWindowModel(),
  });
  await agent.prompt("go");
  await agent.waitForIdle();
  assertEquals(await agent.compactNow(), undefined);
});

test("a compaction republishes the context its checkpoint left behind", async () => {
  // A provider whose value never changes: the only reason to publish again
  // is that a compaction moved the model's view past the first publication.
  const provider = {
    name: "catalog",
    state: undefined as unknown,
    publishes: 0,
    next() {
      if (this.state === "v1") return [];
      this.state = "v1";
      this.publishes++;
      return [{ title: "Catalog", body: "skills: a, b", state: "v1" }];
    },
    rebase(state: unknown) {
      this.state = state;
    },
  };
  const { streamFn } = deltaStreamSequence([
    summaryResponse("## Summary\n- condensed"),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  const messages: AgentMessage[] = [
    {
      role: "context",
      provider: "catalog",
      title: "Catalog",
      body: "skills: a, b",
      state: "v1",
      timestamp: 1,
    } as AgentMessage,
    { role: "user", content: [{ type: "text", text: "go" }], timestamp: 2 },
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")]),
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "mock_tool",
      content: [{ type: "text", text: "x".repeat(4000) }],
      isError: false,
      timestamp: 3,
    },
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t2")]),
    {
      role: "toolResult",
      toolCallId: "t2",
      toolName: "mock_tool",
      content: [{ type: "text", text: "y".repeat(4000) }],
      isError: false,
      timestamp: 4,
    },
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t3")]),
    {
      role: "toolResult",
      toolCallId: "t3",
      toolName: "mock_tool",
      content: [{ type: "text", text: "z".repeat(4000) }],
      isError: false,
      timestamp: 5,
    },
  ];
  const agent = new SessionAgent({
    sessionId: "s1",
    agentId: "a1",
    systemPrompt: "You are a test agent.",
    model: smallWindowModel(),
    tools: [bigTool],
    messages,
    streamFn,
    compactionStyle: WORK_COMPACTION_STYLE,
    messageRepo: {
      append: (_sessionId, message) => ({
        id: "id",
        agentId: _sessionId,
        role: message.role,
        message,
        timestamp: message.timestamp,
      }),
      list: () => [],
      listMessages: () => [],
      listBetween: () => [],
      deleteFrom: () => {},
      insertAt: (_sessionId, index, message) => {
        void index;
        return {
          id: "id",
          agentId: _sessionId,
          role: message.role,
          message,
          timestamp: message.timestamp,
        };
      },
      listModelView: () => [],
      listWindow: () => [],
      positionOf: () => undefined,
      count: () => 0,
      usageRows: () => [],
      newestConversationRows: () => [],
      pruneCondensed: () => ({ changed: 0, freedBytes: 0 }),
    },
    contextProviders: [provider],
    compactionPolicy: () => TEST_COMPACTION_POLICY,
    onEvent: () => {},
    askHub: new AskHub("s1", () => {}),
    renameSession: () => {},
  });
  // The constructor rebases from the seeded publication: nothing to publish.
  assertEquals(provider.publishes, 0);

  await agent.prompt("next");
  await agent.waitForIdle();

  const checkpointIndex = agent.messages.findIndex(
    (m) => m.role === "checkpoint",
  );
  assertEquals(checkpointIndex > 0, true);
  // The seeded publication sits before the checkpoint (outside the model's
  // view), so the provider published its value again — after the boundary.
  assertEquals(provider.publishes, 1);
  const contexts = agent.messages
    .map((m, index) => ({ message: m, index }))
    .filter(({ message }) => message.role === "context");
  assertEquals(contexts.length, 2);
  assertEquals(contexts.at(-1)!.index > checkpointIndex, true);
});

// ---- lent folders (see SessionAgent.sharesChanged) -------------------------

test("a loan made while the agent is idle is published at once", async () => {
  // The share context used to be published only as a run's preamble, so a
  // loan made between runs reached the model with the user's next message.
  let grants: FolderGrant[] = [];
  const provider = createShareProvider({ grants: () => grants });
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([fauxAssistantMessage([fauxText("ok")])]),
    [],
    (event) => events.push(event),
    { contextProviders: [provider] },
  );
  assertEquals(agent.messages.length, 0);

  grants = [grantOf()];
  agent.sharesChanged();

  const contexts = agent.messages.filter((m) => m.role === "context");
  assertEquals(contexts.length, 1);
  const context = contexts[0]!;
  assert(context.role === "context");
  assert(context.body.includes("lent you these folders"));
  // Clients heard about the new row now, without a prompt to start a run.
  assertEquals(
    events.filter((event) => event.type === "message_end").length,
    1,
  );

  // The run that follows does not publish the same list again.
  await agent.prompt("hello");
  await agent.waitForIdle();
  assertEquals(agent.messages.filter((m) => m.role === "context").length, 1);
});

test("a loan made while a run works reaches the run's next request", async () => {
  // Appending the context in the middle of a step would put it between an
  // assistant's tool call and its result; the publish waits for the step
  // boundary instead, so the very next request carries the list.
  let grants: FolderGrant[] = [];
  const provider = createShareProvider({ grants: () => grants });
  let agent!: SessionAgent;
  const lendTool: Tool = {
    name: "lend_tool",
    label: "Lend",
    description: "Lends a folder while the run works.",
    parameters: object({}),
    execute: () => {
      grants = [grantOf()];
      agent.sharesChanged();
      return Promise.resolve({
        content: [{ type: "text", text: "lent" }],
        details: {},
      });
    },
  };
  agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxToolCall("lend_tool", {})]),
      fauxAssistantMessage([fauxText("read it")]),
    ]),
    [lendTool],
    () => {},
    { contextProviders: [provider] },
  );
  await agent.prompt("lend a folder");
  await agent.waitForIdle();

  const roles = agent.messages.map((m) => m.role);
  const resultIndex = roles.indexOf("toolResult");
  assert(resultIndex > 0);
  // The tool call and its result stay adjacent: nothing was spliced in.
  assertEquals(roles[resultIndex - 1], "assistant");
  // The result is followed by the list, before the answer that used it.
  assertEquals(roles[resultIndex + 1], "context");
  assertEquals(roles.lastIndexOf("assistant"), resultIndex + 2);
});

// ---- notification delivery (see injectNotification) -------------------------

/** A background-process manager double whose exit listener the test fires
 * (the real manager spawns processes; the notification delivery is what
 * these tests exercise). */
function fakeBackgroundManager(): {
  manager: BackgroundProcessManager;
  exit: (done: BackgroundCommandDone) => void;
} {
  let listener: ((done: BackgroundCommandDone) => void) | null = null;
  return {
    manager: {
      onExit: (fn: (done: BackgroundCommandDone) => void) => {
        listener = fn;
        return () => {};
      },
    } as unknown as BackgroundProcessManager,
    exit: (done) => listener?.(done),
  };
}

/** A completed background command to report. */
function backgroundDone(commandId: string): BackgroundCommandDone {
  return {
    commandId,
    exitCode: 0,
    reason: "exited",
    durationSec: 1,
    tail: "",
  };
}

test("a notification delivered mid-run carries steered", async () => {
  const background = fakeBackgroundManager();
  const events: ClientEvent[] = [];
  // The tool reports a completion while its own run is still active: the
  // notification joins that run (steer), so it must carry the stamp the UI
  // reads to keep it inside the run's turn instead of splitting it.
  const notifyTool: Tool = {
    name: "notify_tool",
    label: "Notify",
    description: "Reports a background completion.",
    parameters: object({}),
    execute: () => {
      background.exit(backgroundDone("1"));
      return Promise.resolve({
        content: [{ type: "text", text: "ok" }],
        details: {},
      });
    },
  };
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxToolCall("notify_tool", {})]),
      fauxAssistantMessage("reacted"),
    ]),
    [notifyTool],
    (event) => events.push(event),
    { backgroundManager: background.manager },
  );
  await agent.prompt("hello");

  const notifications = agent.messages.filter(
    (m): m is NotificationMessage => m.role === "notification",
  );
  assertEquals(notifications.length, 1);
  assertEquals(notifications[0]!.kind, "background");
  assertEquals(notifications[0]!.steered, true);
  // Steered into the same run: only one run started, and the notification
  // sits before the turn that reacted to it.
  assertEquals(events.filter((e) => e.type === "agent_start").length, 1);
  const index = agent.messages.indexOf(notifications[0]!);
  assertEquals(agent.messages[index + 1]?.role, "assistant");
  assertEquals(
    (agent.messages.at(-1) as AssistantMessage).content[0] as TextContent,
    { type: "text", text: "reacted" },
  );
});

test("a notification delivered while idle starts its own run", async () => {
  const background = fakeBackgroundManager();
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage("first"),
      fauxAssistantMessage("reacted"),
    ]),
    [],
    (event) => events.push(event),
    { backgroundManager: background.manager },
  );
  await agent.prompt("hello");
  // The run is over: the completion starts a run of its own, so it must
  // not carry the stamp (the UI renders it as a turn row of its own).
  background.exit(backgroundDone("2"));
  await agent.waitForIdle();

  const notifications = agent.messages.filter(
    (m): m is NotificationMessage => m.role === "notification",
  );
  assertEquals(notifications.length, 1);
  assertEquals(notifications[0]!.steered, undefined);
  assertEquals(events.filter((e) => e.type === "agent_start").length, 2);
  assertEquals(
    (agent.messages.at(-1) as AssistantMessage).content[0] as TextContent,
    { type: "text", text: "reacted" },
  );
});

// ---- prompt delivery (see promptWhileRunning) ----------------------------

/** A tool that runs `deliver` while the run that called it is still active
 * (the web path: the user sends a prompt while the agent works), then
 * succeeds. The tool call keeps the run going, so the delivery lands in it
 * instead of starting a run of its own. */
function deliverTool(deliver: () => void): Tool {
  return {
    name: "deliver_tool",
    label: "Deliver",
    description: "Delivers a message into the run that is active.",
    parameters: object({}),
    execute: () => {
      deliver();
      return Promise.resolve({
        content: [{ type: "text", text: "ok" }],
        details: {},
      });
    },
  };
}

test("a prompt delivered mid-run carries steered", async () => {
  const events: ClientEvent[] = [];
  // The tool needs the agent that owns it, so the agent is built after it
  // (the closure only runs when the model calls the tool).
  const holder: { agent?: SessionAgent } = {};
  // The prompt arrives while the run is active: the loop queues it as a
  // steer, so it must carry the stamp the UI reads to keep it inside that
  // run's turn instead of splitting it — a split would make the running
  // turn stop being the last one, collapsing its work log mid-run.
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxToolCall("deliver_tool", {})]),
      fauxAssistantMessage("reacted"),
    ]),
    [deliverTool(() => holder.agent!.promptWhileRunning("a follow-up"))],
    (event) => events.push(event),
  );
  holder.agent = agent;
  await agent.prompt("hello");

  const users = agent.messages.filter((m) => m.role === "user");
  assertEquals(users.length, 2);
  assertEquals(
    users[0]!.steered,
    undefined,
    "the first prompt started the run",
  );
  assertEquals(users[1]!.steered, true);
  // Steered into the same run: one run started, and the prompt sits right
  // before the reaction to it.
  assertEquals(events.filter((e) => e.type === "agent_start").length, 1);
  const index = agent.messages.indexOf(users[1]!);
  assertEquals(agent.messages[index + 1]?.role, "assistant");
  assertEquals(
    (agent.messages.at(-1) as AssistantMessage).content[0] as TextContent,
    { type: "text", text: "reacted" },
  );
});

test("a prompt is announced before its preparation and runs after it", async () => {
  const events: ClientEvent[] = [];
  const { streamFn, calls } = abortAwareStreamFn(["answer"]);
  const agent = makeAgent(streamFn, [], (event) => events.push(event));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let prepared = false;
  let abandoned = 0;
  agent.promptWhileRunning(
    "hello",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => {
      await gate;
      prepared = true;
    },
    () => {
      abandoned += 1;
    },
  );

  // The prompt is announced at once; the model is not called yet.
  assertEquals(
    events.some((e) => e.type === "message_start" && e.message.role === "user"),
    true,
  );
  assertEquals(calls(), 0);
  assertEquals(prepared, false);

  release();
  await waitFor(() => calls() === 1, "the model call after the preparation");
  assertEquals(prepared, true);
  // A delivered prompt never abandons its preparation: the write released
  // its readers itself.
  assertEquals(abandoned, 0);
});

test("a failed preparation is reported and starts no run", async () => {
  const events: ClientEvent[] = [];
  const { streamFn, calls } = abortAwareStreamFn(["answer"]);
  const agent = makeAgent(streamFn, [], (event) => events.push(event));
  let abandoned = 0;
  agent.promptWhileRunning(
    "hello",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => {
      throw new Error("machine down");
    },
    () => {
      abandoned += 1;
    },
  );
  await waitFor(
    () => events.some((e) => e.type === "session_error"),
    "the preparation failure",
  );
  const error = events.find((e) => e.type === "session_error");
  assertEquals(error?.message, "machine down");
  assertEquals(calls(), 0);
  await waitFor(() => abandoned === 1, "the abandoned preparation");
});

test("a rewind during preparation drops the announced prompt and releases its files", async () => {
  const events: ClientEvent[] = [];
  const { streamFn, calls } = abortAwareStreamFn(["answer"]);
  const agent = makeAgent(streamFn, [], (event) => events.push(event));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let abandoned = 0;
  agent.promptWhileRunning(
    "消す",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => {
      await gate;
      throw new Error("machine down");
    },
    () => {
      abandoned += 1;
    },
  );
  const announced = events.find(
    (event) => event.type === "message_start" && event.message.role === "user",
  );
  assert(announced?.type === "message_start");
  await agent.rewind(announced.message.timestamp);
  assertEquals(abandoned, 1);
  release();
  await waitFor(
    () => events.some((event) => event.type === "messages_truncated"),
    "the rewind",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assertEquals(calls(), 0);
  assertEquals(
    agent.messages.some((m) => m.role === "user"),
    false,
  );
  // The cancelled preparation's failure is not reported: the message it
  // belonged to is gone.
  assertEquals(
    events.filter((event) => event.type === "session_error").length,
    0,
  );
});

test("a prompt waiting behind a preparation can be rewound before delivery", async () => {
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([fauxAssistantMessage("ok")]),
    [],
    (event) => events.push(event),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  agent.promptWhileRunning(
    "先の画像",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => gate,
  );
  // A later millisecond, so the two announced messages carry their own
  // timestamps (both are still out of the transcript).
  await new Promise((resolve) => setTimeout(resolve, 2));
  agent.promptWhileRunning("消す文");
  const announced = events.filter(
    (event) => event.type === "message_start" && event.message.role === "user",
  );
  const doomed = announced[1];
  assert(doomed?.type === "message_start");
  await agent.rewind(doomed.message.timestamp);
  release();
  await waitFor(
    () => agent.messages.some((m) => m.role === "assistant"),
    "the first prompt's answer",
  );
  assertEquals(textsOf(agent.messages), ["先の画像", "ok"]);
});

test("a prompt sent while a rewind runs is not cancelled by that rewind", async () => {
  const { streamFn, calls } = abortAwareStreamFn([
    "first answer",
    "fixed answer",
  ]);
  const events: ClientEvent[] = [];
  const agent = makeAgent(streamFn, [], (event) => events.push(event));
  agent.promptWhileRunning("go");
  await waitFor(() => calls() === 1, "the first model call");
  const timestamp = agent.messages.find((m) => m.role === "user")!.timestamp;
  const rewind = agent.rewind(timestamp);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let abandoned = 0;
  agent.promptWhileRunning(
    "fixed",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => gate,
    () => {
      abandoned += 1;
    },
  );
  await rewind;
  release();
  await waitFor(
    () => agent.messages.at(-1)?.role === "assistant",
    "the resent prompt's answer",
  );
  assertEquals(abandoned, 0);
  assertEquals(textsOf(agent.messages), ["fixed", "fixed answer"]);
});

test("a prompt announced on a closed session releases its preparation", async () => {
  const { streamFn, calls } = abortAwareStreamFn(["answer"]);
  const agent = makeAgent(streamFn);
  agent.close();
  let prepared = false;
  let abandoned = 0;
  agent.promptWhileRunning(
    "hello",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => {
      prepared = true;
    },
    () => {
      abandoned += 1;
    },
  );
  await waitFor(() => abandoned === 1, "the abandoned preparation");
  assertEquals(prepared, false);
  assertEquals(calls(), 0);
});

test("a prompt announced during another's preparation is delivered after it", async () => {
  // Preparation can take seconds for a picture. The later prompt must not
  // overtake it: the transcript (and the timestamps the model reads) keep
  // announcement order.
  const seen: string[][] = [];
  const streamFn: StreamFn = (_model, context) => {
    const stream = createAssistantMessageEventStream();
    const users = context.messages
      .filter((m) => m.role === "user")
      .map((m) =>
        typeof m.content === "string" ? m.content : contentText(m.content),
      );
    seen.push(users);
    const message = fauxAssistantMessage(`reply ${seen.length}`, {
      timestamp: Date.now() + seen.length,
    });
    stream.push({ type: "start", partial: message });
    stream.end(message);
    return stream;
  };
  const agent = makeAgent(streamFn);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  agent.promptWhileRunning(
    "先の画像",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => gate,
  );
  agent.promptWhileRunning("後の文");
  release();
  await waitFor(
    () => seen.length === 2 && seen[1]!.length === 2,
    "both prompts to reach the model",
  );
  assertEquals(seen[1], ["先の画像", "後の文"]);
  const users = agent.messages.filter((m) => m.role === "user");
  assertEquals(
    users.map((m) =>
      typeof m.content === "string" ? m.content : contentText(m.content),
    ),
    ["先の画像", "後の文"],
  );
  agent.close();
});

test("a mode prompt delivered mid-run carries steered", async () => {
  const events: ClientEvent[] = [];
  const holder: { agent?: SessionAgent } = {};
  // Mode messages travel the same delivery path (a slash-command prompt
  // like /plan): the stamp must reach them too, or the UI splits the turn
  // for the mode prompt alone.
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxToolCall("deliver_tool", {})]),
      fauxAssistantMessage("reacted"),
    ]),
    [
      deliverTool(() =>
        holder.agent!.promptWhileRunning("full plan prompt", undefined, {
          modeId: "plan",
          optionId: "",
          modeLabel: "Plan",
          shortText: "plan it",
        }),
      ),
    ],
    (event) => events.push(event),
  );
  holder.agent = agent;
  await agent.prompt("hello");

  const modes = agent.messages.filter((m) => m.role === "mode");
  assertEquals(modes.length, 1);
  assertEquals(modes[0]!.steered, true);
  assertEquals(modes[0]!.shortText, "plan it");
  assertEquals(events.filter((e) => e.type === "agent_start").length, 1);
});

test("a prompt delivered while idle starts its own run unstamped", async () => {
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage("first"),
      fauxAssistantMessage("second"),
    ]),
    [],
    (event) => events.push(event),
  );
  await agent.prompt("hello");
  // The run is over: the follow-up starts a run of its own, so it must not
  // carry the stamp (the UI renders it as a turn row of its own).
  agent.promptWhileRunning("again");
  await waitFor(
    () => events.filter((e) => e.type === "agent_end").length === 2,
    "the second run to finish",
  );

  const users = agent.messages.filter((m) => m.role === "user");
  assertEquals(users.length, 2);
  assertEquals(users[1]!.steered, undefined);
  assertEquals(events.filter((e) => e.type === "agent_start").length, 2);
});

// ---- idle compaction (see SessionAgentOptions.idleCompaction) -------------

/** Two large tool turns and no run: a history the pressure threshold would
 * leave alone, so only the idle timer can condense it. */
function idleHistory(): AgentMessage[] {
  return [
    { role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 },
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")]),
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "mock_tool",
      content: [{ type: "text", text: "x".repeat(4000) }],
      isError: false,
      timestamp: 2,
    },
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t2")]),
    {
      role: "toolResult",
      toolCallId: "t2",
      toolName: "mock_tool",
      content: [{ type: "text", text: "y".repeat(4000) }],
      isError: false,
      timestamp: 3,
    },
  ];
}

test("a silent conversation is condensed without waiting for pressure", async () => {
  const { streamFn, calls } = deltaStreamSequence([
    summaryResponse("## Summary\n- condensed"),
  ]);
  const events: ClientEvent[] = [];
  const agent = makeAgent(streamFn, [bigTool], (event) => events.push(event), {
    model: smallWindowModel(),
    messages: idleHistory(),
    compactionPolicy: () => TEST_COMPACTION_POLICY,
    // The history is stamped in the past (timestamps 1-3), so the gap has
    // already elapsed the moment the agent is built.
    idleCompaction: { afterMs: 60_000, minTokens: 500 },
  });
  await waitFor(
    () => agent.messages.some((m) => m.role === "checkpoint"),
    "the idle compaction to insert its checkpoint",
  );
  agent.close();
  assertEquals(calls(), 1);
  // No `messages_checkpoint`: the checkpoint closed the transcript, so there
  // is no message after it to anchor the row to (a client places it by that
  // identity). Stella's conversation stream drops the event anyway — the row
  // is in the next snapshot.
  assertEquals(
    events.filter((e) => e.type === "messages_checkpoint").length,
    0,
  );
  // Nothing was deleted: the summarized turns are still in the transcript,
  // and the model's view starts at the checkpoint. Nothing follows it — the
  // idle path keeps no tail (see IdleCompaction).
  assertEquals(agent.messages[0]!.role, "user");
  assertEquals(agent.messages.length, idleHistory().length + 1);
  assertEquals(agent.messages.at(-1)!.role, "checkpoint");
});

test("the request after an idle compaction carries the checkpoint alone", async () => {
  // What the idle compaction is for: the first request after the silence
  // starts at the checkpoint. No verbatim turn survives it, so no finished
  // turn's tool traffic — or, on a model that requires its reasoning
  // replayed, its thinking — is sent as the context of the next message.
  const base = deltaStreamSequence([
    summaryResponse("## Summary\n- condensed"),
    fauxAssistantMessage([fauxText("ok")]),
  ]);
  const requests: Array<{ messages: AgentMessage[] }> = [];
  const streamFn: StreamFn = (model, context, options) => {
    requests.push({ messages: context.messages as AgentMessage[] });
    return base.streamFn(model, context, options);
  };
  const agent = makeAgent(streamFn, [bigTool], () => {}, {
    model: smallWindowModel(),
    messages: idleHistory(),
    compactionPolicy: () => TEST_COMPACTION_POLICY,
    idleCompaction: { afterMs: 60_000, minTokens: 500 },
  });
  await waitFor(
    () => agent.messages.some((m) => m.role === "checkpoint"),
    "the idle compaction to insert its checkpoint",
  );
  await agent.prompt("続けて");
  agent.close();
  // Two requests: the summary, then the prompt. The second holds the
  // checkpoint (as a user message, see toLlmMessages) and the new prompt —
  // nothing else.
  assertEquals(requests.length, 2);
  const messages = requests[1]!.messages;
  assertEquals(messages.length, 2);
  assertEquals(messages[0]!.role, "user");
  assert(JSON.stringify(messages[0]).includes("condensed"));
  assertEquals(messages[1]!.role, "user");
});

test("a run cancels the pending idle compaction", async () => {
  // The history is stamped in the past, so the timer is already due when the
  // agent is built. A run that starts before it fires cancels it: a
  // checkpoint may not be spliced into a transcript a run is working on.
  const { streamFn } = deltaStreamSequence([
    fauxAssistantMessage([fauxToolCall("mock_tool", {}, "t1")]),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  const agent = makeAgent(streamFn, [mockTool], () => {}, {
    model: smallWindowModel(),
    messages: idleHistory(),
    compactionPolicy: () => TEST_COMPACTION_POLICY,
    // Re-armed from the run's own messages, so it stays in the future while
    // the assertions run.
    idleCompaction: { afterMs: 60_000, minTokens: 500 },
  });
  await agent.prompt("go");
  await agent.waitForIdle();
  // Give the cancelled timer's macrotask a chance to run, had it survived.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assertEquals(
    agent.messages.some((m) => m.role === "checkpoint"),
    false,
    "the run cancelled the timer and re-armed it a full period later",
  );
  agent.close();
});

test("the idle compaction leaves a conversation with nothing to condense alone", async () => {
  // Two short messages: the span selector refuses a head too small to free
  // anything, so no request is spent — and the timer is not re-armed by its
  // own check, so it is not asked again either.
  const { streamFn, calls } = deltaStreamSequence([]);
  const agent = makeAgent(streamFn, [], () => {}, {
    model: smallWindowModel(),
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
      fauxAssistantMessage([fauxText("hello")]),
    ],
    compactionPolicy: () => TEST_COMPACTION_POLICY,
    idleCompaction: { afterMs: 60_000, minTokens: 0 },
  });
  // Give the (already elapsed) timer a chance to fire.
  await new Promise((resolve) => setTimeout(resolve, 50));
  agent.close();
  assertEquals(calls(), 0);
  assertEquals(
    agent.messages.some((m) => m.role === "checkpoint"),
    false,
  );
});

test("an idle conversation below the rule's floor is left alone", async () => {
  // The rule condenses only once the projection is large enough to be worth
  // a summarization call. Below the floor the check returns without asking
  // the model: no request, no checkpoint.
  const { streamFn, calls } = deltaStreamSequence([]);
  const agent = makeAgent(streamFn, [], () => {}, {
    model: smallWindowModel(),
    messages: idleHistory(),
    // A reservation this small puts the pressure threshold (3,960) above the
    // history, so only the idle check could condense it.
    compactionPolicy: () => ({ reservePercent: 1, keepRecentPercent: 2 }),
    idleCompaction: { afterMs: 60_000, minTokens: 3_000 },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  agent.close();
  assertEquals(calls(), 0);
  assertEquals(
    agent.messages.some((m) => m.role === "checkpoint"),
    false,
  );
});

test("the idle compaction condenses the whole view regardless of the policy's share", async () => {
  // The policy keeps 90% of the window (3,600 of 4,000), more than this
  // history holds, so a pressure compaction would refuse to cut anything.
  // The idle check keeps nothing, which is what makes it do work on exactly
  // the histories the window-relative share cannot touch.
  const { streamFn, calls } = deltaStreamSequence([
    summaryResponse("## Summary\n- condensed"),
  ]);
  const agent = makeAgent(streamFn, [bigTool], () => {}, {
    model: smallWindowModel(),
    messages: idleHistory(),
    compactionPolicy: () => ({ reservePercent: 37, keepRecentPercent: 90 }),
    idleCompaction: { afterMs: 60_000, minTokens: 500 },
  });
  await waitFor(
    () => agent.messages.some((m) => m.role === "checkpoint"),
    "the idle compaction to insert its checkpoint",
  );
  agent.close();
  assertEquals(calls(), 1);
  assertEquals(agent.messages.at(-1)!.role, "checkpoint");
});

test("a prompt's file notice reaches the model, not the transcript", async () => {
  // The notice that names the attached files is addressed to the model. It
  // travels in `modelContent`, so the conversation keeps drawing the words
  // the user wrote while the request carries the paths.
  const requests: Array<{ messages: Array<{ content?: unknown }> }> = [];
  const base = streamSequence([fauxAssistantMessage("ok")]);
  const streamFn: StreamFn = (model, context, options) => {
    requests.push(context as never);
    return base(model, context, options);
  };
  const agent = makeAgent(streamFn);
  const files = [
    {
      name: "run.log",
      path: "/home/agent/agents/a1/uploads/1-ab/01-run.log",
      size: 12,
      ref: "uploads/1-ab/01-run.log",
      image: false,
    },
  ];
  agent.promptWhileRunning(
    "このログを見て",
    undefined,
    undefined,
    undefined,
    files,
  );
  await agent.waitForIdle();

  // What the user sees (and what a rewind shows): their own words.
  const shown = agent.messages.find((m) => m.role === "user") as {
    content: Array<{ text: string }>;
    modelContent?: string;
  };
  assertEquals(shown.content[0]!.text, "このログを見て");

  // What the model received: the same words, then the notice.
  const sent = requests[0]!.messages.at(-1) as { content: unknown };
  const text =
    typeof sent.content === "string"
      ? sent.content
      : (sent.content as Array<{ text?: string }>)
          .map((b) => b.text ?? "")
          .join("");
  assert(text.includes("このログを見て"));
  assert(text.includes("[Attached files]"));
  assert(text.includes("/home/agent/agents/a1/uploads/1-ab/01-run.log"));
});

test("a prompt that is only files still reaches the model", async () => {
  // Its visible text is empty, which is a display fact: the turn is real.
  const requests: Array<{ messages: Array<{ content?: unknown }> }> = [];
  const base = streamSequence([fauxAssistantMessage("ok")]);
  const streamFn: StreamFn = (model, context, options) => {
    requests.push(context as never);
    return base(model, context, options);
  };
  const agent = makeAgent(streamFn);
  agent.promptWhileRunning("", undefined, undefined, undefined, [
    {
      name: "run.log",
      path: "/vm/run.log",
      size: 3,
      ref: "uploads/1-ab/01-run.log",
      image: false,
    },
  ]);
  await agent.waitForIdle();

  assertEquals(requests.length, 1);
  const user = agent.messages.find((m) => m.role === "user") as {
    content: Array<{ text: string }>;
  };
  // Nothing to show, and the run happened anyway.
  assertEquals(user.content[0]!.text, "");
});

test("runRoutine: the silence guidance travels in modelContent, not the bubble", async () => {
  const agent = makeAgent(streamSequence([fauxAssistantMessage("all good")]));
  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });

  const stored = agent.messages.find((m) => m.role === "user") as
    | {
        content: string | Array<{ type: string; text?: string }>;
        modelContent?: string;
      }
    | undefined;
  assert(stored !== undefined);
  // The bubble: exactly what the routine says.
  assertEquals(contentText(stored.content), "check the deploy");
  // The model: the routine's instruction plus the guidance the user never
  // reads. `modelContent` is what toLlmMessages sends instead of `content`.
  const modelContent = stored.modelContent ?? "";
  assert(modelContent.startsWith("check the deploy"));
  assert(modelContent.includes(ROUTINE_SILENCE_GUIDANCE));
  assert(!contentText(stored.content).includes("NO_RESPONSE"));
});

test("runRoutine: carries the routine's name on the message", async () => {
  const agent = makeAgent(streamSequence([fauxAssistantMessage("done")]));
  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });
  const stored = agent.messages.find((m) => m.role === "user") as
    | { routine?: string }
    | undefined;
  assertEquals(stored?.routine, "check");
});

test("runRoutine: a silent run leaves no row in the conversation", async () => {
  const agent = makeAgent(streamSequence([fauxAssistantMessage(NO_RESPONSE)]));
  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });

  const messages = agent.messages;
  assertEquals(messages.length, 0);
});

test("runRoutine: a reporting run stays", async () => {
  const agent = makeAgent(
    streamSequence([fauxAssistantMessage("The deploy failed")]),
  );
  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });

  const messages = agent.messages;
  assertEquals(messages.length, 2);
  assertEquals(messages[0]?.role, "user");
  assertEquals(messages[1]?.role, "assistant");
});

test("runRoutine: a message a program sent keeps the run", async () => {
  // Under the scripting tool call the routine speaks from inside `execute`,
  // and the program's result carries the message (see tools/execute.ts).
  // Reading only `send_chat` rows would call this run silent and delete what
  // the user was told.
  const program: Tool = {
    name: "execute",
    label: "Execute",
    description: "Program",
    parameters: object({}),
    execute: () =>
      Promise.resolve({
        content: [
          { type: "text", text: "[result]\nSent the message to the user." },
        ],
        details: {
          timeoutMs: 1,
          calls: [],
          sent: [{ text: "異常なし", attachments: [] }],
        },
      }),
  };
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([fauxToolCall("execute", {})]),
      fauxAssistantMessage(NO_RESPONSE),
    ]),
    [program],
  );
  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });

  // The prompt, the call, its result and the sentinel row stay: the run
  // said something (the sentinel is hidden by the projection, not deleted).
  assertEquals(agent.messages.length, 4);
  assertEquals(
    agent.messages.map((message) => message.role),
    ["user", "assistant", "toolResult", "assistant"],
  );
});

test("runRoutine: a run that narrates through tools and then stays silent leaves no row", async () => {
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage([
        fauxThinking("checking"),
        fauxToolCall("mock_tool", {}),
      ]),
      fauxAssistantMessage(NO_RESPONSE),
    ]),
    [mockTool],
  );
  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });

  // The narration and the tool results are the model's record, and the
  // sentinel is silence: the conversation is back to what it was.
  assertEquals(agent.messages.length, 0);
});

// ---- the reply a notification carries (see RunReply) ----------------------

test("agent_end carries what the run said", async () => {
  // The PWA notification shows the answer instead of "finished": a routine's
  // result, or a long reply, is the case the words matter for.
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([fauxAssistantMessage("3 件直しました。")]),
    [],
    (event) => events.push(event),
  );

  await agent.prompt("直して");

  const ends = events.filter((e) => e.type === "agent_end");
  assertEquals(ends.length, 1);
  const end = ends[0]!;
  assertEquals(
    end.type === "agent_end" ? end.reply : undefined,
    "3 件直しました。",
  );
});

test("a silent run's agent_end carries no reply", async () => {
  // Silence is deliberate (silent-reply.ts): a notification must not print
  // the sentinel as an answer.
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([fauxAssistantMessage(NO_RESPONSE)]),
    [],
    (event) => events.push(event),
  );

  await agent.prompt("check the deploy");

  const end = events.find((e) => e.type === "agent_end");
  assert(end !== undefined);
  assertEquals(end.type === "agent_end" ? end.reply : "missing", undefined);
});

test("runRoutine: a silent run's end is marked so it does not notify", async () => {
  // The run leaves no row, so a "finished" toast would be its only trace:
  // the end is still sent (the client stops drawing the run), marked quiet.
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([fauxAssistantMessage(NO_RESPONSE)]),
    [],
    (event) => events.push(event),
  );

  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });

  const end = events.find((e) => e.type === "agent_end");
  assert(end !== undefined);
  assertEquals(end.type === "agent_end" ? end.silent : undefined, true);
});

test("runRoutine: a reporting run's end is not marked silent", async () => {
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([fauxAssistantMessage("The deploy failed")]),
    [],
    (event) => events.push(event),
  );

  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });

  const end = events.find((e) => e.type === "agent_end");
  assert(end !== undefined);
  assertEquals(end.type === "agent_end" ? end.silent : "missing", undefined);
});

test("a typed silent run is not marked silent", async () => {
  // Only a routine's silence is removed from the conversation; a typed
  // prompt keeps its row, so its end still says the run finished.
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([fauxAssistantMessage(NO_RESPONSE)]),
    [],
    (event) => events.push(event),
  );

  await agent.prompt("check the deploy");

  const end = events.find((e) => e.type === "agent_end");
  assert(end !== undefined);
  assertEquals(end.type === "agent_end" ? end.silent : "missing", undefined);
});

test("runRoutine: a run that dies empty is retried before it counts as silent", async () => {
  // The dead turn's end says nothing, but the run is not over: the restart
  // is what decides whether there is anything to report.
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([
      fauxSilentError(),
      fauxAssistantMessage("The deploy failed"),
    ]),
    [],
    (event) => events.push(event),
  );

  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });

  const ends = events.filter((e) => e.type === "agent_end");
  assertEquals(ends.length, 2);
  assertEquals(ends[0]?.type === "agent_end" ? ends[0].silent : false, true);
  assertEquals(
    ends[1]?.type === "agent_end" ? ends[1].silent : "missing",
    undefined,
  );
  // user, failed turn, retry notification, recovered turn: the report stays.
  assertEquals(agent.messages.length, 4);
});

test("runRoutine: a run retried into silence leaves no row and no notice", async () => {
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([fauxSilentError(), fauxAssistantMessage(NO_RESPONSE)]),
    [],
    (event) => events.push(event),
  );

  await agent.runRoutine("check the deploy", { id: "r1", name: "check" });

  assertEquals(agent.messages.length, 0);
  const ends = events.filter((e) => e.type === "agent_end");
  assertEquals(ends.length, 2);
  for (const end of ends) {
    assertEquals(end.type === "agent_end" ? end.silent : false, true);
  }
});

test("the reply belongs to the run that said it", async () => {
  // A second run that says nothing must not repeat the first one's answer:
  // that is the notification a user reads as "it said the same thing again".
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([
      fauxAssistantMessage("一つ目"),
      fauxAssistantMessage(NO_RESPONSE),
    ]),
    [],
    (event) => events.push(event),
  );

  await agent.prompt("first");
  await agent.prompt("second");

  const replies = events
    .filter((e) => e.type === "agent_end")
    .map((e) => (e.type === "agent_end" ? e.reply : undefined));
  assertEquals(replies, ["一つ目", undefined]);
});

test("titleGeneration: false sends no title request and renames nothing", async () => {
  // A stella conversation is named by its agent: generating a title would
  // spend a request to contradict the name the user chose.
  let calls = 0;
  const streamFn: StreamFn = () => {
    calls++;
    const stream = createAssistantMessageEventStream();
    const message = fauxAssistantMessage("了解しました。");
    stream.push({ type: "start", partial: message });
    stream.end(message);
    return stream;
  };
  const renamed: string[] = [];
  const agent = makeAgent(streamFn, [], () => {}, {
    fastModel: { id: "fast", name: "fast" } as unknown as Model<Api>,
    titleGeneration: false,
    renameSession: (name) => renamed.push(name),
  });

  await agent.prompt("最初のプロンプト");

  assertEquals(renamed, []);
  // One call: the answer. A title request would have been a second.
  assertEquals(calls, 1);
});

test("an abort with no run to end announces nothing", async () => {
  // Closing a session aborts it, and a stop can land just after a run
  // finished. `agent_end` means a run ended, so an idle abort must not
  // produce one: the PWA's notification would report a run that finished —
  // showing the previous run's answer — that never started.
  const events: ClientEvent[] = [];
  const agent = makeAgent(
    streamSequence([fauxAssistantMessage("前の返信")]),
    [],
    (event) => events.push(event),
  );

  await agent.prompt("first");
  agent.abort();
  await agent.waitForIdle();

  assertEquals(events.filter((e) => e.type === "agent_end").length, 1);
});

test("closing a session with a run in flight announces nothing", async () => {
  // The × on a tab closes the session, which aborts the run: the tab that
  // asked is gone, and nothing about it belongs in a notification.
  const { streamFn, calls } = abortAwareStreamFn(["held"]);
  const events: ClientEvent[] = [];
  const agent = makeAgent(streamFn, [], (event) => events.push(event));

  agent.promptWhileRunning("go");
  await waitFor(() => calls() === 1, "the first model call");
  agent.close();
  await agent.waitForIdle();

  assertEquals(events.filter((e) => e.type === "agent_end").length, 0);
});

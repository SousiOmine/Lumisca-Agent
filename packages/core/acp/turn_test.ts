/**
 * The ACP turn runner against a scripted host: remote-session binding
 * (new vs load), config application, the one-time preamble and the
 * recovery recap, streamed updates → StreamEvents, permission → ask hub,
 * and cancel on abort.
 */

import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import type { Model } from "../ai/catalog.ts";
import type {
  StreamEvent,
  StreamOptions,
  StreamRequest,
} from "../ai/transport.ts";
import type { Api } from "../domain/model.ts";
import type { AskAnswer, AskQuestion } from "../shared/mod.ts";
import { fakeModel } from "../test-utils.ts";
import type { AskHub } from "../tools/ask.ts";
import type { AcpSessionHandler } from "./host.ts";
import type { AcpHarnessRecord } from "./store.ts";
import { type AcpTurnDeps, AcpTurnRunner } from "./turn.ts";

/** A scripted stand-in for AcpHost: records the calls the runner makes
 * and serves prompts through the session's registered handler. */
class FakeHost {
  epoch = 1;
  needsRebind = false;
  readonly handlers = new Map<string, AcpSessionHandler>();
  readonly opens: string[] = [];
  readonly loads: string[] = [];
  readonly configs: Array<{ configId: string; value: string }> = [];
  readonly prompts: string[] = [];
  readonly cancels: string[] = [];
  /** What load throws on the next call (a remote the process forgot). */
  loadError: Error | undefined;
  /** Per-prompt behavior; the default answers one text chunk. */
  promptBehavior:
    | ((
        sessionId: string,
        text: string,
        handler: AcpSessionHandler,
      ) => Promise<{ stopReason: string }>)
    | undefined;

  ensure(): Promise<void> {
    return Promise.resolve();
  }
  newSession(cwd: string): Promise<string> {
    this.opens.push(cwd);
    return Promise.resolve(`remote-${this.opens.length}`);
  }
  loadSession(sessionId: string): Promise<void> {
    this.loads.push(sessionId);
    const error = this.loadError;
    if (error !== undefined) {
      this.loadError = undefined;
      return Promise.reject(error);
    }
    return Promise.resolve();
  }
  setConfigOption(
    _sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    this.configs.push({ configId, value });
    return Promise.resolve();
  }
  prompt(sessionId: string, text: string): Promise<{ stopReason: string }> {
    this.prompts.push(text);
    const handler = this.handlers.get(sessionId)!;
    if (this.promptBehavior !== undefined) {
      return this.promptBehavior(sessionId, text, handler);
    }
    handler.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `reply:${text.slice(0, 40)}` },
    });
    return Promise.resolve({ stopReason: "end_turn" });
  }
  cancel(sessionId: string): void {
    this.cancels.push(sessionId);
  }
  register(sessionId: string, handler: AcpSessionHandler): void {
    this.handlers.set(sessionId, handler);
  }
  unregister(sessionId: string): void {
    this.handlers.delete(sessionId);
  }
}

function record(): AcpHarnessRecord {
  return {
    id: "fake",
    name: "Fake",
    command: "fake",
    args: [],
    env: {},
    placement: "server",
    configDefaults: { mode: "work" },
    catalog: {
      models: [{ id: "m1", name: "Model One" }],
      authMethods: [],
      modelOptionId: "model",
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          values: [{ value: "work", name: "Work" }],
        },
        {
          id: "thought_level",
          name: "Thinking",
          category: "thought_level",
          values: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
    },
  };
}

interface Fixture {
  runner: AcpTurnRunner;
  host: FakeHost;
  asks: Array<{ id: string; questions: AskQuestion[] }>;
  answers: AskAnswer[];
  stored: Record<string, string>;
  saved: Record<string, string>;
  setStored(map: Record<string, string>): void;
}

/** A runner over a FakeHost; `stored` is what the session row carries. */
function fixture(
  options: {
    stored?: Record<string, string>;
    promptBehavior?: FakeHost["promptBehavior"];
    answerDelayMs?: number;
  } = {},
): Fixture {
  const host = new FakeHost();
  if (options.promptBehavior !== undefined) {
    host.promptBehavior = options.promptBehavior;
  }
  const asks: Fixture["asks"] = [];
  const answers: AskAnswer[] = [];
  const saved: Record<string, string> = {};
  let stored = options.stored ?? {};
  const ask = {
    ask(id: string, questions: AskQuestion[]): Promise<AskAnswer[]> {
      asks.push({ id, questions });
      return new Promise((resolve) =>
        setTimeout(() => resolve(answers), options.answerDelayMs ?? 0),
      );
    },
    answer: () => {},
    pendingQuestions: () => [],
    rejectAll: () => {},
  } as unknown as AskHub;
  const deps: AcpTurnDeps = {
    harness: (id) => (id === "fake" ? record() : undefined),
    hosts: { host: () => host } as unknown as AcpTurnDeps["hosts"],
    machine: () => undefined,
    ask,
    cwd: () => "/tmp/work",
    preamble: () => "PREAMBLE",
    storedSessions: () => stored,
    saveSession: (providerId, acpSessionId) => {
      saved[providerId] = acpSessionId;
    },
    harnessMissing: () => "harness missing",
    machineMissing: () => "machine missing",
    permissionText: () => "permission?",
    signInRequired: (record) => `sign in with ${record.name}`,
    permissionTimeoutMs: 50,
  };
  return {
    runner: new AcpTurnRunner("session-1", deps),
    host,
    asks,
    answers,
    stored,
    saved,
    setStored(map) {
      stored = map;
    },
  };
}

const MODEL = fakeModel("m1", {
  provider: "acp:fake",
  api: "acp" as Api,
  thinkingLevelMap: { high: "high" },
}) as Model<Api>;

function context(text: string, thinkingLevel?: "high"): StreamRequest {
  return {
    messages: [{ role: "user", content: text }],
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  };
}

/** Drain a stream into its events. */
async function collect(
  runner: AcpTurnRunner,
  request: StreamRequest,
  options?: StreamOptions,
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of runner.stream(MODEL, request, options)) {
    events.push(event);
  }
  return events;
}

test("acp turn: a first prompt binds a remote session, applies config and carries the preamble", async () => {
  const f = fixture();
  const events = await collect(f.runner, context("hi", "high"));

  // session/new, then config (model + mode default + mapped thinking),
  // then the prompt.
  assertEquals(f.host.opens, ["/tmp/work"]);
  assertEquals(f.host.loads, []);
  assertEquals(f.host.configs, [
    { configId: "model", value: "m1" },
    { configId: "mode", value: "work" },
    { configId: "thought_level", value: "high" },
  ]);
  assertEquals(f.host.prompts.length, 1);
  assert(f.host.prompts[0]!.startsWith("PREAMBLE"), f.host.prompts[0]!);
  assert(f.host.prompts[0]!.includes("hi"), f.host.prompts[0]!);
  // The remote id reached the session row.
  assertEquals(f.saved["acp:fake"], "remote-1");
  // The stream: one chunk, then done(stop).
  const types = events.map((event) => event.type);
  assertEquals(types, ["text_delta", "done"]);
  assertEquals(
    (events[0] as { delta: string }).delta.startsWith("reply:"),
    true,
  );

  // The next turn sends just the prompt — no preamble, no re-bind, and
  // the remote's own reply is not echoed back to it.
  await collect(f.runner, {
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "reply:hi" },
      { role: "user", content: "again" },
    ],
  });
  assertEquals(f.host.opens, ["/tmp/work"]);
  assertEquals(f.host.prompts[1], "again");
});

test("acp turn: a stored remote id is loaded, and a refused load recovers with a recap", async () => {
  // Load succeeds: no new session, no preamble, no recap.
  const loaded = fixture({ stored: { "acp:fake": "remote-9" } });
  await collect(loaded.runner, context("next"));
  assertEquals(loaded.host.loads, ["remote-9"]);
  assertEquals(loaded.host.opens, []);
  assertEquals(loaded.host.prompts, ["next"]);

  // Load fails: a fresh remote session takes over, told what it missed —
  // the preamble AND the transcript recap, then the prompt.
  const recovered = fixture({ stored: { "acp:fake": "remote-9" } });
  recovered.host.loadError = new Error("session not found");
  const events = await collect(recovered.runner, {
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi there" },
      { role: "user", content: "where were we" },
    ],
  });
  assertEquals(recovered.host.loads, ["remote-9"]);
  assertEquals(recovered.host.opens, ["/tmp/work"]);
  assertEquals(recovered.saved["acp:fake"], "remote-1");
  const prompt = recovered.host.prompts[0]!;
  assert(prompt.startsWith("PREAMBLE"), prompt);
  assert(prompt.includes("continued from an earlier session"), prompt);
  assert(prompt.includes("where were we"), prompt);
  assertEquals(events.at(-1)?.type, "done");
});

test("acp turn: a permission request becomes a question and its answer selects the option", async () => {
  const f = fixture();
  f.answers.push({ id: "permission", values: ["Allow once"] });
  f.host.promptBehavior = async (sessionId, _text, handler) => {
    const outcome = (await handler.request!("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc-9", title: "Run rm -rf?" },
      options: [
        { optionId: "yes", name: "Allow once", kind: "allow_once" },
        { optionId: "no", name: "Refuse", kind: "reject_once" },
      ],
    })) as { outcome: { outcome: string; optionId?: string } };
    handler.update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `outcome:${outcome.outcome.optionId ?? outcome.outcome.outcome}`,
      },
    });
    return { stopReason: "end_turn" };
  };
  const events = await collect(f.runner, context("do it"));

  // One question, the ACP options as its labels, the ask id tied to the
  // tool call; the question text comes from the localized title builder.
  assertEquals(f.asks.length, 1);
  assertEquals(f.asks[0]!.id, "acp-tc-9");
  assertEquals(f.asks[0]!.questions.length, 1);
  assertEquals(f.asks[0]!.questions[0]!.question, "permission?");
  assertEquals(
    f.asks[0]!.questions[0]!.options.map((option) => option.label),
    ["Allow once", "Refuse"],
  );
  const text = (events[0] as { delta: string }).delta;
  assert(text.includes("outcome:yes"), text);
});

test("acp turn: an unanswered permission is refused after the timeout", async () => {
  // The answer lands after the 50 ms timeout: the race refuses first.
  const f = fixture({ answerDelayMs: 150 });
  let answered: unknown;
  f.host.promptBehavior = async (sessionId, _text, handler) => {
    answered = await handler.request!("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc-1", title: "Allow?" },
      options: [
        { optionId: "yes", name: "Allow once", kind: "allow_once" },
        { optionId: "no", name: "Refuse", kind: "reject_once" },
      ],
    });
    return { stopReason: "end_turn" };
  };
  await collect(f.runner, context("do it"));
  // Nobody answered in permissionTimeoutMs: the reject option went back.
  assertEquals(
    (answered as { outcome: { outcome: string; optionId: string } }).outcome,
    { outcome: "selected", optionId: "no" },
  );
});

test("acp turn: abort sends session/cancel and the partial text stays", async () => {
  const f = fixture();
  f.host.promptBehavior = async (sessionId, _text, handler) => {
    handler.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "partial" },
    });
    // The prompt resolves only when cancelled.
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (f.host.cancels.includes(sessionId)) {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });
    return { stopReason: "cancelled" };
  };
  const controller = new AbortController();
  const collecting = collect(f.runner, context("hang"), {
    signal: controller.signal,
  });
  // The first chunk must have arrived before the abort.
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const events = await collecting;

  assertEquals(f.host.cancels, ["remote-1"]);
  assertEquals(events[0]?.type, "text_delta");
  const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
  assertEquals(done.type, "done");
  assertEquals(done.message.stopReason, "aborted");
});

test("acp turn: a dead process re-binds once and the prompt still lands", async () => {
  const f = fixture({ stored: { "acp:fake": "remote-9" } });
  let calls = 0;
  f.host.promptBehavior = async () => {
    calls++;
    if (calls === 1) throw new Error("the agent closed its output");
    return { stopReason: "end_turn" };
  };
  // The first call kills the fake's own view of the world before throwing.
  const original = f.host.promptBehavior;
  f.host.promptBehavior = async (id, text, handler) => {
    if (calls === 0) f.host.needsRebind = true;
    return original!(id, text, handler);
  };
  const events = await collect(f.runner, context("retry me"));

  // Re-bound: load was tried again on the respawned process.
  assertEquals(f.host.loads, ["remote-9", "remote-9"]);
  assertEquals(f.host.prompts, ["retry me", "retry me"]);
  assertEquals(events.at(-1)?.type, "done");
});

test("acp turn: a gone harness fails the turn cleanly", async () => {
  const f = fixture();
  const events: StreamEvent[] = [];
  for await (const event of f.runner.stream(
    fakeModel("m1", { provider: "acp:gone", api: "acp" as Api }) as Model<Api>,
    context("hi"),
  )) {
    events.push(event);
  }
  assertEquals(events.length, 1);
  assertEquals(events[0]?.type, "error");
  assertEquals(
    (events[0] as { errorMessage: string }).errorMessage,
    "harness missing",
  );
});

test("acp turn: an auth-shaped failure surfaces the sign-in hint", async () => {
  const f = fixture();
  f.host.promptBehavior = () =>
    Promise.reject(new Error("agent error: 401 Unauthorized"));
  const events: StreamEvent[] = [];
  for await (const event of f.runner.stream(MODEL, context("hi"))) {
    events.push(event);
  }
  assertEquals(events.length, 1);
  assertEquals(events[0]?.type, "error");
  assertEquals(
    (events[0] as { errorMessage: string }).errorMessage,
    "sign in with Fake",
  );
});

test("acp turn: a non-auth failure surfaces the raw message", async () => {
  const f = fixture();
  f.host.promptBehavior = () =>
    Promise.reject(new Error("the agent closed its output"));
  const events: StreamEvent[] = [];
  for await (const event of f.runner.stream(MODEL, context("hi"))) {
    events.push(event);
  }
  assertEquals(events.at(-1)?.type, "error");
  assertEquals(
    (events.at(-1) as { errorMessage: string }).errorMessage,
    "the agent closed its output",
  );
});

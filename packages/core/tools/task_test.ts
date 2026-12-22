import { test } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir as osTmpdir } from "node:os";
import { join, join as pathJoin } from "node:path";
import type { Api, Model, StreamFn } from "@lumisca/core";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  forTestingCore,
} from "@lumisca/core";
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { NotificationPayload } from "../ai/notification.ts";
import { createBrowserTools } from "../browser/tools.ts";
import type { BrowserBackend } from "../browser/types.ts";
import type { ClientEvent } from "../domain/event.ts";
import type { Workspace } from "../domain/workspace.ts";
import { McpAttachment } from "../mcp/attachment.ts";
import { parseMcpConfig } from "../mcp/config.ts";
import { McpManager } from "../mcp/manager.ts";
import { CoreError, type LumiscaCore } from "../mod.ts";
import { object, type Tool } from "../ports/tool.ts";
import { createAgentRepo } from "../session/agents.ts";
import { createMessageRepo } from "../session/messages.ts";
import { contentText } from "../shared/content.ts";
import {
  type ThinkingLevel,
  TOOL_BROWSER_OPEN,
  TOOL_CALL,
  TOOL_SEARCH,
} from "../shared/mod.ts";
import type { SkillDef } from "../skills/discover.ts";
import { promptSession, removeDirRetry } from "../test-utils.ts";
import { SessionToolRegistries } from "./registries.ts";
import { ToolRegistry } from "./registry.ts";
import {
  createSendMessageTool,
  createTaskOutputTool,
  createTaskTool,
} from "./task.ts";
import { MAX_SUBAGENTS, TaskHub } from "./task-hub.ts";
import { hostBackends } from "./toolsets.ts";

function makeWorkspace(root: string): Workspace {
  return {
    id: "ws",
    name: "ws",
    folders: [root],
    createdAt: Date.now(),
    chat: false,
  };
}

/** A stream function that never settles: sub-agents stay running until the
 * test tears the hub down. */
const hangingStream: StreamFn = () => createAssistantMessageEventStream();

interface HubFixture {
  core: LumiscaCore;
  events: ClientEvent[];
  root: string;
  hub: TaskHub;
  model: Model<Api>;
}

/** A hub with the given stream function, a real model from the faux
 * provider, and a recording event sink. `backoffSleep` replaces the retry
 * backoff: a test that only checks the retry *happened* skips the wait (the
 * delay math has its own suite in ai/rate-limit_test.ts). */
function makeHub(
  streamFn: StreamFn = hangingStream,
  backoffSleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
): HubFixture {
  const faux = fauxProvider();
  const core = forTestingCore([faux.provider]);
  const model = core.models.getModel(faux.provider.id, faux.getModel().id)!;
  const events: ClientEvent[] = [];
  const root = fsSync.mkdtempSync(pathJoin(osTmpdir(), "lumisca-task-"));
  // The hub writes its sub-agents to the store: the session row their rows
  // point at, and the main agent they hang under, have to exist.
  core.db.db.exec(
    "INSERT INTO workspaces (id, name, created_at) VALUES ('w', 'w', 0);" +
      "INSERT INTO sessions " +
      "(id, workspace_id, name, model_provider, model_id, created_at, updated_at) " +
      "VALUES ('session-1', 'w', 's', 'faux', 'model', 0, 0);" +
      "INSERT INTO agents (id, session_id, parent_id, kind, depth, created_at) " +
      "VALUES ('main-1', 'session-1', NULL, 'main', 0, 0)",
  );
  const hub = new TaskHub({
    sessionId: "session-1",
    mainAgentId: "main-1",
    agents: createAgentRepo(core.db),
    messages: createMessageRepo(core.db),
    resolveRuntime: () => ({
      backends: hostBackends(makeWorkspace(root)),
      model,
      thinkingLevel: "off",
      eval: true,
      skills: () => [],
    }),
    streamFn,
    backoffSleep,
    emit: (event) => events.push(event),
  });
  return { core, events, root, hub, model };
}

/** The retry backoff never waits: the assertions are about *whether* a
 * retry happened, not how long it slept. */
const instantSleep = () => Promise.resolve();

/** A hub whose sub-agents stream from the scripted faux responses. `eval`
 * says whether they get the eval tool — false is the stella case (the tool
 * runs in the server process, outside the machine). */
function makeScriptedHub(
  options: { eval?: boolean; skills?: () => SkillDef[] } = {},
) {
  const faux = fauxProvider();
  const core = forTestingCore([faux.provider]);
  const model = core.models.getModel(faux.provider.id, faux.getModel().id)!;
  const streamFn = core.models.models.streamFn();
  const events: ClientEvent[] = [];
  const root = fsSync.mkdtempSync(pathJoin(osTmpdir(), "lumisca-task-"));
  // The hub writes its sub-agents to the store: the session row their rows
  // point at, and the main agent they hang under, have to exist.
  core.db.db.exec(
    "INSERT INTO workspaces (id, name, created_at) VALUES ('w', 'w', 0);" +
      "INSERT INTO sessions " +
      "(id, workspace_id, name, model_provider, model_id, created_at, updated_at) " +
      "VALUES ('session-1', 'w', 's', 'faux', 'model', 0, 0);" +
      "INSERT INTO agents (id, session_id, parent_id, kind, depth, created_at) " +
      "VALUES ('main-1', 'session-1', NULL, 'main', 0, 0)",
  );
  const hub = new TaskHub({
    sessionId: "session-1",
    mainAgentId: "main-1",
    agents: createAgentRepo(core.db),
    messages: createMessageRepo(core.db),
    resolveRuntime: () => ({
      backends: hostBackends(makeWorkspace(root)),
      model,
      thinkingLevel: "off",
      eval: options.eval ?? true,
      skills: options.skills ?? (() => []),
    }),
    streamFn,
    emit: (event) => events.push(event),
  });
  return { faux, core, events, root, hub };
}

/** In-memory browser backend recording opens (only open is reachable in
 * these tests — the tools are exercised through browser_open only). */
class FakeBrowserBackend implements BrowserBackend {
  opens: Array<{ url: string; width?: number; height?: number }> = [];

  open(options: { url: string; width?: number; height?: number }) {
    this.opens.push(options);
    return Promise.resolve({
      url: options.url,
      title: "Lab",
      readyState: "complete",
    });
  }
  observe(): Promise<never> {
    throw new Error("unused");
  }
  act(): Promise<never> {
    throw new Error("unused");
  }
  wait(): Promise<never> {
    throw new Error("unused");
  }
  screenshot(): Promise<never> {
    throw new Error("unused");
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** Poll until `predicate` holds (bounded so a hang fails the test). */
async function waitFor(
  predicate: () => boolean,
  what: string,
  timeoutMs = 15000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A stream function that fails the first call with a provider rate-limit
 * (429) error, then succeeds — exercising the sub-agent's backoff retry. */
function rateLimitThenOk(): StreamFn {
  let calls = 0;
  return () => {
    const stream = createAssistantMessageEventStream();
    if (calls++ < 1) {
      stream.push({
        type: "error",
        errorMessage: "OpenAI API error (429): rate_limit_exceeded",
        errorRetryable: true,
      });
      stream.end();
      return stream;
    }
    stream.push({ type: "start", partial: fauxAssistantMessage("") });
    stream.push({ type: "text_delta", delta: "done" });
    // The agent reads the final message from the done event; `end` only
    // closes the stream.
    stream.push({ type: "done", message: fauxAssistantMessage("done") });
    stream.end();
    return stream;
  };
}

test("sub-agent retries a rate-limited turn then succeeds", async () => {
  const { hub, events, core } = makeHub(rateLimitThenOk(), instantSleep);
  const info = hub.spawn("main-1", 0, "general", "desc", "prompt");
  await waitFor(() => hub.list()[0]?.status === "finished", "task finish");
  assertEquals(hub.list()[0]?.status, "finished");
  const end = events.find((e) => e.type === "task_end");
  assertEquals(end?.status, "finished");

  // The store holds the answer, not the error turn the retry dropped.
  const stored = createMessageRepo(core.db).listMessages(info.agentId);
  assertEquals(stored.filter((m) => m.role === "assistant").length, 1);
  const lastStored = stored.at(-1)!;
  if (lastStored.role !== "assistant")
    throw new Error("the store must end with the reply");
  assertEquals(contentText(lastStored.content), "done");
});

/** A stream function that drops its first call mid-response (after partial
 * text), then continues — the shape observed when a gateway cut a long
 * sub-agent report. Records each call's request so the continuation prompt
 * can be asserted. */
function interruptedThenOk(): { streamFn: StreamFn; requests: unknown[][] } {
  const requests: unknown[][] = [];
  let calls = 0;
  const streamFn: StreamFn = (_model, context) => {
    requests.push(context.messages as unknown[]);
    const stream = createAssistantMessageEventStream();
    if (calls++ < 1) {
      stream.push({ type: "start", partial: fauxAssistantMessage("") });
      stream.push({ type: "text_delta", delta: "partial report body" });
      stream.push({
        type: "error",
        errorMessage: "Failed to process successful response",
        errorDetail:
          "status 200; cause Error: error reading a body from connection",
      });
      stream.end();
      return stream;
    }
    stream.push({ type: "start", partial: fauxAssistantMessage("") });
    stream.push({ type: "text_delta", delta: "continued report" });
    stream.end(fauxAssistantMessage("partial report body continued report"));
    return stream;
  };
  return { streamFn, requests };
}

test("sub-agent continues after a transport cut instead of dying", async () => {
  const { streamFn, requests } = interruptedThenOk();
  const { hub } = makeHub(streamFn, instantSleep);
  hub.spawn("main-1", 0, "explore", "desc", "prompt");
  await waitFor(() => hub.list()[0]?.status === "finished", "task finish");
  assertEquals(hub.list()[0]?.status, "finished");
  // The retry kept the partial answer and asked the model to resume.
  assertEquals(requests.length, 2);
  const second = JSON.stringify(requests[1]);
  assertEquals(second.includes("partial report body"), true);
  assertEquals(second.includes("cut off"), true);
  assertEquals(second.includes("Continue from where it stopped"), true);
});

test("a permanent sub-agent failure is not retried", async () => {
  let calls = 0;
  const streamFn: StreamFn = () => {
    calls++;
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: fauxAssistantMessage("") });
    stream.push({
      type: "error",
      errorMessage: "Provider is not configured: openai",
    });
    stream.end();
    return stream;
  };
  const { hub } = makeHub(streamFn);
  hub.spawn("main-1", 0, "explore", "desc", "prompt");
  await waitFor(() => hub.list()[0]?.status === "failed", "task failure");
  assertEquals(hub.list()[0]?.status, "failed");
  assertEquals(calls, 1);
});

test("a failed sub-agent's notification keeps its partial output", async () => {
  const streamFn: StreamFn = () => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: fauxAssistantMessage("") });
    stream.push({ type: "text_delta", delta: "found the route table" });
    stream.push({
      type: "error",
      errorMessage: "invalid api key",
    });
    stream.end();
    return stream;
  };
  const delivered: Array<{ title: string; body: string }> = [];
  const { hub } = makeHub(streamFn);
  hub.setParentDelivery({
    isActive: () => true,
    deliver: (payload) =>
      delivered.push({ title: payload.title, body: payload.body }),
  });
  hub.spawn("main-1", 0, "explore", "desc", "prompt");
  await waitFor(() => hub.list()[0]?.status === "failed", "task failure");
  await waitFor(() => delivered.length > 0, "notification");
  assertEquals(delivered[0]!.title.includes("failed"), true);
  assertEquals(delivered[0]!.body.includes("invalid api key"), true);
  assertEquals(delivered[0]!.body.includes("found the route table"), true);
});

/** Concatenate the text blocks of a message (works on the agent's message
 * union, which mixes content-carrying and non-content variants). */
function messageText(message: unknown): string {
  const m = message as {
    role?: string;
    title?: string;
    body?: string;
    content?: unknown;
  };
  if (m.role === "notification") {
    return (m.body?.length ?? 0) > 0
      ? `${m.title}\n${m.body}`
      : (m.title ?? "");
  }
  const content = m.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => (b as { type?: string }).type === "text")
    .map((b) => (b as { text?: string }).text ?? "")
    .join("");
}

// --- hub: spawn and lifecycle -------------------------------------------------

test("spawn returns a running snapshot immediately and emits task_start", () => {
  const { events, hub } = makeHub();
  try {
    const info = hub.spawn("main-1", 0, "explore", "調査", "Do research");
    assertEquals(info.agentId, "agent_1");
    assertEquals(info.parentAgentId, "main-1");
    assertEquals(info.subagentType, "explore");
    assertEquals(info.status, "running");
    assert(info.startedAt > 0, "startedAt missing");
    assertEquals(events.filter((e) => e.type === "task_start").length, 1);
    const start = events.find((e) => e.type === "task_start")!;
    assertEquals(start.agentId, "agent_1");
    assertEquals(start.subagentType, "explore");
    assertEquals(start.description, "調査");
  } finally {
    hub.close();
  }
});

test("the sub-agent runtime is resolved at spawn time", () => {
  const { events, hub, model, root } = makeHub();
  try {
    // The resolver (refreshed on every session open) is read per spawn, so
    // model/thinking-level changes apply to new sub-agents without waiting
    // for a session rebuild.
    let resolutions = 0;
    let level: ThinkingLevel = "off";
    hub.setRuntimeResolver(() => {
      resolutions++;
      return {
        backends: hostBackends(makeWorkspace(root)),
        model,
        thinkingLevel: level,
        eval: true,
        skills: () => [],
      };
    });
    hub.spawn("main-1", 0, "explore", "調査", "Do research");
    level = "high";
    hub.spawn("main-1", 0, "explore", "調査2", "Do research");
    assertEquals(resolutions, 2);
    assertEquals(events.filter((e) => e.type === "task_start").length, 2);
  } finally {
    hub.close();
  }
});

test("the per-session concurrency limit is enforced", () => {
  const { hub } = makeHub();
  try {
    for (let i = 0; i < MAX_SUBAGENTS; i++) {
      hub.spawn("main-1", 0, "explore", `job ${i}`, "work");
    }
    let message = "";
    try {
      hub.spawn("main-1", 0, "explore", "one too many", "work");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assert(message.includes("Too many agents running"), message);
  } finally {
    hub.close();
  }
});

test("close aborts every running sub-agent and settles waiters", async () => {
  const { events, hub } = makeHub();
  const info = hub.spawn("main-1", 0, "explore", "調査", "Do research");
  // A waiter registered before the close receives the aborted snapshot
  // instead of hanging.
  const waited = hub.wait(info.agentId, "main-1", 300);
  hub.close();
  const snapshot = await waited;
  assertEquals(snapshot.status, "aborted");
  assertEquals(hub.list()[0]!.status, "aborted");
  assertEquals(
    events.filter((e) => e.type === "task_end" && e.status === "aborted")
      .length,
    1,
  );
});

// --- hub: send_message (mesh) --------------------------------------------------

test("send_message rejects unknown, finished, and parentless targets", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    assertThrowsCoreError(
      () => hub.sendMessage("main-1", "agent_9", "hi", "hello"),
      "Unknown agent: agent_9. Known agents: main-1",
      "not_found",
    );

    // The main agent has no parent to address.
    assertThrowsCoreError(
      () => hub.sendMessage("main-1", "parent", "hi", "hello"),
      "The main agent has no parent",
      "invalid",
    );

    // A finished sub-agent no longer accepts messages.
    faux.setResponses([fauxAssistantMessage("done")]);
    const info = hub.spawn("main-1", 0, "explore", "調査", "Do research");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertThrowsCoreError(
      () => hub.sendMessage("main-1", info.agentId, "hi", "hello"),
      "Agent is not active: agent_1 (finished)",
      "unavailable",
    );
  } finally {
    hub.close();
  }
});

test("send_message delivers to the parent and to a running sub-agent", () => {
  const { hub } = makeHub();
  const received: NotificationPayload[] = [];
  hub.setParentDelivery({
    isActive: () => true,
    deliver: (payload) => received.push(payload),
  });
  try {
    const info = hub.spawn("main-1", 0, "general", "調査", "Do research");

    // Sub-agent → parent (the "parent" alias resolves to the main agent).
    const toParent = hub.sendMessage(
      info.agentId,
      "parent",
      "need input",
      "Which file?",
    );
    assertEquals(toParent.deliveredTo, "main-1");
    assertEquals(received, [
      {
        kind: "message",
        title: "[Message from agent_1 (need input)]",
        body: "Which file?",
        status: "neutral",
      },
    ]);

    // Main agent → running sub-agent: steered into its loop.
    const toSub = hub.sendMessage(
      "main-1",
      info.agentId,
      "hint",
      "Look at src/",
    );
    assertEquals(toSub.deliveredTo, "agent_1");
  } finally {
    hub.close();
  }
});

// --- hub: task_output wait ------------------------------------------------------

test("wait returns the current state on timeout", async () => {
  const { hub } = makeHub();
  try {
    const info = hub.spawn("main-1", 0, "explore", "調査", "Do research");
    const before = Date.now();
    const snapshot = await hub.wait(info.agentId, "main-1", 0.3);
    assert(Date.now() - before >= 250, "wait did not honor the timeout");
    assertEquals(snapshot.status, "running");
  } finally {
    hub.close();
  }
});

test("wait rejects when the caller's run aborts", async () => {
  const { hub } = makeHub();
  try {
    const info = hub.spawn("main-1", 0, "explore", "調査", "Do research");

    // An already-aborted signal settles immediately.
    const aborted = new AbortController();
    aborted.abort();
    await assertRejects(
      () => hub.wait(info.agentId, "main-1", 30, aborted.signal),
      CoreError,
      "Cancelled while waiting for agent_1",
    );

    // An abort mid-wait settles the pending wait.
    const controller = new AbortController();
    const waiting = hub.wait(info.agentId, "main-1", 30, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await assertRejects(
      () => waiting,
      CoreError,
      "Cancelled while waiting for agent_1",
    );
  } finally {
    hub.close();
  }
});

test("wait on a finished task resolves immediately with the result", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    faux.setResponses([fauxAssistantMessage("Answer: 42")]);
    const info = hub.spawn("main-1", 0, "general", "調査", "Do research");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    const snapshot = await hub.wait(info.agentId, "main-1", 30);
    assertEquals(snapshot.status, "finished");
    assert(snapshot.text.includes("Answer: 42"), snapshot.text);
  } finally {
    hub.close();
  }
});

// --- sub-agent tool sets (depth / type gating) -----------------------------------

test("a general sub-agent can delegate once more, but not beyond the depth limit", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    // Depth-1 general agent: has the task tool; its first turn spawns a
    // grandchild (depth 2), which answers; the agent wraps up and finally
    // reacts to the grandchild's completion notification (a fourth turn).
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Delegating deeper."),
        fauxToolCall("task", {
          subagent_type: "explore",
          description: "深掘り",
          prompt: "Look deeper",
        }),
      ]),
      fauxAssistantMessage("Deep answer."),
      fauxAssistantMessage("All done."),
      fauxAssistantMessage("Received the deep answer."),
    ]);
    hub.spawn("main-1", 0, "general", "調査", "Do research");
    await waitFor(() => hub.list().length === 2, "grandchild spawn");
    await waitFor(
      () => hub.list().every((t) => t.status === "finished"),
      "chain finish",
    );
    const [newest] = hub.list();
    assertEquals(newest!.agentId, "agent_2");
    assertEquals(newest!.parentAgentId, "agent_1");
  } finally {
    hub.close();
  }
});

test("a depth-2 agent has no task tool: the call fails instead of spawning", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    // Spawned at parent depth 1, so its own depth is 2 (the limit).
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Trying to delegate."),
        fauxToolCall("task", {
          subagent_type: "explore",
          description: "さらに深く",
          prompt: "Go deeper",
        }),
      ]),
      fauxAssistantMessage("Delegation failed."),
    ]);
    hub.spawn("main-1", 1, "general", "調査", "Do research");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list().length, 1, "a grandchild was spawned");
    const snapshot = hub.list()[0]!;
    assert(snapshot.text.includes("Delegation failed."), snapshot.text);
  } finally {
    hub.close();
  }
});

test("an explore sub-agent has no task tool", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Trying to delegate."),
        fauxToolCall("task", {
          subagent_type: "explore",
          description: "委譲",
          prompt: "Do it",
        }),
      ]),
      fauxAssistantMessage("Delegation failed."),
    ]);
    hub.spawn("main-1", 0, "explore", "調査", "Do research");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list().length, 1, "a sub-agent was spawned");
  } finally {
    hub.close();
  }
});

// --- tools: validation -----------------------------------------------------------

test("the task tool rejects an unknown subagent type", () => {
  const { hub } = makeHub();
  try {
    const tool = createTaskTool(hub, "main-1", 0);
    assertThrowsCoreError(
      () =>
        tool.execute(
          "1",
          {
            subagent_type: "intern" as "explore",
            description: "調査",
            prompt: "Do research",
          },
          undefined,
        ),
      "subagent_type must be one of general, explore (got intern)",
      "invalid",
    );
  } finally {
    hub.close();
  }
});

test("the task_output tool validates timeout_sec and unknown ids", async () => {
  const { hub } = makeHub();
  try {
    const tool = createTaskOutputTool(hub, "main-1");

    await assertRejects(
      () =>
        tool.execute("1", { agent_id: "agent_1", timeout_sec: 0 }, undefined),
      CoreError,
      "timeout_sec must be an integer between 1 and 300",
    );
    await assertRejects(
      () => tool.execute("2", { agent_id: "agent_9" }, undefined),
      CoreError,
      "Unknown agent: agent_9. Known agents: main-1",
    );
  } finally {
    hub.close();
  }
});

test("the send_message tool reports the delivery target", () => {
  const { hub } = makeHub();
  const received: NotificationPayload[] = [];
  hub.setParentDelivery({
    isActive: () => true,
    deliver: (payload) => received.push(payload),
  });
  try {
    hub.spawn("main-1", 0, "explore", "調査", "Do research");
    const tool = createSendMessageTool(hub, "agent_1");
    const result = tool.execute(
      "1",
      {
        to: "parent",
        summary: "question",
        message: "Where?",
      },
      undefined,
    );
    return result.then((r) => {
      assertEquals(r.details.to, "main-1");
      assertEquals(received[0], {
        kind: "message",
        title: "[Message from agent_1 (question)]",
        body: "Where?",
        status: "neutral",
      });
    });
  } finally {
    hub.close();
  }
});

/** Assert that `fn` throws a CoreError with the expected message and kind. */
function assertThrowsCoreError(
  fn: () => void,
  message: string,
  kind: string,
): void {
  try {
    fn();
    assert(false, `expected an error: ${message}`);
  } catch (error) {
    assertEquals(
      error instanceof Error ? error.message : String(error),
      message,
    );
    assertEquals((error as { kind?: string }).kind, kind);
  }
}

// --- end to end: the parent agent ------------------------------------------------

test("a task runs in the background and its completion reaches the parent", async () => {
  const faux = fauxProvider();
  const core = forTestingCore([faux.provider]);
  const events: ClientEvent[] = [];
  const unsubscribe = core.subscribe((event) => events.push(event));
  const root = await fsp.mkdtemp(pathJoin(osTmpdir(), "lumisca-task-e2e-"));
  try {
    const ws = await core.services.workspaces.create("ws", [root]);
    const session = await core.services.sessions.createSession({
      workspaceId: ws.id,
      modelProvider: faux.provider.id,
      modelId: faux.getModel().id,
    });

    // Turn 1: the parent delegates. The sub-agent answers (it streams first:
    // its request is issued inside the task tool, before the parent's next
    // turn); turn 2 wraps the parent run up; turn 3 reacts to the
    // completion notification (steered in, or a fresh run if already idle).
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Delegating."),
        fauxToolCall("task", {
          subagent_type: "general",
          description: "調査",
          prompt: "Find the answer",
        }),
      ]),
      fauxAssistantMessage("Answer: 42"),
      fauxAssistantMessage("Launched."),
      fauxAssistantMessage("The task finished."),
    ]);
    await promptSession(core, session.id, "Do the research in the background");

    const agent = core.services.sessions.getAgent(session.id)!;
    await waitFor(
      () => agent.messages.some((m) => messageText(m) === "The task finished."),
      "the parent's reaction to the completion",
    );
    const transcript = agent.messages.map(messageText);
    assert(
      transcript.some(
        (t) =>
          t.startsWith("[Task agent_1 (調査) finished]") &&
          t.includes("Answer: 42"),
      ),
      `completion notification missing: ${JSON.stringify(transcript)}`,
    );
    assert(
      events.some((e) => e.type === "task_start" && e.agentId === "agent_1"),
      "task_start missing",
    );
    assert(
      events.some(
        (e) =>
          e.type === "task_end" &&
          e.agentId === "agent_1" &&
          e.status === "finished",
      ),
      "task_end missing",
    );
    assert(
      events.some((e) => e.type === "task_delta" && e.agentId === "agent_1"),
      "task_delta missing",
    );
  } finally {
    unsubscribe();
    core.close();
    await removeDirRetry(root);
  }
});

test("a waiting task_output receives the result and suppresses the notification", async () => {
  // The sub-agent's answer streams slowly enough (a long padded text) that
  // the parent registers its blocking task_output wait before the sub-agent
  // finishes; the completion notification must then be suppressed.
  const faux = fauxProvider({ tokensPerSecond: 50 });
  const core = forTestingCore([faux.provider]);
  const root = await fsp.mkdtemp(pathJoin(osTmpdir(), "lumisca-task-wait-"));
  try {
    const ws = await core.services.workspaces.create("ws", [root]);
    const session = await core.services.sessions.createSession({
      workspaceId: ws.id,
      modelProvider: faux.provider.id,
      modelId: faux.getModel().id,
    });
    const longAnswer = "Answer: 42. " + "padding ".repeat(120);

    // Turn 1: delegate; the sub-agent answers slowly; turn 2: wait for it;
    // turn 3: use the result.
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Delegating."),
        fauxToolCall("task", {
          subagent_type: "general",
          description: "調査",
          prompt: "Find the answer",
        }),
      ]),
      fauxAssistantMessage(longAnswer),
      fauxAssistantMessage([
        fauxText("Waiting."),
        fauxToolCall("task_output", { agent_id: "agent_1", wait: true }),
      ]),
      fauxAssistantMessage("Got the result."),
    ]);
    await promptSession(core, session.id, "Do the research and wait for it");

    const agent = core.services.sessions.getAgent(session.id)!;
    await waitFor(
      () => agent.messages.some((m) => messageText(m) === "Got the result."),
      "the parent's reaction to the result",
    );
    const transcript = agent.messages.map(messageText);
    assert(
      transcript.some((t) => t.includes("Answer: 42")),
      `task_output result missing: ${JSON.stringify(transcript)}`,
    );
    assert(
      !transcript.some((t) => t.startsWith("[Task agent_1")),
      `the completion notification was not suppressed: ${JSON.stringify(
        transcript,
      )}`,
    );
  } finally {
    core.close();
    await removeDirRetry(root);
  }
});

test("sub-agents survive a session rebuild and remain listed", async () => {
  const faux = fauxProvider();
  const core = forTestingCore([faux.provider]);
  const root = await fsp.mkdtemp(pathJoin(osTmpdir(), "lumisca-task-rebuild-"));
  try {
    const ws = await core.services.workspaces.create("ws", [root]);
    const session = await core.services.sessions.createSession({
      workspaceId: ws.id,
      modelProvider: faux.provider.id,
      modelId: faux.getModel().id,
    });
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Delegating."),
        fauxToolCall("task", {
          subagent_type: "explore",
          description: "調査",
          prompt: "Find the answer",
        }),
      ]),
      fauxAssistantMessage("Answer: 42"),
      fauxAssistantMessage("Launched."),
    ]);
    await promptSession(core, session.id, "Start research in the background");
    await waitFor(
      () =>
        core.services.sessions
          .getTasks(session.id)
          .some((t) => t.status === "finished"),
      "the task to finish",
    );

    // A model change rebuilds the agent; the task hub is session-owned and
    // keeps its tasks.
    core.services.sessions.setSessionModel(
      session.id,
      faux.provider.id,
      faux.getModel().id,
    );
    const tasks = core.services.sessions.getTasks(session.id);
    assertEquals(tasks.length, 1);
    assertEquals(tasks[0]!.agentId, "agent_1");
    assertEquals(tasks[0]!.status, "finished");
  } finally {
    core.close();
    await removeDirRetry(root);
  }
});

test("a task survives closing and reopening the session", async () => {
  const faux = fauxProvider();
  const core = forTestingCore([faux.provider]);
  const root = await fsp.mkdtemp(pathJoin(osTmpdir(), "lumisca-task-reopen-"));
  try {
    const ws = await core.services.workspaces.create("ws", [root]);
    const session = await core.services.sessions.createSession({
      workspaceId: ws.id,
      modelProvider: faux.provider.id,
      modelId: faux.getModel().id,
    });
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Delegating."),
        fauxToolCall("task", {
          subagent_type: "explore",
          description: "調査",
          prompt: "Find the answer",
        }),
      ]),
      fauxAssistantMessage("Answer: 42"),
      fauxAssistantMessage("Launched."),
    ]);
    await promptSession(core, session.id, "Start research in the background");
    await waitFor(
      () =>
        core.services.sessions
          .getTasks(session.id)
          .some((t) => t.status === "finished"),
      "the task to finish",
    );

    // Closing drops the hub; reopening builds a new one over the store. The
    // task must still be there, with the report it produced.
    await core.services.sessions.closeSession(session.id);
    await core.services.sessions.openSession(session.id);
    const tasks = core.services.sessions.getTasks(session.id);
    assertEquals(tasks.length, 1);
    assertEquals(tasks[0]!.agentId, "agent_1");
    assertEquals(tasks[0]!.status, "finished");
    assertEquals(tasks[0]!.text, "Answer: 42");
  } finally {
    core.close();
    await removeDirRetry(root);
  }
});

// --- the store: what a sub-agent leaves behind -------------------------------------

test("a finished sub-agent's row and transcript are persisted", async () => {
  const { faux, hub, core } = makeScriptedHub();
  faux.setResponses([fauxAssistantMessage("Answer: 42")]);
  try {
    const info = hub.spawn("main-1", 0, "explore", "調査", "Find the answer");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");

    // The row says what the task was, who asked and how it ended.
    const [row] = createAgentRepo(core.db).listSubagents("session-1", 10);
    assertEquals(row?.id, info.agentId);
    assertEquals(row?.parentAgentId, "main-1");
    assertEquals(row?.status, "finished");
    assertEquals(row?.resultText, "Answer: 42");

    // The transcript holds the prompt and the reply, prompt first.
    const stored = createMessageRepo(core.db).listMessages(info.agentId);
    const lines = stored.map(
      (message) =>
        message.role +
        ":" +
        ("content" in message ? contentText(message.content) : ""),
    );
    assert(lines.includes("user:Find the answer"), JSON.stringify(lines));
    assert(lines.includes("assistant:Answer: 42"), JSON.stringify(lines));
    assert(
      lines.indexOf("user:Find the answer") <
        lines.indexOf("assistant:Answer: 42"),
      JSON.stringify(lines),
    );
  } finally {
    hub.close();
  }
});

test("a hub built again restores the session's sub-agents", async () => {
  const { faux, hub, core } = makeScriptedHub();
  faux.setResponses([fauxAssistantMessage("Answer: 42")]);
  try {
    const info = hub.spawn("main-1", 0, "explore", "調査", "Find the answer");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");

    // A fresh hub over the same store is what a restarted process sees: it
    // never watched the run, and must still answer for it.
    const restoredHub = new TaskHub({
      sessionId: "session-1",
      mainAgentId: "main-1",
      agents: createAgentRepo(core.db),
      messages: createMessageRepo(core.db),
      resolveRuntime: () => ({
        backends: hostBackends(makeWorkspace(osTmpdir())),
        model: core.models.getModel(faux.provider.id, faux.getModel().id)!,
        thinkingLevel: "off",
        eval: true,
        skills: () => [],
      }),
      streamFn: hangingStream,
      emit: () => {},
    });
    try {
      const [restored] = restoredHub.list();
      assertEquals(restored?.agentId, info.agentId);
      assertEquals(restored?.description, "調査");
      assertEquals(restored?.status, "finished");
      assertEquals(restored?.text, "Answer: 42");

      const tool = createTaskOutputTool(restoredHub, "main-1");
      const output = await tool.execute(
        "1",
        { agent_id: info.agentId },
        undefined,
      );
      const text = (output.content[0] as { text: string }).text;
      assert(text.includes("Answer: 42"), text);

      // The numbering continues from the rows instead of reusing an id.
      const next = restoredHub.spawn("main-1", 0, "explore", "次", "work");
      assertEquals(next.agentId, "agent_2");
    } finally {
      restoredHub.close();
    }
  } finally {
    hub.close();
  }
});

test("a run the process died in restores as aborted", () => {
  const { hub, core } = makeScriptedHub();
  try {
    // What a process killed mid-run leaves: the row, still marked running.
    createAgentRepo(core.db).createSubagent({
      id: "agent_7",
      sessionId: "session-1",
      parentAgentId: "main-1",
      type: "explore",
      depth: 1,
      description: "落ちた実行",
      startedAt: 1,
    });

    const restoredHub = new TaskHub({
      sessionId: "session-1",
      mainAgentId: "main-1",
      agents: createAgentRepo(core.db),
      messages: createMessageRepo(core.db),
      resolveRuntime: () => {
        throw new Error("no sub-agent run in this test");
      },
      streamFn: hangingStream,
      emit: () => {},
    });
    try {
      const [task] = restoredHub.list();
      assertEquals(task?.agentId, "agent_7");
      assertEquals(task?.status, "aborted");
      // The row is settled too: a later open reads the same answer instead
      // of offering a task that can never finish.
      const [row] = createAgentRepo(core.db).listSubagents("session-1", 10);
      assertEquals(row?.status, "aborted");
      assert(row?.finishedAt !== undefined, "the row needs a finish time");
    } finally {
      restoredHub.close();
    }
  } finally {
    hub.close();
  }
});

// --- sub-agents and MCP tools ----------------------------------------------------

/** A minimal streamable-HTTP MCP server exposing one `ping` tool (mirrors
 * mcp_test.ts): answers initialize with a session id and tools/call over
 * plain JSON. `delayMs` stalls the tools/list answer — tests use it to make
 * one attachment's discovery land deterministically after another's. */
function startPingMcpServer(delayMs = 0): {
  port: number;
  shutdown: () => void;
} {
  let sessionId: string | null = null;
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (req.method !== "POST") return new Response("nope", { status: 405 });
      const body = (await req.json()) as {
        id?: string;
        method?: string;
      };
      if (body.method === "initialize") {
        sessionId = crypto.randomUUID();
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "http-fake", version: "1" },
            },
          }),
          {
            headers: {
              "Content-Type": "application/json",
              "Mcp-Session-Id": sessionId,
            },
          },
        );
      }
      if (body.method === "tools/list") {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "ping",
                description: "Pings",
                inputSchema: { type: "object" },
              },
            ],
          },
        });
      }
      if (body.method === "tools/call") {
        const sentSession = req.headers.get("mcp-session-id");
        const text =
          sentSession === sessionId
            ? "pong (session ok)"
            : `pong (session missing: ${sentSession ?? "none"})`;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: `unknown: ${body.method}` },
      });
    },
  });
  return { port: server.port, shutdown: () => server.stop(true) };
}

/** A session's shared MCP attachment pointed at the ping server.
 * `serverName` distinguishes attachments of different "configs" (each one
 * yields a distinct tool name). */
async function makePingAttachment(
  root: string,
  serverName = "remote",
): Promise<{ attachment: McpAttachment; shutdown: () => void }> {
  const mcp = startPingMcpServer();
  const config = parseMcpConfig(
    JSON.stringify({
      mcpServers: {
        [serverName]: { url: `http://127.0.0.1:${mcp.port}/mcp` },
      },
    }),
    join(root, ".mcp.json"),
  );
  const attachment = new McpAttachment(new McpManager(config, root), config);
  await attachment.ready;
  return { attachment, shutdown: mcp.shutdown };
}

test("general sub-agents discover and call the session's MCP tools", async () => {
  const { faux, hub, root } = makeScriptedHub();
  const { attachment, shutdown } = await makePingAttachment(root);
  const registry = new ToolRegistry();
  registry.setTools(attachment.getTools());
  hub.setMcp(attachment, registry);
  try {
    // The sub-agent is the only consumer of the scripted responses, so the
    // turn sequence is deterministic: search for the MCP tool, call it
    // through tool_call, then assert the pong reached the transcript and
    // report. The MCP definitions are never part of the tool set — only the
    // search/call pair is.
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Searching."),
        fauxToolCall(TOOL_SEARCH, { query: "ping" }),
      ]),
      fauxAssistantMessage([
        fauxText("Calling MCP."),
        fauxToolCall(TOOL_CALL, { name: "mcp__remote__ping", args: {} }),
      ]),
      (context) => {
        const text = JSON.stringify(context);
        assert(
          text.includes("pong (session ok)"),
          `MCP result missing from the sub-agent transcript: ${text}`,
        );
        return fauxAssistantMessage("MCP worked.");
      },
    ]);
    hub.spawn(
      "main-1",
      0,
      "general",
      "MCP呼び出し",
      "Find and call the MCP ping tool, then report the result",
    );
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "MCP worked.");
  } finally {
    hub.close();
    shutdown();
  }
});

test("general sub-agents do not preload browser tools — only the pair is attached", async () => {
  const { faux, hub } = makeScriptedHub();
  const registry = new ToolRegistry();
  registry.addTools(createBrowserTools(new FakeBrowserBackend()));
  hub.setMcp(null, registry);
  try {
    // The model calls browser_open directly, bypassing tool_search: like
    // MCP definitions, the browser tools are never part of the sub-agent's
    // tool set, so the call fails as unknown.
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Trying browser."),
        fauxToolCall(TOOL_BROWSER_OPEN, { url: "http://127.0.0.1:5173/" }),
      ]),
      (context) => {
        const text = JSON.stringify(context);
        assert(
          text.includes("Tool browser_open not found"),
          `the direct call should have failed: ${text}`,
        );
        assert(
          !text.includes("Opened http://"),
          `the browser must not have been opened: ${text}`,
        );
        return fauxAssistantMessage("No browser here.");
      },
    ]);
    hub.spawn(
      "main-1",
      0,
      "general",
      "ブラウザ調査",
      "Try to open the app in the browser",
    );
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "No browser here.");
  } finally {
    hub.close();
  }
});

test("general sub-agents discover and call the session's browser tools", async () => {
  const { faux, hub } = makeScriptedHub();
  const backend = new FakeBrowserBackend();
  const registry = new ToolRegistry();
  registry.addTools(createBrowserTools(backend));
  hub.setMcp(null, registry);
  try {
    // The browser tools are found through tool_search and executed via
    // tool_call, exactly like MCP tools — nothing is preloaded.
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Searching."),
        fauxToolCall(TOOL_SEARCH, { query: "browser_open" }),
      ]),
      fauxAssistantMessage([
        fauxText("Opening."),
        fauxToolCall(TOOL_CALL, {
          name: TOOL_BROWSER_OPEN,
          args: { url: "http://127.0.0.1:5173/" },
        }),
      ]),
      (context) => {
        const text = JSON.stringify(context);
        assert(
          text.includes("Opened http://127.0.0.1:5173/"),
          `open result missing from the sub-agent transcript: ${text}`,
        );
        return fauxAssistantMessage("Browser worked.");
      },
    ]);
    hub.spawn(
      "main-1",
      0,
      "general",
      "ブラウザ操作",
      "Find and use the browser open tool, then report the result",
    );
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "Browser worked.");
    assertEquals(backend.opens.length, 1);
    assertEquals(backend.opens[0]!.url, "http://127.0.0.1:5173/");
  } finally {
    hub.close();
  }
});

test("explore sub-agents have no MCP tools", async () => {
  const { faux, hub, root } = makeScriptedHub();
  const { attachment, shutdown } = await makePingAttachment(root);
  const registry = new ToolRegistry();
  registry.setTools(attachment.getTools());
  hub.setMcp(attachment, registry);
  try {
    // Explore sub-agents get neither the MCP tools nor the search/call
    // pair, so a tool_call attempt fails as an unknown tool.
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Trying MCP."),
        fauxToolCall(TOOL_CALL, { name: "mcp__remote__ping", args: {} }),
      ]),
      (context) => {
        const text = JSON.stringify(context);
        assert(
          text.includes("Tool tool_call not found"),
          `the call should have failed: ${text}`,
        );
        assert(
          !text.includes("pong"),
          `the MCP tool must not have executed: ${text}`,
        );
        return fauxAssistantMessage("No MCP here.");
      },
    ]);
    hub.spawn(
      "main-1",
      0,
      "explore",
      "MCP調査",
      "Try to call the mcp__remote__ping tool",
    );
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "No MCP here.");
  } finally {
    hub.close();
    shutdown();
  }
});

test("a stella sub-agent has no eval: it runs in the server process", async () => {
  const { faux, hub } = makeScriptedHub({ eval: false });
  try {
    // The session's premise is that its tools run inside the machine; eval
    // runs JavaScript in the SERVER process, so a sub-agent of such a
    // session must not have it. Calling it fails as an unknown tool, which
    // is what the model sees.
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Trying eval."),
        fauxToolCall("eval", { code: "1 + 1" }),
      ]),
      (context) => {
        const text = JSON.stringify(context);
        assert(
          text.includes("Tool eval not found"),
          `the eval call should have failed: ${text}`,
        );
        return fauxAssistantMessage("No eval here.");
      },
    ]);
    hub.spawn("main-1", 0, "general", "eval 確認", "Evaluate 1 + 1");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "No eval here.");
  } finally {
    hub.close();
  }
});

test("a code-mode sub-agent keeps eval", async () => {
  const { faux, hub } = makeScriptedHub({ eval: true });
  try {
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Evaluating."),
        fauxToolCall("eval", { code: "1 + 1" }),
      ]),
      (context) => {
        const text = JSON.stringify(context);
        // The tool ran: its result carries the completion value.
        assert(text.includes("[result]"), `eval should have run: ${text}`);
        return fauxAssistantMessage("Evaluated.");
      },
    ]);
    hub.spawn("main-1", 0, "general", "eval 実行", "Evaluate 1 + 1");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "Evaluated.");
  } finally {
    hub.close();
  }
});

test("a sub-agent's skill tool reads the catalog the runtime supplies", async () => {
  const { faux, hub } = makeScriptedHub({
    skills: () => [memorySkill("vm-notes")],
  });
  try {
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Loading the skill."),
        fauxToolCall("skill", { name: "vm-notes" }),
      ]),
      (context) => {
        const text = JSON.stringify(context);
        assert(
          text.includes("Body of vm-notes."),
          `the skill body should reach the sub-agent: ${text}`,
        );
        return fauxAssistantMessage("Loaded vm-notes.");
      },
    ]);
    hub.spawn("main-1", 0, "general", "スキル確認", "Load vm-notes");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "Loaded vm-notes.");
  } finally {
    hub.close();
  }
});

test("a sub-agent starts with the skill catalog listing", async () => {
  // Without the listing the `skill` tool names a catalog the sub-agent has
  // never seen: it would have to guess a skill name or call it to be told.
  const { faux, hub } = makeScriptedHub({
    skills: () => [memorySkill("vm-notes")],
  });
  try {
    faux.setResponses([
      (context) => {
        const text = JSON.stringify(context);
        assert(text.includes("<available_skills>"), text);
        assert(text.includes("vm-notes"), text);
        return fauxAssistantMessage("Catalog seen.");
      },
    ]);
    hub.spawn("main-1", 0, "explore", "一覧確認", "List your skills");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "Catalog seen.");
  } finally {
    hub.close();
  }
});

/** A skill that exists only in memory: what the runtime hands over, with no
 * directory to discover (a stella skill reads through the machine's exec). */
function memorySkill(name: string): SkillDef {
  return {
    name,
    description: `The ${name} skill.`,
    source: "app",
    read: () => Promise.resolve(`# ${name}\n\nBody of ${name}.`),
  };
}

test("a sub-agent's tool_search never finds a stella agent's own tools", async () => {
  const { faux, hub } = makeScriptedHub();
  // The session's main registry holds the tools that belong to its own
  // agent; the sub-agents' does not (see tools/registries.ts). This is the
  // split the pool performs, reproduced here: what the hub is given is
  // exactly what a sub-agent can reach.
  const registries = new SessionToolRegistries();
  registries.addShared([fakeMcpTool("mcp__remote__ping")]);
  registries.addMainOnly([
    fakeMcpTool("identity"),
    fakeMcpTool("agent_create"),
  ]);
  hub.setMcp(null, registries.subagent);
  try {
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Searching."),
        fauxToolCall(TOOL_SEARCH, { query: "", limit: 10 }),
      ]),
      (context) => {
        const text = JSON.stringify(context);
        // The shared tool is found; the main agent's own tools are not.
        assert(text.includes("mcp__remote__ping"), text);
        assert(
          !text.includes("identity"),
          `identity must not be found: ${text}`,
        );
        assert(
          !text.includes("agent_create"),
          `agent_create must not be found: ${text}`,
        );
        return fauxAssistantMessage("Only shared tools.");
      },
    ]);
    hub.spawn("main-1", 0, "general", "列挙", "List every tool you can find");
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "Only shared tools.");
  } finally {
    hub.close();
  }
});

/** A tool that only exists to be found by tool_search. */
function fakeMcpTool(name: string): Tool {
  return {
    name,
    label: `server: ${name}`,
    description: `Does ${name}`,
    parameters: object({}, {}),
    execute: () =>
      Promise.resolve({ content: [{ type: "text", text: name }], details: {} }),
  };
}

test("a config change redirects a running general sub-agent to the new registry", async () => {
  const { faux, hub, root } = makeScriptedHub();
  const first = await makePingAttachment(root, "remote");
  const firstRegistry = new ToolRegistry();
  firstRegistry.setTools(first.attachment.getTools());
  hub.setMcp(first.attachment, firstRegistry);
  const second = await makePingAttachment(root, "remote2");
  const secondRegistry = new ToolRegistry();
  secondRegistry.setTools(second.attachment.getTools());
  try {
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Searching."),
        fauxToolCall(TOOL_SEARCH, { query: "ping" }),
      ]),
      fauxAssistantMessage([
        fauxText("Calling MCP."),
        fauxToolCall(TOOL_CALL, { name: "mcp__remote2__ping", args: {} }),
      ]),
      (context) => {
        const text = JSON.stringify(context);
        assert(
          text.includes("mcp__remote2__ping"),
          `the search must see the new config's tools: ${text}`,
        );
        assert(
          !text.includes("mcp__remote__ping"),
          `the old config's tools must be gone: ${text}`,
        );
        assert(
          text.includes("pong (session ok)"),
          `MCP result missing from the sub-agent transcript: ${text}`,
        );
        return fauxAssistantMessage("MCP worked.");
      },
    ]);
    hub.spawn(
      "main-1",
      0,
      "general",
      "MCP呼び出し",
      "Find and call the MCP ping tool, then report the result",
    );
    // Config change while the sub-agent runs: the pool rebuilds the
    // session's registry. The pair attached at spawn must redirect to the
    // new registry without being replaced.
    hub.setMcp(second.attachment, secondRegistry);
    await waitFor(() => hub.list()[0]!.status === "finished", "task finish");
    assertEquals(hub.list()[0]!.text, "MCP worked.");
  } finally {
    hub.close();
    first.shutdown();
    second.shutdown();
  }
});

test("a stale attachment's discovery cannot overwrite the current registry", async () => {
  const { hub, root } = makeScriptedHub();
  const slow = startPingMcpServer(400);
  const fast = startPingMcpServer(0);
  const configFor = (port: number, serverName: string) =>
    parseMcpConfig(
      JSON.stringify({
        mcpServers: {
          [serverName]: { url: `http://127.0.0.1:${port}/mcp` },
        },
      }),
      join(root, ".mcp.json"),
    );
  // The first attachment's discovery is still in flight when a config
  // change replaces it — the pool's open() does the same on every rebuild.
  const first = new McpAttachment(
    new McpManager(configFor(slow.port, "remote"), root),
    configFor(slow.port, "remote"),
  );
  const firstRegistry = new ToolRegistry();
  hub.setMcp(first, firstRegistry);
  const second = new McpAttachment(
    new McpManager(configFor(fast.port, "remote2"), root),
    configFor(fast.port, "remote2"),
  );
  const secondRegistry = new ToolRegistry();
  hub.setMcp(second, secondRegistry);

  // The new config's discovery lands first, the stale one later — the
  // stale callback must be ignored.
  await second.ready;
  await first.ready;
  assertEquals(secondRegistry.count, 1);
  assertEquals(secondRegistry.get("mcp__remote2__ping") !== undefined, true);
  assertEquals(firstRegistry.count, 0, "stale tools must not be applied");
  hub.close();
  slow.shutdown();
  fast.shutdown();
});

test("a waiting task returns the report inline and suppresses the notification", async () => {
  const faux = fauxProvider();
  const core = forTestingCore([faux.provider]);
  const root = await fsp.mkdtemp(pathJoin(osTmpdir(), "lumisca-task-inline-"));
  try {
    const ws = await core.services.workspaces.create("ws", [root]);
    const session = await core.services.sessions.createSession({
      workspaceId: ws.id,
      modelProvider: faux.provider.id,
      modelId: faux.getModel().id,
    });
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Delegating."),
        fauxToolCall("task", {
          subagent_type: "general",
          description: "調査",
          prompt: "Find the answer",
          wait: true,
        }),
      ]),
      fauxAssistantMessage("inline answer 7"),
      fauxAssistantMessage("Got the inline result."),
    ]);
    await promptSession(core, session.id, "Do the research and wait for it");

    const agent = core.services.sessions.getAgent(session.id)!;
    await waitFor(
      () =>
        agent.messages.some((m) => messageText(m) === "Got the inline result."),
      "the parent's reaction to the inline result",
    );
    const transcript = agent.messages.map(messageText);
    assert(
      transcript.some((t) => t.includes("inline answer 7")),
      `the inline report is missing: ${JSON.stringify(transcript)}`,
    );
    assert(
      !transcript.some((t) => t.startsWith("[Task agent_1")),
      `the completion notification was not suppressed: ${JSON.stringify(
        transcript,
      )}`,
    );
  } finally {
    core.close();
    await removeDirRetry(root);
  }
});

const ITEMS_SCHEMA = {
  type: "object",
  properties: { items: { type: "array", items: { type: "string" } } },
  required: ["items"],
};

test("task with a reply schema returns the structured result", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("reply", { items: ["a", "b"] })]),
    ]);
    const tool = createTaskTool(hub, "main-1", 0);
    const result = await tool.execute(
      "1",
      {
        subagent_type: "explore",
        description: "dead code",
        prompt: "List it",
        wait: true,
        schema: ITEMS_SCHEMA,
      },
      undefined,
    );
    const text = contentText(result.content as never);
    assert(text.includes('"items"'), text);
    assert(text.includes('"a"'), text);
    assertEquals((result.details as { result?: unknown }).result, {
      items: ["a", "b"],
    });
  } finally {
    hub.close();
  }
});

test("a reply that does not fit the schema is refused and can be retried", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("reply", { items: "nope" })]),
      fauxAssistantMessage([fauxToolCall("reply", { items: ["fixed"] })]),
    ]);
    const tool = createTaskTool(hub, "main-1", 0);
    const result = await tool.execute(
      "1",
      {
        subagent_type: "explore",
        description: "dead code",
        prompt: "List it",
        wait: true,
        schema: ITEMS_SCHEMA,
      },
      undefined,
    );
    assertEquals((result.details as { result?: unknown }).result, {
      items: ["fixed"],
    });
  } finally {
    hub.close();
  }
});

test("a one-shot sub-agent is asked once more when its run ends without reply", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    faux.setResponses([
      fauxAssistantMessage("I forgot the tool."),
      fauxAssistantMessage([fauxToolCall("reply", { items: ["late"] })]),
    ]);
    const tool = createTaskTool(hub, "main-1", 0);
    const result = await tool.execute(
      "1",
      {
        subagent_type: "explore",
        description: "dead code",
        prompt: "List it",
        wait: true,
        schema: ITEMS_SCHEMA,
      },
      undefined,
    );
    assertEquals((result.details as { result?: unknown }).result, {
      items: ["late"],
    });
  } finally {
    hub.close();
  }
});

test("a one-shot sub-agent that never replies settles without a result", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    faux.setResponses([
      fauxAssistantMessage("No tool."),
      fauxAssistantMessage("Still no tool."),
    ]);
    const tool = createTaskTool(hub, "main-1", 0);
    const result = await tool.execute(
      "1",
      {
        subagent_type: "explore",
        description: "dead code",
        prompt: "List it",
        wait: true,
        schema: ITEMS_SCHEMA,
      },
      undefined,
    );
    const text = contentText(result.content as never);
    assert(text.includes("without calling the reply tool"), text);
    assertEquals((result.details as { result?: unknown }).result, undefined);
  } finally {
    hub.close();
  }
});

test("schema without wait or once is refused", async () => {
  const { hub } = makeScriptedHub();
  try {
    const tool = createTaskTool(hub, "main-1", 0);
    let thrown: unknown;
    try {
      await tool.execute(
        "1",
        {
          subagent_type: "explore",
          description: "dead code",
          prompt: "List it",
          schema: ITEMS_SCHEMA,
        },
        undefined,
      );
    } catch (error) {
      thrown = error;
    }
    assert(thrown instanceof CoreError, String(thrown));
    assert(
      thrown.message.includes("schema needs wait or once"),
      thrown.message,
    );
  } finally {
    hub.close();
  }
});

test("once archives the sub-agent out of the task list", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    faux.setResponses([fauxAssistantMessage("done once")]);
    const info = hub.spawn("main-1", 0, "explore", "desc", "prompt", {
      once: true,
    });
    await waitFor(
      () => hub.info(info.agentId).status === "finished",
      "task finish",
    );
    assertEquals(hub.info(info.agentId).status, "finished");
    assertEquals(
      hub.list().some((task) => task.agentId === info.agentId),
      false,
    );
  } finally {
    hub.close();
  }
});

test("a reply schema without required fields still accepts a reply", async () => {
  const { faux, hub } = makeScriptedHub();
  try {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("reply", { answer: "ok" })]),
    ]);
    const tool = createTaskTool(hub, "main-1", 0);
    const result = await tool.execute(
      "1",
      {
        subagent_type: "explore",
        description: "answer",
        prompt: "Answer",
        wait: true,
        schema: { type: "object", properties: { answer: { type: "string" } } },
      },
      undefined,
    );
    assertEquals((result.details as { result?: unknown }).result, {
      answer: "ok",
    });
  } finally {
    hub.close();
  }
});

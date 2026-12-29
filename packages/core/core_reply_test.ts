import { test } from "bun:test";
import { fauxAssistantMessage, fauxProvider } from "@lumisca/core";
import { assert, assertEquals } from "@std/assert";
import { entryMatchesReply } from "./agent/reply-context.ts";
import { stellaEntriesOf } from "./agent/stella-stream.ts";
import type { AgentMessage } from "./domain/message.ts";
import { SessionTranscript } from "./services/session-transcript.ts";
import type { StoredMessage } from "./session/messages.ts";
import { makeWorkspace, promptSession, setup } from "./test-utils.ts";

async function replyCore() {
  const { core, faux, providerId, modelId } = setup();
  const { ws } = await makeWorkspace(core);
  const session = await core.services.sessions.createSession({
    workspaceId: ws.id,
    modelProvider: providerId,
    modelId,
  });
  faux.setResponses([fauxAssistantMessage("最初の返事です。")]);
  await promptSession(core, session.id, "最初の質問です。");
  const agent = core.services.sessions.getAgent(session.id)!;
  const assistant = agent.messages.find((m) => m.role === "assistant")!;
  return { core, faux, session, agent, assistant };
}

test("reply: resolveStellaReply takes the visible target and builds the notice", async () => {
  const { core, session, assistant } = await replyCore();
  const resolved = core.services.sessions.resolveStellaReply(session.id, {
    role: "assistant",
    timestamp: assistant.timestamp,
    text: "最初の返事",
  });
  assert(resolved !== undefined);
  assertEquals(resolved.replyTo.role, "assistant");
  assertEquals(resolved.replyTo.timestamp, assistant.timestamp);
  assertEquals(resolved.replyTo.text, "最初の返事です。");
  assert(resolved.notice.startsWith("[Replying to]\n["));
  assert(
    resolved.notice.includes(`assistant (timestamp ${assistant.timestamp})`),
  );
  assert(resolved.notice.includes("最初の返事です。"));
});

test("reply: resolveStellaReply refuses a missing, foreign-role or mismatched target", async () => {
  const { core, session, assistant } = await replyCore();
  assertEquals(
    core.services.sessions.resolveStellaReply(session.id, {
      role: "user",
      timestamp: assistant.timestamp,
      text: "最初の返事",
    }),
    undefined,
  );
  assertEquals(
    core.services.sessions.resolveStellaReply(session.id, {
      role: "assistant",
      timestamp: assistant.timestamp + 1,
    }),
    undefined,
  );
  assertEquals(
    core.services.sessions.resolveStellaReply(session.id, {
      role: "assistant",
      timestamp: assistant.timestamp,
      text: "別の文",
    }),
    undefined,
  );
});

test("reply: a prompt keeps replyTo out of its visible content and the notice in modelContent", async () => {
  const { core, faux, session, agent, assistant } = await replyCore();
  const resolved = core.services.sessions.resolveStellaReply(session.id, {
    role: "assistant",
    timestamp: assistant.timestamp,
    text: "最初の返事です。",
  })!;
  faux.setResponses([fauxAssistantMessage("承知しました。")]);
  core.services.sessions.startPrompt(
    session.id,
    "それについて",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    resolved.notice,
    resolved.replyTo,
  );
  await agent.waitForIdle();
  const prompt = agent.messages.findLast(
    (m) =>
      m.role === "user" &&
      (m.content as Array<{ text: string }>)[0]!.text === "それについて",
  );
  assert(prompt !== undefined && prompt.role === "user");
  assertEquals(prompt.replyTo, resolved.replyTo);
  assertEquals(prompt.content, [{ type: "text", text: "それについて" }]);
  assert(prompt.modelContent?.includes("[Replying to]"));
  assert(prompt.modelContent?.includes("最初の返事です。"));
  // The conversation projection carries the reference for the UI.
  const entry = stellaEntriesOf(prompt)[0]!;
  assertEquals(entry.replyTo, resolved.replyTo);
});

test("reply: stellaEntriesAround returns the target and its neighbours", async () => {
  const { core, session, assistant } = await replyCore();
  const around = core.services.sessions.stellaEntriesAround(
    session.id,
    assistant.timestamp,
    3,
    3,
  );
  assertEquals(around.found, true);
  assertEquals(
    around.entries.map((entry) => [entry.role, entry.text]),
    [
      ["user", "最初の質問です。"],
      ["assistant", "最初の返事です。"],
    ],
  );
  const missing = core.services.sessions.stellaEntriesAround(
    session.id,
    assistant.timestamp + 1,
    1,
    1,
  );
  assertEquals(missing, { entries: [], found: false });
});

function storedRow(
  id: string,
  role: string,
  timestamp: number,
  message: AgentMessage,
): StoredMessage {
  return { id, agentId: "agent-1", role, timestamp, message };
}

function userRow(id: string, text: string, timestamp: number): StoredMessage {
  return storedRow(id, "user", timestamp, {
    role: "user",
    content: text,
    timestamp,
  } as AgentMessage);
}

function programRow(
  id: string,
  timestamp: number,
  texts: readonly string[],
): StoredMessage {
  return storedRow(id, "toolResult", timestamp, {
    role: "toolResult",
    toolCallId: "call",
    toolName: "execute",
    content: [{ type: "text", text: "ok" }],
    details: { sent: texts.map((text) => ({ text, attachments: [] })) },
    isError: false,
    timestamp,
  } as AgentMessage);
}

/** A transcript over fixed rows, without a database. */
function transcriptOf(
  rows: StoredMessage[],
  tail: AgentMessage[] = [],
): SessionTranscript {
  const messages = {
    positionOf: (
      _agentId: string,
      match: (row: StoredMessage) => boolean,
    ): number | undefined => {
      const index = rows.findIndex((row) => match(row));
      return index === -1 ? undefined : index;
    },
    count: () => rows.length,
    listWindow: (
      _agentId: string,
      query: { beforeIndex: number | null; limit: number },
    ) => {
      const end = query.beforeIndex === null ? rows.length : query.beforeIndex;
      return rows.slice(Math.max(0, end - query.limit), end);
    },
  };
  const pool = {
    get: () =>
      tail.length === 0
        ? undefined
        : { messages: tail, persistedCount: 0, queuedMessages: [] },
  };
  return new SessionTranscript({
    messages,
    pool,
    sessions: { get: () => ({ mainAgentId: "agent-1" }) },
  } as never);
}

test("reply: stellaEntriesAround keeps every message of a shared timestamp", () => {
  const rows = [
    userRow("r0", "before", 1_000),
    programRow("r1", 2_000, ["one", "two", "three"]),
    userRow("r2", "after", 3_000),
  ];
  const transcript = transcriptOf(rows);
  const around = transcript.stellaEntriesAround("sess", 2_000, 1, 1);
  assertEquals(around.found, true);
  assertEquals(
    around.entries.map((entry) => entry.text),
    ["before", "one", "two", "three", "after"],
  );
  const narrow = transcript.stellaEntriesAround("sess", 2_000, 0, 0);
  assertEquals(
    narrow.entries.map((entry) => entry.text),
    ["one", "two", "three"],
  );
});

test("reply: stellaEntriesAround includes the unpersisted tail", () => {
  const rows = [userRow("r0", "before", 1_000), userRow("r1", "after", 3_000)];
  const tail = [
    { role: "user", content: "queued", timestamp: 4_000 } as AgentMessage,
  ];
  const transcript = transcriptOf(rows, tail);
  const afterStored = transcript.stellaEntriesAround("sess", 3_000, 0, 1);
  assertEquals(
    afterStored.entries.map((entry) => entry.text),
    ["after", "queued"],
  );
  const atTail = transcript.stellaEntriesAround("sess", 4_000, 1, 0);
  assertEquals(
    atTail.entries.map((entry) => entry.text),
    ["after", "queued"],
  );
});

test("reply: a reference names an empty-text message by its empty text", () => {
  const target = { role: "assistant" as const, timestamp: 5, text: "" };
  const withText = {
    role: "assistant",
    text: "words",
    timestamp: 5,
  } as never;
  const empty = { role: "assistant", text: "", timestamp: 5 } as never;
  assertEquals(entryMatchesReply(withText, target), false);
  assertEquals(entryMatchesReply(empty, target), true);
  assertEquals(
    entryMatchesReply(withText, { role: "assistant", timestamp: 5 }),
    true,
  );
});

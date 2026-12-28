import { test } from "bun:test";
import { fauxAssistantMessage, fauxProvider } from "@lumisca/core";
import { assert, assertEquals } from "@std/assert";
import { stellaEntriesOf } from "./agent/stella-stream.ts";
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

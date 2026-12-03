/**
 * End-to-end: a real ACP process (fake-agent.ts, a bun script speaking
 * the protocol) serving real session turns through the pool, the repo and
 * the event stream — prompt → streamed reply in the transcript, a
 * permission request surfaced as a question whose answer reaches the
 * agent, abort → session/cancel, and a second turn on the same remote
 * session.
 */

import { test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { forTestingCore } from "@lumisca/core";
import { assert, assertEquals } from "@std/assert";
import type { ClientEvent } from "../mod.ts";
import { promptSession, waitUntil, withTempDir } from "../test-utils.ts";

const FAKE_AGENT = join(import.meta.dirname!, "fake-agent.ts");

interface HarnessCore {
  core: ReturnType<typeof forTestingCore>;
  harnessId: string;
  logPath: string;
  /** Lines the probe already wrote — the run's calls start after it. */
  logOffset: number;
}

/** A testing core with the fake harness created and probed (the catalog
 * so `acp:<id>` resolves its models). */
async function acpCore(dir: string): Promise<HarnessCore> {
  const core = forTestingCore();
  const logPath = join(dir, "agent.jsonl");
  const harness = core.services.acp.create({
    name: "Fake",
    command: process.execPath,
    args: [FAKE_AGENT],
    env: { FAKE_ACP_LOG: logPath },
    placement: "server",
  });
  const probed = await core.services.acp.probe(harness.id);
  assertEquals(probed.status, "connected", probed.error ?? "");
  assertEquals(
    probed.models.map((model) => model.id),
    ["m1", "m2"],
  );
  return {
    core,
    harnessId: harness.id,
    logPath,
    logOffset: received(logPath).length,
  };
}

/** The JSON-RPC lines the fake agent received (its FAKE_ACP_LOG). */
function received(logPath: string, offset = 0): Array<Record<string, unknown>> {
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .slice(offset)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function eventsOf(
  events: ClientEvent[],
  type: ClientEvent["type"],
  sessionId: string,
): ClientEvent[] {
  return events.filter(
    (event) =>
      event.type === type &&
      "sessionId" in event &&
      event.sessionId === sessionId,
  );
}

/** The last assistant message's visible text. */
function replyText(messages: { role: string; content?: unknown }[]): string {
  const reply = messages.findLast((m) => m.role === "assistant");
  if (reply === undefined || !Array.isArray(reply.content)) return "";
  return (reply.content as Array<{ type: string; text?: string }>)
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

test("acp e2e: a prompt streams the agent's reply into the transcript", async () => {
  await withTempDir("acp-e2e-", async (dir) => {
    const { core, harnessId, logPath, logOffset } = await acpCore(dir);
    const events: ClientEvent[] = [];
    const unsubscribe = core.subscribe((event) => events.push(event));
    try {
      const session = await core.services.sessions.createSession({
        modelProvider: `acp:${harnessId}`,
        modelId: "m1",
      });
      await promptSession(core, session.id, "hello");

      const agent = core.services.sessions.getAgent(session.id);
      const text = replyText(agent?.messages ?? []);
      assert(text.includes("fake reply:"), text);
      assert(text.includes("hello"), text);

      // The remote session id is persisted on the session row.
      const stored = core.services.sessions.getSession(session.id);
      assert(stored?.acpSessions?.[`acp:${harnessId}`] !== undefined);

      // The streamed turn emitted the normal message sequence (other
      // messages — the user's, the context rows — announce with the same
      // events, so the counts are floors, not exact).
      assert(eventsOf(events, "message_start", session.id).length >= 1);
      assert(eventsOf(events, "message_delta", session.id).length >= 1);
      assert(eventsOf(events, "message_end", session.id).length >= 1);

      // The protocol path: initialize → new → config → prompt, with the
      // session's model set before the prompt.
      const calls = received(logPath, logOffset);
      const methods = calls.map((m) => m.method);
      assert(methods.includes("initialize"));
      assert(methods.includes("session/new"));
      assert(methods.includes("session/set_config_option"));
      assert(methods.includes("session/prompt"));
      const config = calls.find(
        (m) => m.method === "session/set_config_option",
      );
      assert(config !== undefined);
      assertEquals(
        (config.params as { configId: string; value: string }).value,
        "m1",
      );
    } finally {
      unsubscribe();
      await core.close();
    }
  });
});

test("acp e2e: a permission request surfaces as a question and its answer reaches the agent", async () => {
  await withTempDir("acp-e2e-", async (dir) => {
    const { core, harnessId } = await acpCore(dir);
    const events: ClientEvent[] = [];
    const unsubscribe = core.subscribe((event) => events.push(event));
    try {
      const session = await core.services.sessions.createSession({
        modelProvider: `acp:${harnessId}`,
        modelId: "m1",
      });
      // Fire-and-forget: the run blocks on the permission question until
      // it is answered.
      core.services.sessions.startPrompt(session.id, "perm please");
      await waitUntil(
        () => eventsOf(events, "question", session.id).length > 0,
        "the permission question",
      );
      const question = eventsOf(events, "question", session.id)[0] as {
        toolCallId: string;
        questions: Array<{ id: string; options: Array<{ label: string }> }>;
      };
      assert(question.toolCallId.startsWith("acp-"), question.toolCallId);
      assertEquals(
        question.questions[0]!.options.map((option) => option.label),
        ["Allow once", "Refuse"],
      );
      core.services.sessions.answerQuestion(session.id, question.toolCallId, [
        { id: question.questions[0]!.id, values: ["Allow once"] },
      ]);
      await core.services.sessions.getAgent(session.id)?.waitForIdle();

      const agent = core.services.sessions.getAgent(session.id);
      const text = replyText(agent?.messages ?? []);
      assert(text.includes("permission answer: yes"), text);
    } finally {
      unsubscribe();
      await core.close();
    }
  });
});

test("acp e2e: abort cancels the pending prompt and keeps the partial reply", async () => {
  await withTempDir("acp-e2e-", async (dir) => {
    const { core, harnessId, logPath, logOffset } = await acpCore(dir);
    const events: ClientEvent[] = [];
    const unsubscribe = core.subscribe((event) => events.push(event));
    try {
      const session = await core.services.sessions.createSession({
        modelProvider: `acp:${harnessId}`,
        modelId: "m1",
      });
      core.services.sessions.startPrompt(session.id, "hang in there");
      // Wait for the first chunk to land before aborting.
      await waitUntil(
        () => eventsOf(events, "message_delta", session.id).length > 0,
        "the first reply chunk",
      );
      core.services.sessions.abort(session.id);
      await core.services.sessions.getAgent(session.id)?.waitForIdle();

      // The partial reply streamed to clients; the aborted turn itself is
      // dropped from the transcript, the same as a provider turn's (the
      // run was settled outside its turn boundary).
      assert(eventsOf(events, "message_delta", session.id).length >= 1);
      assertEquals(eventsOf(events, "agent_end", session.id).length >= 1, true);
      // The agent saw the cancel notification (the line lands in its log
      // as the notification crosses the pipe), and the session accepts
      // the next prompt.
      await waitUntil(
        () =>
          received(logPath, logOffset).some(
            (m) => m.method === "session/cancel",
          ),
        "the session/cancel notification",
      );
      await promptSession(core, session.id, "back");
      const agent = core.services.sessions.getAgent(session.id);
      assert(replyText(agent?.messages ?? []).includes("fake reply:"));
    } finally {
      unsubscribe();
      await core.close();
    }
  });
});

test("acp e2e: a second turn stays on the same remote session", async () => {
  await withTempDir("acp-e2e-", async (dir) => {
    const { core, harnessId, logPath, logOffset } = await acpCore(dir);
    try {
      const session = await core.services.sessions.createSession({
        modelProvider: `acp:${harnessId}`,
        modelId: "m1",
      });
      await promptSession(core, session.id, "first");
      const remoteId = core.services.sessions.getSession(session.id)
        ?.acpSessions?.[`acp:${harnessId}`];
      assert(remoteId !== undefined);

      await promptSession(core, session.id, "second");
      const calls = received(logPath, logOffset);
      assertEquals(calls.filter((m) => m.method === "session/new").length, 1);
      assertEquals(calls.filter((m) => m.method === "session/load").length, 0);
      // The first prompt carried the preamble; the second did not.
      const prompts = calls
        .filter((m) => m.method === "session/prompt")
        .map(
          (m) =>
            (m.params as { prompt: Array<{ text: string }> }).prompt[0]!.text,
        );
      assert(prompts[0]!.includes("Write every reply"), prompts[0]!);
      assert(!prompts[1]!.includes("Write every reply"), prompts[1]!);
    } finally {
      await core.close();
    }
  });
});

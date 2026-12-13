/**
 * End-to-end: AcpHub driving a real ACP child process (fake-agent.ts, a
 * bun script speaking the protocol) — register probes the handshake,
 * acp_task streams a turn to a "[Task ...]" notification, an "ask"
 * permission surfaces through the AskHub and its answer reaches the
 * agent, cancel lands as session/cancel, and a second turn stays on the
 * same remote session.
 */

import { test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, assertEquals } from "@std/assert";
import type { NotificationPayload } from "../ai/notification.ts";
import type { MachineRunner } from "../mcp/machine.ts";
import { spawnProcess } from "../process.ts";
import { createInMemorySettingsRepo } from "../settings/repo.ts";
import type { AskQuestion } from "../shared/mod.ts";
import type { AskHub } from "../tools/ask.ts";
import type { VmExec } from "../vm/container.ts";
import type { AcpSpawnSpec } from "./host.ts";
import { AcpHub } from "./manager.ts";

const FAKE_AGENT = join(import.meta.dirname!, "fake-agent.ts");

/** The spawn seam: the hub's spec says "run this in the machine"; the
 * test's machine is this process, so the fake agent runs directly. */
function fakeSpawn(logPath: string, extraEnv?: Record<string, string>) {
  return (_spec: AcpSpawnSpec) =>
    spawnProcess([process.execPath, FAKE_AGENT], {
      env: {
        ...process.env,
        FAKE_ACP_LOG: logPath,
        ...extraEnv,
      } as Record<string, string>,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
}

/** A VmExec that answers every existence probe with success: the fake
 * agent is the only command the test registers. */
const OK_EXEC: VmExec = async () => ({
  exitCode: 0,
  stdout: "",
  stderr: "",
  truncated: false,
  timedOut: false,
});

/** Never used: the injected spawn bypasses the machine path. */
const UNUSED_MACHINE: MachineRunner = {
  process: () => ({ file: "unused", args: [] }),
};

/** An AskHub that records each question and answers with the named
 * option label (the permission "card" the user would pick). */
function answeringAsk(pick: (question: AskQuestion) => string): {
  ask: AskHub;
  questions: AskQuestion[][];
} {
  const questions: AskQuestion[][] = [];
  const ask = {
    ask: (_toolCallId: string, asked: AskQuestion[]) => {
      questions.push(asked);
      return Promise.resolve(
        asked.map((question) => ({
          id: question.id,
          values: [pick(question)],
        })),
      );
    },
  } as unknown as AskHub;
  return { ask, questions };
}

interface Harness {
  hub: AcpHub;
  notifications: NotificationPayload[];
  settings: ReturnType<typeof createInMemorySettingsRepo>;
}

function harness(
  dir: string,
  ask?: AskHub,
  cancelGraceMs?: number,
  extraEnv?: Record<string, string>,
): Harness {
  const settings = createInMemorySettingsRepo();
  const notifications: NotificationPayload[] = [];
  const hub = new AcpHub({
    sessionId: "session-1",
    agentId: "agent-1",
    defaultCwd: dir,
    machine: UNUSED_MACHINE,
    exec: OK_EXEC,
    settings,
    locale: "en",
    spawn: fakeSpawn(join(dir, "agent.jsonl"), extraEnv),
    ...(ask !== undefined ? { ask } : {}),
    ...(cancelGraceMs !== undefined ? { cancelGraceMs } : {}),
  });
  hub.setNotify((payload) => notifications.push(payload));
  return { hub, notifications, settings };
}

/** The JSON-RPC lines the fake agent received. */
function received(logPath: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function dir(): string {
  return mkdtempSync(join(tmpdir(), "acp-e2e-"));
}

test("acp e2e: register probes the agent, a task runs and notifies", async () => {
  const root = dir();
  const { hub, notifications, settings } = harness(root);
  try {
    const registered = await hub.register({
      name: "fake",
      command: "fake-acp",
      verify: true,
    });
    assertEquals(registered.agent.id, "fake");
    assertEquals(registered.agent.auth, "ok");
    assertEquals(registered.verified, true);
    assertEquals(
      registered.agent.capabilities?.loadSession,
      true,
      "the fake agent advertises loadSession",
    );

    const started = await hub.start({
      agent: "fake",
      prompt: "hello",
      description: "greet",
      cwd: "nested",
    });
    assertEquals(started.status, "running");
    assert(started.taskId !== undefined);
    const sessionId = started.sessionId;
    assert(sessionId.startsWith("conv-"));

    const done = await hub.status({
      task: started.taskId!,
      wait: true,
      timeoutSec: 30,
    });
    assertEquals(done.status, "finished");
    assert(done.text.includes("fake reply: hello"), done.text);
    assertEquals(done.stopReason, "end_turn");

    // The completion notification names the task and hands the session
    // id back for the follow-up tools.
    assertEquals(notifications.length, 1);
    assert(
      notifications[0]!.title.includes("finished"),
      notifications[0]!.title,
    );
    assert(notifications[0]!.title.includes("fake"));
    assert(notifications[0]!.body.includes(`Session: ${sessionId}`));

    // The conversation's external session id is persisted for re-attach.
    const stored = settings.getJson<Array<{ externalId?: string }>>(
      "acp_conversations:session-1",
    );
    assertEquals(stored?.length, 1);
    assert(stored![0]!.externalId?.startsWith("fake-"));

    // The probe and the run each spawned one process; both saw the
    // expected handshake on the wire.
    const calls = received(join(root, "agent.jsonl"));
    const methods = calls.map((m) => m.method);
    assert(methods.includes("initialize"));
    assert(methods.includes("session/new"));
    assert(methods.includes("session/prompt"));
    // ACP requires an absolute cwd: a relative argument is resolved
    // against the machine's working folder before it reaches the wire.
    const newSessions = calls.filter((m) => m.method === "session/new");
    assertEquals(
      (newSessions.at(-1)?.params as { cwd?: string } | undefined)?.cwd,
      join(root, "nested"),
    );
  } finally {
    await hub.close();
  }
});

test("acp e2e: an ask permission card answers the agent's request", async () => {
  const root = dir();
  const { ask, questions } = answeringAsk(() => "Allow once");
  const { hub } = harness(root, ask);
  try {
    await hub.register({
      name: "fake",
      command: "fake-acp",
      permission: "ask",
      verify: false,
    });
    const started = await hub.start({ agent: "fake", prompt: "perm please" });
    const done = await hub.status({
      task: started.taskId!,
      wait: true,
      timeoutSec: 30,
    });
    assertEquals(done.status, "finished");
    assert(done.text.includes("permission answer: yes"), done.text);

    // The card carried the agent's tool call description and its options.
    assertEquals(questions.length, 1);
    const question = questions[0]![0]!;
    assert(question.question.includes("Delete everything?"), question.question);
    assertEquals(
      question.options.map((option) => option.label),
      ["Allow once", "Refuse"],
    );
  } finally {
    await hub.close();
  }
});

test("acp e2e: deny policy rejects the permission without a card", async () => {
  const root = dir();
  const { hub } = harness(root);
  try {
    await hub.register({
      name: "fake",
      command: "fake-acp",
      permission: "deny",
      verify: false,
    });
    const started = await hub.start({ agent: "fake", prompt: "perm please" });
    const done = await hub.status({
      task: started.taskId!,
      wait: true,
      timeoutSec: 30,
    });
    assertEquals(done.status, "finished");
    assert(done.text.includes("permission answer: no"), done.text);
  } finally {
    await hub.close();
  }
});

test("acp e2e: send queues behind a running turn, cancel aborts it", async () => {
  const root = dir();
  const { hub } = harness(root);
  try {
    await hub.register({ name: "fake", command: "fake-acp", verify: false });
    const started = await hub.start({ agent: "fake", prompt: "hang in there" });
    const sessionId = started.sessionId;

    // Wait for the prompt to reach the agent: a session/cancel that lands
    // first would be dropped and the hanging turn would never settle.
    await waitFor(
      () =>
        received(join(root, "agent.jsonl")).some(
          (m) => m.method === "session/prompt",
        ),
      "the prompt to reach the agent",
    );

    // A follow-up while the hang is in flight queues.
    const queued = await hub.send({ session: sessionId, message: "more" });
    assertEquals(queued.status, "queued");

    // Cancelling the session drops the queue and aborts the turn.
    const cancelled = hub.cancel({ session: sessionId });
    assertEquals(cancelled.status, "running");
    const settled = await hub.status({
      task: started.taskId!,
      wait: true,
      timeoutSec: 30,
    });
    assertEquals(settled.status, "aborted");
    assertEquals(settled.stopReason, "cancelled");
    assert(
      received(join(root, "agent.jsonl")).some(
        (m) => m.method === "session/cancel",
      ),
      "the agent saw session/cancel",
    );

    // The queued task settled as aborted too.
    const queuedDone = await hub.status({
      task: queued.taskId!,
      wait: true,
      timeoutSec: 30,
    });
    assertEquals(queuedDone.status, "aborted");

    // The session still answers afterwards.
    const again = await hub.send({ session: sessionId, message: "back" });
    const done = await hub.status({
      task: again.taskId!,
      wait: true,
      timeoutSec: 30,
    });
    assertEquals(done.status, "finished");
    assert(done.text.includes("fake reply: back"), done.text);
  } finally {
    await hub.close();
  }
});

test("acp e2e: a sign-in requirement is saved, other failures are not", async () => {
  const root = dir();
  const { hub } = harness(root, undefined, undefined, {
    FAKE_ACP_AUTH: "required",
  });
  try {
    const registered = await hub.register({
      name: "fake",
      command: "fake-acp",
      verify: true,
    });
    assertEquals(registered.agent.auth, "required");
    assertEquals((await hub.list()).length, 1);
  } finally {
    await hub.close();
  }

  const root2 = dir();
  const second = harness(root2, undefined, undefined, {
    FAKE_ACP_AUTH: "error",
  });
  try {
    let failed = false;
    try {
      await second.hub.register({
        name: "fake",
        command: "fake-acp",
        verify: true,
      });
    } catch {
      failed = true;
    }
    assertEquals(failed, true);
    assertEquals((await second.hub.list()).length, 0);
  } finally {
    await second.hub.close();
  }
});

test("acp e2e: deny cancels when only allow options exist", async () => {
  const root = dir();
  const { hub } = harness(root);
  try {
    await hub.register({
      name: "fake",
      command: "fake-acp",
      permission: "deny",
      verify: false,
    });
    const started = await hub.start({
      agent: "fake",
      prompt: "onlyallow perm please",
    });
    const done = await hub.status({
      task: started.taskId!,
      wait: true,
      timeoutSec: 30,
    });
    assertEquals(done.status, "finished");
    assert(done.text.includes("permission answer: cancelled"), done.text);
  } finally {
    await hub.close();
  }
});

test("acp e2e: cancel grace stops a wedged process", async () => {
  const root = dir();
  const { hub } = harness(root, undefined, 20);
  try {
    await hub.register({
      name: "fake",
      command: "fake-acp",
      verify: false,
    });
    const started = await hub.start({
      agent: "fake",
      prompt: "hangnocancel please",
    });
    // Let the prompt reach the child before cancelling.
    await new Promise((resolve) => setTimeout(resolve, 30));
    hub.cancel({ task: started.taskId! });
    const done = await hub.status({
      task: started.taskId!,
      wait: true,
      timeoutSec: 5,
    });
    assertEquals(done.status, "aborted");
  } finally {
    await hub.close();
  }
});

test("acp e2e: a second turn stays on the same remote session", async () => {
  const root = dir();
  const { hub } = harness(root);
  try {
    await hub.register({ name: "fake", command: "fake-acp", verify: false });
    const first = await hub.start({ agent: "fake", prompt: "one" });
    await hub.status({ task: first.taskId!, wait: true, timeoutSec: 30 });

    const second = await hub.send({
      session: first.sessionId,
      message: "two",
    });
    assertEquals(second.sessionId, first.sessionId);
    const done = await hub.status({
      task: second.taskId!,
      wait: true,
      timeoutSec: 30,
    });
    assertEquals(done.status, "finished");
    assert(done.text.includes("fake reply: two"), done.text);

    // No second session/new on the run's process (the probe of verify=false
    // never ran): exactly one remote session was opened.
    const news = received(join(root, "agent.jsonl")).filter(
      (m) => m.method === "session/new",
    );
    assertEquals(news.length, 1);
  } finally {
    await hub.close();
  }
});

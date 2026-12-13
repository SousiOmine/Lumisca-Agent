/**
 * The AcpHost process lifecycle: lazy spawn, reuse across sessions,
 * retarget on a spec change, respawn after a crash, capability parsing
 * from the initialize result, and routing of session/update notifications
 * and server→client requests to the registered session handler.
 */

import { test } from "bun:test";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { AcpHostPool, type AcpSpawnSpec, capabilitiesOf } from "./host.ts";
import type { AcpChild } from "./jsonrpc.ts";

/** An in-memory ACP child: stdin lines are captured, and the test pushes
 * protocol lines into stdout. */
class FakeChild implements AcpChild {
  writes: string[] = [];
  killed = false;
  private out!: ReadableStreamDefaultController<Uint8Array>;
  readonly stdout = new ReadableStream<Uint8Array>({
    start: (controller) => {
      this.out = controller;
    },
  });
  readonly exited: Promise<number>;
  private resolveExit!: (code: number) => void;

  constructor() {
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  stdin = {
    write: (chunk: string) => {
      this.writes.push(chunk);
    },
    flush: () => {},
    end: () => {},
  };

  /** A protocol line the agent sends (a response, notification or
   * server→client request). */
  push(message: unknown): void {
    this.out.enqueue(new TextEncoder().encode(JSON.stringify(message) + "\n"));
  }

  /** The peer's pending request ids, newest last. */
  requestIds(): number[] {
    return this.writes
      .flatMap((line) => line.split("\n"))
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { id?: number })
      .flatMap((m) => (m.id === undefined ? [] : [m.id]));
  }

  /** The methods the client called, newest last. */
  methods(): string[] {
    return this.writes
      .flatMap((line) => line.split("\n"))
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { method?: string })
      .flatMap((m) => (m.method === undefined ? [] : [m.method]));
  }

  /** Answer the newest request. */
  answer(result: unknown): void {
    const id = this.requestIds().at(-1);
    assert(id !== undefined, "no pending request");
    this.push({ jsonrpc: "2.0", id, result });
  }

  /** Answer the newest request with a JSON-RPC error. */
  answerError(code: number, message: string): void {
    const id = this.requestIds().at(-1);
    assert(id !== undefined, "no pending request");
    this.push({ jsonrpc: "2.0", id, error: { code, message } });
  }

  /** The process dying on its own (crash). */
  die(): void {
    this.out.close();
    this.resolveExit(255);
  }

  kill(): void {
    this.killed = true;
    this.resolveExit(137);
  }
}

const SPEC: AcpSpawnSpec = { command: ["fake"], env: {}, cwd: "/tmp" };

/** A pool whose spawn records each child it made. */
function pool() {
  const children: FakeChild[] = [];
  const spawn = () => {
    const child = new FakeChild();
    children.push(child);
    return child;
  };
  return { pool: new AcpHostPool(spawn), children };
}

/** Spawn + handshake: start the call, answer the newest child's
 * initialize request. */
async function started(
  host: { ensure(): Promise<void> },
  children: FakeChild[],
  initializeResult: unknown = { protocolVersion: 1 },
) {
  const starting = host.ensure();
  await tick();
  children.at(-1)!.answer(initializeResult);
  await starting;
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("acp host: session/new on one shared, lazily spawned process", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  assertEquals(children.length, 0, "spawn is lazy");

  const opening = host.newSession("/tmp/w");
  await tick();
  children[0]!.answer({ protocolVersion: 1 });
  await tick();
  children[0]!.answer({ sessionId: "remote-1" });
  assertEquals((await opening).sessionId, "remote-1");
  assertEquals(children.length, 1);

  // A second host call reuses the process: no second spawn, no second
  // initialize.
  const again = host.newSession("/tmp/w");
  await tick();
  children[0]!.answer({ sessionId: "remote-2" });
  assertEquals((await again).sessionId, "remote-2");
  assertEquals(children.length, 1);

  await hosts.stopAll();
});

test("acp host: a spec change stops the old process and respawns", async () => {
  const { pool: hosts, children } = pool();
  hosts.host("server", SPEC);
  const host = hosts.host("server", { ...SPEC, env: { TOKEN: "x" } });
  await started(host, children);
  // The changed spec already stopped... nothing was running yet: the
  // first host was never spawned. Force one, then retarget.
  const opening = host.newSession("/tmp");
  await tick();
  children[0]!.answer({ sessionId: "r" });
  await opening;

  hosts.host("server", { ...SPEC, env: { TOKEN: "y" } });
  await waitFor(() => children[0]!.killed, "old process killed");

  const reopening = host.newSession("/tmp");
  await tick();
  assertEquals(children.length, 2, "a spec change respawns");
  children[1]!.answer({ protocolVersion: 1 });
  await tick();
  children[1]!.answer({ sessionId: "remote-3" });
  assertEquals((await reopening).sessionId, "remote-3");
  await hosts.stopAll();
});

test("acp host: a crash marks the process and the next call respawns", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  await started(host, children);
  assertEquals(host.needsRebind, false);

  children[0]!.die();
  await waitFor(() => host.needsRebind, "crash marked");

  const opening = host.newSession("/tmp");
  await tick();
  assertEquals(children.length, 2, "the next call respawns");
  children[1]!.answer({ protocolVersion: 1 });
  await tick();
  children[1]!.answer({ sessionId: "remote-4" });
  assertEquals((await opening).sessionId, "remote-4");
  await hosts.stopAll();
});

test("acp host: updates and requests route to the session's handler", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  await started(host, children);

  const updates: unknown[] = [];
  const requests: string[] = [];
  host.register("s1", {
    update: (u) => updates.push(u),
    request: async (method) => {
      requests.push(method);
      return { outcome: { outcome: "selected", optionId: "yes" } };
    },
  });
  host.register("s2", { update: () => {} });

  const child = children[0]!;
  child.push({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "s1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "hi" },
      },
    },
  });
  // A request with the session id inside params routes the same way, and
  // its answer is written back to the agent.
  child.push({
    jsonrpc: "2.0",
    id: 900,
    method: "session/request_permission",
    params: { sessionId: "s1", options: [] },
  });
  // A notification for another session never reaches s1's handler.
  child.push({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s2", update: { sessionUpdate: "plan" } },
  });
  await waitFor(
    () => updates.length === 1 && requests.length === 1,
    "routed update and request",
  );

  assertEquals(updates.length, 1);
  assertEquals(
    (updates[0] as { sessionUpdate: string }).sessionUpdate,
    "agent_message_chunk",
  );
  assertEquals(requests, ["session/request_permission"]);
  await waitFor(
    () =>
      child.writes.some((line) =>
        line.split("\n").some((l) => l !== "" && JSON.parse(l).id === 900),
      ),
    "the request's answer",
  );
  const answer = child.writes
    .flatMap((line) => line.split("\n"))
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((m) => m.id === 900);
  assert(answer !== undefined);
  assertEquals(
    (answer.result as { outcome: { optionId: string } }).outcome.optionId,
    "yes",
  );
  await hosts.stopAll();
});

test("acp host: the initialize result parses into capabilities", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  await started(host, children, {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {}, delete: {} },
    },
    authMethods: [
      { id: "oauth", name: "Sign in", description: "Browser flow" },
    ],
    agentInfo: { name: "fake", title: "Fake", version: "1.2.3" },
  });
  assertEquals(host.capabilities, {
    loadSession: true,
    resume: true,
    delete: true,
    authMethods: [
      { id: "oauth", name: "Sign in", description: "Browser flow" },
    ],
    agentInfo: { name: "fake", title: "Fake", version: "1.2.3" },
  });

  // session/delete is issued only because the agent advertised it.
  const deleting = host.deleteSession("gone");
  await tick();
  children[0]!.answer({});
  await deleting;
  assert(children[0]!.methods().includes("session/delete"));
  await hosts.stopAll();
});

test("acp host: deleteSession is a no-op without the capability", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  await started(host, children, {
    protocolVersion: 1,
    agentCapabilities: {},
  });
  await host.deleteSession("gone");
  assertEquals(children[0]!.methods().includes("session/delete"), false);
  await hosts.stopAll();
});

test("acp host: prompt returns the stop reason and streams updates", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  await started(host, children);

  const updates: string[] = [];
  host.register("s1", {
    update: (update) => {
      const u = update as { sessionUpdate: string };
      updates.push(u.sessionUpdate);
    },
  });

  const prompting = host.prompt("s1", "hello");
  await tick();
  const child = children[0]!;
  child.push({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "s1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "working" },
      },
    },
  });
  child.answer({ stopReason: "end_turn", usage: { tokens: 12 } });
  const result = await prompting;
  assertEquals(result.stopReason, "end_turn");
  assertEquals(result.usage, { tokens: 12 });
  assertEquals(updates, ["agent_message_chunk"]);
  await hosts.stopAll();
});

test("acp host: a timed-out prompt stops the wedged process", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  await started(host, children);
  host.register("s1", { update: () => {} });
  const prompting = host.prompt("s1", "hang", { timeoutMs: 10 });
  await assertRejects(() => prompting);
  assertEquals(host.needsRebind, true);
  await hosts.stopAll();
});

test("acp host: setMode falls back to session/set_mode", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  await started(host, children);

  const setting = host.setMode("s1", "plan");
  await tick();
  // session/set_config_option is refused → session/set_mode is tried.
  children[0]!.answerError(-32601, "unknown method");
  await tick();
  children[0]!.answer({});
  await setting;
  const methods = children[0]!.methods();
  assert(methods.includes("session/set_config_option"));
  assert(methods.includes("session/set_mode"));
  await hosts.stopAll();
});

test("acp host: cancel notifies the process", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  await started(host, children);
  host.cancel("s1");
  assert(children[0]!.methods().includes("session/cancel"));
  await hosts.stopAll();
});

test("acp host: resume and load address the stored session id", async () => {
  const { pool: hosts, children } = pool();
  const host = hosts.host("server", SPEC);
  await started(host, children, {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: true },
    },
  });

  const resuming = host.resumeSession("stored-1", "/tmp");
  await tick();
  children[0]!.answer({});
  await resuming;

  const loading = host.loadSession("stored-1", "/tmp");
  await tick();
  children[0]!.answer({});
  await loading;

  const methods = children[0]!.methods();
  assert(methods.includes("session/resume"));
  assert(methods.includes("session/load"));
  await hosts.stopAll();
});

test("capabilitiesOf reads missing fields as unsupported", () => {
  assertEquals(capabilitiesOf(undefined), {
    loadSession: false,
    resume: false,
    delete: false,
    authMethods: [],
  });
  assertEquals(capabilitiesOf({ agentCapabilities: {} }).resume, false);
  // The ACP wire advertises capabilities as empty objects; a boolean true
  // from an older agent is tolerated too.
  assertEquals(
    capabilitiesOf({
      agentCapabilities: { sessionCapabilities: { resume: {}, delete: {} } },
    }).resume,
    true,
  );
  assertEquals(
    capabilitiesOf({
      agentCapabilities: { sessionCapabilities: { resume: true } },
    }).resume,
    true,
  );
  // Malformed entries drop out instead of throwing.
  assertEquals(
    capabilitiesOf({ authMethods: [{ id: "x" }, "junk", { noId: 1 }] })
      .authMethods,
    [{ id: "x", name: "x" }],
  );
});

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * The AcpHost process lifecycle: lazy spawn, reuse across sessions,
 * retarget on a spec change, respawn after a crash, and routing of
 * session/update notifications and server→client requests to the
 * registered session handler.
 */

import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import { AcpHostPool, type AcpSpawnSpec } from "./host.ts";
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

  /** Answer the newest request. */
  answer(result: unknown): void {
    const id = this.requestIds().at(-1);
    assert(id !== undefined, "no pending request");
    this.push({ jsonrpc: "2.0", id, result });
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
) {
  const starting = host.ensure();
  await tick();
  children.at(-1)!.answer({ protocolVersion: 1 });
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
  assertEquals(await opening, "remote-1");
  assertEquals(children.length, 1);

  // A second host call reuses the process: no second spawn, no second
  // initialize.
  const again = host.newSession("/tmp/w");
  await tick();
  children[0]!.answer({ sessionId: "remote-2" });
  assertEquals(await again, "remote-2");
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
  assertEquals(await reopening, "remote-3");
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
  assertEquals(await opening, "remote-4");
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

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

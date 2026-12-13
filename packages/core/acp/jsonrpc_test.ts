import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import { type AcpChild, AcpPeer } from "./jsonrpc.ts";

const encoder = new TextEncoder();

/** A controllable `AcpChild`: `feed` puts bytes on stdout, `written`
 * collects what the peer wrote to stdin. */
class FakeChild implements AcpChild {
  written: string[] = [];
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  private resolveExit!: (code: number) => void;
  constructor() {
    this.stdout = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
    });
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }
  readonly stdin = {
    write: (chunk: string): void => {
      this.written.push(chunk);
    },
    flush: (): void => {},
    end: (): void => {},
  };
  feed(text: string): void {
    this.controller.enqueue(encoder.encode(text));
  }
  end(code = 0): void {
    try {
      this.controller.close();
    } catch {
      // Closed already.
    }
    this.resolveExit(code);
  }
  kill(): void {
    this.end(143);
  }
}

test("a request resolves with the response's result", async () => {
  const child = new FakeChild();
  const peer = new AcpPeer(child);
  const pending = peer.request<{ protocolVersion: number }>("initialize", {
    protocolVersion: 1,
  });
  assertEquals(child.written.length, 1);
  const sent = JSON.parse(child.written[0]!) as { id: number; method: string };
  assertEquals(sent.method, "initialize");
  child.feed(
    `${JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: { protocolVersion: 1 } })}\n`,
  );
  assertEquals(await pending, { protocolVersion: 1 });
  peer.close();
});

test("fragmented and batched lines both parse", async () => {
  const child = new FakeChild();
  const peer = new AcpPeer(child);
  const first = peer.request<unknown>("initialize", {});
  const second = peer.request<unknown>("session/new", {});
  const id1 = (JSON.parse(child.written[0]!) as { id: number }).id;
  const id2 = (JSON.parse(child.written[1]!) as { id: number }).id;
  // The second reply arrives in three fragments, the first piggybacks on
  // the last piece: chunking must not matter.
  const line1 = `${JSON.stringify({ jsonrpc: "2.0", id: id1, result: { a: 1 } })}\n`;
  const line2 = `${JSON.stringify({ jsonrpc: "2.0", id: id2, result: { b: 2 } })}\n`;
  child.feed(line2.slice(0, 10));
  child.feed(line2.slice(10));
  child.feed(line1 + line2.slice(30));
  child.feed(line2.slice(30));
  assertEquals(await second, { b: 2 });
  assertEquals(await first, { a: 1 });
  peer.close();
});

test("notifications and agent requests interleave with a pending call", async () => {
  const child = new FakeChild();
  const peer = new AcpPeer(child);
  const pending = peer.request<unknown>("session/new", {});
  const id = (JSON.parse(child.written[0]!) as { id: number }).id;
  // A session/update notification and an fs/read_text_file request arrive
  // before the response: the notification is dropped, the request is
  // answered MethodNotFound.
  child.feed(
    `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s" } })}\n`,
  );
  child.feed(
    `${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "fs/read_text_file", params: {} })}\n`,
  );
  child.feed(`${JSON.stringify({ jsonrpc: "2.0", id, result: { ok: 1 } })}\n`);
  assertEquals(await pending, { ok: 1 });
  const refusal = JSON.parse(child.written[1]!) as {
    id: number;
    error: { code: number };
  };
  assertEquals(refusal.id, 99);
  assertEquals(refusal.error.code, -32601);
  peer.close();
});

test("a JSON-RPC error response rejects the request", async () => {
  const child = new FakeChild();
  const peer = new AcpPeer(child);
  const pending = peer.request<unknown>("session/new", {});
  const id = (JSON.parse(child.written[0]!) as { id: number }).id;
  child.feed(
    `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "auth required" } })}\n`,
  );
  await pending.then(
    () => {
      throw new Error("should have rejected");
    },
    (error: Error) => assertEquals(error.message, "auth required"),
  );
  peer.close();
});

test("stdout ending rejects outstanding requests", async () => {
  const child = new FakeChild();
  const peer = new AcpPeer(child);
  const pending = peer.request<unknown>("session/new", {});
  child.end(1);
  await pending.then(
    () => {
      throw new Error("should have rejected");
    },
    (error: Error) => assert(error.message.length > 0),
  );
});

test("a non-JSON line on stdout is ignored", async () => {
  const child = new FakeChild();
  const peer = new AcpPeer(child);
  const pending = peer.request<unknown>("initialize", {});
  const id = (JSON.parse(child.written[0]!) as { id: number }).id;
  child.feed("agent banner 1.0, not json\n");
  child.feed(`${JSON.stringify({ jsonrpc: "2.0", id, result: null })}\n`);
  assertEquals(await pending, null);
  peer.close();
});

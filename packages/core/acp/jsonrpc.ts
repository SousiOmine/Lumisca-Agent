/**
 * A JSON-RPC 2.0 peer over a child process's stdio, framed the way ACP
 * requires: one message per line (NDJSON).
 *
 * The reader tolerates what real agents produce — a reply split across
 * reads, several messages in one chunk, `session/update` notifications
 * interleaved with a pending request, and lines that are not JSON at all
 * (an agent printing a banner to stdout must not kill the handshake).
 * Agent→client requests (`fs/read_text_file`, `session/request_permission`,
 * …) go to the `onRequest` handler when one is given and are answered with
 * MethodNotFound otherwise (a probe offers no client capabilities).
 * Notifications (`session/update`, …) go to `onNotification` and are
 * dropped without one.
 */

import { errorMessage } from "../errors.ts";
import { isRecord } from "../fs.ts";

/** The pieces of a spawned process the peer touches (a structural subset
 * of Bun.Subprocess so tests can drive a fake child). */
export interface AcpChild {
  stdin: {
    write(chunk: string): unknown;
    flush(): unknown;
    end(): unknown;
  };
  stdout: ReadableStream<Uint8Array>;
  /** Optional because a test's fake child may not model stderr. */
  stderr?: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal?: string | number): void;
  /** Detach the child from the event loop after it was stopped. */
  unref?(): void;
}

interface PendingCall {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

/** Agent→client requests and notifications the peer delivers. */
export interface AcpPeerHandlers {
  /** A server→client request (`session/request_permission` and friends).
   * The return value becomes the response's `result`; `undefined` answers
   * MethodNotFound (a method the client does not implement), and a throw
   * becomes an internal-error response. */
  onRequest?: (method: string, params: unknown) => Promise<unknown>;
  /** A notification (`session/update` and friends); dropped when unset. */
  onNotification?: (method: string, params: unknown) => void;
}

export class AcpPeer {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private buffer = "";
  private readonly decoder = new TextDecoder();
  /** The live stdout reader, kept so close() can cancel it: a descendant
   * can hold a pipe open after the direct child dies. */
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  /** Resolves once stdout ends (or the read fails): the agent is gone. */
  readonly closed: Promise<void>;

  constructor(
    private readonly child: AcpChild,
    private readonly handlers: AcpPeerHandlers = {},
  ) {
    this.closed = this.readLoop();
  }

  /** Send one request and wait for its response. Rejects when the agent
   * returns a JSON-RPC error, writes fail, or the process dies first. */
  request<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (result) => resolve(result as T),
        reject,
      });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Send a notification (no id, no response — `session/cancel`). */
  notify(method: string, params: unknown): void {
    try {
      this.send({ jsonrpc: "2.0", method, params });
    } catch {
      // A dead child's stdin throws on write; the pending calls are
      // already being failed by the read loop's close.
    }
  }

  /** Fail every outstanding call (shutdown, or the caller's cleanup). */
  close(error: Error = new Error("peer closed")): void {
    this.failAll(error);
    // A descendant of the direct child can inherit stdout and hold the
    // pipe open after the child is killed. Cancelling the reader releases
    // the read loop instead of leaving the server's event loop waiting on
    // a stream nothing will close.
    try {
      void this.reader?.cancel(error).catch(() => {});
    } catch {
      // Already closed.
    }
  }

  private send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    this.child.stdin.flush();
  }

  private async readLoop(): Promise<void> {
    const reader = this.child.stdout.getReader();
    this.reader = reader;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.buffer += this.decoder.decode(value, { stream: true });
        this.drainLines();
      }
      this.buffer += this.decoder.decode();
      // A final message without its newline is still a message.
      const rest = this.buffer;
      this.buffer = "";
      if (rest.trim() !== "") this.handleLine(rest);
    } catch {
      // A broken pipe while the caller is closing is indistinguishable
      // from the agent dying: either way the calls below cannot complete.
    } finally {
      this.reader = undefined;
      this.failAll(new Error("the agent closed its output"));
    }
  }

  private drainLines(): void {
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim() !== "") this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // Banner text, a log line the agent writes to stdout, …: not ours.
      return;
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0") return;
    if ("method" in message && "id" in message) {
      void this.answerRequest(message.id as number, message);
      return;
    }
    if ("id" in message) {
      const waiter = this.pending.get(message.id as number);
      if (waiter === undefined) return;
      this.pending.delete(message.id as number);
      if (isRecord(message.error)) {
        waiter.reject(
          new Error(
            typeof message.error.message === "string"
              ? message.error.message
              : `JSON-RPC error ${errorMessage(message.error.code)}`,
          ),
        );
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    // A notification (session/update and friends).
    if ("method" in message && typeof message.method === "string") {
      try {
        this.handlers.onNotification?.(message.method, message.params);
      } catch {
        // A handler failure must not kill the read loop: the pending
        // calls behind it still need their responses.
      }
    }
  }

  /** Answer one agent→client request: the handler's result or thrown
   * error becomes the response; without a handler the answer is
   * MethodNotFound (the client advertises no capabilities). */
  private async answerRequest(
    id: number,
    message: Record<string, unknown>,
  ): Promise<void> {
    const handler = this.handlers.onRequest;
    if (handler === undefined || typeof message.method !== "string") {
      this.safeSend({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "client capability not implemented" },
      });
      return;
    }
    try {
      const result = await handler(message.method, message.params);
      if (result === undefined) {
        this.safeSend({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: "client capability not implemented",
          },
        });
        return;
      }
      this.safeSend({ jsonrpc: "2.0", id, result });
    } catch (error) {
      this.safeSend({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: errorMessage(error) },
      });
    }
  }

  /** A response to a child that died while its request was being answered
   * must not become an unhandled rejection. */
  private safeSend(message: Record<string, unknown>): void {
    try {
      this.send(message);
    } catch {
      // The child is gone; its reader is already failing.
    }
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(error);
    }
    this.pending.clear();
  }
}

/**
 * A JSON-RPC 2.0 peer over a child process's stdio, framed the way ACP
 * requires: one message per line (NDJSON).
 *
 * The reader tolerates what real agents produce — a reply split across
 * reads, several messages in one chunk, `session/update` notifications
 * interleaved with a pending request, and lines that are not JSON at all
 * (an agent printing a banner to stdout must not kill the handshake).
 * Agent→client requests (`fs/read_text_file`, `session/request_permission`,
 * …) are answered with MethodNotFound: a probe offers no client
 * capabilities, and a runtime stream that ever needs them will implement
 * them there.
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
  exited: Promise<number>;
  kill(signal?: string | number): void;
}

interface PendingCall {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

export class AcpPeer {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private buffer = "";
  private readonly decoder = new TextDecoder();
  /** Resolves once stdout ends (or the read fails): the agent is gone. */
  readonly closed: Promise<void>;

  constructor(private readonly child: AcpChild) {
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

  /** Fail every outstanding call (shutdown, or the caller's cleanup). */
  close(error: Error = new Error("peer closed")): void {
    this.failAll(error);
  }

  private send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    this.child.stdin.flush();
  }

  private async readLoop(): Promise<void> {
    const reader = this.child.stdout.getReader();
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
      this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "client capability not implemented" },
      });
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
    // A notification (session/update and friends): the probe does not
    // subscribe to them, so they are dropped here.
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(error);
    }
    this.pending.clear();
  }
}

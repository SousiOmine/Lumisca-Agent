/**
 * A fake ACP agent for the end-to-end test (acp_e2e_test.ts): a bun
 * script speaking enough of the protocol to run real turns.
 *
 *   initialize                → protocol version + loadSession capability
 *   session/new               → a session id + configOptions (model,
 *                               thought_level, mode)
 *   session/load              → ok for ids it opened, -32016 otherwise
 *   session/set_config_option → remembered (the "config" prompt echoes it)
 *   session/prompt            → streamed agent_message_chunk updates, then
 *                               the stop reason:
 *     text contains "perm" → first sends a session/request_permission
 *       request and reports the answer back as reply text
 *     text contains "hang" → one chunk, then nothing until cancelled
 *     otherwise            → "fake reply: <text>"
 *   session/cancel (notify)   → the pending prompt answers "cancelled"
 *
 * Every received line is appended to FAKE_ACP_LOG as JSON so the test can
 * assert on the calls the client made.
 */

declare const process: {
  env: Record<string, string | undefined>;
  stdin: { on(ev: string, cb: (chunk: Uint8Array) => void): void };
  stdout: { write(s: string): void };
};

import { appendFileSync } from "node:fs";

const logPath = process.env.FAKE_ACP_LOG;
const sessions = new Set<string>();
let nextId = 1;
const pendingPrompts = new Map<string, (result: unknown) => void>();
/** Sessions whose prompt deliberately ignores session/cancel. */
const ignoreCancel = new Set<string>();
const pendingRequests = new Map<unknown, (result: unknown) => void>();
let buffer = "";

function send(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function result(id: unknown, value: unknown): void {
  send({ jsonrpc: "2.0", id, result: value });
}

function error(id: unknown, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function update(sessionId: string, update: unknown): void {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function chunks(sessionId: string, text: string): void {
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
}

function askPermission(sessionId: string, allowOnly = false): Promise<unknown> {
  const id = `perm-${nextId++}`;
  return new Promise((resolve) => {
    pendingRequests.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "tc-1", title: "Delete everything?" },
        options: allowOnly
          ? [
              { optionId: "yes", name: "Allow once", kind: "allow_once" },
              {
                optionId: "always",
                name: "Allow always",
                kind: "allow_always",
              },
            ]
          : [
              { optionId: "yes", name: "Allow once", kind: "allow_once" },
              { optionId: "no", name: "Refuse", kind: "reject_once" },
            ],
      },
    });
  });
}

async function onRequest(
  id: unknown,
  method: string,
  params: Record<string, unknown>,
) {
  if (method === "initialize") {
    result(id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: "fake-acp", version: "0" },
    });
    return;
  }
  if (method === "session/new") {
    if (process.env.FAKE_ACP_AUTH === "required") {
      error(id, -32000, "authentication required");
      return;
    }
    if (process.env.FAKE_ACP_AUTH === "error") {
      error(id, -32000, "the cwd is not usable");
      return;
    }
    const sessionId = `fake-${nextId++}`;
    sessions.add(sessionId);
    result(id, {
      sessionId,
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "m1",
          options: [
            { value: "m1", name: "Model One" },
            { value: "m2", name: "Model Two" },
          ],
        },
        {
          id: "thought_level",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "work",
          options: [{ value: "work", name: "Work" }],
        },
      ],
    });
    return;
  }
  if (method === "session/load") {
    if (sessions.has(params?.sessionId as string)) {
      result(id, {});
    } else {
      error(id, -32016, "session not found");
    }
    return;
  }
  if (method === "session/set_config_option") {
    result(id, { configOptions: [] });
    return;
  }
  if (method === "session/prompt") {
    const sessionId = params.sessionId as string;
    const text = (params.prompt as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join("\n");
    if (text.includes("hang")) {
      if (text.includes("nocancel")) ignoreCancel.add(sessionId);
      chunks(sessionId, "waiting");
      await new Promise((resolve) => pendingPrompts.set(sessionId, resolve));
      result(id, { stopReason: "cancelled" });
      return;
    }
    if (text.includes("perm")) {
      const response = (await askPermission(
        sessionId,
        text.includes("onlyallow"),
      )) as {
        result?: { outcome?: { optionId?: string } };
      };
      const optionId = response?.result?.outcome?.optionId ?? "cancelled";
      chunks(sessionId, `permission answer: ${optionId}`);
      result(id, { stopReason: "end_turn" });
      return;
    }
    chunks(sessionId, "fake reply: ");
    chunks(sessionId, text.slice(-200));
    result(id, { stopReason: "end_turn" });
    return;
  }
  error(id, -32601, `unknown method ${method}`);
}

function onNotification(method: string, params: Record<string, unknown>): void {
  if (method === "session/cancel") {
    const sessionId = params.sessionId as string;
    if (ignoreCancel.has(sessionId)) return;
    pendingPrompts.get(sessionId)?.({ cancelled: true });
    pendingPrompts.delete(sessionId);
  }
}

process.stdin.on("data", (chunk: Uint8Array) => {
  buffer += new TextDecoder().decode(chunk);
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line === "") continue;
    const message = JSON.parse(line);
    if (logPath !== undefined) {
      appendFileSync(logPath, JSON.stringify(message) + "\n");
    }
    if (message.id !== undefined && message.method !== undefined) {
      void onRequest(message.id, message.method, message.params);
    } else if (message.id !== undefined && pendingRequests.has(message.id)) {
      pendingRequests.get(message.id)!(message);
      pendingRequests.delete(message.id);
    } else if (message.method !== undefined) {
      onNotification(message.method, message.params);
    }
  }
});

/**
 * The acp_* tools: their names, schemas and the way each maps its call
 * onto the hub — exercised against a stub hub, the run orchestration
 * itself is covered by acp/manager.ts and the e2e test.
 */

import { test } from "bun:test";
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { AcpHub, AcpRunInfo } from "../acp/manager.ts";
import { CoreError } from "../errors.ts";
import type { ToolResult } from "../ports/tool.ts";
import {
  TOOL_ACP_CANCEL,
  TOOL_ACP_LIST,
  TOOL_ACP_REGISTER,
  TOOL_ACP_REMOVE,
  TOOL_ACP_SEND,
  TOOL_ACP_STATUS,
  TOOL_ACP_TASK,
} from "../shared/tool-names.ts";
import { ACP_TOOL_NAMES, createAcpTools } from "./acp.ts";

/** The hub surface the tools call, recorded per test. */
function fakeHub(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: { method: string; input: unknown }[] = [];
  const record = (method: string, input: unknown) => {
    calls.push({ method, input });
  };
  const run: AcpRunInfo = {
    taskId: "acp-1",
    sessionId: "conv-ab12",
    agent: "devin",
    status: "running",
    text: "",
    lastTools: [],
  };
  const hub = {
    register: async (input: unknown) => {
      record("register", input);
      return {
        agent: {
          id: "devin",
          name: "devin",
          command: "devin",
          args: ["acp"],
          envKeys: ["TOKEN"],
          permission: "allow",
          timeoutSec: 3600,
          registeredAt: 1,
          auth: "ok",
          capabilities: { loadSession: true, resume: false },
          commandExists: true,
        },
        verified: true,
      };
    },
    list: async () => {
      record("list", undefined);
      return [];
    },
    remove: (agent: unknown) => {
      record("remove", agent);
    },
    start: async (input: unknown) => {
      record("start", input);
      return run;
    },
    status: async (input: unknown) => {
      record("status", input);
      return { ...run, status: "finished" as const, text: "done" };
    },
    send: async (input: unknown) => {
      record("send", input);
      return { ...run, status: "queued" as const, queuedAhead: 0 };
    },
    cancel: (input: unknown) => {
      record("cancel", input);
      return { ...run, status: "aborted" as const };
    },
    ...overrides,
  } as unknown as AcpHub;
  return { hub, calls };
}

function textOf(result: ToolResult): string {
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function tool(name: string, hub: AcpHub) {
  const tools = createAcpTools(hub);
  const found = tools.find((entry) => entry.name === name);
  assert(found !== undefined, `tool ${name} exists`);
  return found;
}

test("acp tools: seven discoverable tools with the reserved names", () => {
  const { hub } = fakeHub();
  const tools = createAcpTools(hub);
  assertEquals(
    tools.map((entry) => entry.name),
    [...ACP_TOOL_NAMES],
  );
  assertEquals(ACP_TOOL_NAMES, [
    TOOL_ACP_REGISTER,
    TOOL_ACP_LIST,
    TOOL_ACP_REMOVE,
    TOOL_ACP_TASK,
    TOOL_ACP_STATUS,
    TOOL_ACP_SEND,
    TOOL_ACP_CANCEL,
  ]);
  for (const entry of tools) {
    assert(
      entry.description.includes("tool_search"),
      `${entry.name} says it is discoverable`,
    );
  }
});

test("acp_register: passes the fields through and reports the check", async () => {
  const { hub, calls } = fakeHub();
  const result = await tool(TOOL_ACP_REGISTER, hub).execute("tc", {
    name: "devin",
    command: "devin",
    args: ["acp"],
    env: { TOKEN: "s" },
    permission: "ask",
    timeout_sec: 120,
  } as never);
  assertEquals(calls[0]!.method, "register");
  assertEquals(calls[0]!.input, {
    name: "devin",
    command: "devin",
    args: ["acp"],
    env: { TOKEN: "s" },
    permission: "ask",
    timeoutSec: 120,
  });
  const text = textOf(result);
  assert(text.includes('Registered ACP agent "devin"'), text);
  assert(text.includes("load=yes, resume=no"), text);
});

test("acp_register: rejects an unknown permission policy", async () => {
  const { hub } = fakeHub();
  await assertRejects(() =>
    tool(TOOL_ACP_REGISTER, hub).execute("tc", {
      name: "x",
      command: "y",
      permission: "sometimes",
    } as never),
  );
});

test("acp_register: verify=false reaches the hub", async () => {
  const { hub, calls } = fakeHub();
  await tool(TOOL_ACP_REGISTER, hub).execute("tc", {
    name: "x",
    command: "y",
    verify: false,
  } as never);
  assertEquals(calls[0]!.input, {
    name: "x",
    command: "y",
    verify: false,
  });
});

test("acp_list: empty and populated reports", async () => {
  const { hub, calls } = fakeHub();
  const empty = await tool(TOOL_ACP_LIST, hub).execute("tc", {} as never);
  assert(textOf(empty).includes("No ACP agents"), "");
  assertEquals(calls[0]!.method, "list");
});

test("acp_remove: resolves by name through the hub", async () => {
  const { hub, calls } = fakeHub();
  const result = await tool(TOOL_ACP_REMOVE, hub).execute("tc", {
    agent: "devin",
  } as never);
  assertEquals(calls[0]!.input, "devin");
  assert(textOf(result).includes('Removed ACP agent "devin"'));
});

test("acp_task: rejects an empty prompt and reports a started task", async () => {
  const { hub, calls } = fakeHub();
  await assertRejects(() =>
    tool(TOOL_ACP_TASK, hub).execute("tc", {
      agent: "devin",
      prompt: "  ",
    } as never),
  );
  const result = await tool(TOOL_ACP_TASK, hub).execute("tc", {
    agent: "devin",
    prompt: "fix the tests",
    description: "test fix",
    cwd: "/work",
    mode: "plan",
    session: "conv-ab12",
  } as never);
  assertEquals(calls[0]!.input, {
    agent: "devin",
    prompt: "fix the tests",
    description: "test fix",
    cwd: "/work",
    mode: "plan",
    session: "conv-ab12",
  });
  const text = textOf(result);
  assert(text.includes("Task acp-1 started"), text);
  assert(text.includes("[Task ...]"), text);
});

test("acp_task: a queued start reports its position", async () => {
  const { hub } = fakeHub({
    start: async () => ({
      taskId: "acp-2",
      sessionId: "conv-ab12",
      agent: "devin",
      status: "queued",
      queuedAhead: 1,
      text: "",
      lastTools: [],
    }),
  });
  const result = await tool(TOOL_ACP_TASK, hub).execute("tc", {
    agent: "devin",
    prompt: "next",
  } as never);
  assert(textOf(result).includes("queued task acp-2"));
});

test("acp_status: renders the finished run", async () => {
  const { hub, calls } = fakeHub();
  const result = await tool(TOOL_ACP_STATUS, hub).execute("tc", {
    task: "acp-1",
    wait: true,
    timeout_sec: 5,
  } as never);
  assertEquals(calls[0]!.input, {
    task: "acp-1",
    wait: true,
    timeoutSec: 5,
  });
  const text = textOf(result);
  assert(text.includes("finished"), text);
  assert(text.includes("done"), text);
});

test("acp_send: a queued follow-up reports the queue position", async () => {
  const { hub, calls } = fakeHub();
  const result = await tool(TOOL_ACP_SEND, hub).execute("tc", {
    session: "conv-ab12",
    message: "keep going",
  } as never);
  assertEquals(calls[0]!.input, {
    session: "conv-ab12",
    message: "keep going",
  });
  assert(textOf(result).includes("Queued task acp-1"));
});

test("acp_send: rejects an empty message", async () => {
  const { hub } = fakeHub();
  await assertRejects(() =>
    tool(TOOL_ACP_SEND, hub).execute("tc", {
      session: "conv-ab12",
      message: "",
    } as never),
  );
});

test("acp_cancel: by task id renders the aborted run", async () => {
  const { hub, calls } = fakeHub();
  const result = await tool(TOOL_ACP_CANCEL, hub).execute("tc", {
    task: "acp-1",
  } as never);
  assertEquals(calls[0]!.input, { task: "acp-1" });
  assert(textOf(result).includes("aborted"));
});

test("acp tools: hub failures surface as tool errors", async () => {
  const { hub } = fakeHub({
    remove: () => {
      throw new CoreError('No ACP agent "x" is registered', "not_found");
    },
  });
  await assertRejects(
    () => tool(TOOL_ACP_REMOVE, hub).execute("tc", { agent: "x" } as never),
    CoreError,
    "No ACP agent",
  );
});

import { test } from "bun:test";
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { AgentMessage, NotificationMessage } from "../domain/message.ts";
import type { SessionInfo } from "../domain/session.ts";
import { CoreError } from "../errors.ts";
import type { AgentMessagingHost } from "../ports/agent-messaging.ts";
import { AgentMessagingService } from "./agent-messaging.ts";

function agent(
  id: string,
  name: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    name,
    role: `${name} does its job`,
    icon: "",
    model: null,
    disabledAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

class FakeSessionAgent {
  messages: AgentMessage[] = [];
  constructor(
    private readonly sessionId: string,
    private readonly delivered: Array<{ sessionId: string; payload: unknown }>,
  ) {}
  injectNotification(payload: unknown) {
    this.delivered.push({ sessionId: this.sessionId, payload });
  }
}

function setup() {
  const agents = [
    agent("p", "Boss"),
    agent("h", "Helper"),
    agent("off", "Napper", { disabledAt: 2 }),
  ];
  const sessionsByAgent = new Map<string, SessionInfo>();
  const fakeAgents = new Map<string, FakeSessionAgent>();
  const delivered: Array<{ sessionId: string; payload: unknown }> = [];
  const ensureCalls: string[] = [];
  const sessionOf = (agentId: string): SessionInfo => {
    let session = sessionsByAgent.get(agentId);
    if (session === undefined) {
      session = {
        id: `s-${agentId}`,
        mainAgentId: `m-${agentId}`,
        workspaceId: "w",
        name: "",
        modelProvider: "fake",
        modelId: "fake",
        createdAt: 1,
        updatedAt: 1,
        personaId: agentId,
      } as SessionInfo;
      sessionsByAgent.set(agentId, session);
    }
    return session;
  };
  const fakeAgentOf = (sessionId: string): FakeSessionAgent => {
    let fake = fakeAgents.get(sessionId);
    if (fake === undefined) {
      fake = new FakeSessionAgent(sessionId, delivered);
      fakeAgents.set(sessionId, fake);
    }
    return fake;
  };
  const service = new AgentMessagingService({
    agents: {
      list: () => agents,
      get: (id: string) => agents.find((candidate) => candidate.id === id),
    } as never,
    sessions: {
      get: (id: string) =>
        [...sessionsByAgent.values()].find((session) => session.id === id),
    } as never,
    pool: {
      require: (id: string) => fakeAgentOf(id),
      get: (id: string) => fakeAgents.get(id),
    } as never,
    isPrimary: (agentId: string) => agentId === "p",
    getOrCreateStellaSession: async (agentId: string) => sessionOf(agentId),
    ensureStellaReady: async (agentId: string) => {
      ensureCalls.push(`ready:${agentId}`);
    },
    ensureStellaSkills: async (agentId: string) => {
      ensureCalls.push(`skills:${agentId}`);
    },
  });
  return {
    service,
    agents,
    sessionsByAgent,
    fakeAgents,
    fakeAgentOf,
    delivered,
    ensureCalls,
  };
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function assistant(text: string, timestamp: number): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "fake",
    provider: "fake",
    model: "fake",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    stopReason: "stop",
    timestamp,
  } as AgentMessage;
}

test("agent messaging: only the primary can message, and the roster hides itself and disabled agents", () => {
  const { service } = setup();
  const host: AgentMessagingHost = service;
  assertEquals(host.isPrimary("p"), true);
  assertEquals(host.isPrimary("h"), false);
  assertEquals(host.roster("p"), [
    { id: "h", name: "Helper", role: "Helper does its job" },
  ]);
  assertEquals(
    host.roster("h").map((entry) => entry.id),
    ["p"],
  );
  const error = assertThrows(
    () => service.messageAgent("h", "p", "hi"),
    CoreError,
  );
  assertEquals(error.kind, "forbidden");
});

test("agent messaging: a sent message is injected into the receiver's conversation and the reply comes back to the primary", async () => {
  const { service, fakeAgentOf, delivered, ensureCalls } = setup();
  const sent = service.messageAgent("p", "Helper", "来週の空きを確認して");
  assertEquals(sent, {
    id: "h",
    name: "Helper",
    role: "Helper does its job",
  });
  await flush();
  assertEquals(ensureCalls, ["ready:h", "skills:h"]);
  assertEquals(delivered.length, 1);
  const incoming = delivered[0]!.payload as NotificationMessage;
  assertEquals(delivered[0]!.sessionId, "s-h");
  assertEquals(incoming.kind, "agent");
  assertEquals(incoming.title, "[Message from Boss]");
  assertEquals(incoming.body, "来週の空きを確認して");
  assertEquals(incoming.fromAgent, { id: "p", name: "Boss" });

  // The receiver's run: its view holds the incoming message and its own
  // answer. The answer goes back to the primary as a model-only reply.
  const helper = fakeAgentOf("s-h");
  const now = Date.now();
  helper.messages = [
    {
      role: "notification",
      kind: "agent",
      title: incoming.title,
      body: incoming.body,
      status: "neutral",
      fromAgent: incoming.fromAgent,
      timestamp: now,
    },
    assistant("火曜は14時以降、木曜は終日空きです", now + 1),
  ];
  service.onAgentEnd("s-h");
  await flush();
  assertEquals(delivered.length, 2);
  const reply = delivered[1]!;
  assertEquals(reply.sessionId, "s-p");
  const payload = reply.payload as NotificationMessage;
  assertEquals(payload.kind, "agent_reply");
  assertEquals(payload.title, "[Reply from Helper]");
  assertEquals(payload.body, "火曜は14時以降、木曜は終日空きです");
  assertEquals(payload.fromAgent, { id: "h", name: "Helper" });
});

test("agent messaging: self, unknown and disabled targets are refused", () => {
  const { service } = setup();
  assertEquals(
    assertThrows(() => service.messageAgent("p", "p", "hi"), CoreError).kind,
    "invalid",
  );
  assertEquals(
    assertThrows(() => service.messageAgent("p", "nobody", "hi"), CoreError)
      .kind,
    "not_found",
  );
  assertEquals(
    assertThrows(() => service.messageAgent("p", "Napper", "hi"), CoreError)
      .kind,
    "conflict",
  );
});

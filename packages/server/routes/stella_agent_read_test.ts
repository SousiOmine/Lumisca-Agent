import { test } from "bun:test";
import type { StellaAgent } from "@lumisca/core";
import { assertEquals } from "@std/assert";
import type { StellaApi } from "../contracts/stella.ts";
import { stellaRoutes } from "./stella.ts";
import { stellaApiStub } from "./test-stubs.ts";
import { jsonError } from "./util.ts";

/**
 * The read receipt route: the client names the newest entry it has shown,
 * and the core moves the agent's marker (never backwards) and answers the
 * unread count that remains.
 */

const AGENT: StellaAgent = {
  id: "a1",
  name: "Aide",
  role: "",
  identity: "",
  identityUpdatedAt: null,
  icon: "",
  model: null,
  onboardedAt: null,
  disabledAt: null,
  createdAt: 0,
  updatedAt: 0,
};

function fakeCore(
  received: Array<{ id: string; at: number | undefined }>,
): StellaApi {
  return stellaApiStub({
    getStellaAgent: (id: string) => (id === AGENT.id ? AGENT : undefined),
    markStellaAgentRead: (id: string, at?: number) => {
      received.push({ id, at });
      return 0;
    },
  });
}

async function markRead(
  body: unknown,
  received: Array<{ id: string; at: number | undefined }>,
) {
  const app = stellaRoutes(fakeCore(received));
  app.onError((error, c) => jsonError(c, error));
  return await app.request("/stella/agents/a1/read", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("agent read: the newest seen timestamp reaches the core", async () => {
  const received: Array<{ id: string; at: number | undefined }> = [];
  const response = await markRead({ at: 1700000000000 }, received);
  assertEquals(response.status, 200);
  assertEquals(await response.json(), { unread: 0 });
  assertEquals(received, [{ id: "a1", at: 1700000000000 }]);
});

test("agent read: an omitted timestamp lets the core use now", async () => {
  const received: Array<{ id: string; at: number | undefined }> = [];
  assertEquals((await markRead({}, received)).status, 200);
  assertEquals(received, [{ id: "a1", at: undefined }]);
});

test("agent read: a non-number timestamp is a 400", async () => {
  const received: Array<{ id: string; at: number | undefined }> = [];
  assertEquals((await markRead({ at: "now" }, received)).status, 400);
  assertEquals(received, []);
});

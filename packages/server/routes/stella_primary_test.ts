import { test } from "bun:test";
import type { StellaAgentSummary } from "@lumisca/core";
import { assertEquals } from "@std/assert";
import type { StellaApi } from "../contracts/stella.ts";
import { stellaRoutes } from "./stella.ts";
import { stellaApiStub } from "./test-stubs.ts";
import { jsonError } from "./util.ts";

function row(id: string, isPrimary: boolean): StellaAgentSummary {
  return {
    id,
    name: id,
    icon: "",
    model: null,
    disabledAt: null,
    updatedAt: 0,
    createdAt: 0,
    isPrimary,
    preview: null,
    unread: 0,
  };
}

function fakeCore(
  received: Array<string | null>,
  rows: () => StellaAgentSummary[],
): StellaApi {
  return stellaApiStub({
    setStellaPrimaryAgent: (id) => {
      received.push(id);
    },
    listStellaAgentSummaries: () => rows(),
  });
}

async function setPrimary(body: unknown, received: Array<string | null>) {
  const app = stellaRoutes(
    fakeCore(received, () => [row("a1", received.at(-1) === "a1")]),
  );
  app.onError((error, c) => jsonError(c, error));
  return await app.request("/stella/primary", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("primary agent: setting one reaches the core and answers the refreshed list", async () => {
  const received: Array<string | null> = [];
  const response = await setPrimary({ agentId: "a1" }, received);
  assertEquals(response.status, 200);
  assertEquals(received, ["a1"]);
  assertEquals(await response.json(), {
    agents: [row("a1", true)],
  });
});

test("primary agent: null clears the choice", async () => {
  const received: Array<string | null> = [];
  const response = await setPrimary({ agentId: null }, received);
  assertEquals(response.status, 200);
  assertEquals(received, [null]);
  assertEquals(await response.json(), {
    agents: [row("a1", false)],
  });
});

test("primary agent: a missing or empty id is refused without touching the core", async () => {
  const received: Array<string | null> = [];
  assertEquals((await setPrimary({}, received)).status, 400);
  assertEquals((await setPrimary({ agentId: "" }, received)).status, 400);
  assertEquals(received, []);
});

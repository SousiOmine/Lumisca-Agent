import { test } from "bun:test";
import type { AcpAgentView } from "@lumisca/core";
import { assertEquals } from "@std/assert";
import { type AcpApi, acpRoutes } from "./acp.ts";

class FakeAcpApi implements AcpApi {
  seen: string[] = [];

  constructor(private readonly agents: AcpAgentView[]) {}

  listAgents(agentId: string): AcpAgentView[] {
    this.seen.push(agentId);
    return this.agents;
  }
}

test("GET one agent's ACP agents answers the list and decodes the id", async () => {
  const agents: AcpAgentView[] = [
    {
      id: "reviewer",
      name: "Reviewer",
      command: "npx",
      args: ["-y", "reviewer-acp"],
      envKeys: ["TOKEN"],
      permission: "ask",
      timeoutSec: 3600,
      registeredAt: 1,
      auth: "ok",
    },
  ];
  const fake = new FakeAcpApi(agents);
  const app = acpRoutes(fake);

  const res = await app.request("/stella/agents/a%201/acp");
  assertEquals(res.status, 200);
  assertEquals(await res.json(), agents);
  assertEquals(fake.seen, ["a 1"]);
});

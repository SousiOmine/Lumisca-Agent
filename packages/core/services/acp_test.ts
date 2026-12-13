import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { AcpAgentStore } from "../acp/agents.ts";
import { createInMemorySettingsRepo } from "../settings/repo.ts";
import { AcpService } from "./acp.ts";

test("the panel's list is one agent's, with env values reduced to names", () => {
  const settings = createInMemorySettingsRepo();
  new AcpAgentStore(settings, "a1").upsert({
    name: "Reviewer",
    command: "npx",
    env: { TOKEN: "secret" },
  });
  new AcpAgentStore(settings, "a2").upsert({
    name: "Other",
    command: "other",
  });

  const views = new AcpService(settings).listAgents("a1");
  assertEquals(
    views.map((view) => view.name),
    ["Reviewer"],
  );
  assertEquals(views[0]?.envKeys, ["TOKEN"]);
  assertEquals("env" in (views[0] ?? {}), false);
});

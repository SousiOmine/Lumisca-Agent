/**
 * The ACP agent registry: validation, slug-stable ids, update keeps the
 * record's runtime state, env values never leave the store in a view,
 * and a malformed store reads as whatever entries still parse.
 */

import { test } from "bun:test";
import { assert, assertEquals, assertThrows } from "@std/assert";
import { CoreError } from "../errors.ts";
import { createInMemorySettingsRepo } from "../settings/repo.ts";
import { ACP_AGENTS_PREFIX } from "../shared/settings-keys.ts";
import {
  type AcpAgentCapabilities,
  AcpAgentStore,
  acpAgentView,
} from "./agents.ts";

function store(agentId = "agent-1") {
  const settings = createInMemorySettingsRepo();
  return { settings, store: new AcpAgentStore(settings, agentId) };
}

test("acp agents: upsert creates a slug id and fills the defaults", () => {
  const { store: agents } = store();
  const record = agents.upsert({
    name: "Devin Agent",
    command: "devin",
    args: ["acp"],
    env: { TOKEN: "secret" },
  });
  assertEquals(record.id, "devin-agent");
  assertEquals(record.permission, "allow");
  assertEquals(record.timeoutSec, 3600);
  assertEquals(record.auth, "unknown");
  assertEquals(agents.list().length, 1);
});

test("acp agents: re-registering a name keeps the id and runtime state", () => {
  const { store: agents } = store();
  const first = agents.upsert({ name: "Devin", command: "devin" });
  agents.saveCapabilities(first.id, { loadSession: true, resume: false }, "ok");
  agents.saveError(first.id, "boom");

  const second = agents.upsert({
    name: "devin", // name match is case-insensitive
    command: "devin2",
    timeoutSec: 120,
  });
  assertEquals(second.id, first.id);
  assertEquals(second.command, "devin2");
  assertEquals(second.timeoutSec, 120);
  // The handshake state and the error survive an update.
  assertEquals(second.auth, "ok");
  assertEquals(second.capabilities?.loadSession, true);
  assertEquals(second.lastError, "boom");
  assertEquals(agents.list().length, 1);
});

test("acp agents: two names slugging the same get distinct ids", () => {
  const { store: agents } = store();
  const a = agents.upsert({ name: "My Agent", command: "x" });
  const b = agents.upsert({ name: "my-agent", command: "y" });
  assertEquals(a.id, "my-agent");
  assertEquals(b.id, "my-agent-2");
  // Names that slug to nothing still get an id.
  const c = agents.upsert({ name: "!!!", command: "z" });
  assertEquals(c.id, "agent");
});

test("acp agents: find resolves id, exact name, folded name", () => {
  const { store: agents } = store();
  const record = agents.upsert({ name: "OpenCode", command: "opencode" });
  assertEquals(agents.find(record.id)?.name, "OpenCode");
  assertEquals(agents.find("OpenCode")?.id, record.id);
  assertEquals(agents.find("opencode")?.id, record.id);
  assertEquals(agents.find("nobody"), undefined);
});

test("acp agents: a view exposes env keys, never values", () => {
  const { store: agents } = store();
  const record = agents.upsert({
    name: "devin",
    command: "devin",
    env: { API_KEY: "supersecret", OTHER: "x" },
  });
  const view = acpAgentView(record);
  assertEquals(view.envKeys, ["API_KEY", "OTHER"]);
  assertEquals(JSON.stringify(view).includes("supersecret"), false);
  assert(!("env" in view));
});

test("acp agents: validation rejects bad input", () => {
  const { store: agents } = store();
  assertThrows(
    () => agents.upsert({ name: " ", command: "x" }),
    CoreError,
    "name",
  );
  assertThrows(
    () => agents.upsert({ name: "x", command: "" }),
    CoreError,
    "command",
  );
  assertThrows(
    () => agents.upsert({ name: "x", command: "y", args: ["a", 7 as never] }),
    CoreError,
    "args",
  );
  assertThrows(
    () =>
      agents.upsert({
        name: "x",
        command: "y",
        env: { BAD: 3 as never },
      }),
    CoreError,
    "env",
  );
  for (const timeoutSec of [0, 59, 14401, 1.5]) {
    assertThrows(
      () => agents.upsert({ name: "x", command: "y", timeoutSec }),
      CoreError,
      "timeout_sec",
    );
  }
  assertThrows(
    () =>
      agents.upsert({
        name: "x",
        command: "y",
        permission: "maybe" as never,
      }),
    CoreError,
    "permission",
  );
  // The bounds themselves pass.
  agents.upsert({ name: "low", command: "y", timeoutSec: 60 });
  agents.upsert({ name: "high", command: "y", timeoutSec: 14400 });
});

test("acp agents: a malformed store reads as an empty list", () => {
  const { settings, store: agents } = store();
  const key = ACP_AGENTS_PREFIX + "agent-1";
  settings.set(key, "not json at all");
  assertEquals(agents.list(), []);

  // Entries that are not records, or that lack the fields the rest of the
  // code relies on, drop out; the good entry survives, coerced.
  settings.set(
    key,
    JSON.stringify([
      "junk",
      { name: "no id" },
      {
        id: "ok",
        name: "Fine",
        command: "fine",
        args: ["a", 7],
        env: { GOOD: "v", BAD: 3 },
        permission: "bogus",
        timeoutSec: 5,
      },
    ]),
  );
  const records = agents.list();
  assertEquals(records.length, 1);
  assertEquals(records[0]!.args, ["a"]);
  assertEquals(records[0]!.env, { GOOD: "v" });
  assertEquals(records[0]!.permission, "allow");
  assertEquals(records[0]!.timeoutSec, 3600);
});

test("acp agents: remove, touch, auth and capabilities updates", () => {
  const { store: agents } = store();
  const record = agents.upsert({ name: "x", command: "y" });
  agents.touch(record.id);
  assert(typeof agents.get(record.id)!.lastUsedAt === "number");

  const caps: AcpAgentCapabilities = {
    loadSession: false,
    resume: true,
    authMethods: [{ id: "oauth", name: "OAuth" }],
  };
  agents.saveCapabilities(record.id, caps, "ok");
  assertEquals(agents.get(record.id)!.capabilities, caps);
  assertEquals(agents.get(record.id)!.auth, "ok");
  agents.saveAuth(record.id, "required");
  assertEquals(agents.get(record.id)!.auth, "required");

  assertEquals(agents.remove(record.id), true);
  assertEquals(agents.remove(record.id), false);
  assertEquals(agents.list(), []);
});

test("acp agents: registrations are scoped to the agent", () => {
  const settings = createInMemorySettingsRepo();
  const one = new AcpAgentStore(settings, "agent-1");
  const two = new AcpAgentStore(settings, "agent-2");
  one.upsert({ name: "devin", command: "devin" });
  assertEquals(two.list(), []);
  assertEquals(one.list().length, 1);
});

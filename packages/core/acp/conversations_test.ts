/**
 * The per-session ACP conversation map: create/latest/saveExternalId,
 * the 50-entry cap (oldest lastUsedAt drops first) and the per-session
 * scoping.
 */

import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import { createInMemorySettingsRepo } from "../settings/repo.ts";
import { ACP_CONVERSATIONS_PREFIX } from "../shared/settings-keys.ts";
import {
  ACP_CONVERSATIONS_MAX,
  AcpConversationStore,
} from "./conversations.ts";

function store(sessionId = "session-1") {
  const settings = createInMemorySettingsRepo();
  return { settings, store: new AcpConversationStore(settings, sessionId) };
}

test("acp conversations: create, get, latest, external id, touch", async () => {
  const { store: conversations } = store();
  const first = conversations.create("devin", "/work");
  const second = conversations.create("devin", "/other");
  const pi = conversations.create("pi", "/work");
  assert(first.id.startsWith("conv-"));
  assertEquals(conversations.list().length, 3);
  assertEquals(conversations.get(first.id)?.cwd, "/work");
  // `second` was created last: it is devin's latest.
  assertEquals(conversations.latest("devin")?.id, second.id);
  assertEquals(conversations.latest("pi")?.id, pi.id);
  assertEquals(conversations.latest("nobody"), undefined);

  conversations.saveExternalId(first.id, "remote-9");
  assertEquals(conversations.get(first.id)?.externalId, "remote-9");

  // Touching makes first the latest again (the pause clears the
  // millisecond granularity of lastUsedAt).
  await new Promise((resolve) => setTimeout(resolve, 5));
  conversations.touch(first.id);
  assertEquals(conversations.latest("devin")?.id, first.id);

  conversations.saveMode(first.id, "plan");
  assertEquals(conversations.get(first.id)?.mode, "plan");
});

test("acp conversations: the cap drops the least recently used", () => {
  const { store: conversations } = store();
  const ids: string[] = [];
  for (let i = 0; i < ACP_CONVERSATIONS_MAX; i++) {
    ids.push(conversations.create("devin", "/w").id);
  }
  const oldest = ids[0]!;
  // Bump the second-oldest so the true oldest is dropped.
  conversations.touch(ids[1]!);
  conversations.create("devin", "/w");
  const remaining = conversations.list().map((record) => record.id);
  assertEquals(remaining.length, ACP_CONVERSATIONS_MAX);
  assertEquals(remaining.includes(oldest), false);
  assertEquals(remaining.includes(ids[1]!), true);
});

test("acp conversations: removeForAgent drops only its records", () => {
  const { store: conversations } = store();
  const devin = conversations.create("devin", "/w");
  conversations.create("pi", "/w");
  conversations.removeForAgent("devin");
  assertEquals(conversations.get(devin.id), undefined);
  assertEquals(conversations.list().length, 1);
});

test("acp conversations: malformed entries drop out", () => {
  const { settings, store: conversations } = store();
  const key = ACP_CONVERSATIONS_PREFIX + "session-1";
  settings.set(key, "garbage");
  assertEquals(conversations.list(), []);
  settings.set(
    key,
    JSON.stringify([
      { id: "x" },
      "junk",
      { id: "ok", agentId: "a", cwd: "/w" },
    ]),
  );
  const records = conversations.list();
  assertEquals(records.length, 1);
  assertEquals(records[0]!.id, "ok");
});

test("acp conversations: records are scoped to the session", () => {
  const settings = createInMemorySettingsRepo();
  const one = new AcpConversationStore(settings, "s1");
  const two = new AcpConversationStore(settings, "s2");
  one.create("devin", "/w");
  assertEquals(two.list(), []);
});

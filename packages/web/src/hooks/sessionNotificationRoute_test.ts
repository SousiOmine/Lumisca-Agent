import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import type { SessionView } from "../types.ts";
import { sessionNotificationRoute } from "./useSessionEvents.ts";

function info(overrides: Record<string, unknown> = {}): SessionView["info"] {
  return { id: "s-1", name: "Session", ...overrides } as SessionView["info"];
}

test("a code session's notification opens the session", async () => {
  assertEquals(
    await sessionNotificationRoute("s-1", info(), async () => ({})),
    "/code/s/s-1",
  );
});

test("a stella conversation's notification opens its agent", async () => {
  assertEquals(
    await sessionNotificationRoute(
      "s-1",
      info({ stella: true, personaId: "a-1" }),
      async () => ({}),
    ),
    "/agents/a-1",
  );
});

test("a background stella conversation is resolved through the server", async () => {
  assertEquals(
    await sessionNotificationRoute("s-1", undefined, async () => ({
      personaId: "a/1",
    })),
    "/agents/a%2F1",
  );
  assertEquals(
    await sessionNotificationRoute("peer:s-1", undefined, async () => ({})),
    "/code/p/peer/s/s-1",
  );
});

test("an unreadable session falls back to the session address", async () => {
  assertEquals(
    await sessionNotificationRoute("s-1", undefined, async () => {
      throw new Error("gone");
    }),
    "/code/s/s-1",
  );
});

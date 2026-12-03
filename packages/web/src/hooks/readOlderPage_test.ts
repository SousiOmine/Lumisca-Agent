import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { readOlderPage } from "./readOlderPage.ts";

/**
 * The orchestration both transcripts share, pinned down at its three joints:
 * the page is applied with the cursor it was read for, a failed read turns
 * into the recovery re-read, and a recovery that fails itself ends the
 * attempt quietly (the next reach for the top tries again).
 */

test("readOlderPage: a successful read is applied with its cursor", async () => {
  const applied: Array<{ page: string[]; cursor: string }> = [];
  await readOlderPage({
    cursor: "cursor-1",
    read: () => Promise.resolve(["a", "b"]),
    apply: (page, cursor) => applied.push({ page, cursor }),
    recover: () => {
      throw new Error("recover must not run for a read that succeeded");
    },
  });
  assertEquals(applied, [{ page: ["a", "b"], cursor: "cursor-1" }]);
});

test("readOlderPage: a failed read recovers instead of applying", async () => {
  const applied: unknown[] = [];
  let recovered = 0;
  await readOlderPage({
    cursor: "cursor-1",
    read: () => Promise.reject(new Error("cursor is gone")),
    apply: (page) => applied.push(page),
    recover: () => {
      recovered += 1;
    },
  });
  assertEquals(applied, []);
  assertEquals(recovered, 1);
});

test("readOlderPage: a failed recovery ends the attempt quietly", async () => {
  // The window the reader has is no worse than the one the read failed on:
  // nothing throws, so the caller's in-flight flags always settle.
  await readOlderPage({
    cursor: "cursor-1",
    read: () => Promise.reject(new Error("cursor is gone")),
    apply: () => {
      throw new Error("apply must not run for a read that failed");
    },
    recover: () => Promise.reject(new Error("connection dropped")),
  });
});

test("readOlderPage: the read is asked for the cursor it was started with", async () => {
  const cursors: string[] = [];
  await readOlderPage({
    cursor: "cursor-9",
    read: (cursor) => {
      cursors.push(cursor);
      return Promise.resolve([]);
    },
    apply: () => {},
    recover: () => {},
  });
  assertEquals(cursors, ["cursor-9"]);
});

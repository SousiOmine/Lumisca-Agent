import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  restoreScrollTop,
  TRANSCRIPT_POSITIONS_SIZE,
  TranscriptPositionStore,
} from "./transcript-positions.ts";

/**
 * The per-conversation scroll memory, pinned down at its two joints: a
 * position belongs to the key it was left under (and the bound drops the
 * conversation used longest ago), and the restore opens at the live edge
 * unless the reader was genuinely away from it.
 */

test("a position is kept per key", () => {
  const store = new TranscriptPositionStore();
  store.remember("a", { top: 120, scrolledUp: true });
  store.remember("b", { top: 0, scrolledUp: false });
  assertEquals(store.get("a"), { top: 120, scrolledUp: true });
  assertEquals(store.get("b"), { top: 0, scrolledUp: false });
});

test("an unknown key has no position", () => {
  const store = new TranscriptPositionStore();
  assertEquals(store.get("never-opened"), undefined);
});

test("the least recently used key is dropped past the bound", () => {
  const store = new TranscriptPositionStore();
  for (let i = 0; i < TRANSCRIPT_POSITIONS_SIZE; i += 1) {
    store.remember(`key-${i}`, { top: i, scrolledUp: true });
  }
  store.remember("key-new", { top: 999, scrolledUp: true });
  assertEquals(store.get("key-0"), undefined);
  assertEquals(store.get("key-new"), { top: 999, scrolledUp: true });
});

test("a write moves its key to the newest slot", () => {
  const store = new TranscriptPositionStore();
  for (let i = 0; i < TRANSCRIPT_POSITIONS_SIZE; i += 1) {
    store.remember(`key-${i}`, { top: i, scrolledUp: true });
  }
  // key-0 is written again, so the 33rd key drops key-1 instead.
  store.remember("key-0", { top: 42, scrolledUp: false });
  store.remember("key-new", { top: 1, scrolledUp: true });
  assertEquals(store.get("key-0"), { top: 42, scrolledUp: false });
  assertEquals(store.get("key-1"), undefined);
});

test("restoreScrollTop: a key with nothing saved opens at the bottom", () => {
  assertEquals(restoreScrollTop(undefined, 5000, 800), 5000);
});

test("restoreScrollTop: a conversation left at the bottom opens at the bottom", () => {
  assertEquals(
    restoreScrollTop({ top: 120, scrolledUp: false }, 5000, 800),
    5000,
  );
});

test("restoreScrollTop: a scrolled-up position is restored", () => {
  assertEquals(
    restoreScrollTop({ top: 300, scrolledUp: true }, 5000, 800),
    300,
  );
});

test("restoreScrollTop: the offset is clamped to the content that is there now", () => {
  // The last scrollable offset is scrollHeight - clientHeight = 3200; a
  // saved top beyond it (the conversation was rewound shorter) must not
  // point past the end.
  assertEquals(
    restoreScrollTop({ top: 4500, scrolledUp: true }, 4000, 800),
    3200,
  );
});

test("restoreScrollTop: content shorter than the pane clamps to the top", () => {
  assertEquals(restoreScrollTop({ top: 900, scrolledUp: true }, 500, 800), 0);
});

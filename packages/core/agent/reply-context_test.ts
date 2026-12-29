import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import type { StellaEntry } from "../domain/stella-conversation.ts";
import { REPLY_TEXT_CHARS } from "../shared/content.ts";
import {
  entryMatchesReply,
  replyNoticeOf,
  replyTargetOf,
} from "./reply-context.ts";

function entryOf(
  text: string,
  overrides: Partial<StellaEntry> = {},
): StellaEntry {
  const timestamp = new Date(2026, 11, 28, 14, 3).getTime();
  return {
    role: "assistant",
    text,
    segments: text === "" ? [] : [{ type: "text", text }],
    attachments: [],
    files: [],
    timestamp,
    ...overrides,
  };
}

test("replyTargetOf: a message keeps its words and is cut at the reply bound", () => {
  const entry = entryOf("短い返事");
  assertEquals(replyTargetOf(entry), {
    role: "assistant",
    timestamp: entry.timestamp,
    text: "短い返事",
  });

  const long = entryOf("あ".repeat(REPLY_TEXT_CHARS + 5));
  const target = replyTargetOf(long);
  assertEquals(target.text.length, REPLY_TEXT_CHARS);
  assertEquals(target.truncated, true);
});

test("replyNoticeOf: the model reads the time, role, timestamp and words", () => {
  const timestamp = new Date(2026, 11, 28, 14, 3).getTime();
  const notice = replyNoticeOf({
    role: "user",
    timestamp,
    text: "昨日の件だけど",
  });
  assertEquals(
    notice,
    [
      "[Replying to]",
      `[2026-12-28 14:03] user (timestamp ${timestamp})`,
      "昨日の件だけど",
    ].join("\n"),
  );
  assert(!notice.includes("history_search"));
});

test("replyNoticeOf: a shortened message points at history_search", () => {
  const timestamp = new Date(2026, 11, 28, 14, 3).getTime();
  const notice = replyNoticeOf({
    role: "assistant",
    timestamp,
    text: "あ".repeat(REPLY_TEXT_CHARS),
    truncated: true,
  });
  assert(
    notice.includes(
      `Call history_search with around ${timestamp} to read more of it and see the messages around it.`,
    ),
  );
});

test("entryMatchesReply: role, timestamp and the text prefix tell entries apart", () => {
  const entry = entryOf("了解しました。明日にします。");
  const reference = {
    role: "assistant" as const,
    timestamp: entry.timestamp,
    text: "了解",
  };
  assert(entryMatchesReply(entry, reference));
  assert(!entryMatchesReply(entry, { ...reference, role: "user" }));
  assert(
    !entryMatchesReply(entry, { ...reference, timestamp: entry.timestamp + 1 }),
  );
  assert(!entryMatchesReply(entry, { ...reference, text: "承知" }));
  assert(
    entryMatchesReply(entry, { role: "assistant", timestamp: entry.timestamp }),
  );
});

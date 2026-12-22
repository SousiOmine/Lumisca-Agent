import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import type { StellaEntry } from "../domain/stella-conversation.ts";
import {
  compareAgentRows,
  mergeAgentRows,
  newestPreview,
  PREVIEW_TEXT_CHARS,
  previewOf,
  previewText,
  type StellaAgentSummary,
  type StellaPreview,
  samePreview,
  withAgentPreview,
  withAgentRow,
} from "./mod.ts";

/**
 * The second line of an agent's sidebar row.
 *
 * Two things matter: the line is what the conversation SHOWS (so a message
 * that was only a card must not become an empty row, and markup must not
 * become the beginning of half the rows), and the order matches the time the
 * row shows (so a list that mentions when something was said is not ordered
 * by something else).
 */

/** One conversation entry with the fields a preview reads. */
function entry(overrides: Partial<StellaEntry> = {}): StellaEntry {
  return {
    role: "assistant",
    text: "",
    segments: [],
    attachments: [],
    files: [],
    timestamp: 1_000,
    ...overrides,
  };
}

test("previewText: block markers are not words", () => {
  assertEquals(previewText("## 見出し"), "見出し");
  assertEquals(previewText("- 項目"), "項目");
  assertEquals(previewText("* 項目"), "項目");
  assertEquals(previewText("+ 項目"), "項目");
  assertEquals(previewText("> 引用"), "引用");
  assertEquals(previewText("1. 手順"), "手順");
  assertEquals(previewText("2) 手順"), "手順");
  // A rule is a whole line of markers with no words in it.
  assertEquals(previewText("---"), "");
});

test("previewText: a message becomes one line", () => {
  assertEquals(previewText("一行目\n二行目"), "一行目 二行目");
  assertEquals(previewText("  余白  \n\n  だらけ  "), "余白 だらけ");
  // A fence's line is markup; the code inside it is what the bubble shows.
  assertEquals(previewText("```ts\nconst x = 1;\n```"), "const x = 1;");
});

test("previewText: emphasis and links keep their words", () => {
  assertEquals(previewText("**重要**です"), "重要です");
  assertEquals(previewText("__重要__です"), "重要です");
  assertEquals(previewText("`npm test` を実行"), "npm test を実行");
  assertEquals(
    previewText("[ドキュメント](https://example.com/a)を見る"),
    "ドキュメントを見る",
  );
  assertEquals(
    previewText("![グラフ](https://example.com/a.png) を送ります"),
    "グラフ を送ります",
  );
  // A table's pipes are syntax, not the sentence.
  assertEquals(previewText("| 項目 | 値 |"), "項目 値");
});

test("previewText: a marker inside a word is not emphasis", () => {
  // Removing these would change what the message said.
  assertEquals(previewText("snake_case の名前"), "snake_case の名前");
  assertEquals(previewText("2*3 は 6"), "2*3 は 6");
});

test("previewText: a long message is cut and says so", () => {
  const long = "あ".repeat(PREVIEW_TEXT_CHARS + 50);
  const text = previewText(long);
  assertEquals([...text].length, PREVIEW_TEXT_CHARS + 1);
  assertEquals(text.endsWith("…"), true);
  // Exactly at the bound is left alone (no ellipsis for a message that fits).
  assertEquals(
    previewText("あ".repeat(PREVIEW_TEXT_CHARS)).endsWith("…"),
    false,
  );
});

test("previewText: a cut never splits a character", () => {
  // An emoji is two UTF-16 units; cutting between them would leave a lone
  // surrogate, which renders as a replacement box.
  const text = previewText("🤖".repeat(PREVIEW_TEXT_CHARS));
  assertEquals(text.endsWith("…"), true);
  assertEquals(text.isWellFormed(), true);
});

test("previewOf: words are the message", () => {
  assertEquals(previewOf(entry({ text: "直しました。" })), {
    kind: "text",
    text: "直しました。",
    at: 1_000,
  });
});

test("previewOf: a message with no words is described", () => {
  const files = [
    { name: "a.png", path: "/a.png", size: 1, ref: "r1", image: true },
    { name: "b.txt", path: "/b.txt", size: 2, ref: "r2", image: false },
  ];
  // A prompt that was an image alone is still a turn: the row says how many.
  assertEquals(previewOf(entry({ files })), {
    kind: "files",
    count: 2,
    at: 1_000,
  });
  // What the agent sent.
  const attachments = [
    {
      name: "x.png",
      displayName: "x.png",
      size: 1,
      inline: true,
    },
  ];
  assertEquals(previewOf(entry({ attachments })), {
    kind: "files",
    count: 1,
    at: 1_000,
  });
  // A card alone names its kind (`card` wins over nothing).
  assertEquals(
    previewOf(
      entry({
        segments: [{ type: "app", json: "{}" }],
      }),
    ),
    {
      kind: "card",
      at: 1_000,
    },
  );
  // Nothing at all: nothing to say.
  assertEquals(previewOf(entry()), null);
});

test("previewOf: words win over a card and files", () => {
  // The message read as a sentence, not as "1 file": the words are what the
  // reader scans for.
  assertEquals(
    previewOf(
      entry({
        text: "確認してください。",
        segments: [
          { type: "text", text: "確認してください。" },
          { type: "app", json: "{}" },
        ],
        files: [
          {
            name: "a.png",
            path: "/a.png",
            size: 1,
            ref: "r1",
            image: true,
          },
        ],
      }),
    ),
    { kind: "text", text: "確認してください。", at: 1_000 },
  );
});

test("samePreview: the same line is the same preview", () => {
  const text: StellaPreview = { kind: "text", text: "a", at: 1 };
  assertEquals(samePreview(text, { kind: "text", text: "a", at: 1 }), true);
  assertEquals(samePreview(text, { kind: "text", text: "a", at: 2 }), false);
  assertEquals(samePreview(text, { kind: "text", text: "b", at: 1 }), false);
  assertEquals(samePreview(text, { kind: "card", at: 1 }), false);
  assertEquals(samePreview(text, null), false);
  assertEquals(samePreview(null, null), true);
});

/** One agent row with a preview at `at` (null = no preview). */
function row(
  id: string,
  at: number | null,
  extra: Partial<StellaAgentSummary> = {},
): StellaAgentSummary {
  return {
    id,
    name: id,
    icon: "",
    model: null,
    disabledAt: null,
    createdAt: 0,
    updatedAt: 0,
    preview: at === null ? null : { kind: "text", text: id, at },
    unread: 0,
    ...extra,
  };
}

test("compareAgentRows: the list is ordered by the time it shows", () => {
  const rows = [row("old", 100), row("new", 300), row("mid", 200)];
  assertEquals(
    rows.sort(compareAgentRows).map((r) => r.id),
    ["new", "mid", "old"],
  );
});

test("compareAgentRows: conversations with nothing said come last", () => {
  // They have no time to show, so they must not interleave with rows that
  // do — among themselves they stay in the agent's own last-used order.
  const rows = [
    row("quiet-old", null, { updatedAt: 10 }),
    row("said", 100),
    row("quiet-new", null, { updatedAt: 20 }),
  ];
  assertEquals(
    rows.sort(compareAgentRows).map((r) => r.id),
    ["said", "quiet-new", "quiet-old"],
  );
});

test("compareAgentRows: the order is total", () => {
  // The list re-reads on a timer, so two rows that compare equal would swap
  // places between refreshes.
  const a = row("a", 100, { createdAt: 5 });
  const b = row("b", 100, { createdAt: 5 });
  assertEquals(compareAgentRows(a, b) < 0, true);
  assertEquals(compareAgentRows(b, a) > 0, true);
  assertEquals(compareAgentRows(a, a), 0);
  // Ties fall back to creation time before the id.
  const older = row("z", 100, { createdAt: 1 });
  const newer = row("a", 100, { createdAt: 2 });
  assertEquals(compareAgentRows(newer, older) < 0, true);
});

test("previewOf: a routine's prompt is not a message of the row", () => {
  // The conversation does not draw a routine's prompt (it is the
  // instruction the agent wrote), so the row must not speak for it either:
  // the caller reads the next older entry.
  assertEquals(
    previewOf(
      entry({
        role: "user",
        text: "毎朝デプロイを確認して",
        routine: "朝のデプロイ確認",
      }),
    ),
    null,
  );
  // A typed prompt of the same words is still the user's message.
  assertEquals(
    previewOf(entry({ role: "user", text: "毎朝デプロイを確認して" })),
    {
      kind: "text",
      text: "毎朝デプロイを確認して",
      at: 1_000,
    },
  );
});

test("withAgentRow: a created agent is in the list before it is opened", () => {
  // Regression: creating an agent selected it before the list had read it,
  // and an address naming an agent the list does not hold is treated as a
  // conversation that is gone (the App sends it back to the list). The
  // create's answer carries the row, so it goes in from there.
  const rows = [row("said", 100), row("quiet", null)];
  const created = withAgentRow(rows, {
    id: "fresh",
    name: "Aide",
    icon: "",
    model: null,
    disabledAt: null,
    createdAt: 300,
    updatedAt: 300,
  });
  assertEquals(
    created.map((r) => r.id),
    ["said", "fresh", "quiet"],
  );
  // A new agent has said nothing, so its row is one line.
  assertEquals(created.find((r) => r.id === "fresh")?.preview, null);
  // The list it came from is left alone (the hook keeps the old one until
  // the state lands).
  assertEquals(rows.length, 2);
});

test("withAgentRow: an edit keeps the row's line and does not double it", () => {
  const rows = [{ ...row("a1", 100), unread: 2 }, row("b2", null)];
  const edited = withAgentRow(rows, {
    id: "a1",
    name: "Renamed",
    icon: "",
    model: null,
    disabledAt: null,
    createdAt: 0,
    updatedAt: 0,
  });
  assertEquals(edited.length, 2);
  const row1 = edited.find((r) => r.id === "a1")!;
  assertEquals(row1.name, "Renamed");
  // What the conversation said is not what the edit changed.
  assertEquals(row1.preview, { kind: "text", text: "a1", at: 100 });
  // Nor is the unread count: an edit is not reading the conversation.
  assertEquals(row1.unread, 2);
});

test("newestPreview: the newest entry a row may speak for", () => {
  const entries = [
    entry({ text: "older", timestamp: 100 }),
    // A routine's prompt is not a message: the row reads past it.
    entry({ text: "", timestamp: 200, routine: "check" }),
  ];
  assertEquals(newestPreview(entries), {
    kind: "text",
    text: "older",
    at: 100,
  });
  // Nothing said yet.
  assertEquals(newestPreview([entry({ text: "", timestamp: 300 })]), null);
  assertEquals(newestPreview([]), null);
});

test("withAgentPreview: the row moves when its conversation says something", () => {
  const rows = [row("a", 300), row("b", 200), row("c", 100)];
  const next = withAgentPreview(rows, "c", {
    kind: "text",
    text: "new",
    at: 400,
  });
  assertEquals(
    next.map((r) => r.id),
    ["c", "a", "b"],
  );
  // The list the caller passed is not touched.
  assertEquals(
    rows.map((r) => r.id),
    ["a", "b", "c"],
  );
});

test("withAgentPreview: opening another conversation moves nothing", () => {
  // The row already says what its conversation says, so re-applying it is
  // the same list, not a re-ordered one. This is the bug the old shape had:
  // the list was computed from the selection, so the row that was looked at
  // last lost the message it had been showing and swapped places.
  const rows = [row("a", 300), row("b", 200)];
  const after = withAgentPreview(rows, "b", {
    kind: "text",
    text: "b",
    at: 200,
  });
  assertEquals(after, rows);
  // An agent the list does not hold is not invented from a conversation.
  assertEquals(
    withAgentPreview(rows, "ghost", { kind: "text", text: "x", at: 1 }),
    rows,
  );
});

test("withAgentPreview: a rewind to nothing takes the second line away", () => {
  // The conversation has no message left, so the row has one line and sits
  // with the rows that have not been spoken in — not with its old text.
  const rows = [row("a", 300), row("b", 200)];
  const after = withAgentPreview(rows, "a", null);
  assertEquals(
    after.map((r) => r.id),
    ["b", "a"],
  );
  assertEquals(after[1]?.preview, null);
});

test("withAgentPreview: the unread count travels with the preview", () => {
  const rows = [row("a", 300), row("b", 200)];
  const after = withAgentPreview(rows, "a", rows[0]!.preview, 3);
  assertEquals(after[0]?.unread, 3);
  assertEquals(rows[0]?.unread, 0);
  // The same preview and count is the list the caller already holds.
  assertEquals(withAgentPreview(after, "a", after[0]!.preview, 3), after);
});

test("mergeAgentRows: a read older than a message does not move the row back", () => {
  // What the client learned from the open conversation...
  const held = [row("fresh", 400), row("old", 100)];
  // ...and a list read the server computed before that message landed.
  const read = [row("old", 100), { ...row("fresh", 200), name: "renamed" }];
  const merged = mergeAgentRows(held, read);
  assertEquals(
    merged.map((r) => r.id),
    ["fresh", "old"],
  );
  // The row keeps what was said and takes what the answer changed about it.
  assertEquals(merged[0]?.preview, {
    kind: "text",
    text: "fresh",
    at: 400,
  });
  assertEquals(merged[0]?.name, "renamed");
});

test("mergeAgentRows: the newer answer wins and a gone row is gone", () => {
  const merged = mergeAgentRows(
    [row("a", 100), row("gone", 300)],
    [row("a", 200)],
  );
  assertEquals(
    merged.map((r) => r.id),
    ["a"],
  );
  assertEquals(merged[0]?.preview, { kind: "text", text: "a", at: 200 });
});

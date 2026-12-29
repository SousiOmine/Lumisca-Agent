import { test } from "bun:test";
import { assert, assertEquals, assertThrows } from "@std/assert";
import { stellaEntriesOf } from "../agent/stella-stream.ts";
import { LumiscaDb } from "../db/mod.ts";
import type { AgentMessage } from "../domain/message.ts";
import type { StellaEntry } from "../domain/stella-conversation.ts";
import { CoreError } from "../errors.ts";
import { createMessageRepo } from "../session/messages.ts";
import { TOOL_HISTORY_SEARCH } from "../shared/mod.ts";
import { toolText } from "../test-utils.ts";
import { createHistorySearchTool, MAX_HISTORY_LIMIT } from "./history.ts";

/** The entries a set of stored rows projects to, exactly as the core wires
 * it (the tool's only input). */
function entriesOf(messages: readonly AgentMessage[]): StellaEntry[] {
  const entries: StellaEntry[] = [];
  for (const message of messages) entries.push(...stellaEntriesOf(message));
  return entries;
}

/** A tool bound to one in-memory conversation, plus the repo that fills it. */
function setup() {
  const db = LumiscaDb.openInMemory();
  db.db
    .prepare(
      "INSERT INTO workspaces (id, name, created_at) VALUES ('ws', 't', 0)",
    )
    .run();
  db.db
    .prepare(
      "INSERT INTO sessions " +
        "(id, workspace_id, name, model_provider, model_id, created_at, updated_at) " +
        "VALUES ('session-1', 'ws', 't', 'faux', 'model', 0, 0)",
    )
    .run();
  db.db
    .prepare(
      "INSERT INTO agents (id, session_id, parent_id, kind, depth, created_at) " +
        "VALUES ('s1', 'session-1', NULL, 'main', 0, 0)",
    )
    .run();
  const repo = createMessageRepo(db);
  const tool = createHistorySearchTool({
    entries: (window) =>
      entriesOf(repo.listBetween("s1", window).map((row) => row.message)),
    around: (anchor, before, after) => {
      const all = entriesOf(
        repo
          .listBetween("s1", { from: null, to: null })
          .map((row) => row.message),
      );
      const center = all.findIndex((entry) => entry.timestamp === anchor);
      if (center === -1) return { entries: [], found: false };
      return {
        entries: all.slice(Math.max(0, center - before), center + after + 1),
        found: true,
      };
    },
  });
  return { db, repo, tool };
}

/** Append one user message. */
function say(
  repo: ReturnType<typeof createMessageRepo>,
  text: string,
  timestamp: number,
): void {
  repo.append("s1", { role: "user", content: text, timestamp } as AgentMessage);
}

/** Run the tool and return the text the model reads. */
async function run(
  tool: ReturnType<typeof createHistorySearchTool>,
  args: Record<string, unknown> = {},
): Promise<string> {
  const result = await tool.execute("call-1", args as never, undefined);
  return toolText(result as never);
}

/** A local-time epoch for the given calendar day and hour. */
function localDay(day: string, hour = 12): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year!, month! - 1, date!, hour).getTime();
}

test("history_search: the tool is the preloaded one", () => {
  const { db, tool } = setup();
  try {
    assertEquals(tool.name, TOOL_HISTORY_SEARCH);
    assertEquals(tool.name, "history_search");
  } finally {
    db.close();
  }
});

test("history_search: every word must appear, in any order and case", async () => {
  const { db, repo, tool } = setup();
  try {
    say(repo, "Deploy the RUST service to staging", localDay("2026-10-01"));
    say(repo, "The rust service build failed", localDay("2026-10-02"));
    say(repo, "Unrelated note about lunch", localDay("2026-10-03"));

    const both = await run(tool, { query: "service RUST" });
    assert(both.includes("Found 2 message(s)"), both);
    assert(both.includes("Deploy the RUST service"), both);
    assert(both.includes("build failed"), both);
    assert(!both.includes("lunch"), both);

    const narrowed = await run(tool, { query: "build rust" });
    assert(narrowed.includes("Found 1 message(s)"), narrowed);
    assert(narrowed.includes("build failed"), narrowed);

    // Japanese has no word spaces: one term is the whole query.
    say(repo, "設定ファイルの場所を教えて", localDay("2026-10-04"));
    const japanese = await run(tool, { query: "設定ファイル" });
    assert(japanese.includes("設定ファイルの場所"), japanese);
  } finally {
    db.close();
  }
});

test("history_search: terms are literal, not regular expressions", async () => {
  const { db, repo, tool } = setup();
  try {
    say(repo, "Price is $5 (tax included)", localDay("2026-10-01"));
    // A term with regex metacharacters must match the literal text instead
    // of compiling into a pattern.
    const result = await run(tool, { query: "$5 (tax" });
    assert(result.includes("Found 1 message(s)"), result);
    assert(result.includes("Price is $5"), result);
    // And a pattern that would be invalid as a regex is still a fine term.
    const odd = await run(tool, { query: "C++" });
    assertEquals(odd.includes("No message"), true, odd);
  } finally {
    db.close();
  }
});

test("history_search: no query lists the period, newest last", async () => {
  const { db, repo, tool } = setup();
  try {
    say(repo, "first", localDay("2026-10-01", 9));
    say(repo, "second", localDay("2026-10-02", 9));
    say(repo, "third", localDay("2026-10-03", 9));

    const all = await run(tool);
    assert(all.includes("Found 3 message(s)"), all);
    const first = all.indexOf("first");
    const third = all.indexOf("third");
    assert(first !== -1 && third !== -1 && first < third, all);

    const period = await run(tool, { from: "2026-10-02", to: "2026-10-02" });
    assert(period.includes("Found 1 message(s)"), period);
    assert(period.includes("second"), period);
    assert(period.includes("on 2026-10-02 (local time)"), period);
    assert(!period.includes("first"), period);
    assert(!period.includes("third"), period);
  } finally {
    db.close();
  }
});

test("history_search: the newest matches fill the limit, shown in order", async () => {
  const { db, repo, tool } = setup();
  try {
    for (let i = 1; i <= 5; i++) {
      say(repo, `note ${i}`, localDay("2026-10-01", i));
    }
    const result = await run(tool, { limit: 2 });
    assert(result.includes("Found 5 message(s)"), result);
    // The two newest survive, and they read oldest-first.
    assert(result.includes("note 5"), result);
    assert(result.includes("note 4"), result);
    assert(!result.includes("note 3"), result);
    assert(result.indexOf("note 4") < result.indexOf("note 5"), result);
    assert(result.includes("raise limit"), result);
  } finally {
    db.close();
  }
});

test("history_search: arguments are checked, not clamped", () => {
  const { db, tool } = setup();
  try {
    assertThrows(
      () =>
        tool.execute("c", { limit: MAX_HISTORY_LIMIT + 1 } as never, undefined),
      CoreError,
    );
    assertThrows(
      () => tool.execute("c", { limit: 0 } as never, undefined),
      CoreError,
    );
    // A date that does not exist must not roll over into the next month.
    assertThrows(
      () => tool.execute("c", { from: "2026-02-30" } as never, undefined),
      CoreError,
    );
    assertThrows(
      () => tool.execute("c", { from: "10/01/2026" } as never, undefined),
      CoreError,
    );
    assertThrows(
      () =>
        tool.execute(
          "c",
          { from: "2026-10-02", to: "2026-10-01" } as never,
          undefined,
        ),
      CoreError,
    );
  } finally {
    db.close();
  }
});

test("history_search: the same day at both ends is allowed", async () => {
  const { db, repo, tool } = setup();
  try {
    say(repo, "same day", localDay("2026-10-01", 23));
    const result = await run(tool, { from: "2026-10-01", to: "2026-10-01" });
    assert(result.includes("same day"), result);
  } finally {
    db.close();
  }
});

test("history_search: tool calls and their output are not history", async () => {
  const { db, repo, tool } = setup();
  try {
    repo.append("s1", {
      role: "assistant",
      content: [
        { type: "text", text: "Running the tests now." },
        {
          type: "toolCall",
          id: "call-1",
          name: "bash",
          arguments: { command: "bun test --filter secret-token" },
        },
      ],
      api: "openai-completions",
      provider: "faux",
      model: "model",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      stopReason: "toolUse",
      timestamp: localDay("2026-10-01", 10),
    } as AgentMessage);
    repo.append("s1", {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "bash",
      content: [{ type: "text", text: "BEGIN secret-token output END" }],
      isError: false,
      timestamp: localDay("2026-10-01", 11),
    } as AgentMessage);

    // Text written before a tool call is narration, not a message (see
    // stella-stream.ts): this turn's message ended in a tool call, so none of
    // it reached the conversation and none of it is history.
    const calls = await run(tool, { query: "tests" });
    assert(calls.includes("No message"), calls);

    // What the model does rather than says stays out too: the arguments it
    // passed and the output it read are the record of its work.
    const args = await run(tool, { query: "secret-token" });
    assert(args.includes("No message"), args);
    const output = await run(tool, { query: "BEGIN" });
    assert(output.includes("No message"), output);
    // Nothing of this exchange was ever said to the user.
    const all = await run(tool);
    assert(all.includes("No messages have been saved"), all);
  } finally {
    db.close();
  }
});

test("history_search: an empty conversation says so, with a next step", async () => {
  const { db, tool } = setup();
  try {
    const empty = await run(tool);
    assert(empty.includes("No messages have been saved"), empty);

    const missed = await run(tool, { query: "anything" });
    assert(missed.includes("No message"), missed);
    assert(missed.includes("omit the query"), missed);
  } finally {
    db.close();
  }
});

test("history_search: its own earlier results are not history", async () => {
  const { db, repo, tool } = setup();
  try {
    say(repo, "The code word is pelican", localDay("2026-10-01"));
    // A previous search result is a tool result, which this search does not
    // read — so a second search finds the conversation, not the first answer.
    repo.append("s1", {
      role: "toolResult",
      toolCallId: "call-0",
      toolName: TOOL_HISTORY_SEARCH,
      content: [
        {
          type: "text",
          text:
            'Found 1 message(s) matching "pelican".\n\n[user]\nThe code ' +
            "word is pelican",
        },
      ],
      isError: false,
      timestamp: localDay("2026-10-01", 13),
    } as AgentMessage);

    const result = await run(tool, { query: "pelican" });
    assert(result.includes("Found 1 message(s)"), result);
    assert(!result.includes("tool result"), result);
    // One match, not two: the earlier answer's own text is not a message.
    assertEquals(result.split("[20").length - 1, 1, result);
  } finally {
    db.close();
  }
});

test("history_search: a picture-only prompt is a turn, not a hole", async () => {
  const { db, repo, tool } = setup();
  try {
    // A picture is a file the prompt brought into the machine, not a block in
    // the message; the entry says what came with it.
    repo.append("s1", {
      role: "user",
      content: [{ type: "text", text: "" }],
      files: [
        {
          name: "image-1.png",
          path: "/home/agent/agents/a1/uploads/1-ab/01-image-1.png",
          size: 4,
          ref: "uploads/1-ab/01-image-1.png",
          image: true,
        },
      ],
      timestamp: localDay("2026-10-01"),
    } as AgentMessage);

    const result = await run(tool);
    assert(result.includes("(1 attached image(s), no text)"), result);
  } finally {
    db.close();
  }
});

test("history_search: what the agent sent is part of the conversation", async () => {
  const { db, repo, tool } = setup();
  try {
    say(repo, "send me the report", localDay("2026-10-01", 10));
    repo.append("s1", {
      role: "toolResult",
      toolCallId: "call-2",
      toolName: "send_chat",
      content: [{ type: "text", text: "Sent the message and a file." }],
      details: {
        text: "",
        attachments: [
          {
            name: "0123456789ab.pdf",
            displayName: "report.pdf",
            size: 1234,
            inline: false,
          },
        ],
      },
      isError: false,
      timestamp: localDay("2026-10-01", 11),
    } as AgentMessage);

    // The message was a file alone: it has no words, but the conversation
    // shows it, so a listing names what it carried instead of hiding the
    // turn.
    const all = await run(tool);
    assert(all.includes("send me the report"), all);
    assert(all.includes("(sent 1 file(s), no text)"), all);

    // A message WITH words is searchable by them — that is how the agent
    // recovers what it said after a checkpoint replaced the call.
    repo.append("s1", {
      role: "toolResult",
      toolCallId: "call-3",
      toolName: "send_chat",
      content: [{ type: "text", text: "Sent the message to the user." }],
      details: {
        text: "見積もりは 42 万円です。",
        attachments: [],
      },
      isError: false,
      timestamp: localDay("2026-10-01", 12),
    } as AgentMessage);
    const found = await run(tool, { query: "見積もり" });
    assert(found.includes("見積もりは 42 万円です。"), found);
  } finally {
    db.close();
  }
});

test("history_search: around returns the message and its neighbours in order", async () => {
  const { db, repo, tool } = setup();
  try {
    const day = "2026-10-01";
    for (let i = 0; i < 7; i += 1) {
      say(repo, `message ${i}`, localDay(day, 9) + i * 60_000);
    }
    const anchor = localDay(day, 9) + 3 * 60_000;
    const result = await run(tool, { around: anchor });
    assert(result.includes("[2026-10-01 09:03] user\nmessage 3"), result);
    assert(result.includes("message 0"), result);
    assert(result.includes("message 6"), result);
    // Defaults: 3 before and 3 after.
    assert(!result.includes("message 7"), result);

    const narrow = await run(tool, { around: anchor, before: 1, after: 0 });
    assert(narrow.includes("message 2"), narrow);
    assert(narrow.includes("message 3"), narrow);
    assert(!narrow.includes("message 4"), narrow);
  } finally {
    db.close();
  }
});

test("history_search: around names a missing message and how to search instead", async () => {
  const { db, repo, tool } = setup();
  try {
    say(repo, "message 0", localDay("2026-10-01", 9));
    const result = await run(tool, { around: 12345 });
    assert(result.includes("No message was found"), result);
    assert(result.includes("from/to or query"), result);
  } finally {
    db.close();
  }
});

test("history_search: around cannot be mixed with a query or a period", async () => {
  const { db, repo, tool } = setup();
  try {
    say(repo, "hello", localDay("2026-10-01", 9));
    assertThrows(
      () =>
        tool.execute(
          "c",
          { around: localDay("2026-10-01", 9), query: "hello" } as never,
          undefined,
        ),
      CoreError,
    );
    assertThrows(
      () =>
        tool.execute(
          "c",
          { around: localDay("2026-10-01", 9), from: "2026-10-01" } as never,
          undefined,
        ),
      CoreError,
    );
    assertThrows(
      () => tool.execute("c", { before: 2 } as never, undefined),
      CoreError,
    );
    assertThrows(
      () =>
        tool.execute(
          "c",
          { around: localDay("2026-10-01", 9), limit: 5 } as never,
          undefined,
        ),
      CoreError,
    );
  } finally {
    db.close();
  }
});

test("history_search: around shows longer body for the anchored message", async () => {
  const { db, repo, tool } = setup();
  try {
    const long = "あ".repeat(2500);
    say(repo, long, localDay("2026-10-01", 9));
    const result = await run(tool, { around: localDay("2026-10-01", 9) });
    assert(result.includes("あ".repeat(2400)), result.slice(0, 200));
    assert(!result.includes("truncated to the first"), result);
    // A plain listing keeps the 1,000 character bound.
    const found = await run(tool, { query: "あ" });
    assert(found.includes("truncated to the first 1000"), found.slice(-200));
  } finally {
    db.close();
  }
});

import { test } from "bun:test";
import { assert, assertEquals, assertThrows } from "@std/assert";
import { LumiscaDb } from "../db/mod.ts";
import { migrate } from "../db/schema.ts";
import { CoreError } from "../errors.ts";
import { MemoryService, nextMemoryUpkeepAt } from "../services/memories.ts";
import {
  type AgentMemory,
  createAgentMemoryRepo,
  MEMORY_INDEX_MARKER,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_TEXT_MAX_CHARS,
  normalizeMemoryText,
  renderMemoryIndex,
  splitLegacyMemory,
  trigramSimilarity,
} from "./agent-memories.ts";

const DAY = 86_400_000;

function setup() {
  const db = LumiscaDb.openInMemory();
  const repo = createAgentMemoryRepo(db);
  return { db, repo };
}

test("agent memories: the schema is created by the migration", () => {
  const { db, repo } = setup();
  try {
    const tables = db.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'index')",
      )
      .all() as unknown as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    assert(names.includes("agent_memories"), names.join(","));
    assert(names.includes("agent_memories_fts"), names.join(","));
    assertEquals(repo.list("a1"), []);
  } finally {
    db.close();
  }
});

test("agent memories: add, get, list and the generated index", () => {
  const { db, repo } = setup();
  try {
    const added = repo.add(
      "a1",
      {
        description: "デプロイ手順",
        text: "本番へは master に push すると CI がデプロイする",
        kind: "procedure",
      },
      1000,
    );
    assert(added.created);
    assertEquals(added.memory.id, 1);
    assertEquals(added.memory.useCount, 0);
    assertEquals(added.memory.lastUsedAt, null);
    assertEquals(
      repo.get("a1", 1)?.text,
      "本番へは master に push すると CI がデプロイする",
    );
    assertEquals(repo.get("a2", 1), undefined);

    const index = repo.indexOf("a1");
    assert(index.startsWith(MEMORY_INDEX_MARKER), index);
    assert(index.includes("- [#1] デプロイ手順"), index);
  } finally {
    db.close();
  }
});

test("agent memories: saving the same text twice returns the existing row", () => {
  const { db, repo } = setup();
  try {
    const first = repo.add("a1", {
      description: "Same",
      text: "同じ  内容のメモです",
    });
    const again = repo.add("a1", {
      description: "Other description",
      text: "同じ 内容のメモです",
    });
    assert(first.created);
    assertEquals(again.created, false);
    assertEquals(again.memory.id, first.memory.id);
    assertEquals(repo.list("a1").length, 1);
  } finally {
    db.close();
  }
});

test("agent memories: search finds Japanese text with FTS and short words with inclusion", () => {
  const { db, repo } = setup();
  try {
    repo.add("a1", {
      description: "デプロイ手順",
      text: "本番へは master に push すると CI がデプロイする",
    });
    repo.add("a1", {
      description: "連絡先",
      text: "緊急時の連絡先は社内 wiki にある",
    });
    repo.add("a2", {
      description: "デプロイ手順",
      text: "他のエージェントのデプロイ手順",
    });
    const long = repo.search("a1", "デプロイ");
    assertEquals(long.length, 1);
    assertEquals(long[0]?.memory.id, 1);
    const short = repo.search("a1", "緊急");
    assertEquals(short.length, 1);
    assertEquals(short[0]?.memory.id, 2);
    // Every word must appear, and another agent's memory is not visible.
    assertEquals(repo.search("a1", "デプロイ 存在しない語"), []);
    assertEquals(repo.search("a2", "デプロイ").length, 1);
  } finally {
    db.close();
  }
});

test("agent memories: update supersedes the old row and forget clears the text", () => {
  const { db, repo } = setup();
  try {
    const added = repo.add("a1", {
      description: "古い説明",
      text: "古い本文",
    });
    const updated = repo.update("a1", added.memory.id, {
      description: "新しい説明",
      text: "新しい本文",
    });
    assert(updated.id !== added.memory.id);
    assertEquals(updated.supersedes, added.memory.id);
    assertEquals(updated.status, "active");
    assertEquals(repo.get("a1", added.memory.id)?.status, "superseded");
    assertEquals(repo.search("a1", "古い本文").length, 0);
    assertEquals(repo.get("a1", updated.id)?.description, "新しい説明");

    const forgotten = repo.forget("a1", updated.id);
    assertEquals(forgotten.status, "tombstoned");
    assertEquals(forgotten.text, "");
    assertEquals(repo.indexOf("a1").includes("新しい説明"), false);
    assertThrows(() => repo.recordUse("a1", updated.id), CoreError);
  } finally {
    db.close();
  }
});

test("agent memories: recordUse counts reads and revives a dormant memory", () => {
  const { db, repo } = setup();
  try {
    const added = repo.add(
      "a1",
      { description: "D", text: "使うほど残るメモ" },
      0,
    );
    const used = repo.recordUse("a1", added.memory.id, 5000);
    assertEquals(used.useCount, 1);
    assertEquals(used.lastUsedAt, 5000);

    const dormant = repo.consolidate("a1", 61 * DAY);
    assertEquals(dormant.dormant, 1);
    assertEquals(repo.get("a1", added.memory.id)?.status, "dormant");
    assertEquals(repo.search("a1", "残るメモ").length, 0);
    assertEquals(repo.indexOf("a1").includes("[#1]"), false);

    const revived = repo.recordUse("a1", added.memory.id, 62 * DAY);
    assertEquals(revived.status, "active");
    assertEquals(revived.dormantAt, null);
    assertEquals(revived.useCount, 2);
    assertEquals(repo.search("a1", "残るメモ").length, 1);
  } finally {
    db.close();
  }
});

test("agent memories: legacy MEMORY.md is split by heading and imported once", () => {
  const { db, repo } = setup();
  try {
    const legacy = [
      "はじめのメモ",
      "",
      "# 好み",
      "寿司が好き",
      "",
      "# 設定",
      "ポートは 8080",
    ].join("\n");
    const sections = splitLegacyMemory(legacy);
    assertEquals(sections.length, 3);
    assertEquals(sections[0]?.description, "はじめのメモ");
    assertEquals(sections[1]?.description, "好み");
    assertEquals(sections[1]?.text, "寿司が好き");

    assertEquals(repo.importLegacy("a1", legacy, 10), 3);
    assertEquals(repo.list("a1").length, 3);
    assertEquals(repo.importLegacy("a1", legacy, 20), 0);
    assertEquals(repo.list("a1")[0]?.source, "import");
  } finally {
    db.close();
  }
});

test("agent memories: index render caps lines and counts the omitted ones", () => {
  const memories: AgentMemory[] = [];
  for (let i = 1; i <= MEMORY_INDEX_MAX_LINES + 5; i++) {
    memories.push({
      id: i,
      agentId: "a1",
      description: `説明 ${i}`,
      text: "本文",
      kind: "fact",
      source: "agent",
      pinned: false,
      status: "active",
      supersedes: null,
      createdAt: 0,
      updatedAt: 0,
      lastUsedAt: null,
      useCount: 0,
      dormantAt: null,
      tombstonedAt: null,
    });
  }
  memories.push({ ...memories[0]!, id: 999, status: "superseded" });
  const index = renderMemoryIndex(memories);
  const lines = index.trim().split("\n");
  assertEquals(lines[0], MEMORY_INDEX_MARKER);
  assertEquals(lines.length, 1 + MEMORY_INDEX_MAX_LINES + 1);
  assert(lines.at(-1)?.includes("5 more memories not shown"), index);
});

test("agent memories: consolidation merges exact and near duplicates", () => {
  const { db, repo } = setup();
  try {
    const insert = db.db.prepare(
      "INSERT INTO agent_memories (agent_id, description, text, kind, source, pinned, status, created_at, updated_at) " +
        "VALUES (?, ?, ?, 'fact', 'agent', 0, 'active', ?, ?)",
    );
    insert.run("a1", "one", "まったく同じ内容の長いメモです。", 1000, 1000);
    insert.run("a1", "two", "まったく同じ内容の長いメモです。", 1000, 1001);

    const base =
      "東京本社の開発チームは毎週火曜日の午前十時から定例の打ち合わせを行っています";
    const other = base + "。";
    assert(
      trigramSimilarity(base, other) >= 0.9,
      String(trigramSimilarity(base, other)),
    );
    repo.add("a1", { description: "会議A", text: base, kind: "fact" }, 10);
    repo.add("a1", { description: "会議B", text: other, kind: "fact" }, 11);

    const result = repo.consolidate("a1", 12);
    assertEquals(result.merged, 2);
    const active = repo.list("a1", "active");
    assertEquals(active.length, 2);
    assertEquals(
      active.some((m) => m.description === "会議B"),
      true,
    );
    assertEquals(
      repo.list("a1", "superseded").some((m) => m.description === "会議A"),
      true,
    );
  } finally {
    db.close();
  }
});

test("agent memories: forgetting skips user-stated and pinned rows", () => {
  const { db, repo } = setup();
  try {
    repo.add("a1", { description: "agent", text: "使わないメモA" }, 0);
    repo.add(
      "a1",
      { description: "user", text: "使わないメモB", source: "user" },
      0,
    );
    repo.add(
      "a1",
      { description: "pin", text: "使わないメモC", pinned: true },
      0,
    );
    const first = repo.consolidate("a1", 31 * DAY);
    assertEquals(first.dormant, 1);
    assertEquals(repo.get("a1", 1)?.status, "dormant");
    assertEquals(repo.get("a1", 2)?.status, "active");
    assertEquals(repo.get("a1", 3)?.status, "active");
    const second = repo.consolidate("a1", 100 * DAY);
    assertEquals(second.tombstoned, 1);
    assertEquals(repo.get("a1", 1)?.status, "tombstoned");
  } finally {
    db.close();
  }
});

test("agent memories: consolidateAll walks every agent", () => {
  const { db, repo } = setup();
  try {
    repo.add("a1", { description: "x", text: "エージェント1のメモ" }, 0);
    repo.add("a2", { description: "y", text: "エージェント2のメモ" }, 0);
    const all = repo.consolidateAll(31 * DAY);
    assertEquals(all.agents, 2);
    assertEquals(all.dormant, 2);
    assertEquals(repo.agentIds(), ["a1", "a2"]);
  } finally {
    db.close();
  }
});

test("memory upkeep: the daily pass is scheduled for the next local hour", () => {
  const at = (h: number, m = 0) => new Date(2027, 0, 5, h, m, 0, 0);
  assertEquals(
    nextMemoryUpkeepAt(at(2, 59), 3),
    new Date(2027, 0, 5, 3, 0).getTime(),
  );
  assertEquals(
    nextMemoryUpkeepAt(at(3, 0), 3),
    new Date(2027, 0, 6, 3, 0).getTime(),
  );
  assertEquals(
    nextMemoryUpkeepAt(at(23, 0), 3),
    new Date(2027, 0, 6, 3, 0).getTime(),
  );
});

test("memory upkeep: the service runs consolidation for all agents", () => {
  const { db, repo } = setup();
  try {
    repo.add("a1", { description: "x", text: "古いメモ" }, 0);
    const service = new MemoryService({ repo, now: () => new Date(31 * DAY) });
    const result = service.runUpkeep();
    assertEquals(result.dormant, 1);
    assertEquals(repo.get("a1", 1)?.status, "dormant");
    assertEquals(normalizeMemoryText("  Ａ  b "), "a b");
  } finally {
    db.close();
  }
});

test("agent memories: search normalizes full-width and half-width spellings", () => {
  const { db, repo } = setup();
  try {
    repo.add("a1", {
      description: "連絡先",
      text: "ＡＢＣ株式会社の窓口は 03-1234 です",
    });
    assertEquals(repo.search("a1", "abc").length, 1);
    assertEquals(repo.search("a1", "ABC株式会社").length, 1);
    assertEquals(repo.search("a1", "\uFEFF"), []);
  } finally {
    db.close();
  }
});

test("agent memories: legacy parsing keeps heading-only sections, fences and BOM", () => {
  const md = [
    "\uFEFF# 大切なメモ",
    "",
    "## 設定",
    "```bash",
    "# comment inside a fence",
    "port=8080",
    "```",
    "# C#",
  ].join("\n");
  const sections = splitLegacyMemory(md);
  assertEquals(sections.length, 3);
  assertEquals(sections[0]?.description, "大切なメモ");
  assertEquals(sections[0]?.text, "大切なメモ");
  assertEquals(sections[1]?.description, "設定");
  assert(sections[1]?.text.includes("# comment inside a fence") === true);
  assertEquals(sections.at(-1)?.description, "C#");
});

test("agent memories: a legacy section over the text limit is split, not dropped", () => {
  const { db, repo } = setup();
  try {
    const big = "あ".repeat(MEMORY_TEXT_MAX_CHARS + 5000);
    const md = `# 長いメモ\n${big}\n# 短いメモ\n短い本文`;
    assertEquals(repo.importLegacy("a1", md, 1), 3);
    const imported = repo.list("a1", "active");
    assertEquals(imported.length, 3);
    assertEquals(
      imported.every((m) => m.source === "import"),
      true,
    );
  } finally {
    db.close();
  }
});

test("agent memories: consolidation keeps protected metadata when merging", () => {
  const { db, repo } = setup();
  try {
    const base =
      "東京本社の開発チームは毎週火曜日の午前十時から定例の打ち合わせを行っています";
    repo.add(
      "a1",
      { description: "user fact", text: base, source: "user", pinned: true },
      10,
    );
    repo.recordUse("a1", 1, 20);
    repo.recordUse("a1", 1, 30);
    repo.add("a1", { description: "agent copy", text: base + "。" }, 40);
    const result = repo.consolidate("a1", 50);
    assertEquals(result.merged, 1);
    const active = repo.list("a1", "active");
    assertEquals(active.length, 1);
    assertEquals(active[0]?.pinned, true);
    assertEquals(active[0]?.source, "user");
    assertEquals(active[0]?.useCount, 2);
  } finally {
    db.close();
  }
});

test("agent memories: updating an old memory refreshes its recency", () => {
  const { db, repo } = setup();
  try {
    const added = repo.add(
      "a1",
      { description: "D", text: "古い記憶の本文です" },
      0,
    );
    repo.recordUse("a1", added.memory.id, 1);
    const updated = repo.update(
      "a1",
      added.memory.id,
      { text: "新しい本文に直しました" },
      70 * DAY,
    );
    const result = repo.consolidate("a1", 71 * DAY);
    assertEquals(result.dormant, 0);
    assertEquals(repo.get("a1", updated.id)?.status, "active");
  } finally {
    db.close();
  }
});

test("agent memories: replaying the FTS migration rebuilds the index", () => {
  const { db, repo } = setup();
  try {
    repo.add(
      "a1",
      { description: "再構築", text: "再構築のテスト用のメモです" },
      1,
    );
    db.db.exec("DROP TABLE agent_memories_fts; PRAGMA user_version = 25;");
    migrate(db.db);
    repo.recordUse("a1", 1, 2);
    assertEquals(repo.search("a1", "再構築").length, 1);
  } finally {
    db.close();
  }
});

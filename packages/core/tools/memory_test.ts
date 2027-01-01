import { test } from "bun:test";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { LumiscaDb } from "../db/mod.ts";
import { CoreError } from "../errors.ts";
import {
  createAgentMemoryRepo,
  MEMORY_INDEX_MARKER,
} from "../memory/agent-memories.ts";
import {
  TOOL_MEMORY_ADD,
  TOOL_MEMORY_FORGET,
  TOOL_MEMORY_GET,
  TOOL_MEMORY_SEARCH,
  TOOL_MEMORY_UPDATE,
} from "../shared/mod.ts";
import { toolText } from "../test-utils.ts";
import { vmMemoryPath } from "../vm/agent-memory.ts";
import { createMemoryTools } from "./memory.ts";

function setup() {
  const db = LumiscaDb.openInMemory();
  const repo = createAgentMemoryRepo(db);
  const writes: Array<{ path: string; text: string }> = [];
  const store = new Map<string, string>();
  const files = {
    stat: (
      path: string,
    ): Promise<{ isFile: boolean; size: number } | undefined> => {
      const text = store.get(path);
      return Promise.resolve(
        text === undefined ? undefined : { isFile: true, size: text.length },
      );
    },
    readText: (path: string): Promise<string> => {
      const text = store.get(path);
      return text === undefined
        ? Promise.reject(new Error("missing"))
        : Promise.resolve(text);
    },
    writeText: (path: string, text: string): Promise<void> => {
      store.set(path, text);
      writes.push({ path, text });
      return Promise.resolve();
    },
  };
  const tools = createMemoryTools({ repo, agentId: "a1", files });
  const tool = (name: string) => {
    const found = tools.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`missing tool ${name}`);
    return found;
  };
  return { db, repo, writes, store, tool };
}

test("memory tools: the five tools are built", () => {
  const { db, tool } = setup();
  try {
    for (const name of [
      TOOL_MEMORY_SEARCH,
      TOOL_MEMORY_GET,
      TOOL_MEMORY_ADD,
      TOOL_MEMORY_UPDATE,
      TOOL_MEMORY_FORGET,
    ]) {
      assertEquals(typeof tool(name).execute, "function");
    }
  } finally {
    db.close();
  }
});

test("memory tools: add writes the index, search lists it, get counts a use", async () => {
  const { db, writes, tool } = setup();
  try {
    const empty = await tool(TOOL_MEMORY_SEARCH).execute(
      "c1",
      { query: "メモ" } as never,
      undefined,
    );
    assert(toolText(empty).includes("No memory matched"), toolText(empty));

    const added = await tool(TOOL_MEMORY_ADD).execute(
      "c2",
      {
        description: "ビルド手順",
        text: "リポジトリのルートで bun run build:server を実行する",
        kind: "procedure",
      } as never,
      undefined,
    );
    assert(toolText(added).includes("[#1] ビルド手順"), toolText(added));
    assertEquals(writes.length, 1);
    assertEquals(writes[0]?.path, vmMemoryPath("a1"));
    assert(writes[0]?.text.startsWith(MEMORY_INDEX_MARKER) === true);
    assert(writes[0]?.text.includes("- [#1] ビルド手順") === true);

    const listed = await tool(TOOL_MEMORY_SEARCH).execute(
      "c3",
      {} as never,
      undefined,
    );
    assert(toolText(listed).includes("[#1] ビルド手順"), toolText(listed));

    const found = await tool(TOOL_MEMORY_SEARCH).execute(
      "c4",
      { query: "build:server" } as never,
      undefined,
    );
    assert(toolText(found).includes("[#1] ビルド手順"), toolText(found));
    // Searching does not count as a use.
    const before = await tool(TOOL_MEMORY_GET).execute(
      "c5",
      { id: 1 } as never,
      undefined,
    );
    assert(toolText(before).includes("used: 1"), toolText(before));
    assert(toolText(before).includes("bun run build:server"), toolText(before));
  } finally {
    db.close();
  }
});

test("memory tools: add reports an existing duplicate, update supersedes, forget clears", async () => {
  const { db, tool } = setup();
  try {
    await tool(TOOL_MEMORY_ADD).execute(
      "c1",
      { description: "D1", text: "同じ本文のメモです" } as never,
      undefined,
    );
    const again = await tool(TOOL_MEMORY_ADD).execute(
      "c2",
      { description: "D2", text: "同じ本文のメモです" } as never,
      undefined,
    );
    assert(toolText(again).includes("already saved as [#1]"), toolText(again));

    const updated = await tool(TOOL_MEMORY_UPDATE).execute(
      "c3",
      { id: 1, description: "D3", text: "新しい本文のメモです" } as never,
      undefined,
    );
    assert(toolText(updated).includes("[#2] D3"), toolText(updated));
    const old = await tool(TOOL_MEMORY_GET).execute(
      "c4",
      { id: 1 } as never,
      undefined,
    );
    // superseded rows are still readable, but no longer active.
    assert(toolText(old).includes("status: superseded"), toolText(old));

    const forgotten = await tool(TOOL_MEMORY_FORGET).execute(
      "c5",
      { id: 2 } as never,
      undefined,
    );
    assert(
      toolText(forgotten).includes("Forgot memory [#2]"),
      toolText(forgotten),
    );
    await assertRejects(
      () => tool(TOOL_MEMORY_GET).execute("c6", { id: 2 } as never, undefined),
      CoreError,
    );
  } finally {
    db.close();
  }
});

test("memory tools: a failed index write is reported, not thrown", async () => {
  const db = LumiscaDb.openInMemory();
  try {
    const repo = createAgentMemoryRepo(db);
    const tools = createMemoryTools({
      repo,
      agentId: "a1",
      files: {
        stat: () => Promise.resolve(undefined),
        readText: () => Promise.reject(new Error("missing")),
        writeText: () => Promise.reject(new Error("machine is stopped")),
      },
    });
    const add = tools.find((candidate) => candidate.name === TOOL_MEMORY_ADD);
    if (add === undefined) throw new Error("missing add");
    const result = await add.execute(
      "c1",
      { description: "D", text: "停止中でも保存できるメモ" } as never,
      undefined,
    );
    assert(toolText(result).includes("Saved memory [#1]"), toolText(result));
    assert(
      toolText(result).includes("index could not be rewritten"),
      toolText(result),
    );
    assertEquals(repo.list("a1").length, 1);
  } finally {
    db.close();
  }
});

test("memory tools: a legacy MEMORY.md is imported before the index overwrites it", async () => {
  const { db, repo, store, tool } = setup();
  try {
    store.set(vmMemoryPath("a1"), "# 好み\n寿司が好き\n");
    await tool(TOOL_MEMORY_ADD).execute(
      "c1",
      { description: "追加のメモ", text: "追加で保存する本文です" } as never,
      undefined,
    );
    const active = repo.list("a1", "active");
    assertEquals(active.length, 2);
    assert(
      active.some(
        (memory) =>
          memory.source === "import" && memory.text.includes("寿司が好き"),
      ),
      JSON.stringify(active),
    );
    const index = store.get(vmMemoryPath("a1")) ?? "";
    assert(index.includes("好み"), index);
    assert(index.includes("追加のメモ"), index);
  } finally {
    db.close();
  }
});

test("memory tools: reading a dormant memory revives it and rewrites the index", async () => {
  const { db, repo, store, tool } = setup();
  try {
    const added = repo.add(
      "a1",
      { description: "復活メモ", text: "復活させるメモの本文" },
      0,
    );
    repo.consolidate("a1", 61 * 86_400_000);
    assertEquals(repo.get("a1", added.memory.id)?.status, "dormant");
    await tool(TOOL_MEMORY_GET).execute(
      "c1",
      { id: added.memory.id } as never,
      undefined,
    );
    assertEquals(repo.get("a1", added.memory.id)?.status, "active");
    assert((store.get(vmMemoryPath("a1")) ?? "").includes("復活メモ"));
  } finally {
    db.close();
  }
});

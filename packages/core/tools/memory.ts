/**
 * The memory tools: a stella agent's own notes across conversations, held in
 * the app's database (see memory/agent-memories.ts).
 *
 * They are main-only and discoverable through `tool_search` (the built-in
 * `memory` skill tells the agent they exist), because a memory belongs to the
 * agent's conversation, not to one run, and a sub-agent must not edit its
 * parent's store.
 *
 * MEMORY.md in the agent's folder is the generated index; the tools rewrite
 * it after every change, and a conversation open refreshes it from the
 * store. Before rewriting, the tools import a legacy (marker-less) file so
 * an edit cannot overwrite handwritten notes that were never imported.
 */
import { errorMessage } from "../errors.ts";
import {
  type AgentMemory,
  type AgentMemoryRepo,
  looksLikeMemoryIndex,
  MEMORY_DEFAULT_SEARCH_LIMIT,
  MEMORY_DESCRIPTION_MAX_CHARS,
  MEMORY_MAX_SEARCH_LIMIT,
  MEMORY_TEXT_MAX_CHARS,
  memoryKindOf,
} from "../memory/agent-memories.ts";
import type { FileBackend } from "../ports/file-backend.ts";
import {
  boolean,
  integer,
  object,
  optional,
  string,
  type Tool,
  type ToolResult,
} from "../ports/tool.ts";
import { formatLocalDateTime } from "../shared/misc.ts";
import {
  TOOL_MEMORY_ADD,
  TOOL_MEMORY_FORGET,
  TOOL_MEMORY_GET,
  TOOL_MEMORY_SEARCH,
  TOOL_MEMORY_UPDATE,
} from "../shared/mod.ts";
import { vmMemoryPath } from "../vm/agent-memory.ts";

export interface MemoryToolOptions {
  repo: AgentMemoryRepo;
  agentId: string;
  /** Where MEMORY.md lives (the machine's file backend). */
  files: Pick<FileBackend, "writeText" | "readText" | "stat">;
}

function memoryLine(memory: AgentMemory): string {
  return `[#${memory.id}] ${memory.description}`;
}

function memoryDetails(memory: AgentMemory): string {
  const dates = [
    `kind: ${memory.kind}`,
    `status: ${memory.status}`,
    `source: ${memory.source}`,
    `pinned: ${memory.pinned ? "yes" : "no"}`,
    `used: ${memory.useCount}`,
  ];
  if (memory.lastUsedAt !== null) {
    dates.push(`last used: ${formatLocalDateTime(memory.lastUsedAt)}`);
  }
  dates.push(`created: ${formatLocalDateTime(memory.createdAt)}`);
  dates.push(`updated: ${formatLocalDateTime(memory.updatedAt)}`);
  return dates.join(", ");
}

const memorySearchSchema = object({
  query: optional(
    string(
      "Words to look for, separated by spaces. Every word must appear in " +
        "the memory's description or text, in any order and any case. Omit " +
        "the query to list the saved memories in the same form as the " +
        "MEMORY.md index (bounded by its line and size budget).",
    ),
  ),
  limit: optional(
    integer("With a query: how many memories to return.", {
      min: 1,
      max: MEMORY_MAX_SEARCH_LIMIT,
    }),
  ),
});

const memoryGetSchema = object({
  id: integer("The memory id (the number in [#12]).", { min: 1 }),
});

const memoryAddSchema = object({
  description: string(
    `A one-line description for the MEMORY.md index (at most ` +
      `${MEMORY_DESCRIPTION_MAX_CHARS} characters).`,
  ),
  text: string(
    `The memory itself (at most ${MEMORY_TEXT_MAX_CHARS} characters).`,
  ),
  kind: optional(
    string(
      "One of fact (default), procedure (how to do something), dated (a " +
        "fact tied to a specific date, such as a deadline), note (anything " +
        "else).",
    ),
  ),
  source: optional(
    string(
      'Who stated it: "user" when the user said it, "agent" (default) when ' +
        "you inferred it. User-stated memories are never forgotten " +
        "automatically.",
    ),
  ),
  pinned: optional(boolean("Keep this memory out of automatic forgetting.")),
});

const memoryUpdateSchema = object({
  id: integer("The memory id to update.", { min: 1 }),
  description: optional(
    string(
      `A replacement one-line description (at most ` +
        `${MEMORY_DESCRIPTION_MAX_CHARS} characters).`,
    ),
  ),
  text: optional(
    string(`Replacement text (at most ${MEMORY_TEXT_MAX_CHARS} characters).`),
  ),
  kind: optional(string("Replacement kind: fact, procedure, dated or note.")),
  pinned: optional(boolean("Whether automatic forgetting skips this memory.")),
});

const memoryForgetSchema = object({
  id: integer("The memory id to forget.", { min: 1 }),
});

/** Build the five memory tools for one agent. */
export function createMemoryTools(options: MemoryToolOptions): Tool[] {
  const { repo, agentId, files } = options;

  const syncIndex = async (): Promise<string> => {
    try {
      const path = vmMemoryPath(agentId);
      const stat = await files.stat(path);
      if (stat !== undefined) {
        const current = await files.readText(path);
        if (current.trim() !== "" && !looksLikeMemoryIndex(current)) {
          repo.importLegacy(agentId, current);
        }
      }
      await files.writeText(path, repo.indexOf(agentId));
      return "";
    } catch (error) {
      return (
        "\nThe MEMORY.md index could not be rewritten: " + errorMessage(error)
      );
    }
  };

  const search: Tool<typeof memorySearchSchema> = {
    name: TOOL_MEMORY_SEARCH,
    label: "Memory Search",
    description:
      "Search the memories you saved for later runs. The store is searched " +
      "word by word (every space-separated word must appear in the " +
      "description or text). Omit the query to list the saved memories as " +
      "their MEMORY.md index (id and one-line description). Only active " +
      "memories are returned; superseded, dormant and forgotten ones are " +
      "not. Searching does not count as a use; call memory_get to read a " +
      "memory and record the use. Each result is headed with its id in " +
      "[#id] form, which the other memory tools take.",
    parameters: memorySearchSchema,
    execute: (_toolCallId, params): Promise<ToolResult> => {
      const query = (params.query ?? "").trim();
      if (query === "") {
        const listed = repo.list(agentId, "active");
        if (listed.length === 0) {
          return Promise.resolve({
            content: [{ type: "text", text: "No memories are saved yet." }],
            details: { count: 0 },
          });
        }
        const body = repo
          .indexOf(agentId)
          .split("\n")
          .filter((line) => line.trim() !== "" && !line.startsWith("<!--"))
          .join("\n");
        const text = `Saved memories (${listed.length}):\n${body}`;
        return Promise.resolve({
          content: [{ type: "text", text }],
          details: { count: listed.length },
        });
      }
      const hits = repo.search(
        agentId,
        query,
        params.limit ?? MEMORY_DEFAULT_SEARCH_LIMIT,
      );
      const text =
        hits.length === 0
          ? `No memory matched "${query}".`
          : hits
              .map(
                (hit) =>
                  `${memoryLine(hit.memory)} [${hit.memory.kind}]\n` +
                  hit.excerpt,
              )
              .join("\n\n");
      return Promise.resolve({
        content: [{ type: "text", text }],
        details: { count: hits.length, ids: hits.map((h) => h.memory.id) },
      });
    },
  };

  const get: Tool<typeof memoryGetSchema> = {
    name: TOOL_MEMORY_GET,
    label: "Memory Get",
    description:
      "Read one saved memory by id and record the use (its use_count goes " +
      "up and last_used_at is set now, so a memory that keeps being read " +
      "is not forgotten). Returns the text and the facts about the row. " +
      "Reading a dormant memory revives it.",
    parameters: memoryGetSchema,
    execute: async (_toolCallId, params): Promise<ToolResult> => {
      const before = repo.get(agentId, params.id);
      const memory = repo.recordUse(agentId, params.id);
      const note = before?.status === "dormant" ? await syncIndex() : "";
      const text =
        `${memoryLine(memory)}\n${memoryDetails(memory)}\n\n` +
        (memory.text === "" ? "(text was cleared)" : memory.text) +
        note;
      return {
        content: [{ type: "text", text }],
        details: { id: memory.id },
      };
    },
  };

  const add: Tool<typeof memoryAddSchema> = {
    name: TOOL_MEMORY_ADD,
    label: "Memory Add",
    description:
      "Save a new memory that should outlive this run: how the user wants " +
      "things done, what you set up, where you put it, facts about the " +
      "project. Give a one-line description for the MEMORY.md index and " +
      "the text itself. Saving the same text twice returns the existing " +
      "id. Do not save secrets, passwords or tokens.",
    parameters: memoryAddSchema,
    execute: async (_toolCallId, params): Promise<ToolResult> => {
      const kind =
        params.kind === undefined ? "fact" : memoryKindOf(params.kind);
      const result = repo.add(agentId, {
        description: params.description,
        text: params.text,
        kind,
        ...(params.source === undefined ? {} : { source: params.source }),
        ...(params.pinned === undefined ? {} : { pinned: params.pinned }),
      });
      const note = await syncIndex();
      const text = result.created
        ? `Saved memory ${memoryLine(result.memory)}.${note}`
        : `That memory is already saved as ${memoryLine(result.memory)}.${note}`;
      return {
        content: [{ type: "text", text }],
        details: { id: result.memory.id, created: result.created },
      };
    },
  };

  const update: Tool<typeof memoryUpdateSchema> = {
    name: TOOL_MEMORY_UPDATE,
    label: "Memory Update",
    description:
      "Correct or refine a saved memory. Changing text, description or " +
      "kind keeps the old row as superseded and stores a new active row " +
      "with a new id (the result names it); changing only pinned keeps " +
      "the same id. Old ids stay readable for provenance only.",
    parameters: memoryUpdateSchema,
    execute: async (_toolCallId, params): Promise<ToolResult> => {
      const kind =
        params.kind === undefined ? undefined : memoryKindOf(params.kind);
      const memory = repo.update(agentId, params.id, {
        ...(params.description === undefined
          ? {}
          : { description: params.description }),
        ...(params.text === undefined ? {} : { text: params.text }),
        ...(kind === undefined ? {} : { kind }),
        ...(params.pinned === undefined ? {} : { pinned: params.pinned }),
      });
      const note = await syncIndex();
      const text =
        memory.id === params.id
          ? `Updated memory ${memoryLine(memory)}.${note}`
          : `Updated memory #${params.id}: the old row is superseded and the new active memory is ${memoryLine(memory)}.${note}`;
      return {
        content: [{ type: "text", text }],
        details: { id: memory.id, previousId: params.id },
      };
    },
  };

  const forget: Tool<typeof memoryForgetSchema> = {
    name: TOOL_MEMORY_FORGET,
    label: "Memory Forget",
    description:
      "Forget a memory: its text is cleared and it leaves the MEMORY.md " +
      "index and search. The row keeps its id and description for " +
      "provenance and cannot be read again.",
    parameters: memoryForgetSchema,
    execute: async (_toolCallId, params): Promise<ToolResult> => {
      const memory = repo.forget(agentId, params.id);
      const note = await syncIndex();
      return {
        content: [
          {
            type: "text",
            text: `Forgot memory ${memoryLine(memory)}. Its text was cleared.${note}`,
          },
        ],
        details: { id: memory.id },
      };
    },
  };

  return [search, get, add, update, forget];
}

/**
 * The agent memory store: one row per remembered fact, held in the app's
 * database and searched with FTS5.
 *
 * MEMORY.md in the agent's working folder is a generated index over the
 * active rows (id and one-line description). The store is the source of
 * truth; the file exists so the agent can read the whole index cheaply and
 * the user can open it in the machine. The shape follows the Muse approach:
 * the database holds the substance, MEMORY holds only ids and descriptions,
 * and a daily pass merges duplicates and lets unused memories fade.
 *
 * Everything here is deterministic. Consolidation merges exact or
 * near-duplicate rows and applies a recency-weighted score; no model rewrites
 * memories, because a model rewrite loses the provenance the row carries.
 */
import type { LumiscaDb } from "../db/mod.ts";
import { CoreError } from "../errors.ts";

export type MemoryKind = "fact" | "procedure" | "dated" | "note";
export type MemoryStatus = "active" | "superseded" | "dormant" | "tombstoned";

export interface AgentMemory {
  id: number;
  agentId: string;
  description: string;
  text: string;
  kind: MemoryKind;
  source: string;
  pinned: boolean;
  status: MemoryStatus;
  supersedes: number | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  useCount: number;
  dormantAt: number | null;
  tombstonedAt: number | null;
}

export interface AgentMemoryInput {
  description: string;
  text: string;
  kind?: MemoryKind;
  source?: string;
  pinned?: boolean;
}

export interface AgentMemoryUpdate {
  description?: string;
  text?: string;
  kind?: MemoryKind;
  pinned?: boolean;
}

export interface MemorySearchHit {
  memory: AgentMemory;
  excerpt: string;
}

export interface MemoryConsolidation {
  merged: number;
  dormant: number;
  tombstoned: number;
}

export interface AgentMemoryRepo {
  list(agentId: string, status?: MemoryStatus): AgentMemory[];
  get(agentId: string, id: number): AgentMemory | undefined;
  search(agentId: string, query: string, limit?: number): MemorySearchHit[];
  add(
    agentId: string,
    input: AgentMemoryInput,
    now?: number,
  ): { memory: AgentMemory; created: boolean };
  update(
    agentId: string,
    id: number,
    patch: AgentMemoryUpdate,
    now?: number,
  ): AgentMemory;
  forget(agentId: string, id: number, now?: number): AgentMemory;
  recordUse(agentId: string, id: number, now?: number): AgentMemory;
  indexOf(agentId: string): string;
  importLegacy(agentId: string, markdown: string, now?: number): number;
  consolidate(agentId: string, now?: number): MemoryConsolidation;
  consolidateAll(now?: number): MemoryConsolidation & { agents: number };
  deleteForAgent(agentId: string): number;
  agentIds(): string[];
}

/** First line of the generated MEMORY.md. A file starting with this marker
 * is the index; anything else is a legacy note and is imported once. */
export const MEMORY_INDEX_MARKER =
  "<!-- lumisca:memory-index (generated from the memory store; do not edit) -->";

export const MEMORY_INDEX_MAX_LINES = 100;
export const MEMORY_INDEX_MAX_BYTES = 4096;
const MEMORY_INDEX_DESCRIPTION_CHARS = 120;

export const MEMORY_DESCRIPTION_MAX_CHARS = 200;
export const MEMORY_TEXT_MAX_CHARS = 20_000;

export const MEMORY_DEFAULT_SEARCH_LIMIT = 10;
export const MEMORY_MAX_SEARCH_LIMIT = 50;

/** A memory whose recency-weighted score stays under this is forgotten once
 * it is also old enough (see MEMORY_DORMANT_AFTER_DAYS). */
export const MEMORY_DORMANT_SCORE = 0.25;
export const MEMORY_DORMANT_AFTER_DAYS = 30;
export const MEMORY_TOMBSTONE_AFTER_DAYS = 60;

/** Similarity at or above which two active memories count as one. */
export const MEMORY_MERGE_SIMILARITY = 0.9;
const MEMORY_MERGE_MIN_CHARS = 24;

/** Half-life of a memory's usefulness by kind, in days. A procedure stays
 * relevant longer than a fact, and a dated note fades fastest. */
export const MEMORY_KIND_HALF_LIFE_DAYS: Readonly<Record<MemoryKind, number>> =
  {
    fact: 30,
    procedure: 90,
    dated: 7,
    note: 30,
  };

const KINDS: readonly MemoryKind[] = ["fact", "procedure", "dated", "note"];
const DAY_MS = 86_400_000;
const WHITESPACE = /[\s\u3000]+/u;
const ENCODER = new TextEncoder();

export function memoryKindOf(value: string): MemoryKind {
  const kind = value.trim() as MemoryKind;
  if (!KINDS.includes(kind)) {
    throw new CoreError(
      `kind must be one of ${KINDS.join(", ")}; got "${value}"`,
      "invalid",
    );
  }
  return kind;
}

/** Lowercased, NFKC-normalized text with runs of whitespace collapsed, for
 * comparison only. */
export function normalizeMemoryText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/** The search text indexed by FTS5: the description and body normalized the
 * same way the query is, so full-width and half-width spellings match. */
export function memorySearchText(description: string, text: string): string {
  return normalizeMemoryText(`${description}
${text}`);
}

/** One-line form of a description: whitespace collapsed, cut to `max`
 * characters (counted as code points so a cut never splits a surrogate). */
export function oneLine(
  text: string,
  max = MEMORY_DESCRIPTION_MAX_CHARS,
): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  const chars = [...flat];
  if (chars.length <= max) return flat;
  return chars.slice(0, max - 1).join("") + "…";
}

function trigrams(normalized: string): Set<string> {
  const compact = normalized.replace(/\s+/gu, "");
  const chars = [...compact];
  const out = new Set<string>();
  for (let i = 0; i + 3 <= chars.length; i++) {
    out.add(chars.slice(i, i + 3).join(""));
  }
  return out;
}

/** Jaccard similarity of the character trigrams of two texts, 0 to 1. */
export function trigramSimilarity(a: string, b: string): number {
  const left = trigrams(normalizeMemoryText(a));
  const right = trigrams(normalizeMemoryText(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared++;
  return shared / (left.size + right.size - shared);
}

function excerptOf(text: string, terms: readonly string[]): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  const chars = [...flat];
  if (chars.length <= 220) return flat;
  const lowerFlat = flat.toLowerCase();
  if (lowerFlat.length !== flat.length) {
    return chars.slice(0, 220).join("") + "…";
  }
  let at = -1;
  for (const term of terms) {
    const i = lowerFlat.indexOf(term.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return chars.slice(0, 220).join("") + "…";
  const atChar = [...flat.slice(0, at)].length;
  const start = Math.max(0, atChar - 100);
  const end = Math.min(chars.length, atChar + 120);
  return (
    (start > 0 ? "…" : "") +
    chars.slice(start, end).join("") +
    (end < chars.length ? "…" : "")
  );
}

/** The generated MEMORY.md: the marker, then one line per active memory, id
 * first. Kept under the line and byte budget; anything past it is counted in
 * a trailing comment rather than silently dropped. */
export function renderMemoryIndex(memories: readonly AgentMemory[]): string {
  const active = memories
    .filter((memory) => memory.status === "active")
    .sort((a, b) => a.id - b.id);
  const lines: string[] = [MEMORY_INDEX_MARKER];
  const lineSizes: number[] = [];
  let bytes = ENCODER.encode(MEMORY_INDEX_MARKER + "\n").length;
  for (const memory of active) {
    if (lineSizes.length >= MEMORY_INDEX_MAX_LINES) break;
    const description =
      oneLine(memory.description, MEMORY_INDEX_DESCRIPTION_CHARS) ||
      "(no description)";
    const line = `- [#${memory.id}] ${description}`;
    const size = ENCODER.encode(line + "\n").length;
    if (bytes + size > MEMORY_INDEX_MAX_BYTES) break;
    lines.push(line);
    lineSizes.push(size);
    bytes += size;
  }
  let omitted = active.length - lineSizes.length;
  const omittedNote = (count: number): string =>
    count > 0
      ? `<!-- ${count} more ${count === 1 ? "memory" : "memories"} not shown -->\n`
      : "";
  let noteSize = ENCODER.encode(omittedNote(omitted)).length;
  while (lineSizes.length > 0 && bytes + noteSize > MEMORY_INDEX_MAX_BYTES) {
    const removed = lines.pop();
    if (removed === undefined) break;
    const size = lineSizes.pop() ?? 0;
    bytes -= size;
    omitted++;
    noteSize = ENCODER.encode(omittedNote(omitted)).length;
  }
  const note = omittedNote(omitted);
  return lines.join("\n") + "\n" + note;
}

/** Whether a file's contents are an index even without the marker line: a
 * user (or a stray edit) removed the marker but every entry line still looks
 * like `- [#12] ...`. Such a file is regenerated, not imported as a note. */
export function looksLikeMemoryIndex(content: string): boolean {
  const trimmed = content.replace(/^\uFEFF/u, "").trim();
  if (trimmed === "") return true;
  if (trimmed.startsWith(MEMORY_INDEX_MARKER.trim())) return true;
  const lines = trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("<!--"));
  if (lines.length === 0) return true;
  return lines.every((line) => /^- \[#?\d+\] /u.test(line));
}

export interface LegacySection {
  description: string;
  text: string;
}

/** Split a hand-written MEMORY.md into sections by markdown heading. Text
 * before the first heading is its own section (description taken from its
 * first line), so nothing in a legacy file is dropped. Headings inside a
 * fenced code block are code, not headings. */
export function splitLegacyMemory(markdown: string): LegacySection[] {
  const lines = markdown
    .replace(/^\uFEFF/u, "")
    .replace(/\r\n?/gu, "\n")
    .split("\n");
  interface Draft {
    heading: string;
    lines: string[];
  }
  const drafts: Draft[] = [];
  let current: Draft = { heading: "", lines: [] };
  let fence: string | null = null;
  const flush = (): void => {
    if (
      current.heading.trim() !== "" ||
      current.lines.some((l) => l.trim() !== "")
    ) {
      drafts.push(current);
    }
  };
  for (const line of lines) {
    const fenceMatch = /^ {0,3}(```+|~~~+)/u.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!.slice(0, 3);
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      current.lines.push(line);
      continue;
    }
    if (fence === null) {
      const heading = /^ {0,3}#{1,6}[ \t]+(.+?)\s*$/u.exec(line);
      if (heading !== null) {
        flush();
        current = { heading: heading[1] ?? "", lines: [] };
        continue;
      }
    }
    current.lines.push(line);
  }
  flush();
  const out: LegacySection[] = [];
  for (const draft of drafts) {
    const body = draft.lines.join("\n").trim();
    const heading = draft.heading.trim();
    if (body === "" && heading === "") continue;
    const firstLine =
      draft.lines.find((line) => line.trim() !== "")?.trim() ?? "";
    const description = oneLine(heading !== "" ? heading : firstLine, 120);
    out.push({
      description: description || "(untitled)",
      text: body === "" ? heading : body,
    });
  }
  return out;
}

interface MemoryRow {
  id: number;
  agent_id: string;
  description: string;
  text: string;
  kind: string;
  source: string;
  pinned: number;
  status: string;
  supersedes: number | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  use_count: number;
  dormant_at: number | null;
  tombstoned_at: number | null;
}

function toMemory(row: MemoryRow): AgentMemory {
  return {
    id: row.id,
    agentId: row.agent_id,
    description: row.description,
    text: row.text,
    kind: row.kind as MemoryKind,
    source: row.source,
    pinned: row.pinned === 1,
    status: row.status as MemoryStatus,
    supersedes: row.supersedes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    useCount: row.use_count,
    dormantAt: row.dormant_at,
    tombstonedAt: row.tombstoned_at,
  };
}

function requireText(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new CoreError("Memory text must not be empty", "invalid");
  }
  if ([...trimmed].length > MEMORY_TEXT_MAX_CHARS) {
    throw new CoreError(
      `Memory text must be at most ${MEMORY_TEXT_MAX_CHARS} characters`,
      "invalid",
    );
  }
  return trimmed;
}

function requireDescription(description: string): string {
  const flat = oneLine(description);
  if (flat === "") {
    throw new CoreError("Memory description must not be empty", "invalid");
  }
  return flat;
}

/** Higher wins the keeper seat when two memories merge: a protected row is
 * never absorbed into an unprotected one, and the more-used row's history
 * survives. */
function keeperRank(memory: AgentMemory): number {
  return (
    (memory.pinned ? 4 : 0) +
    (memory.source === "user" ? 2 : 0) +
    (memory.source === "import" ? 1 : 0)
  );
}

function preferKeeper(a: AgentMemory, b: AgentMemory): boolean {
  const ra = keeperRank(a);
  const rb = keeperRank(b);
  if (ra !== rb) return ra > rb;
  if (a.useCount !== b.useCount) return a.useCount > b.useCount;
  const la = a.lastUsedAt ?? 0;
  const lb = b.lastUsedAt ?? 0;
  if (la !== lb) return la > lb;
  return a.id > b.id;
}

function mergeInto(
  keeper: AgentMemory,
  older: AgentMemory,
  now: number,
): AgentMemory {
  const lastUsed = Math.max(keeper.lastUsedAt ?? -1, older.lastUsedAt ?? -1);
  return {
    ...keeper,
    pinned: keeper.pinned || older.pinned,
    source:
      older.source === "user"
        ? "user"
        : older.source === "import"
          ? "import"
          : keeper.source,
    useCount: keeper.useCount + older.useCount,
    lastUsedAt: lastUsed < 0 ? null : lastUsed,
    createdAt: Math.min(keeper.createdAt, older.createdAt),
    supersedes: keeper.supersedes ?? older.id,
    updatedAt: now,
  };
}

export function createAgentMemoryRepo(db: LumiscaDb): AgentMemoryRepo {
  const sql = db.db;
  const columns =
    "id, agent_id, description, text, kind, source, pinned, status, " +
    "supersedes, created_at, updated_at, last_used_at, use_count, " +
    "dormant_at, tombstoned_at";
  const listAllStmt = sql.prepare(
    `SELECT ${columns} FROM agent_memories WHERE agent_id = ? ORDER BY id ASC`,
  );
  const listStatusStmt = sql.prepare(
    `SELECT ${columns} FROM agent_memories WHERE agent_id = ? AND status = ? ORDER BY id ASC`,
  );
  const getStmt = sql.prepare(
    `SELECT ${columns} FROM agent_memories WHERE agent_id = ? AND id = ?`,
  );
  const insertStmt = sql.prepare(
    `INSERT INTO agent_memories
       (agent_id, description, text, search_text, kind, source, pinned, status,
        supersedes, created_at, updated_at, last_used_at, use_count, dormant_at,
        tombstoned_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING ${columns}`,
  );
  const saveStmt = sql.prepare(
    `UPDATE agent_memories SET description = ?, text = ?, search_text = ?,
       kind = ?, source = ?, pinned = ?, status = ?, supersedes = ?,
       created_at = ?, updated_at = ?, last_used_at = ?, use_count = ?,
       dormant_at = ?, tombstoned_at = ?
     WHERE id = ? AND agent_id = ?`,
  );
  const ftsStmt = sql.prepare(
    `SELECT m.id, m.agent_id, m.description, m.text, m.kind, m.source,
       m.pinned, m.status, m.supersedes, m.created_at, m.updated_at,
       m.last_used_at, m.use_count, m.dormant_at, m.tombstoned_at
     FROM agent_memories_fts f
     JOIN agent_memories m ON m.id = f.rowid
     WHERE agent_memories_fts MATCH ? AND m.agent_id = ? AND m.status = 'active'
     ORDER BY bm25(agent_memories_fts), m.id ASC LIMIT ?`,
  );
  const agentIdsStmt = sql.prepare(
    "SELECT DISTINCT agent_id FROM agent_memories ORDER BY agent_id ASC",
  );
  const deleteAgentStmt = sql.prepare(
    "DELETE FROM agent_memories WHERE agent_id = ?",
  );

  const save = (memory: AgentMemory): void => {
    saveStmt.run(
      memory.description,
      memory.text,
      memorySearchText(memory.description, memory.text),
      memory.kind,
      memory.source,
      memory.pinned ? 1 : 0,
      memory.status,
      memory.supersedes,
      memory.createdAt,
      memory.updatedAt,
      memory.lastUsedAt,
      memory.useCount,
      memory.dormantAt,
      memory.tombstonedAt,
      memory.id,
      memory.agentId,
    );
  };

  const list = (agentId: string, status?: MemoryStatus): AgentMemory[] => {
    const rows = (status === undefined
      ? listAllStmt.all(agentId)
      : listStatusStmt.all(agentId, status)) as unknown as MemoryRow[];
    return rows.map(toMemory);
  };

  const get = (agentId: string, id: number): AgentMemory | undefined => {
    const row = getStmt.get(agentId, id) as unknown as MemoryRow | null;
    return row === null ? undefined : toMemory(row);
  };

  const add = (
    agentId: string,
    input: AgentMemoryInput,
    now: number = Date.now(),
  ): { memory: AgentMemory; created: boolean } => {
    const description = requireDescription(input.description);
    const text = requireText(input.text);
    const kind = input.kind === undefined ? "fact" : memoryKindOf(input.kind);
    const source = (input.source ?? "agent").trim() || "agent";
    const normalized = normalizeMemoryText(text);
    const duplicate = list(agentId, "active").find(
      (memory) => normalizeMemoryText(memory.text) === normalized,
    );
    if (duplicate !== undefined) {
      return { memory: duplicate, created: false };
    }
    const row = insertStmt.get(
      agentId,
      description,
      text,
      memorySearchText(description, text),
      kind,
      source,
      input.pinned === true ? 1 : 0,
      "active",
      null,
      now,
      now,
      null,
      0,
      null,
      null,
    ) as unknown as MemoryRow;
    return { memory: toMemory(row), created: true };
  };

  const update = (
    agentId: string,
    id: number,
    patch: AgentMemoryUpdate,
    now: number = Date.now(),
  ): AgentMemory => {
    const row = get(agentId, id);
    if (row === undefined || row.status === "tombstoned") {
      throw new CoreError(`Memory #${id} was not found`, "not_found");
    }
    if (row.status !== "active") {
      throw new CoreError(
        `Memory #${id} is ${row.status} and cannot be updated`,
        "conflict",
      );
    }
    const description =
      patch.description === undefined
        ? row.description
        : requireDescription(patch.description);
    const text = patch.text === undefined ? row.text : requireText(patch.text);
    const kind = patch.kind === undefined ? row.kind : memoryKindOf(patch.kind);
    const pinned = patch.pinned === undefined ? row.pinned : patch.pinned;
    const contentChanged =
      description !== row.description || text !== row.text || kind !== row.kind;
    if (!contentChanged) {
      if (pinned === row.pinned) return row;
      const next: AgentMemory = { ...row, pinned };
      save(next);
      return next;
    }
    return db.transaction(() => {
      const replacement = insertStmt.get(
        agentId,
        description,
        text,
        memorySearchText(description, text),
        kind,
        row.source,
        pinned ? 1 : 0,
        "active",
        row.id,
        now,
        now,
        row.lastUsedAt,
        row.useCount,
        null,
        null,
      ) as unknown as MemoryRow;
      save({ ...row, status: "superseded", updatedAt: now });
      return toMemory(replacement);
    });
  };

  const forget = (
    agentId: string,
    id: number,
    now: number = Date.now(),
  ): AgentMemory => {
    const row = get(agentId, id);
    if (row === undefined || row.status === "tombstoned") {
      throw new CoreError(`Memory #${id} was not found`, "not_found");
    }
    const next: AgentMemory = {
      ...row,
      text: "",
      status: "tombstoned",
      tombstonedAt: now,
      updatedAt: now,
    };
    save(next);
    return next;
  };

  const recordUse = (
    agentId: string,
    id: number,
    now: number = Date.now(),
  ): AgentMemory => {
    const row = get(agentId, id);
    if (row === undefined || row.status === "tombstoned") {
      throw new CoreError(`Memory #${id} was not found`, "not_found");
    }
    const next: AgentMemory = {
      ...row,
      useCount: row.useCount + 1,
      lastUsedAt: now,
      status: row.status === "dormant" ? "active" : row.status,
      dormantAt: row.status === "dormant" ? null : row.dormantAt,
    };
    save(next);
    return next;
  };

  const indexOf = (agentId: string): string =>
    renderMemoryIndex(list(agentId, "active"));

  const importLegacy = (
    agentId: string,
    markdown: string,
    now: number = Date.now(),
  ): number => {
    let imported = 0;
    const chunkText = (text: string): string[] => {
      const chars = [...text];
      if (chars.length <= MEMORY_TEXT_MAX_CHARS) return [text];
      const limit = MEMORY_TEXT_MAX_CHARS - 1000;
      const parts: string[] = [];
      for (let i = 0; i < chars.length; i += limit) {
        parts.push(chars.slice(i, i + limit).join(""));
      }
      return parts;
    };
    for (const section of splitLegacyMemory(markdown)) {
      try {
        const parts = chunkText(section.text);
        for (let i = 0; i < parts.length; i++) {
          const description =
            parts.length === 1
              ? section.description
              : oneLine(`${section.description} (${i + 1}/${parts.length})`);
          const result = add(
            agentId,
            {
              description,
              text: parts[i]!,
              kind: "note",
              source: "import",
            },
            now,
          );
          if (result.created) imported++;
        }
      } catch {
        // One bad section must not keep the others out of the store.
      }
    }
    return imported;
  };

  const searchByInclusion = (
    agentId: string,
    needles: readonly string[],
    limit: number,
  ): AgentMemory[] => {
    return list(agentId, "active")
      .filter((memory) => {
        const haystack = memorySearchText(memory.description, memory.text);
        return needles.every((needle) => haystack.includes(needle));
      })
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
      .slice(0, limit);
  };

  const search = (
    agentId: string,
    query: string,
    limit: number = MEMORY_DEFAULT_SEARCH_LIMIT,
  ): MemorySearchHit[] => {
    const terms = query
      .trim()
      .split(WHITESPACE)
      .map((term) => normalizeMemoryText(term))
      .filter((term) => term !== "");
    if (terms.length === 0) return [];
    const capped = Math.min(Math.max(1, limit), MEMORY_MAX_SEARCH_LIMIT);
    const longEnough = terms.every((term) => [...term].length >= 3);
    let rows: AgentMemory[];
    if (longEnough) {
      try {
        const ftsQuery = terms
          .map((term) => `"${term.replace(/"/gu, '""')}"`)
          .join(" AND ");
        rows = (
          ftsStmt.all(ftsQuery, agentId, capped) as unknown as MemoryRow[]
        ).map(toMemory);
      } catch {
        rows = searchByInclusion(agentId, terms, capped);
      }
    } else {
      rows = searchByInclusion(agentId, terms, capped);
    }
    return rows.map((memory) => ({
      memory,
      excerpt: excerptOf(memory.text, terms),
    }));
  };

  const consolidate = (
    agentId: string,
    now: number = Date.now(),
  ): MemoryConsolidation =>
    db.transaction(() => {
      const result: MemoryConsolidation = {
        merged: 0,
        dormant: 0,
        tombstoned: 0,
      };
      // Exact duplicates: keep the best-ranked row of each normalized text
      // and fold the others' history into it.
      const byText = new Map<string, AgentMemory[]>();
      for (const memory of list(agentId, "active")) {
        const key = normalizeMemoryText(memory.text);
        const group = byText.get(key);
        if (group === undefined) byText.set(key, [memory]);
        else group.push(memory);
      }
      for (const group of byText.values()) {
        if (group.length < 2) continue;
        const sorted = [...group].sort((a, b) => {
          if (a.id === b.id) return 0;
          if (preferKeeper(a, b)) return -1;
          if (preferKeeper(b, a)) return 1;
          return b.id - a.id;
        });
        let keeper = sorted[0]!;
        for (const older of sorted.slice(1)) {
          save({ ...older, status: "superseded", updatedAt: now });
          keeper = mergeInto(keeper, older, now);
          result.merged++;
        }
        save(keeper);
      }
      // Near duplicates: walk newest first; a row similar to a kept one is
      // merged into it (or takes its place when it is the better keeper).
      const active = list(agentId, "active").reverse();
      const kept: AgentMemory[] = [];
      for (const memory of active) {
        const normalized = normalizeMemoryText(memory.text);
        const nearIndex =
          memory.kind === "dated" ||
          [...normalized].length < MEMORY_MERGE_MIN_CHARS
            ? -1
            : kept.findIndex(
                (other) =>
                  other.kind !== "dated" &&
                  trigramSimilarity(other.text, memory.text) >=
                    MEMORY_MERGE_SIMILARITY,
              );
        if (nearIndex === -1) {
          kept.push(memory);
          continue;
        }
        const near = kept[nearIndex]!;
        if (preferKeeper(memory, near)) {
          save({ ...near, status: "superseded", updatedAt: now });
          const merged = mergeInto(memory, near, now);
          save(merged);
          kept[nearIndex] = merged;
        } else {
          save({ ...memory, status: "superseded", updatedAt: now });
          const merged = mergeInto(near, memory, now);
          save(merged);
          kept[nearIndex] = merged;
        }
        result.merged++;
      }
      // Dormancy: score falls below the threshold and the row is old enough.
      for (const memory of list(agentId, "active")) {
        if (
          memory.pinned ||
          memory.source === "user" ||
          memory.source === "import"
        ) {
          continue;
        }
        const last = Math.max(memory.lastUsedAt ?? 0, memory.updatedAt);
        const days = (now - last) / DAY_MS;
        if (days < MEMORY_DORMANT_AFTER_DAYS) continue;
        const halfLife = MEMORY_KIND_HALF_LIFE_DAYS[memory.kind];
        const score = memory.useCount * 0.5 ** (days / halfLife);
        if (score >= MEMORY_DORMANT_SCORE) continue;
        save({
          ...memory,
          status: "dormant",
          dormantAt: now,
          updatedAt: now,
        });
        result.dormant++;
      }
      // Tombstones: dormant for long enough that the text goes too.
      for (const memory of list(agentId, "dormant")) {
        const since = memory.dormantAt ?? memory.updatedAt;
        if (now - since < MEMORY_TOMBSTONE_AFTER_DAYS * DAY_MS) continue;
        save({
          ...memory,
          text: "",
          status: "tombstoned",
          tombstonedAt: now,
          updatedAt: now,
        });
        result.tombstoned++;
      }
      return result;
    });

  const agentIds = (): string[] =>
    (agentIdsStmt.all() as unknown as Array<{ agent_id: string }>).map(
      (row) => row.agent_id,
    );

  const consolidateAll = (
    now: number = Date.now(),
  ): MemoryConsolidation & { agents: number } => {
    const ids = agentIds();
    const total = { merged: 0, dormant: 0, tombstoned: 0, agents: ids.length };
    for (const agentId of ids) {
      const one = consolidate(agentId, now);
      total.merged += one.merged;
      total.dormant += one.dormant;
      total.tombstoned += one.tombstoned;
    }
    return total;
  };

  const deleteForAgent = (agentId: string): number => {
    const res = deleteAgentStmt.run(agentId);
    return Number(res.changes);
  };

  return {
    list,
    get,
    search,
    add,
    update,
    forget,
    recordUse,
    indexOf,
    importLegacy,
    consolidate,
    consolidateAll,
    deleteForAgent,
    agentIds,
  };
}

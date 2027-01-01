import type { LumiscaDb } from "../db/mod.ts";
import type { AgentMessage, AssistantMessage } from "../domain/message.ts";
import type { ContextUsageMessageLike } from "../shared/context-usage.ts";
import { reduceMessage } from "./prune.ts";

export interface StoredMessage {
  id: string;
  agentId: string;
  role: string;
  message: AgentMessage;
  timestamp: number;
}

/** Time window of a history search: `from` and `to` are epoch ms and both
 * inclusive; `null` leaves that side unbounded. */
export interface MessageWindow {
  from: number | null;
  to: number | null;
}

/**
 * Which of an agent's rows a transcript position counts.
 *
 * A page is a count of SCREEN units, and the two surfaces' units are the
 * same rows only in code mode. A stella conversation draws what the
 * conversation shows — its prompts, the agent's replies and what it sent (see
 * agent/stella-stream.ts) — and none of the tool traffic between them. A page
 * that counted raw rows filled up on rows nobody sees: the newest page then
 * projected to zero entries and answered `older: null`, which reads as "an
 * empty conversation with nothing before it". During a tool-heavy run the
 * screen therefore stayed on the typing dots with none of the conversation
 * behind it, and no re-read could bring those messages back — every resync
 * asked for the same window and got the same nothing.
 *
 * `"conversation"` is the candidate set of a conversation entry as SQL sees
 * it (the same filter `newestConversationRows` uses). The projection still
 * decides which candidates become entries, so this is a superset by design —
 * but it is the subset a page has to count to be a page of entries.
 */
export type TranscriptRows = "all" | "conversation";

/**
 * The rows a conversation can draw, as SQL — the single definition of
 * `TranscriptRows: "conversation"`. It names what `agent/stella-stream.ts`
 * projects to an entry: a prompt (`user`; `mode` is code-mode-only but
 * projected the same way), the agent's reply (an assistant message that did
 * not end in a tool call), the result of a successful `send_chat`, and a
 * successful `execute` that carried messages a program sent with
 * `send_chat` (see tools/execute.ts — under the scripting tool call that is
 * the only way an agent speaks).
 *
 * An assistant row qualifies unless its `stopReason` is `"toolUse"`: a turn
 * that stopped to call a tool is the agent narrating its way to the next
 * step, and the projection drops it (see stellaEntriesOf). The filter and the
 * projection must agree on which assistant rows can be shown. They did not:
 * the projection made the agent's final text a conversation entry while this
 * filter still selected only prompts and `send_chat` results, so a reply was
 * on screen until the next snapshot (a reload, a reconnect, a window opened
 * again) and then gone while the prompts remained. The filter is still a
 * SUPERSET: a row whose text is only the silence sentinel passes it and the
 * projection drops it.
 *
 * The tool name and the stop reason are read through `COALESCE` because the
 * store holds two envelopes: rows this build wrote (`{ v, message }`) and rows
 * from before the version stamp (a bare message). `decodeStoredMessage` reads
 * both, so a filter that only understood one would leave a conversation's
 * last message invisible while the conversation itself showed it.
 *
 * A page and the sidebar's preview both read this constant, so the two cannot
 * disagree about what a conversation shows.
 */
export const CONVERSATION_ROWS_SQL = `
        (
          role IN ('user', 'mode')
          OR (
            role = 'notification'
            AND COALESCE(
              json_extract(content, '$.message.kind'),
              json_extract(content, '$.kind')
            ) = 'agent'
          )
          OR (
            role = 'assistant'
            AND COALESCE(
              json_extract(content, '$.message.stopReason'),
              json_extract(content, '$.stopReason')
            ) IS NOT 'toolUse'
          )
          OR (
            role = 'toolResult'
            AND COALESCE(
              json_extract(content, '$.message.toolName'),
              json_extract(content, '$.toolName')
            ) = 'send_chat'
            AND COALESCE(
              json_extract(content, '$.message.isError'),
              json_extract(content, '$.isError'),
              0
            ) = 0
          )
          OR (
            role = 'toolResult'
            AND COALESCE(
              json_extract(content, '$.message.toolName'),
              json_extract(content, '$.toolName')
            ) = 'execute'
            AND COALESCE(
              json_extract(content, '$.message.isError'),
              json_extract(content, '$.isError'),
              0
            ) = 0
            AND json_array_length(
              COALESCE(
                json_extract(content, '$.message.details.sent'),
                json_extract(content, '$.details.sent')
              )
            ) > 0
          )
        )`;

export interface MessageRepo {
  append(agentId: string, message: AgentMessage): StoredMessage;
  list(agentId: string): StoredMessage[];
  listMessages(agentId: string): AgentMessage[];
  /** The agent's messages whose timestamp lies in `window`, in transcript
   * order. Backed by the `(agent_id, timestamp)` index, so a search reads
   * only the rows of the period it asks about. */
  listBetween(agentId: string, window: MessageWindow): StoredMessage[];
  /** The part of the transcript the model is shown: the newest compaction
   * checkpoint and everything after it, in transcript order. A conversation
   * that was never compacted is returned whole. This is what an agent loads
   * when its conversation is opened — the model's view, not the
   * conversation's whole history (see session/transcript-window.ts). */
  listModelView(agentId: string): StoredMessage[];
  /** One window of the conversation as a client draws it: up to `limit`
   * rows of `rows`' scope ending just before `beforeIndex` (a 0-based
   * position in that same scope), or the newest window when it is `null`.
   * Rows come back oldest first. The window's start is pulled back to
   * `startsWindow` — a page must begin at a turn, not in the middle of one
   * (see session/transcript-pager.ts).
   *
   * `rows` is required (see TranscriptRows): a page is a count of screen
   * units, and only the caller knows what its screen draws. A conversation
   * passes `"conversation"`, so a page of 40 counts 40 entries rather than
   * 40 rows of tool traffic nobody sees. */
  listWindow(
    agentId: string,
    query: {
      beforeIndex: number | null;
      limit: number;
      rows: TranscriptRows;
    },
  ): StoredMessage[];
  /** The 0-based position of the first row matching `match` within `rows`'
   * scope, or undefined when none does. Backs the cursor (see
   * transcript-pager): the cursor names a message, and the store answers
   * where it is. The scope must be the one the page was read with, because
   * it is what the positions count. */
  positionOf(
    agentId: string,
    match: (row: StoredMessage) => boolean,
    rows: TranscriptRows,
    /** The message's timestamp, when the caller knows it: a scroll then
     * reads the rows around that instant instead of decoding the whole
     * conversation. Callers with only an opaque identity fall back to the
     * full scan. */
    nearTimestamp?: number,
  ): number | undefined;
  /** The newest rows that could be something the conversation SHOWS, newest
   * first, at most `limit`.
   *
   * This is a candidate set, not an answer: whether a row is a conversation
   * entry is the projection's decision (see agent/stella-stream.ts), and only
   * a projected row may become what a sidebar row says. The filter is here
   * because the alternative — decoding rows until one projects — would read
   * a whole transcript of tool traffic to find one message, while every row
   * a conversation can show is one of three kinds (see the SQL comment).
   *
   * `limit` bounds how many candidates a caller reads; a caller looking for
   * the newest entry retries with a larger limit rather than scanning the
   * agent. */
  newestConversationRows(agentId: string, limit: number): StoredMessage[];
  /** How many rows the agent holds in `rows`' scope (a page's end is the
   * count of what the page counts). */
  count(agentId: string, rows: TranscriptRows): number;
  /** The `usage` of every assistant row that reported one, in transcript
   * order — the input of the context meter. Read from the store rather than
   * from memory because the agent holds only the model's view, while the
   * meter describes the whole conversation. */
  usageRows(agentId: string): ContextUsageMessageLike[];
  /** Replace the payload of every row before the newest checkpoint, keeping
   * its identity and position (see session/prune.ts). Returns how many rows
   * changed and the bytes their payloads held, which is what a caller needs
   * to decide whether the file is worth rewriting (db/vacuum.ts). Idempotent:
   * a row already reduced is left alone. */
  pruneCondensed(agentId: string): { changed: number; freedBytes: number };
  /** Delete every row at or after `index` (a 0-based transcript position;
   * rows are inserted in transcript order, so rowid == position). Used by
   * the rewind feature: positional (not timestamp-based) so messages that
   * share a millisecond with the rewind boundary are handled exactly. */
  deleteFrom(agentId: string, index: number): void;
  /** Insert `message` at the 0-based transcript position `index`, pushing
   * the rows at and after it one position later. Used by the context
   * compaction, which inserts its checkpoint at the cut and keeps every
   * message around it. An `index` at or past the last row appends. The
   * rewrite runs in one transaction: a failure leaves the agent's rows
   * exactly as they were. */
  insertAt(
    agentId: string,
    index: number,
    message: AgentMessage,
  ): StoredMessage;
}

/** Version of the stored message envelope. Bump when the AgentMessage
 * shape changes (e.g. after a pi major upgrade) and add a normalizer to
 * decodeStoredMessage so older rows keep decoding. */
const STORAGE_VERSION = 2;

interface StoredEnvelope {
  v: number;
  message: AgentMessage;
}

/** Envelope format: `{ v: <version>, message: <AgentMessage> }`. The
 * version stamp decouples the database from pi's message shape — a future
 * pi change is handled by a normalizer, not by losing old history. */
function encodeStoredMessage(message: AgentMessage): string {
  return JSON.stringify({ v: STORAGE_VERSION, message });
}

/** The timestamp column of a message (every AgentMessage carries one; a
 * value-less message is stamped now so the column stays NOT NULL). */
function timestampOf(message: AgentMessage): number {
  return (message as { timestamp?: number }).timestamp ?? Date.now();
}

/** Decode a stored `content` cell. Rows written before versioning (raw
 * AgentMessage JSON) decode as-is; versioned rows run a per-version
 * normalizer. The decoded message is then repaired (see
 * {@link dropDuplicateThinking}) so every reader — the model's view, a
 * client's page, a compaction's input — sees the same content. */
function decodeStoredMessage(content: string): AgentMessage {
  return dropDuplicateThinking(decodeEnvelope(content));
}

function decodeEnvelope(content: string): AgentMessage {
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed === "object" && parsed !== null && "v" in parsed) {
    const envelope = parsed as StoredEnvelope;
    switch (envelope.v) {
      case 1:
        return upgradeFromV1(envelope.message);
      case 2:
        return envelope.message;
      default:
        // Unknown (future) version: keep the payload rather than losing it.
        return envelope.message;
    }
  }
  // Legacy row: raw AgentMessage JSON (pre-stamping) — shaped like v1, so
  // it runs the same normalizer.
  return upgradeFromV1(parsed as AgentMessage);
}

/** Bring a v1 message up to the current shape: mode messages gained
 * `images` (the pictures attached to the prompt in the composer; empty
 * when none were attached), which rows written before it do not carry.
 * Every other role is unchanged. */
function upgradeFromV1(message: AgentMessage): AgentMessage {
  return message.role === "mode" ? { ...message, images: [] } : message;
}

/**
 * Fold a thinking block that repeats the one before it.
 *
 * Turns stored before the agent stopped prepending a copy of the transport's
 * own block hold the same reasoning twice. Repairing on read is what reaches
 * those rows: nothing rewrites them, and a model that requires its reasoning
 * replayed (an interleaved `reasoning_content`) is sent both copies on every
 * later request for as long as the conversation lives. The rule is
 * content-based rather than tied to an envelope version, so it covers rows
 * written before the fix and after it (where it finds nothing to fold).
 *
 * Only adjacent, byte-identical blocks are folded. One turn can hold several
 * distinct thinking blocks, and those are the turn's own shape. Pruned rows
 * keep one empty block for the same reason (see session/prune.ts), so a
 * pruned pair folds to one rather than to none.
 */
function dropDuplicateThinking(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant") return message;
  const content = message.content;
  let kept: AssistantMessage["content"] | undefined;
  for (let i = 0; i < content.length; i++) {
    const block = content[i]!;
    const previous =
      kept === undefined ? content[i - 1] : kept[kept.length - 1];
    if (
      block.type === "thinking" &&
      previous?.type === "thinking" &&
      previous.thinking === block.thinking
    ) {
      kept ??= content.slice(0, i);
      continue;
    }
    kept?.push(block);
  }
  return kept === undefined ? message : { ...message, content: kept };
}

export function createMessageRepo(db: LumiscaDb): MessageRepo {
  const insertStmt = db.db.prepare(`
    INSERT INTO messages (id, agent_id, role, content, timestamp)
    VALUES (?, ?, ?, ?, ?)
  `);
  const listStmt = db.db.prepare(
    "SELECT * FROM messages WHERE agent_id = ? ORDER BY rowid",
  );
  // One statement per bounded/unbounded combination: SQLite cannot compare
  // against a NULL bound, so an absent side is its own query rather than a
  // runtime rewrite of the SQL text.
  const listBetweenStmt = db.db.prepare(`
    SELECT * FROM messages
    WHERE agent_id = ? AND timestamp >= ? AND timestamp <= ?
    ORDER BY rowid
  `);
  const listSinceStmt = db.db.prepare(`
    SELECT * FROM messages
    WHERE agent_id = ? AND timestamp >= ?
    ORDER BY rowid
  `);
  const listUntilStmt = db.db.prepare(`
    SELECT * FROM messages
    WHERE agent_id = ? AND timestamp <= ?
    ORDER BY rowid
  `);
  // The stored payload length of one row: what the row held before a prune
  // replaced it (see pruneCondensed).
  const contentLengthStmt = db.db.prepare(
    "SELECT length(content) AS n FROM messages WHERE id = ?",
  );
  // Rewriting a row's payload in place (context compaction's prune): the id,
  // position and timestamp stay, so every cursor over the transcript still
  // names the same row.
  const updateContentStmt = db.db.prepare(
    "UPDATE messages SET content = ? WHERE id = ?",
  );
  // The model's view: the newest compaction checkpoint and everything after
  // it. The partial index (schema.ts) makes finding that checkpoint cheap
  // however long the conversation is; without it every open scanned the
  // agent's rows to the end.
  const modelViewStmt = db.db.prepare(`
    SELECT * FROM messages
    WHERE agent_id = ?1
      AND rowid >= COALESCE(
        (SELECT rowid FROM messages
         WHERE agent_id = ?1 AND role = 'checkpoint'
         ORDER BY rowid DESC LIMIT 1),
        -1
      )
    ORDER BY rowid
  `);
  // One page of a transcript, counted in the SCOPE the caller names (see
  // TranscriptRows): the newest `limit` rows of that scope, or the rows just
  // before the scoped position `beforeIndex`. Scoping the OFFSET is what
  // makes a page a page of screen units — a conversation counts only the rows
  // it draws, so 40 is 40 entries rather than 40 rows of tool traffic that
  // project to nothing.
  //
  // Two statements rather than one with a conditional filter: SQLite plans
  // each statement once, and the unscoped read (code mode) should not pay for
  // a predicate it never uses.
  //
  // A position is resolved to a rowid with the same OFFSET rule deleteFrom
  // uses, so a caller counts rows the way the rest of the store does and
  // never has to know a rowid (which insertAt rewrites). The newest page has
  // no row after it to bound by, so it is a plain descending limit.
  const windowStatement = (scope: string) =>
    db.db.prepare(`
      SELECT * FROM (
        SELECT rowid AS rid, * FROM messages
        WHERE agent_id = ?1
          AND ${scope}
          AND rowid < (
            SELECT rowid FROM messages
            WHERE agent_id = ?1
              AND ${scope}
            ORDER BY rowid
            LIMIT 1 OFFSET ?3
          )
        ORDER BY rowid DESC LIMIT ?2
      ) ORDER BY rid
    `);
  const windowStatementNewest = (scope: string) =>
    db.db.prepare(`
      SELECT * FROM (
        SELECT rowid AS rid, * FROM messages
        WHERE agent_id = ?1
          AND ${scope}
        ORDER BY rowid DESC LIMIT ?2
      ) ORDER BY rid
    `);
  const windowAllStmt = windowStatement("1");
  const windowAllNewestStmt = windowStatementNewest("1");
  const windowConversationStmt = windowStatement(CONVERSATION_ROWS_SQL);
  const windowConversationNewestStmt = windowStatementNewest(
    CONVERSATION_ROWS_SQL,
  );
  // Every row of a conversation's scope, in transcript order: a cursor is an
  // identity, so resolving one means decoding the scope's rows (see
  // positionOf).
  const conversationRowsStmt = db.db.prepare(`
    SELECT * FROM messages
    WHERE agent_id = ? AND ${CONVERSATION_ROWS_SQL}
    ORDER BY rowid
  `);
  const countConversationStmt = db.db.prepare(`
    SELECT COUNT(*) AS n FROM messages
    WHERE agent_id = ? AND ${CONVERSATION_ROWS_SQL}
  `);
  const countAllStmt = db.db.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE agent_id = ?",
  );
  // The newest rows that could be a conversation entry, newest first (see
  // newestConversationRows). The filter is CONVERSATION_ROWS_SQL — the same
  // one a conversation's page counts by — so the scan stays inside the
  // agent's index range however long the transcript is.
  const newestEntryRowsStmt = db.db.prepare(`
    SELECT * FROM messages
    WHERE agent_id = ?1
      AND ${CONVERSATION_ROWS_SQL}
    ORDER BY rowid DESC
    LIMIT ?2
  `);
  // Positional truncation: rows are inserted in transcript order, so the
  // row at OFFSET `index` is the first message to remove (an OFFSET past
  // the last row matches nothing — nothing persisted to delete).
  const deleteFromStmt = db.db.prepare(`
    DELETE FROM messages
    WHERE agent_id = ?
      AND rowid >= (
        SELECT rowid FROM messages
        WHERE agent_id = ?
        ORDER BY rowid
        LIMIT 1 OFFSET ?
      )
  `);

  function toStored(row: {
    id: string;
    agent_id: string;
    role: string;
    content: string;
    timestamp: number;
  }): StoredMessage {
    return {
      id: row.id,
      agentId: row.agent_id,
      role: row.role,
      message: decodeStoredMessage(row.content),
      timestamp: row.timestamp,
    };
  }

  const list = (agentId: string): StoredMessage[] => {
    const rows = listStmt.all(agentId) as Array<Parameters<typeof toStored>[0]>;
    return rows.map(toStored);
  };

  /** The rows of a conversation (see TranscriptRows): what it can draw. */
  const conversationRows = (agentId: string): StoredMessage[] => {
    const rows = conversationRowsStmt.all(agentId) as Array<
      Parameters<typeof toStored>[0]
    >;
    return rows.map(toStored);
  };

  /** Write one row and return its stored form. `id` is reused when an
   * existing row is rewritten (insertAt), so a message keeps its identity. */
  const insertRow = (
    agentId: string,
    message: AgentMessage,
    id = crypto.randomUUID(),
  ): StoredMessage => {
    const timestamp = timestampOf(message);
    insertStmt.run(
      id,
      agentId,
      message.role,
      encodeStoredMessage(message),
      timestamp,
    );
    return { id, agentId, role: message.role, message, timestamp };
  };

  return {
    append(agentId, message): StoredMessage {
      return insertRow(agentId, message);
    },

    list,

    listMessages(agentId: string): AgentMessage[] {
      return list(agentId).map((m) => m.message);
    },

    listBetween(agentId: string, window): StoredMessage[] {
      const rows = (
        window.from === null
          ? window.to === null
            ? listStmt.all(agentId)
            : listUntilStmt.all(agentId, window.to)
          : window.to === null
            ? listSinceStmt.all(agentId, window.from)
            : listBetweenStmt.all(agentId, window.from, window.to)
      ) as Array<Parameters<typeof toStored>[0]>;
      return rows.map(toStored);
    },

    listModelView(agentId: string): StoredMessage[] {
      const rows = modelViewStmt.all(agentId) as Array<
        Parameters<typeof toStored>[0]
      >;
      return rows.map(toStored);
    },

    listWindow(agentId, query): StoredMessage[] {
      // `beforeIndex` is a position in the SAME scope the page is read in: a
      // conversation's positions count the rows it draws (see
      // TranscriptRows), so its page ends at an entry.
      const statement =
        query.rows === "conversation"
          ? query.beforeIndex === null
            ? windowConversationNewestStmt
            : windowConversationStmt
          : query.beforeIndex === null
            ? windowAllNewestStmt
            : windowAllStmt;
      const rows = (
        query.beforeIndex === null
          ? statement.all(agentId, query.limit)
          : statement.all(agentId, query.limit, query.beforeIndex)
      ) as Array<Parameters<typeof toStored>[0]>;
      return rows.map(toStored);
    },

    newestConversationRows(agentId, limit): StoredMessage[] {
      const rows = newestEntryRowsStmt.all(agentId, limit) as Array<
        Parameters<typeof toStored>[0]
      >;
      return rows.map(toStored);
    },

    positionOf(agentId, match, rows, nearTimestamp): number | undefined {
      // The cursor is an identity (role + timestamp + tool call id), not a
      // column, so the store decodes candidates to compare. A page request
      // knows the cursor's timestamp (the cursor's second field), which lets
      // it read only the rows around that instant: an up-scroll used to
      // decode the whole conversation, and the WebSocket events shared that
      // thread. The window widens until the match is inside it; a caller
      // without a timestamp keeps the old full scan.
      //
      // Positions are in the page's own scope (see CONVERSATION_ROWS_SQL):
      // the index counts the rows before the match in that scope, not every
      // message in the store.
      const scope = rows === "conversation" ? CONVERSATION_ROWS_SQL : "1 = 1";
      if (nearTimestamp !== undefined) {
        let radius = 1_000;
        while (radius <= 86_400_000) {
          const candidates = db.db
            .prepare(
              `SELECT * FROM messages
               WHERE agent_id = ? AND timestamp BETWEEN ? AND ?
                 AND ${scope}
               ORDER BY rowid`,
            )
            .all(
              agentId,
              nearTimestamp - radius,
              nearTimestamp + radius,
            ) as Array<Parameters<typeof toStored>[0]>;
          for (const candidate of candidates) {
            const row = toStored(candidate);
            if (!match(row)) continue;
            const before = db.db
              .prepare(
                `SELECT COUNT(*) AS n FROM messages
                 WHERE agent_id = ?
                   AND rowid < (SELECT rowid FROM messages WHERE id = ?)
                   AND ${scope}`,
              )
              .get(agentId, candidate.id) as { n: number };
            return Number(before.n);
          }
          radius *= 10;
        }
      }
      const scoped =
        rows === "conversation" ? conversationRows(agentId) : list(agentId);
      for (let index = 0; index < scoped.length; index++) {
        if (match(scoped[index]!)) return index;
      }
      return undefined;
    },

    count(agentId, rows): number {
      const statement =
        rows === "conversation" ? countConversationStmt : countAllStmt;
      const row = statement.get(agentId) as { n: number };
      return Number(row.n);
    },

    usageRows(agentId): ContextUsageMessageLike[] {
      // The usage object is pulled out of the stored JSON by SQLite, so a
      // long conversation does not pay for decoding every row's content just
      // to read four numbers (and its images, on an agent with screenshots,
      // would otherwise be materialized on every snapshot).
      const rows = db.db
        .prepare(`
        SELECT
          json_extract(content, '$.message.usage.input') AS input,
          json_extract(content, '$.message.usage.cacheRead') AS cacheRead,
          json_extract(content, '$.message.usage.cacheWrite') AS cacheWrite
        FROM messages
        WHERE agent_id = ? AND role = 'assistant'
        ORDER BY rowid
      `)
        .all(agentId) as Array<{
        input: number | null;
        cacheRead: number | null;
        cacheWrite: number | null;
      }>;
      return rows.map((row) => ({
        role: "assistant",
        usage: {
          input: row.input,
          cacheRead: row.cacheRead,
          cacheWrite: row.cacheWrite,
        },
      }));
    },

    deleteFrom(agentId: string, index: number): void {
      deleteFromStmt.run(agentId, agentId, index);
    },

    insertAt(
      agentId: string,
      index: number,
      message: AgentMessage,
    ): StoredMessage {
      const rows = listStmt.all(agentId) as Array<
        Parameters<typeof toStored>[0]
      >;
      const suffix = rows.slice(index);
      // SQLite rowids are shared by every agent, so shifting them by one
      // could collide with another agent's row. Rewriting the agent's
      // own suffix (delete, insert the new row, re-insert the suffix with
      // its original id/content/timestamp) is collision-free and restores
      // the "rowid order == transcript order" invariant the positional
      // operations rely on. An index past the last row appends.
      return insertAtInTransaction(agentId, index, suffix, message);
    },

    /** Reduce every row before the newest checkpoint that has not been
     * reduced yet, and return how many were changed and how many bytes the
     * replaced payloads held.
     *
     * Called when a checkpoint is inserted and when a conversation is opened:
     * the first keeps the store from growing with work nothing reads again,
     * the second repairs a process that died between the two. A row is
     * rewritten in place (same id, same position), so the transcript's order
     * and every cursor over it are untouched.
     *
     * The byte count is what lets the caller notice that the FILE is now
     * mostly free pages and worth rewriting (see db/vacuum.ts): SQLite
     * reuses freed pages but never shrinks on its own. */
    pruneCondensed(agentId): { changed: number; freedBytes: number } {
      const contentLength = (id: string): number => {
        const row = contentLengthStmt.get(id) as { n: number } | undefined;
        return Number(row?.n ?? 0);
      };
      const rows = list(agentId);
      let cut = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i]!.role === "checkpoint") {
          cut = i;
          break;
        }
      }
      if (cut === 0) return { changed: 0, freedBytes: 0 };
      let changed = 0;
      let freedBytes = 0;
      for (let i = 0; i < cut; i++) {
        const row = rows[i]!;
        const reduced = reduceMessage(row.message);
        if (!reduced.changed) continue;
        const next = encodeStoredMessage(reduced.message);
        freedBytes += contentLength(row.id) - next.length;
        updateContentStmt.run(next, row.id);
        changed++;
      }
      return { changed, freedBytes: Math.max(0, freedBytes) };
    },
  };

  /** The insertAt body: the suffix rewrite runs in one transaction, so a
   * failure leaves the agent's rows exactly as they were. */
  function insertAtInTransaction(
    agentId: string,
    index: number,
    suffix: Array<Parameters<typeof toStored>[0]>,
    message: AgentMessage,
  ): StoredMessage {
    const write = (): StoredMessage => {
      if (suffix.length > 0) deleteFromStmt.run(agentId, agentId, index);
      const stored = insertRow(agentId, message);
      for (const row of suffix) {
        insertStmt.run(row.id, agentId, row.role, row.content, row.timestamp);
      }
      return stored;
    };
    return db.transaction(write);
  }
}

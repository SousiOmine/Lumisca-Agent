import type { Database } from "bun:sqlite";

/** Migrations 29 and 30 in schema order: the agent memory store. */
export const migrations29to30: ReadonlyArray<(db: Database) => void> = [
  // One row per memory an agent keeps across conversations (see
  // memory/agent-memories.ts). MEMORY.md in the agent's folder is only a
  // generated index over these rows; the rows are the store itself.
  //
  // status moves active → superseded (replaced by a newer row), active →
  // dormant (unused long enough to leave the index) → tombstoned (text
  // dropped, the row kept for provenance). text is emptied on tombstone, so
  // tombstoned rows carry no content to leak into a later search.
  //
  // search_text is the normalized (NFKC, lowercased) description and body,
  // what the FTS index actually holds; the query is normalized the same way
  // so full-width and half-width spellings match.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        description TEXT NOT NULL,
        text TEXT NOT NULL,
        search_text TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'fact',
        source TEXT NOT NULL DEFAULT 'agent',
        pinned INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        supersedes INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0,
        dormant_at INTEGER,
        tombstoned_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS agent_memories_agent_status
        ON agent_memories (agent_id, status);
    `);
  },
  // Full-text search over search_text. The trigram tokenizer is what makes
  // a Japanese query work without word boundaries; queries shorter than
  // three characters fall back to inclusion in the repository. The triggers
  // keep the index in step with every write, and the rebuild fills it for
  // rows that were already there when this migration first ran.
  (db) => {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS agent_memories_fts USING fts5(
        search_text,
        content='agent_memories',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS agent_memories_fts_ai AFTER INSERT ON agent_memories BEGIN
        INSERT INTO agent_memories_fts(rowid, search_text)
        VALUES (new.id, new.search_text);
      END;
      CREATE TRIGGER IF NOT EXISTS agent_memories_fts_ad AFTER DELETE ON agent_memories BEGIN
        INSERT INTO agent_memories_fts(agent_memories_fts, rowid, search_text)
        VALUES ('delete', old.id, old.search_text);
      END;
      CREATE TRIGGER IF NOT EXISTS agent_memories_fts_au AFTER UPDATE ON agent_memories BEGIN
        INSERT INTO agent_memories_fts(agent_memories_fts, rowid, search_text)
        VALUES ('delete', old.id, old.search_text);
        INSERT INTO agent_memories_fts(rowid, search_text)
        VALUES (new.id, new.search_text);
      END;
      INSERT INTO agent_memories_fts(agent_memories_fts) VALUES('rebuild');
    `);
  },
];

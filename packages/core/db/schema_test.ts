import { Database } from "bun:sqlite";
import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import { LumiscaDb } from "./mod.ts";
import {
  applyMigrations,
  MIGRATIONS,
  migrate,
  repairSchema,
  SCHEMA_VERSION,
} from "./schema.ts";

test("migrate brings an empty database to the newest user_version", () => {
  const db = LumiscaDb.openInMemory();
  try {
    const [current] = db.db
      .prepare("PRAGMA user_version")
      .all() as unknown as Array<{ user_version: number }>;
    assertEquals(current?.user_version, SCHEMA_VERSION);
  } finally {
    db.close();
  }
});

test("migrate creates the scripting tool call's store", () => {
  const db = LumiscaDb.openInMemory();
  try {
    const table = db.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'code_store'",
      )
      .get() as { name: string } | null;
    assertEquals(table?.name, "code_store");
  } finally {
    db.close();
  }
});

test("migrate adds the workspace and transcript indexes", () => {
  const db = LumiscaDb.openInMemory();
  try {
    const rows = db.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as unknown as Array<{ name: string }>;
    const names = rows.map((row) => row.name);
    // listByWorkspace filters on workspace_id on every session list.
    assertEquals(names.includes("idx_sessions_workspace"), true);
    assertEquals(names.includes("idx_messages_agent"), true);
    assertEquals(names.includes("idx_agents_main"), true);
  } finally {
    db.close();
  }
});

/** user_version one below the context-usage conversion (append-only list
 * position 7): replaying the migration over a database stamped there is
 * what an existing installation does on its first launch after the fix. */
const PRE_USAGE_FIX_VERSION = 7;

/** Store assistant rows with the given `usage` objects (the envelope the
 * message repo writes). The workspace, session and agent rows satisfy the
 * foreign keys. */
function insertAssistantRows(
  db: LumiscaDb,
  usages: Array<Record<string, number>>,
): void {
  db.db.exec(`
    INSERT INTO workspaces (id, name, created_at, chat) VALUES ('w', 'w', 0, 0);
    INSERT INTO sessions (id, workspace_id, name, model_provider, model_id, created_at, updated_at)
      VALUES ('s', 'w', 's', 'opencode-go', 'm', 0, 0);
    INSERT INTO agents (id, session_id, parent_id, kind, depth, created_at)
      VALUES ('a', 's', NULL, 'main', 0, 0);
  `);
  const stmt = db.db.prepare(
    "INSERT INTO messages (id, agent_id, role, content, timestamp) VALUES (?, 'a', 'assistant', ?, 0)",
  );
  usages.forEach((usage, index) => {
    stmt.run(
      `m${index}`,
      JSON.stringify({ v: 1, message: { role: "assistant", usage } }),
    );
  });
}

/** The `usage` objects as they are stored now, in insert order. */
function storedUsages(
  db: LumiscaDb,
): Array<Record<string, number> | undefined> {
  const rows = db.db
    .prepare("SELECT content FROM messages ORDER BY rowid")
    .all() as unknown as Array<{ content: string }>;
  return rows.map((row) => {
    const parsed = JSON.parse(row.content) as {
      message: { usage?: Record<string, number> };
    };
    return parsed.message.usage;
  });
}

test("migrate turns a double-counted prompt into its uncached part", () => {
  const db = LumiscaDb.openInMemory();
  try {
    insertAssistantRows(db, [
      // A row as the transport used to write it: `input` holds the whole
      // prompt (cached reads included) and `total` is prompt + completion.
      {
        input: 43591,
        output: 1202,
        cacheRead: 42496,
        cacheWrite: 0,
        total: 44793,
      },
      // Same convention without a cache: nothing to correct.
      { input: 7947, output: 149, cacheRead: 0, cacheWrite: 0, total: 8096 },
      // Cache writes (Anthropic-style providers) are cached prompt tokens too.
      {
        input: 10000,
        output: 100,
        cacheRead: 2000,
        cacheWrite: 3000,
        total: 10100,
      },
    ]);
    db.db.exec(`PRAGMA user_version = ${PRE_USAGE_FIX_VERSION}`);
    migrate(db.db);

    assertEquals(storedUsages(db), [
      {
        input: 1095,
        output: 1202,
        cacheRead: 42496,
        cacheWrite: 0,
        total: 44793,
      },
      { input: 7947, output: 149, cacheRead: 0, cacheWrite: 0, total: 8096 },
      {
        input: 5000,
        output: 100,
        cacheRead: 2000,
        cacheWrite: 3000,
        total: 10100,
      },
    ]);
  } finally {
    db.close();
  }
});

test("migrate leaves rows that already report an uncached prompt alone", () => {
  const db = LumiscaDb.openInMemory();
  try {
    insertAssistantRows(db, [
      // Correct row: `total` is prompt + completion (summing the split
      // parts), so `total` is not `input + output` anymore.
      {
        input: 1095,
        output: 1202,
        cacheRead: 42496,
        cacheWrite: 0,
        total: 44793,
      },
      // Row from the transport before the rewrite (its own field names).
      {
        input: 175,
        output: 2887,
        cacheRead: 84992,
        cacheWrite: 0,
        totalTokens: 88054,
      },
      // A failure placeholder: no tokens reported.
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ]);
    const before = storedUsages(db);
    db.db.exec(`PRAGMA user_version = ${PRE_USAGE_FIX_VERSION}`);
    migrate(db.db);

    assertEquals(storedUsages(db), before);
  } finally {
    db.close();
  }
});

test("a failing migration rolls back together with its stamp", () => {
  // A killed process between an ALTER and its stamp used to leave a column
  // without the version, and the retried migration then failed with
  // `duplicate column name` — the database could never be opened again.
  // Each step now runs in one transaction with its stamp.
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE workspaces (id TEXT PRIMARY KEY)");
    const version = () =>
      (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
    const columns = () =>
      (
        db
          .prepare("SELECT name FROM pragma_table_info('workspaces')")
          .all() as unknown as Array<{ name: string }>
      ).map((column) => column.name);

    let ran = 0;
    const migrations: Array<(db: Database) => void> = [
      (target) => {
        ran++;
        target.exec(
          "ALTER TABLE workspaces ADD COLUMN chat INTEGER NOT NULL DEFAULT 0",
        );
      },
      (target) => {
        ran++;
        // Fails: the column exists. The step must not leave a partial
        // schema behind with a stale version.
        target.exec(
          "ALTER TABLE workspaces ADD COLUMN chat INTEGER NOT NULL DEFAULT 0",
        );
      },
    ];
    let failure: unknown;
    try {
      applyMigrations(db, migrations);
    } catch (error) {
      failure = error;
    }
    assert(failure !== undefined, "the second migration must fail");
    assertEquals(ran, 2, "both migrations ran");
    // The first one committed (its column and stamp stand); the second
    // rolled back completely, so a retry can run it again.
    assertEquals(version(), 1);
    assertEquals(columns().filter((name) => name === "chat").length, 1);
  } finally {
    db.close();
  }
});

/** user_version one below the setup-turn migration (append-only list
 * position 18): a database from before conversations had a setup turn. Named
 * rather than "the last one", so appending a migration does not quietly
 * change what this test is about. */
const PRE_ONBOARDING_VERSION = 18;

test("migrate stamps existing agents as already set up", () => {
  const db = new Database(":memory:");
  try {
    // A database from before the setup turn: every row it holds belongs to
    // someone who has been talking to that agent, and none of them may be
    // greeted with "let's set me up" on the next open.
    applyMigrations(db, MIGRATIONS.slice(0, PRE_ONBOARDING_VERSION));
    db.exec(
      "INSERT INTO stella_agents (id, name, role, created_at, updated_at) " +
        "VALUES ('a1', 'Aide', 'r', 111, 222)",
    );
    applyMigrations(db, MIGRATIONS);
    const existing = db
      .prepare("SELECT onboarded_at FROM stella_agents WHERE id = 'a1'")
      .get() as { onboarded_at: number | null };
    assertEquals(existing.onboarded_at, 111);

    // A row made after the migration has not been set up: it is the only
    // kind that may start the turn.
    db.exec(
      "INSERT INTO stella_agents (id, name, role, created_at, updated_at) " +
        "VALUES ('a2', 'New', 'r', 333, 333)",
    );
    const fresh = db
      .prepare("SELECT onboarded_at FROM stella_agents WHERE id = 'a2'")
      .get() as { onboarded_at: number | null };
    assertEquals(fresh.onboarded_at, null);
  } finally {
    db.close();
  }
});

/** user_version one below the session-table rebuild (append-only list
 * position 19). */
const PRE_SESSION_REBUILD_VERSION = 19;

/** user_version one below the migration that moved messages onto their
 * session's main agent (append-only list position 22). */
const PRE_MAIN_AGENTS_VERSION = 22;

/** Insert a message row that satisfies the rebuild's references; the payload
 * is never read by it, but a real row is what must survive the table swap. */
function insertMessages(db: Database, sessionId: string, ids: string[]): void {
  const stmt = db.prepare(
    "INSERT INTO messages (id, session_id, role, content, timestamp) " +
      "VALUES (?, ?, 'user', ?, 1)",
  );
  for (const id of ids) {
    stmt.run(id, sessionId, `{"v":2,"message":{"role":"user","content":"hi"}}`);
  }
}

test("migrate rebuilds sessions: one column per fact, children kept", () => {
  const db = new Database(":memory:");
  try {
    applyMigrations(db, MIGRATIONS.slice(0, PRE_SESSION_REBUILD_VERSION));
    db.exec(`
      INSERT INTO workspaces (id, name, created_at, chat)
        VALUES ('w', 'W', 0, 0);
      INSERT INTO stella_agents (id, name, role, created_at, updated_at)
        VALUES ('a1', 'Aide', 'r', 0, 0);
      INSERT INTO sessions
        (id, workspace_id, name, model_provider, model_id, created_at,
         updated_at, stella, agent_id)
        VALUES
          ('plain',  'w', 'Build failed',     'faux', 'm', 0, 0, 0, NULL),
          ('conv',   'w', 'Aide',             'faux', 'm', 0, 0, 1, 'a1'),
          ('legacy', 'w', 'Old conversation', 'faux', 'm', 0, 0, 1, NULL),
          ('ghost',  'w', '',                 'faux', 'm', 0, 0, 1, 'gone');
    `);
    for (const id of ["plain", "conv", "legacy", "ghost"]) {
      insertMessages(db, id, [`m-${id}-1`, `m-${id}-2`]);
    }
    db.exec(`
      INSERT INTO request_shapes
        (session_id, created_at, change, head_hash, messages_hash, message_count)
        VALUES ('conv', 0, 'first', 'h', 'm', 0), ('legacy', 0, 'first', 'h', 'm', 0);
    `);

    applyMigrations(db, MIGRATIONS);

    // The derived column and the dead feature's columns are gone.
    const columns = (
      db
        .prepare("SELECT name FROM pragma_table_info('sessions')")
        .all() as Array<{ name: string }>
    ).map((column) => column.name);
    assertEquals(columns.includes("stella"), false);
    assertEquals(columns.includes("goal_text"), false);
    assertEquals(columns.includes("goal_status"), false);

    // A conversation that belongs to an agent has no name of its own.
    const names = db
      .prepare("SELECT id, name, persona_id FROM sessions ORDER BY id")
      .all() as Array<{ id: string; name: string; persona_id: string | null }>;
    assertEquals(names.find((row) => row.id === "conv")?.name, "");
    assertEquals(names.find((row) => row.id === "plain")?.name, "Build failed");

    // The two conversations with no agent to own them were adopted instead
    // of being left unreachable, and the agent is named after each.
    const adopted = db
      .prepare("SELECT id, name FROM stella_agents ORDER BY created_at, rowid")
      .all() as Array<{ id: string; name: string }>;
    assertEquals(adopted.length, 3);
    assertEquals(
      adopted.some((agent) => agent.name === "Old conversation"),
      true,
    );
    // A row pointing at an agent that is not there was given one too.
    assertEquals(
      adopted.some((agent) => agent.name === "Stella"),
      true,
    );
    for (const row of names) {
      assertEquals(row.persona_id === null, row.id === "plain");
    }

    // The rebuild drops the old table; every child row is still there.
    const messages = db.prepare("SELECT COUNT(*) AS n FROM messages").get() as {
      n: number;
    };
    assertEquals(Number(messages.n), 8);
    // The debug table references sessions too, and keeps its rows.
    const shapes = db
      .prepare("SELECT COUNT(*) AS n FROM request_shapes")
      .get() as { n: number };
    assertEquals(Number(shapes.n), 2);

    // The reference is now the database's business: a row cannot name an
    // agent that does not exist.
    db.exec("PRAGMA foreign_keys = ON");
    let refused = false;
    try {
      db.exec(
        "INSERT INTO sessions (id, workspace_id, name, model_provider, " +
          "model_id, created_at, updated_at, persona_id) " +
          "VALUES ('bad', 'w', '', 'faux', 'm', 0, 0, 'gone')",
      );
    } catch {
      refused = true;
    }
    assertEquals(refused, true);
  } finally {
    db.close();
  }
});

test("migrate moves every message to its session's main agent", () => {
  const db = new Database(":memory:");
  try {
    // A database one migration short of this one: messages still belong to
    // the session, as the build before this change wrote them.
    applyMigrations(db, MIGRATIONS.slice(0, PRE_MAIN_AGENTS_VERSION));
    db.exec(`
      INSERT INTO workspaces (id, name, created_at, chat)
        VALUES ('w', 'W', 0, 0);
      INSERT INTO sessions
        (id, workspace_id, name, model_provider, model_id, created_at,
         updated_at, agent_id)
        VALUES
          ('s1', 'w', 'one', 'faux', 'm', 0, 0, NULL),
          ('s2', 'w', 'two', 'faux', 'm', 0, 0, NULL);
    `);
    insertMessages(db, "s1", ["a1", "a2"]);
    insertMessages(db, "s2", ["b1"]);

    applyMigrations(db, MIGRATIONS);

    // Every row names a main agent of its own session, and nothing was lost.
    const rows = db
      .prepare(
        "SELECT m.id AS id, a.session_id AS session_id, a.kind AS kind " +
          "FROM messages m JOIN agents a ON a.id = m.agent_id ORDER BY m.rowid",
      )
      .all() as Array<{ id: string; session_id: string; kind: string }>;
    assertEquals(rows, [
      { id: "a1", session_id: "s1", kind: "main" },
      { id: "a2", session_id: "s1", kind: "main" },
      { id: "b1", session_id: "s2", kind: "main" },
    ]);
    // One main agent per session, and no more.
    const agents = db
      .prepare("SELECT COUNT(*) AS n FROM agents WHERE kind = 'main'")
      .get() as { n: number };
    assertEquals(Number(agents.n), 2);
  } finally {
    db.close();
  }
});

test("a migration that would commit a dangling reference is refused", () => {
  // Migrations run with foreign keys off (a table rebuild needs that), so
  // the check before the commit is what keeps "a migration cannot land a
  // broken reference" true.
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE parent (id TEXT PRIMARY KEY);
      CREATE TABLE child (
        id TEXT PRIMARY KEY,
        parent_id TEXT REFERENCES parent(id)
      );
      INSERT INTO parent (id) VALUES ('p');
      INSERT INTO child (id, parent_id) VALUES ('c', 'p');
    `);
    const version = () =>
      (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
    const rows = () =>
      Number(
        (
          db.prepare("SELECT COUNT(*) AS n FROM child").get() as {
            n: number;
          }
        ).n,
      );

    let failure: unknown;
    try {
      applyMigrations(db, [
        (target) =>
          target.exec("INSERT INTO child (id, parent_id) VALUES ('d', 'gone')"),
      ]);
    } catch (error) {
      failure = error;
    }
    assert(failure !== undefined, "the migration must be refused");
    assert(
      String(failure).includes("dangling"),
      `unexpected error: ${String(failure)}`,
    );
    // Rolled back with its stamp: nothing landed, so a fixed retry can run.
    assertEquals(version(), 0);
    assertEquals(rows(), 1);
  } finally {
    db.close();
  }
});

test("repairSchema adds the identity timestamp to a database stamped past it", () => {
  // A database written by a build from another branch can carry a
  // user_version ahead of this build's migration list; migrate() then has
  // nothing to run, and a column this build reads would stay missing. The
  // repair is idempotent and dates every existing identity once.
  const db = new Database(":memory:");
  try {
    applyMigrations(db, MIGRATIONS.slice(0, PRE_IDENTITY_TIMESTAMP_VERSION));
    db.exec(
      "INSERT INTO stella_agents " +
        "(id, name, role, identity, created_at, updated_at) VALUES " +
        "('written', 'Aide', 'r', 'I keep notes.', 333, 999)",
    );
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    migrate(db);
    repairSchema(db);
    const rows = db
      .prepare("SELECT id, identity_updated_at FROM stella_agents")
      .all() as Array<{ id: string; identity_updated_at: number | null }>;
    assertEquals(rows[0]?.identity_updated_at, 333);
    // A second pass must not move the date.
    db.exec("UPDATE stella_agents SET identity_updated_at = 444");
    repairSchema(db);
    const again = db
      .prepare("SELECT identity_updated_at FROM stella_agents")
      .get() as { identity_updated_at: number };
    assertEquals(again.identity_updated_at, 444);
  } finally {
    db.close();
  }
});

/** user_version one below the identity-timestamp migration (append-only
 * list position 23). */
const PRE_IDENTITY_TIMESTAMP_VERSION = 23;

test("migrate dates every existing identity from its creation", () => {
  const db = new Database(":memory:");
  try {
    applyMigrations(db, MIGRATIONS.slice(0, PRE_IDENTITY_TIMESTAMP_VERSION));
    db.exec(
      "INSERT INTO stella_agents " +
        "(id, name, role, identity, created_at, updated_at) VALUES " +
        "('written', 'Aide', 'r', 'I keep notes.', 111, 999), " +
        "('empty', 'Blank', 'r', '', 222, 999)",
    );
    applyMigrations(db, MIGRATIONS);
    const rows = db
      .prepare("SELECT id, identity_updated_at FROM stella_agents ORDER BY id")
      .all() as Array<{ id: string; identity_updated_at: number | null }>;
    // The earliest the text can have been written, not updated_at: that
    // column moves every time the agent is spoken to, and an old identity
    // would look fresh on the first review. The migration uses this date
    // once; writes keep it exact from then on.
    assertEquals(
      rows.find((row) => row.id === "written")?.identity_updated_at,
      111,
    );
    // No text, no date: the review has nothing to date.
    assertEquals(
      rows.find((row) => row.id === "empty")?.identity_updated_at,
      null,
    );
  } finally {
    db.close();
  }
});

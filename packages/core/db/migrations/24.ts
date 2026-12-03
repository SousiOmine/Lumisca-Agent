import type { Database } from "bun:sqlite";
import { addColumnIfMissing } from "./helpers.ts";

/** Migrations 24 on, in schema order. */
export const migrations24: ReadonlyArray<(db: Database) => void> = [
  // The ACP session ids of a session that runs on an external harness
  // (see acp/): JSON `{"acp:<harnessId>": "<acpSessionId>"}`. A map rather
  // than one column because a session's model can be switched between
  // harnesses: each keeps its own remote conversation, so switching back
  // can `session/load` the one it had. NULL/empty = never ran on a
  // harness, or its remote conversation is gone — either way the next
  // run starts a new one.
  (db) => addColumnIfMissing(db, "sessions", "acp_sessions", "TEXT"),
];

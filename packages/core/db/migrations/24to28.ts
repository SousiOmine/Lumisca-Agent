import type { Database } from "bun:sqlite";
import { addColumnIfMissing } from "./helpers.ts";

/** Migrations 24 through 28 in schema order. */
export const migrations24to28: ReadonlyArray<(db: Database) => void> = [
  // When the agent last wrote its identity (see stella/agents.ts). NULL
  // means it never wrote one; a row with text always carries a time.
  //
  // Backfilled with created_at rather than updated_at: updated_at moves on
  // every conversation (see StellaAgentRepo.touch), so an identity written
  // months ago would look fresh the first time the agent is spoken to. That
  // is exactly the case an identity review exists to catch. created_at is
  // the earliest the text can have been written, so every existing identity
  // is reviewed once on its next conversation, and the column is exact from
  // then on.
  (db) => {
    addColumnIfMissing(db, "stella_agents", "identity_updated_at", "INTEGER");
    db.exec(
      "UPDATE stella_agents SET identity_updated_at = created_at " +
        "WHERE identity_updated_at IS NULL AND identity <> ''",
    );
  },
];

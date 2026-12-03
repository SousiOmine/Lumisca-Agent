import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { LumiscaDb } from "../db/mod.ts";
import { createStellaAgentRepo } from "../stella/agents.ts";
import { createWorkspaceRepo } from "../workspace/repo.ts";
import { createSessionRepo } from "./repo.ts";

/** A stella conversation has no name of its own.
 *
 * The row's `name` column is empty and every read joins the agent's name, so
 * a rename needs no write to the conversation and no read can answer with the
 * old name. Before this, the row kept a copy that was rewritten on the next
 * open — a stale window the notifications and the header could fall into.
 */
test("session repo: a stella conversation is named by its agent", () => {
  const db = LumiscaDb.openInMemory();
  try {
    const workspace = createWorkspaceRepo(db).create("W", []);
    const agents = createStellaAgentRepo(db);
    const agent = agents.create({ name: "Aide", role: "" });
    const sessions = createSessionRepo(db);
    const session = sessions.create({
      workspaceId: workspace.id,
      name: "",
      modelProvider: "faux",
      modelId: "faux",
      stella: true,
      personaId: agent.id,
    });

    // `create` answers with a read, so what a caller gets back is what every
    // other read would give.
    assertEquals(session.name, "Aide");

    agents.update(agent.id, { name: "Aide 2" });
    assertEquals(sessions.get(session.id)?.name, "Aide 2");
    assertEquals(sessions.getByPersona(agent.id)?.name, "Aide 2");

    // The row keeps no copy that could disagree with the agent.
    const row = db.db
      .prepare("SELECT name FROM sessions WHERE id = ?")
      .get(session.id) as { name: string };
    assertEquals(row.name, "");
  } finally {
    db.close();
  }
});

/** A stella conversation is still a session row: the lists exclude it, but a
 * read by id finds it, and a session with no agent keeps its own name. */
test("session repo: only an agent's conversation borrows its name", () => {
  const db = LumiscaDb.openInMemory();
  try {
    const workspace = createWorkspaceRepo(db).create("W", []);
    const agents = createStellaAgentRepo(db);
    const agent = agents.create({ name: "Aide", role: "" });
    const sessions = createSessionRepo(db);
    const conversation = sessions.create({
      workspaceId: workspace.id,
      name: "",
      modelProvider: "faux",
      modelId: "faux",
      stella: true,
      personaId: agent.id,
    });
    const ordinary = sessions.create({
      workspaceId: workspace.id,
      name: "Build failed",
      modelProvider: "faux",
      modelId: "faux",
    });

    assertEquals(ordinary.name, "Build failed");
    assertEquals(
      sessions.list().map((session) => session.id),
      [ordinary.id],
    );
    assertEquals(sessions.get(conversation.id)?.stella, true);
    assertEquals(sessions.get(conversation.id)?.personaId, agent.id);
    assertEquals(sessions.get(ordinary.id)?.stella, undefined);
  } finally {
    db.close();
  }
});

/** The remote ACP session ids a session is bound to persist per provider:
 * set, update and removal all round-trip through the row. */
test("session repo: updateAcpSession keeps a per-provider remote id map", () => {
  const db = LumiscaDb.openInMemory();
  try {
    const workspace = createWorkspaceRepo(db).create("W", []);
    const sessions = createSessionRepo(db);
    const session = sessions.create({
      workspaceId: workspace.id,
      name: "S",
      modelProvider: "acp:one",
      modelId: "m",
    });
    assertEquals(session.acpSessions, undefined);

    sessions.updateAcpSession(session.id, "acp:one", "remote-1");
    sessions.updateAcpSession(session.id, "acp:two", "remote-2");
    assertEquals(sessions.get(session.id)?.acpSessions, {
      "acp:one": "remote-1",
      "acp:two": "remote-2",
    });

    // Rebinding overwrites; undefined removes; the last removal drops the
    // column back to NULL.
    sessions.updateAcpSession(session.id, "acp:one", "remote-3");
    sessions.updateAcpSession(session.id, "acp:two", undefined);
    assertEquals(sessions.get(session.id)?.acpSessions, {
      "acp:one": "remote-3",
    });
    sessions.updateAcpSession(session.id, "acp:one", undefined);
    assertEquals(sessions.get(session.id)?.acpSessions, undefined);
    const row = db.db
      .prepare("SELECT acp_sessions FROM sessions WHERE id = ?")
      .get(session.id) as { acp_sessions: string | null };
    assertEquals(row.acp_sessions, null);
  } finally {
    db.close();
  }
});

import type { ThinkingLevel } from "../shared/mod.ts";
import type { ModelInfo } from "../shared/providers.ts";

export interface SessionInfo {
  id: string;
  /** The session's main agent: the row its transcript belongs to (see
   * session/agents.ts). Read from the agent rows, never stored on the
   * session — a second column could disagree with the row it names. */
  mainAgentId: string;
  workspaceId: string;
  name: string;
  modelProvider: string;
  modelId: string;
  /** The session's system prompt, as last generated (see
   * agent/session-prompt.ts's ensureSystemPrompt). It is a stored derivation of the
   * mode, the workspace folders and a stella agent's role and identity, not
   * a frozen snapshot: it is re-derived on every open and replaced when the
   * result differs, so a folder edit or a changed prompt in a new release
   * reaches a session that already exists. */
  systemPrompt?: string;
  createdAt: number;
  updatedAt: number;
  /** Thinking level of the session's model (set via the model picker).
   * Attached by the core when sessions are returned; absent on raw rows. */
  thinkingLevel?: ThinkingLevel;
  /** The thinking levels the session's model supports. */
  thinkingLevels?: ThinkingLevel[];
  /** The session's model with its catalog metadata (context window,
   * reasoning flag, modalities). Attached by the core when sessions are
   * returned so clients render model-specific UI (e.g. the context meter)
   * without fetching the model list; absent on raw rows. */
  model?: ModelInfo;
  /** True for sessions of the folder-less chat workspace ("simple chat"
   * without a workspace). Attached by the core when sessions are returned;
   * absent on raw rows. */
  chat?: boolean;
  /** True for a stella agent's conversation. It is not a session the user
   * opened — stella has no session concept — so it never appears in a
   * session list; it exists so one ongoing conversation per agent can reuse
   * the message store, compaction and rewind.
   *
   * Derived from `personaId` when a row is read: belonging to a persona IS
   * being a stella conversation, so there is no stored flag that could
   * disagree with the link. */
  stella?: boolean;
  /** The stella persona whose conversation this is (absent for every other
   * session). */
  personaId?: string;
  /** The ACP conversation ids this session's runs opened on external
   * harnesses, keyed by provider id (`acp:<harnessId>` → the harness's own
   * session id). Absent on a session that never ran on a harness; a stale
   * id is harmless — reopening it falls back to a fresh remote session. */
  acpSessions?: Record<string, string>;
}

/**
 * The per-session map of ACP conversations.
 *
 * `acp_task` hands the caller a conversation (its "session id" in the
 * tool's terms); `acp_send`/`acp_status`/`acp_cancel` address it. Each
 * record binds one Lumisca-side conversation id to the external session
 * id the agent process issued (`session/new`), so a follow-up can re-attach
 * after the process was respawned — or after this Lumisca session ended
 * and was rebuilt — without losing the remote conversation.
 *
 * Stored under `acp_conversations:<sessionId>` as a JSON array, capped at
 * {@link ACP_CONVERSATIONS_MAX} entries (oldest `lastUsedAt` goes first),
 * and read tolerantly: malformed entries drop out rather than failing.
 */

import { randomUUID } from "node:crypto";
import { isRecord } from "../fs.ts";
import type { SettingsRepo } from "../settings/repo.ts";
import { ACP_CONVERSATIONS_PREFIX } from "../shared/settings-keys.ts";

/** At 50 mapped conversations the oldest idle one is dropped: the cap
 * keeps a session that accumulates one-off delegations from growing the
 * settings file without bound. */
export const ACP_CONVERSATIONS_MAX = 50;

export interface AcpConversationRecord {
  id: string;
  agentId: string;
  /** The session id the agent process issued; absent until the first
   * bind completes. */
  externalId?: string;
  cwd: string;
  mode?: string;
  createdAt: number;
  lastUsedAt: number;
}

function recordOf(raw: unknown): AcpConversationRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.id !== "string" ||
    typeof raw.agentId !== "string" ||
    typeof raw.cwd !== "string"
  ) {
    return undefined;
  }
  return {
    id: raw.id,
    agentId: raw.agentId,
    ...(typeof raw.externalId === "string"
      ? { externalId: raw.externalId }
      : {}),
    cwd: raw.cwd,
    ...(typeof raw.mode === "string" ? { mode: raw.mode } : {}),
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
    lastUsedAt: typeof raw.lastUsedAt === "number" ? raw.lastUsedAt : 0,
  };
}

export class AcpConversationStore {
  constructor(
    private readonly settings: SettingsRepo,
    private readonly sessionId: string,
  ) {}

  private get key(): string {
    return ACP_CONVERSATIONS_PREFIX + this.sessionId;
  }

  private read(): AcpConversationRecord[] {
    const raw = this.settings.getJson<unknown>(this.key);
    if (!Array.isArray(raw)) return [];
    return raw
      .map(recordOf)
      .filter(
        (record): record is AcpConversationRecord => record !== undefined,
      );
  }

  private write(records: AcpConversationRecord[]): void {
    // Over the cap the least recently used conversations are dropped.
    // Equal timestamps — common when several records land inside one
    // millisecond — fall back to createdAt and then insertion order so the
    // record just appended never loses the tie.
    const trimmed =
      records.length <= ACP_CONVERSATIONS_MAX
        ? records
        : records
            .map((record, index) => ({ record, index }))
            .sort(
              (a, b) =>
                b.record.lastUsedAt - a.record.lastUsedAt ||
                b.record.createdAt - a.record.createdAt ||
                b.index - a.index,
            )
            .slice(0, ACP_CONVERSATIONS_MAX)
            .map((entry) => entry.record);
    this.settings.setJson(this.key, trimmed);
  }

  list(): AcpConversationRecord[] {
    try {
      return this.read();
    } catch {
      return [];
    }
  }

  get(id: string): AcpConversationRecord | undefined {
    return this.list().find((record) => record.id === id);
  }

  /** The most recently used conversation of one agent, if any. Equal
   * timestamps resolve to the later record (the newer one — timestamps
   * regularly tie inside one millisecond). */
  latest(agentId: string): AcpConversationRecord | undefined {
    let latest: AcpConversationRecord | undefined;
    for (const record of this.list()) {
      if (record.agentId !== agentId) continue;
      if (latest === undefined || record.lastUsedAt >= latest.lastUsedAt) {
        latest = record;
      }
    }
    return latest;
  }

  create(agentId: string, cwd: string): AcpConversationRecord {
    const records = this.read();
    const taken = new Set(records.map((record) => record.id));
    let id = `conv-${randomUUID().slice(0, 8)}`;
    while (taken.has(id)) id = `conv-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const record: AcpConversationRecord = {
      id,
      agentId,
      cwd,
      createdAt: now,
      lastUsedAt: now,
    };
    this.write([...records, record]);
    return record;
  }

  saveExternalId(id: string, externalId: string): void {
    this.patch(id, (record) => ({ ...record, externalId }));
  }

  saveMode(id: string, mode: string): void {
    this.patch(id, (record) => ({ ...record, mode }));
  }

  touch(id: string): void {
    this.patch(id, (record) => ({ ...record, lastUsedAt: Date.now() }));
  }

  /** Drop every conversation of one agent (its registration was removed). */
  removeForAgent(agentId: string): void {
    this.write(this.read().filter((record) => record.agentId !== agentId));
  }

  private patch(
    id: string,
    change: (record: AcpConversationRecord) => AcpConversationRecord,
  ): void {
    const records = this.read();
    const index = records.findIndex((record) => record.id === id);
    const record = index < 0 ? undefined : records[index];
    if (record === undefined) return;
    records[index] = change(record);
    this.write(records);
  }
}

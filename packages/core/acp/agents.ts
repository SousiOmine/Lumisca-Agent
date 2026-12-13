/**
 * The per-agent registry of ACP (Agent Client Protocol) workers.
 *
 * One stella agent's registrations live in a single settings key
 * (`acp_agents:agent:<agentId>`) as a JSON array of records. The key is
 * encrypted at rest (settings/secrets.ts treats the prefix as secret)
 * because `env` can carry API keys; the read side therefore never gives
 * env values back — {@link acpAgentView} exposes only their names.
 *
 * Every read tolerates a malformed store: a hand-edited or corrupted
 * value parses to whatever entries still look like records, and
 * {@link AcpAgentStore.list} never throws.
 */

import { CoreError } from "../errors.ts";
import { isRecord } from "../fs.ts";
import type { SettingsRepo } from "../settings/repo.ts";
import { ACP_AGENTS_PREFIX } from "../shared/settings-keys.ts";

/** How the hub answers an agent's permission prompt (see manager.ts). */
export type AcpPermissionPolicy = "ask" | "allow" | "deny";

export const ACP_PERMISSION_POLICIES: readonly AcpPermissionPolicy[] = [
  "allow",
  "ask",
  "deny",
];

/** The bounds one turn may run for: a minute at the low end covers the
 * shortest meaningful delegation, four hours at the top keeps a forgotten
 * task from running forever. */
export const ACP_TIMEOUT_MIN_SEC = 60;
export const ACP_TIMEOUT_MAX_SEC = 14_400;
export const ACP_TIMEOUT_DEFAULT_SEC = 3_600;

/** What the last initialize/session handshake told us about the agent,
 * stored so acp_list can report capabilities without respawning it. */
export interface AcpAgentCapabilities {
  loadSession: boolean;
  resume: boolean;
  modes?: unknown;
  configOptions?: unknown;
  authMethods?: Array<{ id: string; name: string; description?: string }>;
  agentInfo?: { name?: string; title?: string; version?: string };
}

export type AcpAgentAuth = "unknown" | "required" | "ok";

/** One registered agent, as stored. */
export interface AcpAgentRecord {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  mode?: string;
  permission: AcpPermissionPolicy;
  timeoutSec: number;
  registeredAt: number;
  lastUsedAt?: number;
  auth: AcpAgentAuth;
  lastError?: string;
  capabilities?: AcpAgentCapabilities;
}

/** What acp_register/acp_update supply; absent fields fall back to the
 * existing record's value (update) or the defaults (create). */
export interface AcpAgentInput {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  mode?: string;
  permission?: AcpPermissionPolicy;
  timeoutSec?: number;
}

/** A record as callers may see it: `env` is reduced to its key names —
 * the values are secrets and never leave the store. */
export type AcpAgentView = Omit<AcpAgentRecord, "env"> & {
  envKeys: string[];
};

export function acpAgentView(record: AcpAgentRecord): AcpAgentView {
  const { env, ...rest } = record;
  return { ...rest, envKeys: Object.keys(env).sort() };
}

/** Turn a name into a stable, filesystem-and-key-safe id. */
function slugOf(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "agent" : slug;
}

/** The input checks shared by acp_register (before it probes) and upsert
 * (before it writes). */
function validateAcpInput(input: AcpAgentInput): void {
  if (typeof input.name !== "string" || input.name.trim() === "") {
    throw new CoreError(
      "acp_register: name must be a non-empty string",
      "invalid",
    );
  }
  if (typeof input.command !== "string" || input.command.trim() === "") {
    throw new CoreError(
      `acp_register: command must be a non-empty string (agent "${input.name}")`,
      "invalid",
    );
  }
  if (
    input.args !== undefined &&
    (!Array.isArray(input.args) ||
      input.args.some((arg) => typeof arg !== "string"))
  ) {
    throw new CoreError(
      "acp_register: args must be an array of strings",
      "invalid",
    );
  }
  if (
    input.env !== undefined &&
    (!isRecord(input.env) ||
      Object.values(input.env).some((value) => typeof value !== "string"))
  ) {
    throw new CoreError(
      "acp_register: env must be an object of string values",
      "invalid",
    );
  }
  for (const key of Object.keys(input.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new CoreError(
        `acp_register: env key "${key}" is not a valid environment variable name`,
        "invalid",
      );
    }
  }
  if (input.timeoutSec !== undefined) {
    if (
      typeof input.timeoutSec !== "number" ||
      !Number.isInteger(input.timeoutSec) ||
      input.timeoutSec < ACP_TIMEOUT_MIN_SEC ||
      input.timeoutSec > ACP_TIMEOUT_MAX_SEC
    ) {
      throw new CoreError(
        `acp_register: timeout_sec must be an integer between ${ACP_TIMEOUT_MIN_SEC} and ${ACP_TIMEOUT_MAX_SEC}`,
        "invalid",
      );
    }
  }
  if (
    input.permission !== undefined &&
    !ACP_PERMISSION_POLICIES.includes(input.permission)
  ) {
    throw new CoreError(
      `acp_register: permission must be one of ${ACP_PERMISSION_POLICIES.join(", ")}`,
      "invalid",
    );
  }
}

/** Read one stored entry; non-record entries and records missing the
 * fields the rest of the code relies on are dropped, everything else is
 * coerced field by field. */
function recordOf(raw: unknown): AcpAgentRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.id !== "string" ||
    typeof raw.name !== "string" ||
    typeof raw.command !== "string"
  ) {
    return undefined;
  }
  const args = Array.isArray(raw.args)
    ? raw.args.filter((arg): arg is string => typeof arg === "string")
    : [];
  const env: Record<string, string> = {};
  if (isRecord(raw.env)) {
    for (const [key, value] of Object.entries(raw.env)) {
      if (typeof value === "string") env[key] = value;
    }
  }
  const permission = ACP_PERMISSION_POLICIES.includes(
    raw.permission as AcpPermissionPolicy,
  )
    ? (raw.permission as AcpPermissionPolicy)
    : "allow";
  const auth: AcpAgentAuth =
    raw.auth === "required" || raw.auth === "ok" ? raw.auth : "unknown";
  return {
    id: raw.id,
    name: raw.name,
    command: raw.command,
    args,
    env,
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    ...(typeof raw.mode === "string" ? { mode: raw.mode } : {}),
    permission,
    timeoutSec:
      typeof raw.timeoutSec === "number" &&
      raw.timeoutSec >= ACP_TIMEOUT_MIN_SEC &&
      raw.timeoutSec <= ACP_TIMEOUT_MAX_SEC
        ? raw.timeoutSec
        : ACP_TIMEOUT_DEFAULT_SEC,
    registeredAt: typeof raw.registeredAt === "number" ? raw.registeredAt : 0,
    ...(typeof raw.lastUsedAt === "number"
      ? { lastUsedAt: raw.lastUsedAt }
      : {}),
    auth,
    ...(typeof raw.lastError === "string" ? { lastError: raw.lastError } : {}),
    ...(isRecord(raw.capabilities)
      ? {
          capabilities: raw.capabilities as unknown as AcpAgentCapabilities,
        }
      : {}),
  };
}

export class AcpAgentStore {
  /** Validate registration input (name/command/args/env/timeout/policy);
   * throws CoreError "invalid". */
  static validate(input: AcpAgentInput): void {
    validateAcpInput(input);
  }

  constructor(
    readonly settings: SettingsRepo,
    private readonly agentId: string,
  ) {}

  private get key(): string {
    return ACP_AGENTS_PREFIX + this.agentId;
  }

  private read(): AcpAgentRecord[] {
    const raw = this.settings.getJson<unknown>(this.key);
    if (!Array.isArray(raw)) return [];
    return raw
      .map(recordOf)
      .filter((record): record is AcpAgentRecord => record !== undefined);
  }

  private write(records: AcpAgentRecord[]): void {
    this.settings.setJson(this.key, records);
  }

  /** Every registered record. Never throws: a malformed store reads as
   * whatever entries still parse. */
  list(): AcpAgentRecord[] {
    try {
      return this.read();
    } catch {
      return [];
    }
  }

  get(id: string): AcpAgentRecord | undefined {
    return this.list().find((record) => record.id === id);
  }

  /** Resolve a name or id; an exact id wins, then an exact name, then a
   * case-folded name. */
  find(nameOrId: string): AcpAgentRecord | undefined {
    const records = this.list();
    return (
      records.find((record) => record.id === nameOrId) ??
      records.find((record) => record.name === nameOrId) ??
      records.find(
        (record) => record.name.toLowerCase() === nameOrId.toLowerCase(),
      )
    );
  }

  /** Add a registration or replace the one with the same name. Updating
   * keeps the record's id and its runtime state (auth, capabilities,
   * lastUsedAt); creating assigns a slug unique among the other names. */
  upsert(input: AcpAgentInput): AcpAgentRecord {
    validateAcpInput(input);
    const records = this.read();
    const existing = records.find(
      (record) => record.name.toLowerCase() === input.name.toLowerCase(),
    );
    const id =
      existing?.id ?? this.uniqueId(slugOf(input.name.trim()), records);
    const record: AcpAgentRecord = {
      id,
      name: input.name.trim(),
      command: input.command.trim(),
      args: input.args ?? existing?.args ?? [],
      env: input.env ?? existing?.env ?? {},
      ...(input.cwd !== undefined || existing?.cwd !== undefined
        ? { cwd: input.cwd ?? existing?.cwd }
        : {}),
      ...(input.mode !== undefined || existing?.mode !== undefined
        ? { mode: input.mode ?? existing?.mode }
        : {}),
      permission: input.permission ?? existing?.permission ?? "allow",
      timeoutSec:
        input.timeoutSec ?? existing?.timeoutSec ?? ACP_TIMEOUT_DEFAULT_SEC,
      registeredAt: existing?.registeredAt ?? Date.now(),
      ...(existing?.lastUsedAt !== undefined
        ? { lastUsedAt: existing.lastUsedAt }
        : {}),
      auth: existing?.auth ?? "unknown",
      ...(existing?.lastError !== undefined
        ? { lastError: existing.lastError }
        : {}),
      ...(existing?.capabilities !== undefined
        ? { capabilities: existing.capabilities }
        : {}),
    };
    this.write([...records.filter((entry) => entry.id !== id), record]);
    return record;
  }

  /** A slug other records do not use yet: suffix -2, -3, ... on collision
   * (two different names can slug to the same id). */
  private uniqueId(slug: string, records: AcpAgentRecord[]): string {
    const taken = new Set(records.map((record) => record.id));
    if (!taken.has(slug)) return slug;
    for (let n = 2; ; n++) {
      const candidate = `${slug}-${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  remove(id: string): boolean {
    const records = this.read();
    const next = records.filter((record) => record.id !== id);
    if (next.length === records.length) return false;
    this.write(next);
    return true;
  }

  touch(id: string): void {
    this.patch(id, (record) => ({ ...record, lastUsedAt: Date.now() }));
  }

  saveCapabilities(
    id: string,
    capabilities: AcpAgentCapabilities,
    auth: AcpAgentAuth,
  ): void {
    this.patch(id, (record) => ({ ...record, capabilities, auth }));
  }

  saveAuth(id: string, auth: AcpAgentAuth): void {
    this.patch(id, (record) => ({ ...record, auth }));
  }

  saveError(id: string, error: string): void {
    this.patch(id, (record) => ({
      ...record,
      lastError: error.slice(0, 2000),
    }));
  }

  private patch(
    id: string,
    change: (record: AcpAgentRecord) => AcpAgentRecord,
  ): void {
    const records = this.read();
    const index = records.findIndex((record) => record.id === id);
    const record = index < 0 ? undefined : records[index];
    if (record === undefined) return;
    records[index] = change(record);
    this.write(records);
  }
}

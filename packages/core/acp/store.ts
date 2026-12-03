/**
 * The settings-backed collection of ACP harnesses.
 *
 * One record holds everything the settings UI edits (name, command, args,
 * env, placement), the defaults the user picked for the agent's session
 * config options, and the catalog the last successful probe cached. The
 * whole array is stored as JSON under `acp_harnesses` — a key the
 * secrets layer encrypts (env var values are secrets) and the settings
 * guard hides, so this store is the only reader and writer.
 *
 * Ids are slugs derived from the harness name, unique inside the store:
 * they appear in provider ids (`acp:<id>`), which sessions persist, so an
 * id never changes once it is issued.
 */

import { CoreError } from "../errors.ts";
import { isRecord } from "../fs.ts";
import type { SettingsRepo } from "../settings/repo.ts";
import type {
  AcpAuthCheck,
  AcpAuthMethodSummary,
  AcpConfigOptionSummary,
  AcpHarnessInput,
  AcpHarnessPatch,
  AcpHarnessView,
  AcpModelSummary,
  AcpModesSummary,
  AcpPlacement,
} from "../shared/acp.ts";
import { ACP_HARNESSES_KEY } from "../shared/settings-keys.ts";

/** The catalog a probe captured from the handshake, cached on the record so
 * the model picker never has to spawn the agent. */
export interface AcpCatalogRecord {
  models: AcpModelSummary[];
  /** Non-model session config options (mode, thought_level, …). */
  configOptions: AcpConfigOptionSummary[];
  authMethods: AcpAuthMethodSummary[];
  modes?: AcpModesSummary;
  /** The configOption id whose values are the model list — needed by
   * `session/set_config_option` at run time ("model" by convention, but an
   * agent may name it differently). Absent on catalogs captured before
   * this field existed; the runner falls back to "model". */
  modelOptionId?: string;
}

/** One harness as persisted. `catalog` is absent until a probe succeeds;
 * `probeError` is the last failure the probe left, cleared on success. */
export interface AcpHarnessRecord {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  placement: AcpPlacement;
  configDefaults: Record<string, string>;
  /** Command line that reports the sign-in state; empty means the
   * default (`<command> auth status` for a devin binary). */
  authStatus?: string[];
  /** The last sign-in status check; absent until one ran. */
  auth?: AcpAuthCheck;
  catalog?: AcpCatalogRecord;
  probedAt?: number;
  probeError?: string;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** The slug a name suggests for a new harness id; "" when the name has no
 * usable character at all (the store falls back to a fixed base). */
export function acpSlugOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function isPlacement(value: unknown): value is AcpPlacement {
  return value === "agent" || value === "server";
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

function isOptionValues(
  value: unknown,
): value is AcpConfigOptionSummary["values"] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.value === "string" &&
        typeof entry.name === "string",
    )
  );
}

function isConfigOptionSummary(
  value: unknown,
): value is AcpConfigOptionSummary {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    isOptionValues(value.values)
  );
}

function isModelSummary(value: unknown): value is AcpModelSummary {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string"
  );
}

function isAuthMethodSummary(value: unknown): value is AcpAuthMethodSummary {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string"
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry !== "")
  );
}

function isAuthCheck(value: unknown): value is AcpAuthCheck {
  return (
    isRecord(value) &&
    (value.state === "signed-in" ||
      value.state === "signed-out" ||
      value.state === "unknown") &&
    typeof value.detail === "string" &&
    typeof value.checkedAt === "number"
  );
}

function isCatalog(value: unknown): value is AcpCatalogRecord {
  return (
    isRecord(value) &&
    Array.isArray(value.models) &&
    value.models.every(isModelSummary) &&
    Array.isArray(value.configOptions) &&
    value.configOptions.every(isConfigOptionSummary) &&
    Array.isArray(value.authMethods) &&
    value.authMethods.every(isAuthMethodSummary)
  );
}

/** Tolerantly read one stored record; undefined for anything that does not
 * carry the fields a harness needs (a hand edit must not break the list). */
function parseHarnessRecord(value: unknown): AcpHarnessRecord | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.id !== "string" ||
    !ID_PATTERN.test(value.id) ||
    typeof value.name !== "string" ||
    value.name === "" ||
    typeof value.command !== "string" ||
    value.command === "" ||
    !Array.isArray(value.args) ||
    !value.args.every((arg) => typeof arg === "string") ||
    !isStringRecord(value.env ?? {}) ||
    !isPlacement(value.placement)
  ) {
    return undefined;
  }
  const catalog = value.catalog;
  return {
    id: value.id,
    name: value.name,
    command: value.command,
    args: value.args,
    env: (value.env ?? {}) as Record<string, string>,
    placement: value.placement,
    configDefaults: isStringRecord(value.configDefaults)
      ? { ...value.configDefaults }
      : {},
    ...(isStringArray(value.authStatus)
      ? { authStatus: [...value.authStatus] }
      : {}),
    ...(isAuthCheck(value.auth) ? { auth: { ...value.auth } } : {}),
    ...(isCatalog(catalog) ? { catalog } : {}),
    ...(typeof value.probedAt === "number" ? { probedAt: value.probedAt } : {}),
    ...(typeof value.probeError === "string"
      ? { probeError: value.probeError }
      : {}),
  };
}

/** Normalize and validate the caller-visible parts of a harness spec;
 * throws CoreError("invalid") so the route maps it to 400. */
export function parseHarnessSpec(
  raw: Pick<AcpHarnessInput, "name" | "command" | "args" | "env" | "placement">,
): Pick<AcpHarnessRecord, "name" | "command" | "args" | "env" | "placement"> {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (name === "") {
    throw new CoreError("harness name is required", "invalid");
  }
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (command === "") {
    throw new CoreError("harness command is required", "invalid");
  }
  const args = raw.args ?? [];
  if (
    !Array.isArray(args) ||
    !args.every((arg) => typeof arg === "string" && arg !== "")
  ) {
    throw new CoreError("harness args must be a list of strings", "invalid");
  }
  const env = raw.env ?? {};
  if (
    !isStringRecord(env) ||
    Object.keys(env).some((key) => key.trim() === "")
  ) {
    throw new CoreError(
      "harness env must be an object of strings with non-empty keys",
      "invalid",
    );
  }
  const placement = raw.placement ?? "agent";
  if (!isPlacement(placement)) {
    throw new CoreError(
      'harness placement must be "agent" or "server"',
      "invalid",
    );
  }
  return { name, command, args: [...args], env: { ...env }, placement };
}

/** The view a route returns: the record minus its secrets (env values
 * surface only as key names). */
export function harnessViewOf(record: AcpHarnessRecord): AcpHarnessView {
  const catalog = record.catalog;
  return {
    id: record.id,
    name: record.name,
    command: record.command,
    args: [...record.args],
    envKeys: Object.keys(record.env).sort(),
    placement: record.placement,
    status:
      record.probeError !== undefined
        ? "error"
        : catalog === undefined
          ? "unprobed"
          : "connected",
    ...(record.probeError !== undefined ? { error: record.probeError } : {}),
    ...(record.probedAt !== undefined ? { probedAt: record.probedAt } : {}),
    models: catalog?.models ?? [],
    configOptions: catalog?.configOptions ?? [],
    configDefaults: { ...record.configDefaults },
    ...(record.authStatus !== undefined
      ? { authStatus: [...record.authStatus] }
      : {}),
    ...(record.auth !== undefined ? { auth: { ...record.auth } } : {}),
    authMethods: catalog?.authMethods ?? [],
    ...(catalog?.modes !== undefined ? { modes: catalog.modes } : {}),
  };
}

export class AcpHarnessStore {
  constructor(private readonly settings: SettingsRepo) {}

  list(): AcpHarnessRecord[] {
    const parsed = this.settings.getJson<unknown>(ACP_HARNESSES_KEY);
    if (!isRecord(parsed) || !Array.isArray(parsed.harnesses)) return [];
    return parsed.harnesses
      .map(parseHarnessRecord)
      .filter((h): h is AcpHarnessRecord => h !== undefined);
  }

  get(id: string): AcpHarnessRecord | undefined {
    return this.list().find((h) => h.id === id);
  }

  /** Persist a new harness; the id is a unique slug of the name. The record
   * starts unprobed — the caller decides when to spawn the agent. */
  create(input: AcpHarnessInput): AcpHarnessRecord {
    const spec = parseHarnessSpec(input);
    const all = this.list();
    const base = acpSlugOf(spec.name) || "harness";
    let id = base;
    for (let n = 2; all.some((h) => h.id === id); n += 1) {
      id = `${base}-${n}`;
    }
    const record: AcpHarnessRecord = {
      id,
      ...spec,
      configDefaults: {},
      ...(isStringArray(input.authStatus)
        ? { authStatus: [...input.authStatus] }
        : {}),
    };
    this.persist([...all, record]);
    return record;
  }

  /** Apply the caller's patch; undefined when no harness has the id. */
  update(id: string, patch: AcpHarnessPatch): AcpHarnessRecord | undefined {
    const all = this.list();
    const index = all.findIndex((h) => h.id === id);
    if (index < 0) return undefined;
    const current = all[index]!;
    const next: AcpHarnessRecord = {
      ...current,
      ...(patch.name !== undefined
        ? { name: parseHarnessSpec({ ...current, name: patch.name }).name }
        : {}),
      ...(patch.configDefaults !== undefined
        ? {
            configDefaults: isStringRecord(patch.configDefaults)
              ? { ...patch.configDefaults }
              : current.configDefaults,
          }
        : {}),
      ...(patch.authStatus !== undefined
        ? {
            authStatus: isStringArray(patch.authStatus)
              ? [...patch.authStatus]
              : [],
          }
        : {}),
    };
    if (
      patch.command !== undefined ||
      patch.args !== undefined ||
      patch.env !== undefined ||
      patch.placement !== undefined
    ) {
      const spec = parseHarnessSpec({
        name: next.name,
        command: patch.command ?? current.command,
        args: patch.args ?? current.args,
        env: patch.env ?? current.env,
        placement: patch.placement ?? current.placement,
      });
      next.command = spec.command;
      next.args = spec.args;
      next.env = spec.env;
      next.placement = spec.placement;
      // The spawn spec changed: the cached catalog belongs to a different
      // handshake than the next probe will run, so the harness goes back
      // to unprobed instead of showing stale models.
      delete next.catalog;
      delete next.probedAt;
      delete next.probeError;
      // And the measured sign-in state belonged to the old command.
      delete next.auth;
    }
    all[index] = next;
    this.persist(all);
    return next;
  }

  remove(id: string): boolean {
    const all = this.list();
    const next = all.filter((h) => h.id !== id);
    if (next.length === all.length) return false;
    if (next.length === 0) this.settings.delete(ACP_HARNESSES_KEY);
    else this.persist(next);
    return true;
  }

  /** Store a successful probe's catalog; clears the error a previous probe
   * left. Keeps the user's configDefaults (an option that disappeared keeps
   * its stored value — harmless until Stage B applies it). */
  saveCatalog(id: string, catalog: AcpCatalogRecord): void {
    this.writeRecord(id, (record) => {
      const { probeError: _dropped, ...rest } = record;
      return { ...rest, catalog, probedAt: Date.now() };
    });
  }

  /** Store a failed probe's message; a stale catalog is kept so the model
   * picker still lists what the harness last offered. */
  saveProbeError(id: string, error: string): void {
    this.writeRecord(id, (record) => ({ ...record, probeError: error }));
  }

  /** Store the sign-in status check's outcome (see acp/auth.ts). */
  saveAuth(id: string, auth: AcpAuthCheck): void {
    this.writeRecord(id, (record) => ({ ...record, auth }));
  }

  private writeRecord(
    id: string,
    update: (record: AcpHarnessRecord) => AcpHarnessRecord,
  ): void {
    const all = this.list();
    const index = all.findIndex((h) => h.id === id);
    if (index < 0) return;
    all[index] = update(all[index]!);
    this.persist(all);
  }

  private persist(all: AcpHarnessRecord[]): void {
    this.settings.setJson(ACP_HARNESSES_KEY, { harnesses: all });
  }
}

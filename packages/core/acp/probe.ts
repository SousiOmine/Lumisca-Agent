/**
 * The ACP connection probe: spawn the configured agent, run the
 * `initialize` → `session/new` handshake over stdio, and turn what the
 * agent answers into the catalog the settings store caches.
 *
 * A probe never throws: a missing binary, a protocol violation and a
 * timeout all land in `{ ok: false, error }`, which the harness record
 * carries instead of a thrown failure (the settings UI shows it as the
 * harness's status). The process is killed and its temporary working
 * directory removed in every outcome.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "../errors.ts";
import { isRecord } from "../fs.ts";
import { inheritedEnv, spawnProcess } from "../process.ts";
import type {
  AcpAuthMethodSummary,
  AcpConfigOptionSummary,
  AcpConfigOptionValue,
  AcpModelSummary,
  AcpModesSummary,
} from "../shared/acp.ts";
import { sleep, withTimeoutError } from "../shared/misc.ts";
import { type AcpChild, AcpPeer } from "./jsonrpc.ts";
import type { AcpCatalogRecord } from "./store.ts";

/** Longest a probe waits for the whole handshake. `session/new` is the
 * slow part: the agent may have to finish its own startup (auth check,
 * config load) before answering, and 30 s covers a cold first run without
 * leaving a wedged agent alive for longer. */
export const ACP_PROBE_TIMEOUT_MS = 30_000;

/** Grace for a killed child to exit before the probe moves on. */
const KILL_GRACE_MS = 2_000;

/** The spawn seam tests replace; the real one is `process.ts`'s helper. */
export type SpawnAcpChild = (
  command: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    stdin: "pipe";
    stdout: "pipe";
    stderr: "pipe";
  },
) => AcpChild;

const defaultSpawn: SpawnAcpChild = (command, options) =>
  spawnProcess(command, options) as AcpChild;

/** The command the harness record stores. */
export interface AcpProbeSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface AcpProbeOptions {
  timeoutMs?: number;
  /** Working directory for `session/new`. Absent: a fresh temp dir the
   * probe removes afterwards. */
  cwd?: string;
  spawn?: SpawnAcpChild;
  clientInfo?: { name: string; version: string };
}

export type AcpProbeResult =
  | { ok: true; catalog: AcpCatalogRecord }
  | { ok: false; error: string };

/** Spawn the agent, run the handshake, return the captured catalog. */
export async function probeAcpHarness(
  spec: AcpProbeSpec,
  options: AcpProbeOptions = {},
): Promise<AcpProbeResult> {
  const timeoutMs = options.timeoutMs ?? ACP_PROBE_TIMEOUT_MS;
  const spawn = options.spawn ?? defaultSpawn;
  let cwd = options.cwd;
  let ownCwd = false;
  if (cwd === undefined) {
    cwd = await mkdtemp(join(tmpdir(), "lumisca-acp-"));
    ownCwd = true;
  }
  let child: AcpChild;
  try {
    child = spawn([spec.command, ...spec.args], {
      cwd,
      env: inheritedEnv(spec.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    if (ownCwd) await rm(cwd, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: errorMessage(error) };
  }
  const peer = new AcpPeer(child);
  try {
    const handshake = (async () => {
      const initialize = await peer.request<unknown>("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: options.clientInfo ?? {
          name: "lumisca-agent",
          version: "0",
        },
      });
      const session = await peer.request<unknown>("session/new", {
        cwd,
        mcpServers: [],
      });
      return catalogFromHandshake(initialize, session);
    })();
    const catalog = await withTimeoutError(
      handshake,
      timeoutMs,
      () =>
        new Error(
          `the agent did not answer within ${Math.round(timeoutMs / 1000)} s`,
        ),
      () => child.kill(),
    );
    return { ok: true, catalog };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    peer.close();
    try {
      child.stdin.end();
    } catch {
      // stdin of an already-dead child throws; the kill below covers it.
    }
    try {
      // Killing an exited child is a no-op, so there is no need to ask
      // whether the handshake already ended the process.
      child.kill();
    } catch {
      // Already gone.
    }
    await Promise.race([child.exited, sleep(KILL_GRACE_MS)]).catch(() => {});
    if (ownCwd) {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// ---- handshake → catalog -----------------------------------------------------

/** Flatten the spec's option list: a `select` option's entries are either
 * flat `{value, name}` or grouped `{name, options: [...]}`. */
function optionValuesOf(raw: unknown): AcpConfigOptionValue[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOptionValue[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (typeof entry.value === "string") {
      out.push({
        value: entry.value,
        name: typeof entry.name === "string" ? entry.name : entry.value,
        ...(typeof entry.description === "string"
          ? { description: entry.description }
          : {}),
      });
      continue;
    }
    // A grouped entry carries its selectable values one level down.
    if (Array.isArray(entry.options)) {
      out.push(...optionValuesOf(entry.options));
    }
  }
  return out;
}

/** Whether a config option value says the model sees images. The ACP spec
 * has no field for it; agents that publish one do it in `_meta`, under the
 * few names in use (`image`, `images`, `supportsImages`, `vision`) —
 * namespaced or not: devin writes `cognition.ai/supportsImages`, so the
 * comparison is against the key's final slash segment. */
function imageFlagOf(raw: unknown): boolean {
  if (!isRecord(raw) || !isRecord(raw._meta)) return false;
  const meta: Record<string, unknown> = raw._meta;
  const names = ["image", "images", "supportsImages", "vision"];
  return Object.entries(meta).some(
    ([key, value]) =>
      value === true && names.includes(key.slice(key.lastIndexOf("/") + 1)),
  );
}

/** Raw `_meta` of the option value whose `value` matches, so a model entry
 * can keep its image flag. */
function optionValueMetaLookup(rawOptions: unknown): Map<string, boolean> {
  const flags = new Map<string, boolean>();
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!isRecord(entry)) continue;
      if (typeof entry.value === "string") {
        flags.set(entry.value, imageFlagOf(entry));
      }
      if (Array.isArray(entry.options)) walk(entry.options);
    }
  };
  walk(rawOptions);
  return flags;
}

function normalizeConfigOption(
  raw: unknown,
): AcpConfigOptionSummary | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string") return undefined;
  const values = optionValuesOf(raw.options);
  return {
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name : raw.id,
    ...(typeof raw.description === "string"
      ? { description: raw.description }
      : {}),
    ...(typeof raw.category === "string" ? { category: raw.category } : {}),
    ...(typeof raw.currentValue === "string"
      ? { currentValue: raw.currentValue }
      : {}),
    values,
  };
}

function modelsOfOption(
  option: AcpConfigOptionSummary,
  imageFlags: Map<string, boolean>,
): AcpModelSummary[] {
  return option.values.map((value) => ({
    id: value.value,
    name: value.name,
    ...(value.description !== undefined
      ? { description: value.description }
      : {}),
    ...(imageFlags.get(value.value) === true ? { image: true } : {}),
  }));
}

/** The `session/new` `models` payload shape (agents that predate
 * configOptions report `availableModels` there instead). */
function modelsOfSessionResult(result: unknown): AcpModelSummary[] {
  if (!isRecord(result) || !isRecord(result.models)) return [];
  const available = result.models.availableModels;
  if (!Array.isArray(available)) return [];
  return available.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.modelId !== "string") return [];
    return [
      {
        id: entry.modelId,
        name: typeof entry.name === "string" ? entry.name : entry.modelId,
        ...(typeof entry.description === "string"
          ? { description: entry.description }
          : {}),
      },
    ];
  });
}

function modesOf(result: unknown): AcpModesSummary | undefined {
  if (!isRecord(result) || !isRecord(result.modes)) return undefined;
  const available = result.modes.availableModes;
  if (!Array.isArray(available)) return undefined;
  return {
    ...(typeof result.modes.currentModeId === "string"
      ? { currentModeId: result.modes.currentModeId }
      : {}),
    availableModes: available.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string") return [];
      return [
        {
          value: entry.id,
          name: typeof entry.name === "string" ? entry.name : entry.id,
          ...(typeof entry.description === "string"
            ? { description: entry.description }
            : {}),
        },
      ];
    }),
  };
}

function authMethodsOf(result: unknown): AcpAuthMethodSummary[] {
  if (!isRecord(result) || !Array.isArray(result.authMethods)) return [];
  return result.authMethods.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string") return [];
    return [
      {
        id: entry.id,
        name: typeof entry.name === "string" ? entry.name : entry.id,
        ...(typeof entry.description === "string"
          ? { description: entry.description }
          : {}),
      },
    ];
  });
}

/** Turn the two handshake responses into the stored catalog: models come
 * from the `model`-category config option (or the `models` payload an
 * older agent sends), every other config option is kept with its values,
 * and `authMethods`/`modes` are carried through for the detail view. */
export function catalogFromHandshake(
  initializeResult: unknown,
  sessionResult: unknown,
): AcpCatalogRecord {
  const rawOptions =
    isRecord(sessionResult) && Array.isArray(sessionResult.configOptions)
      ? sessionResult.configOptions
      : [];
  const options = rawOptions
    .map(normalizeConfigOption)
    .filter((o): o is AcpConfigOptionSummary => o !== undefined);
  const modelOption = options.find((o) => o.category === "model");
  const modelOptionRaw = rawOptions.find(
    (raw) => isRecord(raw) && raw.id === modelOption?.id,
  );
  const models =
    modelOption !== undefined
      ? modelsOfOption(
          modelOption,
          optionValueMetaLookup(
            isRecord(modelOptionRaw) ? modelOptionRaw.options : undefined,
          ),
        )
      : modelsOfSessionResult(sessionResult);
  const modes = modesOf(sessionResult);
  return {
    models,
    configOptions: options.filter((o) => o !== modelOption),
    authMethods: authMethodsOf(initializeResult),
    ...(modes !== undefined ? { modes } : {}),
    ...(modelOption !== undefined ? { modelOptionId: modelOption.id } : {}),
  };
}

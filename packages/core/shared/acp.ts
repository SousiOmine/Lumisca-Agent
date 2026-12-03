/**
 * The ACP (Agent Client Protocol) harness surface shared by the server, the
 * web client and the core.
 *
 * An ACP harness is an external coding agent (Devin, Gemini CLI, …) that
 * speaks JSON-RPC over stdio. The server probes it once — when it is added
 * and on an explicit refresh — and caches the handshake's model list and
 * session config options under the `acp_harnesses` settings key. The model
 * picker then offers those models without ever spawning the agent.
 *
 * A harness's models are addressed through the existing
 * `(provider, modelId)` pair: the provider id is `acp:<harnessId>`, so
 * sessions, recents, preferences and per-model settings keep working
 * unchanged. Stage A registers such a provider with no runnable transport;
 * Stage B replaces it with the real ACP stream.
 *
 * This module is pure data and string helpers: it is bundled into the
 * browser client (see browser-entries.ts), so it must stay free of imports.
 */

/** Provider-id prefix under which a harness's models are registered. */
export const ACP_PROVIDER_PREFIX = "acp:";

/** The provider id a harness's models live under. */
export function acpProviderId(harnessId: string): string {
  return ACP_PROVIDER_PREFIX + harnessId;
}

/** The harness id of an `acp:` provider id, or undefined for any other
 * provider. */
export function acpHarnessIdOf(providerId: string): string | undefined {
  if (!isAcpProviderId(providerId)) return undefined;
  const id = providerId.slice(ACP_PROVIDER_PREFIX.length);
  return id.length > 0 ? id : undefined;
}

/** Whether a provider id names an ACP harness. */
export function isAcpProviderId(providerId: string): boolean {
  return providerId.startsWith(ACP_PROVIDER_PREFIX);
}

/** Where the harness's process runs when a conversation uses it. "agent"
 * is inside the stella agent's container (the default: the conversation's
 * tools run there too); "server" is the host Lumisca itself runs on. */
export type AcpPlacement = "agent" | "server";

/** The connection state the last probe left on the harness. "unprobed" is
 * also the state a harness is created or reconfigured into — its cached
 * catalog may be empty until the first successful probe. */
export type AcpHarnessStatus = "connected" | "unprobed" | "error";

/** One model a harness advertises, taken from the handshake's model
 * config option (or `models` payload). `id` is the option value the agent
 * understands. */
export interface AcpModelSummary {
  id: string;
  name: string;
  description?: string;
  /** Whether the agent flagged the model as able to read images. */
  image?: boolean;
}

/** One selectable value of an ACP session config option. */
export interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

/** A non-model session config option (mode, thought level, …), kept with
 * its offered values so the detail page can pick defaults without spawning
 * the agent. */
export interface AcpConfigOptionSummary {
  id: string;
  name: string;
  description?: string;
  /** The agent's own grouping (e.g. "mode", "thought_level"); preserved so
   * Stage B can map options without re-probing. */
  category?: string;
  /** The value the agent reported as current, when it did. */
  currentValue?: string;
  values: AcpConfigOptionValue[];
}

/** The modes a session can run in (`session/new` `modes` payload). */
export interface AcpModesSummary {
  currentModeId?: string;
  availableModes: AcpConfigOptionValue[];
}

/** One way the agent accepts sign-in (`initialize` `authMethods`). The id
 * `devin-browser` means the agent needs a browser sign-in inside its own
 * container. */
export interface AcpAuthMethodSummary {
  id: string;
  name: string;
  description?: string;
}

/** What the last sign-in status check could tell. "unknown" covers a
 * command that failed to run or whose output says nothing recognizable. */
export type AcpAuthState = "signed-in" | "signed-out" | "unknown";

/** The stored result of running the harness's sign-in status command
 * (`authStatus`, or `<command> auth status` for devin). `detail` is the
 * output's first line — a clue for the user, never a secret. */
export interface AcpAuthCheck {
  state: AcpAuthState;
  detail: string;
  checkedAt: number;
}

/** Whether the command line is devin's CLI (its `auth status`/`auth login`
 * convention is what the default status check and sign-in guidance use).
 * Windows installs are addressed by a full path to `devin.exe` — with
 * either separator — so the basename comparison drops both. */
export function isDevinAcpCommand(command: string): boolean {
  const base = command.split(/[\\/]/).filter(Boolean).pop() ?? command;
  const lowered = base.toLowerCase();
  return lowered === "devin" || lowered === "devin.exe";
}

/** A harness as the API reports it: the stored config plus the cached
 * catalog. Env var VALUES are never included — only their names — because
 * they are secrets (the stored record is encrypted at rest). */
export interface AcpHarnessView {
  id: string;
  name: string;
  command: string;
  args: string[];
  /** Names of the env vars set for the spawned process, sorted. */
  envKeys: string[];
  placement: AcpPlacement;
  status: AcpHarnessStatus;
  /** The last probe's failure message, kept until a probe succeeds. */
  error?: string;
  /** Epoch ms of the last successful probe. */
  probedAt?: number;
  models: AcpModelSummary[];
  configOptions: AcpConfigOptionSummary[];
  /** Per-option default the user picked for new sessions (option id →
   * option value). Options absent here use the agent's own current value. */
  configDefaults: Record<string, string>;
  authMethods: AcpAuthMethodSummary[];
  modes?: AcpModesSummary;
  /** The configured sign-in status command (empty when the default —
   * `<command> auth status` for devin — applies). */
  authStatus?: string[];
  /** The last sign-in status check's outcome; absent until one ran. */
  auth?: AcpAuthCheck;
}

/** What `POST /acp/harnesses` accepts. */
export interface AcpHarnessInput {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  placement?: AcpPlacement;
  /** Command line that reports the sign-in state (default:
   * `<command> auth status` for a devin binary). */
  authStatus?: string[];
}

/** What `PUT /acp/harnesses/:id` accepts; absent fields keep their value. */
export interface AcpHarnessPatch {
  name?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  placement?: AcpPlacement;
  configDefaults?: Record<string, string>;
  authStatus?: string[];
}

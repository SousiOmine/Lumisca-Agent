/** Frontend-safe shared helpers (see shared/mod.ts): pure functions and constants with no runtime dependencies (no db, no Node APIs), bundled into the browser client. */

/*
 * Every settings-table key lives in this module: it is the single source of
 * truth for the key space, so a key can never drift between the module that
 * writes it and the module that reads or guards it.
 */

/** Settings-table key for the app language ("ja" | "en"; see
 * shared/i18n). It is the single source of the language for BOTH the UI and
 * the session's system prompt, so the server must hold it: the prompt is
 * generated server-side when a session is created, and the language in
 * effect at that moment is what the session keeps (the prompt is
 * snapshotted). Unset means "not chosen yet": the first page load resolves
 * it from the browser (Accept-Language), then the machine's locale, and
 * stores the result, so the value is never ambiguous afterwards. */
export const LANGUAGE_KEY = "language";

/** Settings-table key for the model a new conversation starts on, when the
 * user has not just chosen one. It is the picker's default selection — for a
 * new code session, for a stella agent's conversation, and for every other
 * surface that asks "which model" without an answer already in hand. The
 * value is the JSON of a {@link ModelPreference}.
 *
 * Unset is not "no default": the resolver falls back to the last session's
 * model and then to the first enabled provider's first model, which is what
 * an installation without a preference has always done. */
export const DEFAULT_MODEL_KEY = "model_default";

/** Settings-table key for the fast/cheap auxiliary model. Configured in
 * the settings dialog's model section, separate from the per-session model
 * chosen in the chatbox picker. */
export const FAST_MODEL_KEY = "model_fast";

/** Settings-table key for the model that interprets images on behalf of
 * models without image support. Configured in the settings dialog's model
 * section; the value is the JSON of a {@link ModelPreference}. */
export const IMAGE_MODEL_KEY = "model_image";

/** Settings-table key for the speech-to-text model the composer's voice
 * input transcribes with. Configured in the settings dialog's model
 * section; the value is the JSON of a {@link ModelPreference}. Unset means
 * the composer keeps its send button and offers no voice input. */
export const ASR_MODEL_KEY = "model_asr";

/** Settings-table key for the command safety check: before bash / eval /
 * async_bash run, the fast model judges whether the command is safe.
 * "1" enables the check; unset (or any other value) = disabled. */
export const COMMAND_SAFETY_ENABLED_KEY = "command_safety_enabled";

/** Settings-table key for the approved-commands record: a JSON array of
 * approval entries that were judged safe once and now skip the check. */
export const COMMAND_SAFETY_APPROVALS_KEY = "command_safety_approvals";

/** Settings-table key for the bash approval rules: a text of allow / ask /
 * deny patterns, one rule per line (see shared/bash-rules.ts). Unset or
 * blank = no approval gate: every command runs as before. */
export const BASH_APPROVAL_RULES_KEY = "bash_approval_rules";

/** Settings-table key holding the web-search configuration: a JSON object
 * naming the default provider and, per provider, its API key. It contains
 * secrets, so it is protected from the generic settings surface (the
 * /web-search routes read and write it). */
export const WEB_SEARCH_KEY = "web_search";

/** Settings-table key for computer use (the agent driving this machine's
 * screen, mouse and keyboard). "1" enables it; unset (or any other value)
 * = disabled — the feature is opt-in, because a run can click and type
 * anywhere on the machine. The flag decides which tools a session is
 * offered, so changing it reaches the open sessions at once (see
 * LumiscaCore.setComputerUseEnabled). */
export const COMPUTER_USE_ENABLED_KEY = "computer_use_enabled";

/** Settings-table key for the experimental direct tool calling mode: the
 * model is given the tool definitions themselves and calls them directly.
 * "1" enables the legacy mode; unset (or any other value) = off, because
 * the scripting tool call is the standard mode. */
export const DIRECT_TOOLS_ENABLED_KEY = "direct_tools_enabled";

/** Whether the experimental direct tool calling mode is on. Follows the
 * "1"-is-on convention of the other flags; anything else, unset included,
 * is off. */
export function directToolsEnabled(
  read: (key: string) => string | undefined,
): boolean {
  return read(DIRECT_TOOLS_ENABLED_KEY) === "1";
}

/** Whether the scripting tool call is on. It is the standard mode, so it is
 * on unless the experimental direct tool calling mode was switched on.
 * Follows the "1"-is-on convention of the other flags; anything else, unset
 * included, is off. */
export function codeExecutionEnabled(
  read: (key: string) => string | undefined,
): boolean {
  return !directToolsEnabled(read);
}

/** Settings-table key for code mode's UI: the app menu offers the switch and
 * `/code` addresses open only while this is "1". Unset (or any other value)
 * = off, so a new installation starts in stella mode alone.
 *
 * The flag gates the CLIENT's surfaces, not the server's API: a session
 * created through `POST /api/sessions` still runs, because the experiment is
 * about what the app offers a reader, not about removing a capability from
 * the server. */
export const CODE_MODE_ENABLED_KEY = "code_mode_enabled";

/** Whether code mode is offered. Follows the "1"-is-on convention of the
 * other flags; anything else, unset included, is off. */
export function codeModeEnabled(
  read: (key: string) => string | undefined,
): boolean {
  return read(CODE_MODE_ENABLED_KEY) === "1";
}

/** Settings-table key for the ask tool, an experimental switch: the agent
 * can ask the user a question and block the run until it is answered.
 * "0" disables the tool; unset, "1" or anything else leaves it on. The flag
 * decides the tool set of an agent, so changing it reaches the open
 * sessions (see LumiscaCore.setAskToolEnabled). Default on because the
 * switch exists to try the app WITHOUT the tool, not to enable a new one. */
export const ASK_TOOL_ENABLED_KEY = "ask_tool_enabled";

/** Whether the ask tool is offered. Unset counts as on: only an explicit
 * "0" turns it off (the same default-on convention as
 * {@link stellaKeepsFullLog}). */
export function askToolEnabled(
  read: (key: string) => string | undefined,
): boolean {
  return read(ASK_TOOL_ENABLED_KEY) !== "0";
}

/** Settings-table key for the experimental app-card guide switch. "1" puts
 * the whole guide (`appHelp`) into every system prompt instead of leaving it
 * in the on-demand `app-ui` skill; unset (or any other value) keeps the
 * skill. Default off: the guide is large and only replies that draw a card
 * use it, so an installation opts in to paying for it on every request. The
 * switch changes what an agent is built with, so it reaches the open
 * sessions (see LumiscaCore.setAppUiInSystemPrompt). */
export const APP_UI_IN_SYSTEM_PROMPT_KEY = "app_ui_in_system_prompt";

/** Whether the app-card guide travels in every system prompt. Follows the
 * "1"-is-on convention of the other flags; anything else, unset included,
 * is off. */
export function appUiInSystemPrompt(
  read: (key: string) => string | undefined,
): boolean {
  return read(APP_UI_IN_SYSTEM_PROMPT_KEY) === "1";
}

/** Settings-table key for the experimental identity editor: the agent row's
 * menu offers a dialog that reads and replaces the identity the agent wrote
 * about itself. "1" offers it; unset (or any other value) keeps the menu as
 * it was, because the identity is the agent's own note and a user who did not
 * ask for the editor should not find it beside the rename.
 *
 * The flag gates the CLIENT's menu only: the route that writes the identity
 * is mounted either way, and the agent's own `identity` tool is unaffected.
 * Nothing rebuilds when it moves — no tool set and no prompt depends on it
 * (unlike the ask and app-card switches). */
export const AGENT_IDENTITY_EDIT_KEY = "agent_identity_edit_enabled";

/** Whether the agent row's menu offers the identity editor. Follows the
 * "1"-is-on convention of the other flags; anything else, unset included,
 * is off. */
export function agentIdentityEditEnabled(
  read: (key: string) => string | undefined,
): boolean {
  return read(AGENT_IDENTITY_EDIT_KEY) === "1";
}

/** Settings-table key for the Wayland screen-sharing permission (the
 * portal's restore token). Machine state, not a secret: the token only lets
 * the portal skip its consent dialog for this user's own session, and it is
 * useless to anyone who cannot already reach this machine's D-Bus. Stored so
 * that a restart does not ask the user again. */
export const COMPUTER_USE_SESSION_TOKEN_KEY = "computer_use_session_token";

/** Settings-table key for the standalone server's automatic updates: the
 * periodic check, the download, and applying a verified package (the new
 * version takes effect at the next start). "1" = on (the default),
 * "0" = off. The desktop shell keeps its own copy of this flag in its
 * settings file, because the page it shows may be served by a remote
 * server. */
export const UPDATE_AUTO_KEY = "update_auto";

/** Settings-table key for restarting automatically once an update is
 * applied. "1" = on, unset (or any other value) = off (the default): the
 * user restarts, which is the only moment live agent sessions are cut. */
export const UPDATE_AUTO_RESTART_KEY = "update_auto_restart";

/** Settings-table key for saved prompts: a JSON array of SavedPrompt
 * entries that can be inserted via the `/prompt` slash menu. */
export const SAVED_PROMPTS_KEY = "saved_prompts";

/** Settings-table key enabling automatic context compaction. "1" = on (the
 * default), "0" = off. */
export const COMPACTION_ENABLED_KEY = "compaction_enabled";

/** Settings-table key for the SHARE of the model's window left free when
 * compaction triggers, as a percentage. The conversation is condensed once
 * it would come closer than this to the window.
 *
 * A share, not a token count: 16k of a 32k window is half of it, and 16k of
 * a 1M window is a rounding error. A fixed reservation made every large
 * window compact at 98% — one turn away from a rejected request — and made
 * a small one compact almost immediately. */
export const COMPACTION_RESERVE_PERCENT_KEY = "compaction_reserve_percent";

/** Settings-table key for keeping a stella conversation's record whole.
 * "0" = only what the conversation shows is kept (a compaction's covered
 * spans are reduced to markers); unset, "1" or anything else = every row is
 * kept as it was written, which is what code mode has always done.
 *
 * On by default because the two sides are not symmetric: pruning buys disk
 * space the user can reclaim by other means, while the rows it drops — tool
 * arguments, outputs, screenshots — are unrecoverable, and the record they
 * make up is the one thing a long-lived conversation cannot re-derive. */
export const STELLA_KEEP_FULL_LOG_KEY = "stella_keep_full_log";

/** Whether stella conversations keep their whole transcript (the key
 * above). Follows the "0"-is-off convention of the other flags; anything
 * else, including unset, keeps the record. */
export function stellaKeepsFullLog(
  read: (key: string) => string | undefined,
): boolean {
  return read(STELLA_KEEP_FULL_LOG_KEY) !== "0";
}

/** The compactor's default reservation: 8% of the window (pi's 16k against
 * a 200k window, which is where the old fixed default came from). */
export const COMPACTION_DEFAULT_RESERVE_PERCENT = 8;

/** The compactor's default retention: 20% of the window.
 *
 * Larger than pi's 10% (20k against 200k): with a share, a small window
 * reaches the threshold with very little history, and a 10% tail can still
 * be over the threshold after one pass — the check then spends a second
 * summarization call on it. A fifth of the window is enough history to keep
 * the conversation readable and usually enough to fit the next request. */
export const COMPACTION_DEFAULT_KEEP_RECENT_PERCENT = 20;

/** Compaction tuning read from the settings table; omitted fields keep the
 * compactor's defaults (see ai/context-compaction.ts). The retained share is
 * not among them: it is the compactor's default, with no setting behind it. */
export interface CompactionPolicyInput {
  enabled?: boolean;
  /** Percent of the window (0-100). */
  reservePercent?: number;
  /** Percent of the window (0-100). Callers outside the settings table (the
   * tests) still tune it. */
  keepRecentPercent?: number;
}

/** Parse a non-negative integer setting; undefined when unset, blank, or
 * not a number. */
export function parseNonNegativeIntSetting(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** Parse the compaction tuning from the settings store (the keys above).
 * Unset, blank and invalid values are omitted, so the compactor's defaults
 * apply; `enabled` follows the "1"/"0" convention of the other flags. */
export function parseCompactionPolicyInput(
  read: (key: string) => string | undefined,
): CompactionPolicyInput {
  const input: CompactionPolicyInput = {};
  const enabled = read(COMPACTION_ENABLED_KEY);
  if (enabled !== undefined && enabled.trim() !== "") {
    input.enabled = enabled !== "0";
  }
  const reservePercent = parsePercentSetting(
    read(COMPACTION_RESERVE_PERCENT_KEY),
  );
  if (reservePercent !== undefined) input.reservePercent = reservePercent;
  return input;
}

/** Parse a percentage setting: a whole number in 0-100. Undefined when
 * unset, blank, or out of range — an out-of-range value is refused rather
 * than clamped, so a typo does not silently become a different policy. */
export function parsePercentSetting(
  raw: string | undefined,
): number | undefined {
  const value = parseNonNegativeIntSetting(raw);
  return value !== undefined && value <= 100 ? value : undefined;
}

/** Settings-table key holding the app-level MCP server config (JSON). It may
 * contain secrets (env vars, headers), so it is protected from the generic
 * settings surface. */
export const APP_MCP_SETTINGS_KEY = "mcp_servers";

/** Prefix of the settings key holding one agent's MCP server config (JSON).
 *
 * A server of this list runs inside the agent's machine, so the list is per
 * agent: two agents have different machines, files and network. The text has
 * the same shape as the app-level config, and it is encrypted for the same
 * reason. */
export const AGENT_MCP_SETTINGS_PREFIX = "mcp_servers:agent:";

/** The settings key one agent's MCP config lives under. */
export function agentMcpSettingsKey(agentId: string): string {
  return AGENT_MCP_SETTINGS_PREFIX + agentId;
}

/** Prefix of the settings key holding one agent's read marker: the epoch ms
 * of the newest conversation entry the user has seen. Unread counts the
 * agent's replies after it. An agent created after this key existed starts
 * at 0, so replies arriving before the first visit still count. */
export const AGENT_READ_SETTINGS_PREFIX = "stella_agent_read:";

export function agentReadSettingsKey(agentId: string): string {
  return AGENT_READ_SETTINGS_PREFIX + agentId;
}

/** Settings-table key holding the id of the stella agent chosen as the
 * installation's primary agent, or absent when none is chosen. Only that
 * agent may message the others; the row summaries expose the choice as
 * `isPrimary`. An id whose agent was deleted or switched off reads as none. */
export const PRIMARY_STELLA_AGENT_KEY = "stella_primary_agent";

/** Settings-table key holding the server-side connection registry. It
 * contains tokens, so it is protected from the generic settings surface. */
export const CONNECTIONS_KEY = "connections";

/** Settings-table key holding the array of user provider configs (JSON). */
export const USER_PROVIDERS_KEY = "user_providers";

/** Prefix of the settings key holding one stella agent's ACP agent
 * registry (JSON of AcpAgentRecord[], see acp/agents.ts). The records
 * carry env values — possibly API keys — so the values are encrypted at
 * rest and the generic settings surface is guarded against the prefix. */
export const ACP_AGENTS_PREFIX = "acp_agents:agent:";

/** Prefix of the settings key holding one Lumisca session's ACP
 * conversation map (JSON of AcpConversationRecord[], see
 * acp/conversations.ts): which external ACP session each conversation is
 * bound to. */
export const ACP_CONVERSATIONS_PREFIX = "acp_conversations:";

/** Prefix of the per-model enablement key (`model_enabled:<provider>:<model>`).
 * "1" enables the model and "0" disables it; absent follows the provider's
 * default (see MODEL_ENABLED_DEFAULT_PREFIX). */
export const MODEL_ENABLED_PREFIX = "model_enabled:";

/** Prefix of the per-provider default enablement key
 * (`model_enabled_default:<provider>`). "0" means a model of the provider is
 * disabled unless explicitly enabled; absent means enabled, the legacy
 * default. Written when a provider's models are chosen for the first time. */
export const MODEL_ENABLED_DEFAULT_PREFIX = "model_enabled_default:";

/** Prefix of the per-model thinking-level key
 * (`model_thinking:<provider>:<model>`). */
export const MODEL_THINKING_PREFIX = "model_thinking:";

/** Prefix of the per-model provider option key
 * (`model_options:<provider>:<model>`), holding a JSON object of option
 * key to choice value (see shared/model-options.ts). */
export const MODEL_OPTIONS_PREFIX = "model_options:";

/** Model catalog of the ChatGPT subscription provider, as JSON of the
 * Model[] the authenticated account can use. The backend returns the list
 * per account, so it cannot live in the shared models.dev catalog; it is
 * fetched at login and read back on every start. */
export const CHATGPT_MODELS_KEY = "chatgpt_models";

/** Stable `ext_agent_host_id` of this installation for Sign in with
 * ChatGPT. Generated once (a `urn:uuid:` value) before the first sign-in and
 * reused for every registration on this host. */
export const CHATGPT_HOST_ID_KEY = "chatgpt_host_id";

/** A saved prompt registered by the user: `id` is the short identifier for
 * the slash command lookup (e.g. "translate"), `label` is the display name
 * shown in the menu, and `prompt` is the text inserted into the composer. */
export interface SavedPrompt {
  id: string;
  label: string;
  prompt: string;
}

/** What kind of payload the safety check judges; the record is keyed by
 * this plus the resolved cwd, so approvals never cross kinds or
 * directories. */
export type CommandSafetyKind = "bash" | "eval";

/** One recorded approval of the command safety check. `hash` (SHA-256 of
 * kind + resolved cwd + the exact command) is what later checks match
 * against; the raw command is never persisted — only this redacted display
 * form, so secrets inside commands (API keys, Authorization headers, ...)
 * stay out of the settings file and the settings UI. */
export interface CommandApproval {
  hash: string;
  kind: CommandSafetyKind;
  /** The resolved absolute working directory the command was approved in. */
  cwd: string;
  /** The command with secret values redacted, for display only. */
  command: string;
}

/** A global model preference (fast model / image analysis model): the
 * provider + model id pair stored as JSON under the keys above. */
export interface ModelPreference {
  provider: string;
  modelId: string;
}

/** Serialize a model preference for the settings store. */
export function serializeModelPreference(pref: ModelPreference): string {
  return JSON.stringify(pref);
}

/** Parse a stored model preference; undefined when unset, empty, or
 * malformed. */
export function parseModelPreference(
  raw: string | undefined | null,
): ModelPreference | undefined {
  const parsed = parseStoredJson<unknown>(raw);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    typeof (parsed as ModelPreference).provider === "string" &&
    typeof (parsed as ModelPreference).modelId === "string"
  ) {
    return parsed as ModelPreference;
  }
  return undefined;
}

/** Parse saved prompts from the settings store; an empty/missing/malformed
 * value returns an empty array. */
export function parseSavedPrompts(
  raw: string | undefined | null,
): SavedPrompt[] {
  const parsed = parseStoredJson<unknown>(raw);
  if (Array.isArray(parsed)) {
    return parsed.filter(
      (e): e is SavedPrompt =>
        typeof e === "object" &&
        e !== null &&
        typeof e.id === "string" &&
        e.id.length > 0 &&
        typeof e.label === "string" &&
        typeof e.prompt === "string",
    );
  }
  return [];
}

/** Serialize saved prompts for the settings store. */
export function serializeSavedPrompts(prompts: SavedPrompt[]): string {
  return JSON.stringify(prompts);
}

/** JSON of a stored setting value, or undefined when it is absent or
 * malformed (a hand-edited settings file must read as "unset", never as an
 * error: the caller then applies its documented default). */
function parseStoredJson<T>(raw: string | undefined | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/** Theme preference stored in settings; "system" follows the OS color
 * scheme. The resolved "light"|"dark" scheme is applied on the client. */
export type ThemeSetting = "light" | "dark" | "system";

/** Settings-table key holding the VAPID key pair Web Push signs with, as
 * JSON of the private JWK (the public half derives from it). It is a secret:
 * whoever holds it can send notifications that appear to come from this app
 * to every subscription stored beside it. Created on the first read of the
 * key endpoint, never at startup — a user who never enables notifications
 * has no secret written for them. */
export const PUSH_VAPID_KEY = "push_vapid";

/** Settings-table key holding the Web Push subscriptions (JSON array, see
 * shared/push.ts). An endpoint is a capability to notify that device, so the
 * generic settings surface neither reads nor writes this key. */
export const PUSH_SUBSCRIPTIONS_KEY = "push_subscriptions";

/** Frontend-safe shared helpers (see shared/mod.ts): pure functions and constants with no runtime dependencies (no db, no Node APIs), bundled into the browser client. */

/**
 * Reasoning-effort levels for a model. "off" disables thinking; the rest
 * scale the provider's reasoning effort (see ai/stream.ts).
 */
export type ThinkingLevel =
  "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Thinking levels weakest-first ("off" first). Single source of truth for
 * the strength order; the web thinking control sorts supported levels with
 * this, and `models/thinking.ts` sorts with it. The DISPLAY names live in the UI
 * catalogue (`common.thinking.*`), not here: the level ids are the wire
 * values, the labels are language-dependent. */
export const THINKING_LEVEL_ORDER: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** A way a provider's OAuth flow can sign a user in. The two are not
 * interchangeable: the browser flow finishes at a callback on the server
 * machine, the device code works from anywhere. */
export type ProviderLoginMethod = "browser" | "device_code";

/** Provider summary for pickers and lists. Shared by the server routes
 * (which build these) and the web UI (which renders them). */
export interface ProviderInfo {
  id: string;
  name: string;
  configured?: boolean;
  source?: string;
  /** The credential method the provider accepts. "oauth" providers get a
   * login flow in the settings UI instead of an API-key field. */
  authType?: ProviderAuthType;
  /** The account the credential names, when the provider reports one. */
  account?: string;
  /** Sign-in methods the OAuth flow supports, in the order the UI offers
   * them. Present exactly when `authType` is "oauth". */
  loginMethods?: readonly ProviderLoginMethod[];
  /** Whether the provider's stored credential can be exported for another
   * installation and imported there. Present only when it can. */
  credentialTransfer?: boolean;
  /** True when the provider was added by the user (OpenAI-compatible
   * custom provider) rather than built in or from env/models.json config. */
  userDefined?: boolean;
}

/** Credential method of a provider ("api_key" for API-key entry, "oauth"
 * for the subscription/login flow). Shared with the settings UI so it can
 * choose the right control. */
export type ProviderAuthType = "api_key" | "oauth";

/** APIs a user-defined OpenAI-compatible provider may use. Restricted to the
 * OpenAI-compatible surface (not the proprietary Anthropic / Google / AWS
 * protocols) so the endpoint contract the user is configuring actually
 * matches what the transport will send. The settings UI's picker and the
 * core's validation read this one list. */
export const ALLOWED_OPENAI_APIS = [
  "openai-completions",
  "openai-responses",
] as const;

/** One event a login flow notifies the UI about (device code, auth URL,
 * info, progress). Mirrors the minimal shape the web client needs to drive
 * the user through the OAuth flow; defined here rather than by a provider
 * SDK so the frontend bundle stays free of them. */
export type ProviderLoginEvent =
  | {
      type: "info";
      message: string;
      links?: { url: string; label?: string }[];
    }
  | { type: "auth_url"; url: string; instructions?: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { type: "progress"; message: string };

/** A prompt a login flow needs the user to answer; the UI renders the
 * matching input and posts the value back. */
export type ProviderLoginPrompt =
  | { type: "text"; message: string; placeholder?: string }
  | { type: "secret"; message: string; placeholder?: string }
  | {
      type: "select";
      message: string;
      options: { id: string; label: string; description?: string }[];
    }
  | { type: "manual_code"; message: string; placeholder?: string };

/** Polled snapshot of one in-flight login session (the server runs the
 * flow; the client polls until "done" / "error" / "cancelled"). */
export interface ProviderLoginSnapshot {
  sessionId: string;
  providerId: string;
  status: "starting" | "waiting" | "done" | "error" | "cancelled";
  /** Events in arrival order; the client renders new ones past the last
   * one it has seen. */
  events: ProviderLoginEvent[];
  /** The prompt awaiting an answer, if any. `id` is what the client posts
   * back to respond. */
  prompt?: ProviderLoginPrompt & { id: string };
  error?: string;
}

/** Model summary with enablement info, for pickers and the settings UI. */
export interface ModelInfo {
  id: string;
  name: string;
  contextWindow?: number;
  /** Largest prompt the provider accepts, when the catalog publishes one
   * (models.dev `limit.input`). Clients narrow the window by it wherever
   * they budget a prompt (see shared/context-usage.ts inputBudgetTokens). */
  maxInputTokens?: number;
  reasoning?: boolean;
  input?: string[];
  enabled?: boolean;
  /** Stored thinking level for this model ("off" when unset). */
  thinkingLevel?: ThinkingLevel;
  /** The thinking levels this model actually supports (at least ["off"]). */
  thinkingLevels?: ThinkingLevel[];
  /** Stored per-model provider option values, keyed by option key (see
   * shared/model-options.ts). Absent when none is set. */
  modelOptions?: Record<string, string>;
}

/** Where the active built-in model catalog came from. Mirrors the core's
 * `CatalogStatus` so the server routes and the web UI share one shape. */
export type CatalogSourceKind = "live" | "cache" | "snapshot";

export interface CatalogStatus {
  source: CatalogSourceKind;
  generatedAt?: string;
  lastCheckAt: number;
  error?: string;
}

import type {
  Model as DevModel,
  Provider as DevProvider,
  ProviderMap,
  ReasoningOption,
} from "@opencode-ai/models";
import snapshot from "@opencode-ai/models/snapshot";
import type {
  Model,
  ModelCompat,
  ModelThinkingLevel,
  Provider,
  ThinkingLevelMap,
} from "../ai/catalog.ts";
import type { Api } from "../domain/model.ts";

import { THINKING_LEVEL_ORDER } from "../shared/providers.ts";
import { buildProvider, envApiKeyAuth } from "./custom.ts";
import { directProviders } from "./direct-providers.ts";

/**
 * The built-in provider/model catalog, derived from models.dev (the
 * upstream metadata source, exposed by @opencode-ai/models) rather than
 * hand-curated here. This module only maps models.dev's metadata onto
 * Lumisca's Provider/Model shapes — the actual LLM calls go through the
 * Vercel AI SDK (see ai/lang-model.ts), which the app owns.
 *
 * The provider allow-list and the agent-model filter (tool calling + text
 * output — see `isAgentModel`) keep the pickers focused; models.dev still
 * supplies every provider/model's ids, names, limits, modalities and
 * reasoning flag.
 *
 * models.dev's provider-level `npm` names the @ai-sdk/* package a provider's
 * models are served through. Gateways such as OpenCode Go / Zen override it
 * per model to pick the wire protocol: Responses-only models are marked
 * @ai-sdk/openai (POSTed to /v1/responses), Anthropic-shape models
 * @ai-sdk/anthropic (/v1/messages), and the rest stay on the provider's
 * OpenAI-compatible /chat/completions surface. Bundled native packages map
 * to their Lumisca api; anything else is OpenAI-compatible.
 */

/** Providers exposed in the Lumisca picker. Edit to widen/narrow. */
export const DEV_PROVIDER_IDS: readonly string[] = [
  "openai",
  "anthropic",
  "google",
  "mistral",
  "deepinfra",
  "opencode",
  "opencode-go",
  "cline-pass",
  "commandcode",
  "orcarouter",
  "deepseek",
  "groq",
  "xai",
  "cerebras",
  "huggingface",
  "openrouter",
  "fireworks-ai",
  "modal",
  "cheaperinference",
  "opengateway",
  "openkodo",
  "baseten",
  "crusoe",
  "prime",
  "morph",
  "vercel",
  "vercel-token-pass",
  "cloudflare-workers-ai",
  "cloudflare-ai-gateway",
  "opendesign-go",
];

/** First-party providers with a native @ai-sdk/* package we install. A
 * model-level npm override selects the same transports (OpenCode Go / Zen). */
const NATIVE_AI_SDK = new Map<string, Api>([
  ["@ai-sdk/anthropic", "anthropic-messages"],
  ["@ai-sdk/google", "google-generative-ai"],
  ["@ai-sdk/mistral", "mistral-conversations"],
  ["@ai-sdk/azure", "azure-openai-responses"],
  ["@ai-sdk/amazon-bedrock", "bedrock-converse-stream"],
]);

/** The OpenCode gateway's provider ids (see DEV_PROVIDER_IDS): both serve
 * their models through endpoints with the same limits (see compatOf). */
const OPENCODE_GATEWAY_PROVIDER_ID = "opencode";
const OPENCODE_GO_PROVIDER_ID = "opencode-go";

/** The header OpenCode Go's managed inference requires on every request. */
const OPENCODE_GO_SESSION_HEADER = "x-opencode-session";

/** Gateways that expose Google's Gemini-native surface beside their
 * OpenAI-compatible one. models.dev publishes one OpenAI-compatible base URL
 * per gateway and no per-model npm, so every model would be called through
 * /chat/completions. A model this route matches goes through @ai-sdk/google
 * instead (see ai/lang-model.ts). The base URL already ends in `/models`
 * because @ai-sdk/google uses a model id containing a slash as the request
 * path verbatim: `google/gemini-3.5-flash` becomes
 * `<base>/google/gemini-3.5-flash:generateContent`. */
const GATEWAY_GEMINI_NATIVE: Record<
  string,
  { baseUrl: string; serves: (modelId: string) => boolean }
> = {
  orcarouter: {
    baseUrl: "https://api.orcarouter.ai/v1beta/models",
    // OrcaRouter's /v1/models lists supported_endpoint_types per model
    // (2026-11-29): every Gemini chat model carries "gemini" except Gemini 4
    // Argon, which the gateway serves over the OpenAI and Anthropic surfaces
    // only. TTS, image and embedding models never reach a session
    // (isAgentModel), so they need no exclusion here.
    serves: (modelId) =>
      modelId.startsWith("google/gemini-") &&
      !modelId.startsWith("google/gemini-4-argon"),
  },
};

/** The transport a gateway model must use instead of the provider's
 * OpenAI-compatible default, or undefined when it stays there. */
function geminiNativeRoute(
  providerId: string,
  modelId: string,
): { api: Api; baseUrl: string } | undefined {
  const gateway = GATEWAY_GEMINI_NATIVE[providerId];
  if (gateway === undefined || !gateway.serves(modelId)) return undefined;
  return { api: "google-generative-ai", baseUrl: gateway.baseUrl };
}

/** Base URLs for OpenAI-compatible providers whose models.dev entry does not
 * publish an `api` (they are served by native @ai-sdk packages that hardcode
 * the endpoint; the compatible transport needs it explicitly). */
const KNOWN_BASE_URLS: Record<string, string> = {
  deepinfra: "https://api.deepinfra.com/v1/openai",
  deepseek: "https://api.deepseek.com",
  groq: "https://api.groq.com/openai/v1",
  xai: "https://api.x.ai/v1",
  cerebras: "https://api.cerebras.ai/v1",
  vercel: "https://ai-gateway.vercel.sh/v1",
  "vercel-token-pass": "https://ai-gateway.vercel.sh/v1",
  "cloudflare-ai-gateway":
    "https://gateway.ai.cloudflare.com/v1/${CLOUDFLARE_ACCOUNT_ID}/${CLOUDFLARE_GATEWAY_ID:-default}/compat",
};

/** Providers whose models all take the gateway's OpenAI-compatible surface,
 * whatever transport models.dev names per model. Cloudflare AI Gateway's
 * unified endpoint accepts every model as provider/model. */
const OPENAI_COMPATIBLE_GATEWAYS = new Set(["cloudflare-ai-gateway"]);

/** Providers whose models.dev env list names a non-secret configuration
 * variable beside the key; only the key may resolve as the API key. */
const API_KEY_ENV_VARS: Record<string, readonly string[]> = {
  "cloudflare-workers-ai": ["CLOUDFLARE_API_KEY"],
  "cloudflare-ai-gateway": ["CLOUDFLARE_API_TOKEN"],
};

/** Map a models.dev provider/model to a Lumisca api string. */
function apiFor(
  providerId: string,
  providerNpm: string,
  m: Pick<DevModel, "provider">,
): Api {
  // First-party OpenAI stays on the app's default chat transport unless the
  // metadata explicitly marks the responses shape.
  if (providerId === "openai") {
    return m.provider?.shape === "responses"
      ? "openai-responses"
      : "openai-completions";
  }
  // A model-level npm override wins over its provider's npm: OpenCode Go /
  // Zen serve Responses-only, Anthropic-shape and chat models side by side,
  // and models.dev encodes the per-model SDK there.
  const npm = m.provider?.npm ?? providerNpm;
  const shape = m.provider?.shape;
  switch (npm) {
    case "@ai-sdk/anthropic":
    case "@ai-sdk/google":
    case "@ai-sdk/mistral":
    case "@ai-sdk/azure":
    case "@ai-sdk/amazon-bedrock":
      return NATIVE_AI_SDK.get(npm)!;
    case "@ai-sdk/openai":
      // @ai-sdk/openai drives both APIs; models.dev omits `shape` when the
      // SDK default applies (the Responses API).
      return shape === "completions"
        ? "openai-completions"
        : "openai-responses";
    default:
      // Unbundled / OpenAI-compatible packages (openai-compatible,
      // deepinfra, groq, ...) are chat-completions endpoints.
      return "openai-completions";
  }
}

/** Effort values a `{ type: "effort" }` reasoning option may list, as a
 * map from the models.dev value to the equivalent Lumisca thinking level.
 * "none" is the wire value for "thinking off". */
const EFFORT_LEVEL: Record<string, ModelThinkingLevel> = {
  none: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/** Every Lumisca thinking level, as the map's key space (the order does not
 * matter — `getSupportedThinkingLevels` filters the shared order). */
const ALL_LEVELS: readonly ModelThinkingLevel[] = THINKING_LEVEL_ORDER;

/**
 * Derive the per-model `thinkingLevelMap` from models.dev's
 * `reasoning_options`, which list the *exact* set of reasoning values a
 * model accepts:
 * - effort → each listed effort value (including "none" = off) maps to its
 *   Lumisca thinking level;
 * - toggle → off is accepted (the model can switch thinking off);
 * - budget_tokens → a discrete token budget, not a named effort level, so it
 *   contributes nothing.
 * Every level the model does not accept is mapped to `null` (unsupported) so
 * `getSupportedThinkingLevels` returns exactly the accepted set instead of
 * the shared provider defaults. A model with no recognized effort option
 * (no reasoning_options, or only budget_tokens) yields no map, keeping the
 * previous "provider defaults apply" behavior for those.
 */
function thinkingLevelMapFor(
  options: readonly ReasoningOption[] | undefined,
): ThinkingLevelMap | undefined {
  if (options === undefined || options.length === 0) return undefined;
  const accepted = new Map<ModelThinkingLevel, string>();
  let hasEffort = false;
  for (const option of options) {
    if (option.type === "effort") {
      hasEffort = true;
      for (const value of option.values) {
        // values is ReasoningEffort[], which includes null (disabled).
        if (value === null) {
          accepted.set("off", "none");
          continue;
        }
        const level = EFFORT_LEVEL[value];
        if (level !== undefined) accepted.set(level, value);
      }
    } else if (option.type === "toggle") {
      // "toggle" means thinking can be switched on/off, so off is accepted.
      accepted.set("off", "off");
    }
    // budget_tokens: a token budget, not a named effort — contributes nothing.
  }
  if (!hasEffort) return undefined;
  const map: ThinkingLevelMap = {};
  for (const level of ALL_LEVELS) {
    const wire = accepted.get(level);
    map[level] = wire === undefined ? null : wire;
  }
  return map;
}

/** Whether a models.dev model can serve as a Lumisca session model — the
 * only kind the pickers list. The agent loop drives every action through
 * tools, so a model without tool/function calling is unusable however well
 * it chats: embedding, transcription, prompt-guard and the older
 * completions-only models are the usual suspects. Text output is required
 * on top: an image/audio-only model has no reply to render. */
function isAgentModel(m: DevModel): boolean {
  if (m.tool_call !== true) return false;
  if (m.type === "realtime") return false;
  // The output rule is unchanged from before the tool-calling gate: a
  // model whose output modalities models.dev does not publish stays
  // eligible, one known to lack text does not.
  return m.modalities?.output?.includes("text") !== false;
}

/** Build a Lumisca Model from a models.dev Model entry. */
function toLumiscaModel(
  providerId: string,
  providerNpm: string,
  providerBaseUrl: string | undefined,
  m: DevModel,
): Model<Api> {
  const input = (m.modalities?.input ?? []).filter(
    (i): i is "text" | "image" => i === "text" || i === "image",
  );
  const cost =
    m.cost !== undefined && typeof m.cost === "object"
      ? {
          input: m.cost.input ?? 0,
          output: m.cost.output ?? 0,
          cacheRead: (m.cost as { cache_read?: number }).cache_read ?? 0,
          cacheWrite: (m.cost as { cache_write?: number }).cache_write ?? 0,
        }
      : undefined;
  const compatibleGateway = OPENAI_COMPATIBLE_GATEWAYS.has(providerId);
  const route = compatibleGateway
    ? undefined
    : geminiNativeRoute(providerId, m.id);
  const api = compatibleGateway
    ? "openai-completions"
    : (route?.api ?? apiFor(providerId, providerNpm, m));
  return {
    id: m.id,
    name: m.name,
    api,
    provider: providerId,
    baseUrl: compatibleGateway
      ? providerBaseUrl
      : (route?.baseUrl ?? m.provider?.api ?? providerBaseUrl),
    reasoning: m.reasoning,
    input: input.length > 0 ? input : ["text"],
    cost,
    contextWindow: m.limit?.context,
    maxInputTokens: m.limit?.input,
    maxTokens: m.limit?.output,
    headers: m.provider?.headers,
    thinkingLevelMap: thinkingLevelMapFor(m.reasoning_options),
    ...(compatOf(providerId, api, m) !== undefined
      ? { compat: compatOf(providerId, api, m) }
      : {}),
  };
}

/** The request-shape deviations a models.dev entry implies, as the transport
 * reads them (see ai/catalog.ts ModelCompat). Everything here is a property
 * of the endpoint the entry names, declared beside the catalog that knows it
 * rather than branched on inside `ai/`. */
function compatOf(
  providerId: string,
  api: Api,
  m: DevModel,
): ModelCompat | undefined {
  const compat: ModelCompat = {};
  // The SDK classifies a model as reasoning from its id alone, so a
  // Responses-API model on any other gateway is classified as non-reasoning
  // and its effort hint would be dropped silently. The app's catalog knows
  // better, so it says so (see ai/stream.ts reasoningForceOption).
  if (api === "openai-responses" || api === "azure-openai-responses") {
    compat.forceReasoning = true;
  }
  if (
    typeof m.interleaved === "object" &&
    m.interleaved.field === "reasoning_content"
  ) {
    compat.requiresReasoningContentOnAssistantMessages = true;
  }
  // The OpenCode gateway (Zen and Go) forwards tool messages to its upstream
  // over gRPC, which carries text parts only: a multi-part tool content is
  // rejected with a 400. Its models take their images in a user message
  // instead (see ai/lang-model.ts toolResultTakesImages).
  if (
    providerId === OPENCODE_GATEWAY_PROVIDER_ID ||
    providerId === OPENCODE_GO_PROVIDER_ID
  ) {
    compat.toolResultCarriesImages = false;
  }
  // OpenCode Go's managed-inference API requires a stable per-conversation
  // id on every request, under this header (mandatory since 2026-09-05 — see
  // vercel/ai#20271).
  if (providerId === OPENCODE_GO_PROVIDER_ID) {
    compat.sessionHeaderName = OPENCODE_GO_SESSION_HEADER;
  }
  return Object.keys(compat).length > 0 ? compat : undefined;
}

/** Build a Lumisca Provider from a models.dev provider (allow-listed),
 * exposing only the provider's agent models (`isAgentModel`).
 * Tolerates upstream field drift: a missing `name` falls back to the
 * provider id, a missing `env` to no env vars (stored credentials still
 * resolve — only ambient env auth is lost for that entry). `npm` stays
 * required for transport selection: without it the provider cannot be
 * routed, so the entry is dropped instead of guessed. */
function toLumiscaProvider(id: string, p: DevProvider): Provider | undefined {
  if (typeof p.npm !== "string" || p.npm.length === 0) return undefined;
  const baseUrl = p.api ?? KNOWN_BASE_URLS[id];
  const models = Object.values(p.models)
    .filter(isAgentModel)
    .map((m) => toLumiscaModel(id, p.npm, baseUrl, m));
  const name = typeof p.name === "string" && p.name.length > 0 ? p.name : id;
  const env = Array.isArray(p.env)
    ? p.env.filter((e): e is string => typeof e === "string")
    : [];
  const authEnv = API_KEY_ENV_VARS[id] ?? env;
  return buildProvider({
    id,
    name,
    baseUrl,
    auth: envApiKeyAuth(`${name} API key`, [...authEnv]),
    models,
  });
}

/** A single models.dev provider (allow-listed) by id, or undefined.
 * `source` defaults to the bundled snapshot; live/cached catalogs pass
 * their own provider map. */
export function builtinProvider(
  id: string,
  source: ProviderMap = snapshot.providers,
): Provider | undefined {
  if (id === VERCEL_TOKEN_PASS_PROVIDER_ID) {
    return vercelTokenPassProvider(source);
  }
  const p: DevProvider | undefined = source[id];
  if (p !== undefined) return toLumiscaProvider(id, p);
  return directProviders().find((provider) => provider.id === id);
}

/** Every models.dev provider in the allow-list, freshly constructed. */
export function builtinProviders(
  source: ProviderMap = snapshot.providers,
): Provider[] {
  return allBuiltinProviders(source);
}

/** Vercel Token Pass: the featured models of Vercel's AI Gateway
 * subscription, served through the same gateway with an AI Gateway
 * credential. Only the featured set is listed so a Token Pass-scoped key,
 * which rejects every other model with 403, never offers them. */
const VERCEL_TOKEN_PASS_PROVIDER_ID = "vercel-token-pass";
const VERCEL_TOKEN_PASS_MODEL_IDS: readonly string[] = [
  "moonshotai/kimi-k3",
  "moonshotai/kimi-k3.1-pro",
  "zai/glm-5.3",
  "zai/glm-5.3-flash",
  "deepseek/deepseek-v4.1-flash",
  "deepseek/deepseek-v4.1-flash-1017",
  "deepseek/deepseek-v4.1-flash-1214",
  "amazon/ergo-1.0",
];

function vercelTokenPassProvider(source: ProviderMap): Provider | undefined {
  const vercel = source.vercel;
  if (vercel === undefined) return undefined;
  const models: Record<string, DevModel> = {};
  for (const id of VERCEL_TOKEN_PASS_MODEL_IDS) {
    const model = vercel.models[id];
    if (model !== undefined) models[id] = model;
  }
  if (Object.keys(models).length === 0) return undefined;
  return toLumiscaProvider(VERCEL_TOKEN_PASS_PROVIDER_ID, {
    ...vercel,
    id: VERCEL_TOKEN_PASS_PROVIDER_ID,
    name: "Vercel Token Pass",
    models,
  });
}

/** Build Lumisca providers from a models.dev provider map (live, cached,
 * or the bundled snapshot). Only allow-listed providers are exposed, and
 * only their agent models (`isAgentModel`); the mapping (api/transport
 * selection) matches the snapshot path exactly so every source yields the
 * same shapes. Providers without routing metadata (`npm`) are skipped —
 * they cannot be served without guessing the transport. */
export function buildCatalogProviders(source: ProviderMap): Provider[] {
  const out: Provider[] = [];
  for (const id of DEV_PROVIDER_IDS) {
    if (id === VERCEL_TOKEN_PASS_PROVIDER_ID) {
      const tokenPass = vercelTokenPassProvider(source);
      if (tokenPass !== undefined) out.push(tokenPass);
      continue;
    }
    const p: DevProvider | undefined = source[id];
    if (p === undefined) continue;
    const built = toLumiscaProvider(id, p);
    if (built !== undefined) out.push(built);
  }
  return out;
}

/** Converted to Lumisca providers: the models.dev catalog plus the
 * hand-shipped ones models.dev does not list yet. */
export function allBuiltinProviders(source: ProviderMap): Provider[] {
  const out = buildCatalogProviders(source);
  const seen = new Set(out.map((p) => p.id));
  for (const provider of directProviders()) {
    if (!seen.has(provider.id)) out.push(provider);
  }
  return out;
}

/** DeepInfra (OpenAI-compatible marketplace) from models.dev. */
export function deepinfraProvider(): Provider {
  return builtinProvider("deepinfra")!;
}

/** ClinePass (Cline subscription, OpenAI-compatible) from models.dev. */
export function clinepassProvider(): Provider {
  return builtinProvider("cline-pass")!;
}

/** OpenCode Go from models.dev. */
export function opencodeGoProvider(): Provider {
  return builtinProvider("opencode-go")!;
}

/** CommandCode (Command Code's Provider API: one OpenAI- and
 * Anthropic-compatible gateway for its coding plans) from models.dev. Every
 * plan but Go can call it, and the key is the one the CLI uses
 * (`CMD_API_KEY`). */
export function commandcodeProvider(): Provider {
  return builtinProvider("commandcode")!;
}

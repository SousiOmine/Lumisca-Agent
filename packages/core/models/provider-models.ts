import type { Model, Provider } from "../ai/catalog.ts";
import type { Api } from "../domain/model.ts";
import { isRecord } from "../fs.ts";
import { withRequestTimeout } from "../shared/misc.ts";

/** One model the provider's own list API names. Only the fields the list
 * response carries are filled; the rest are inherited from the closest
 * catalog model when the entry is merged. */
export interface ListedModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: ("text" | "image")[];
  reasoning?: boolean;
  tools?: boolean;
}

/** Model ids that are clearly not chat models: the provider list endpoint
 * also names embedding, speech, image and video models, and a picker full
 * of those is worse than one that waits for models.dev metadata. */
const NON_CHAT_MODEL_ID =
  /(embed|bge-|rerank|whisper|transcrib|tts|speech|audio|realtime|moderation|dall-e|gpt-image|imagen|flux|sora|veo|video|guard|reward|classif|ocr)/i;

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function firstNumber(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = positiveNumber(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function modalities(
  record: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = record[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;
}

function inputModalities(
  entry: Record<string, unknown>,
): ("text" | "image")[] | undefined {
  const architecture = isRecord(entry.architecture)
    ? entry.architecture.input_modalities
    : undefined;
  const raw =
    (Array.isArray(architecture) ? architecture : undefined) ??
    modalities(entry, "input_modalities") ??
    (isRecord(entry.modalities)
      ? modalities(entry.modalities, "input")
      : undefined);
  if (raw === undefined) return undefined;
  const out = raw.filter(
    (item): item is "text" | "image" => item === "text" || item === "image",
  );
  return out.length > 0 ? out : undefined;
}

function outputOutputsText(entry: Record<string, unknown>): boolean {
  const architecture = isRecord(entry.architecture)
    ? entry.architecture.output_modalities
    : undefined;
  const raw =
    (Array.isArray(architecture) ? architecture : undefined) ??
    modalities(entry, "output_modalities") ??
    (isRecord(entry.modalities)
      ? modalities(entry.modalities, "output")
      : undefined);
  return raw === undefined || raw.includes("text");
}

function supportsTools(entry: Record<string, unknown>): boolean | undefined {
  if (typeof entry.tool_call === "boolean") return entry.tool_call;
  const params = entry.supported_parameters;
  if (Array.isArray(params)) {
    return params.includes("tools") || params.includes("function_calling");
  }
  if (isRecord(entry.capabilities)) {
    const capabilities = entry.capabilities;
    for (const key of ["tools", "tool_calling", "function_calling"]) {
      if (typeof capabilities[key] === "boolean")
        return capabilities[key] as boolean;
    }
  }
  return undefined;
}

function supportsReasoning(
  entry: Record<string, unknown>,
): boolean | undefined {
  if (typeof entry.reasoning === "boolean") return entry.reasoning;
  const params = entry.supported_parameters;
  if (Array.isArray(params)) {
    return params.includes("reasoning") || params.includes("include_reasoning");
  }
  if (isRecord(entry.capabilities)) {
    for (const key of ["reasoning", "thinking"]) {
      const value = entry.capabilities[key];
      if (typeof value === "boolean") return value;
    }
  }
  return undefined;
}

/** Parse the model list a provider serves at GET /models. Accepts the
 * OpenAI-style { data: [...] } and { models: [...] } wrappers and drops
 * entries that are not chat models or cannot be called as tools. */
export function parseProviderModelList(body: unknown): ListedModel[] {
  if (!isRecord(body)) return [];
  const entries = Array.isArray(body.data)
    ? body.data
    : Array.isArray(body.models)
      ? body.models
      : undefined;
  if (entries === undefined) return [];
  const out: ListedModel[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (
      typeof entry.type === "string" &&
      /embed|image|audio|video|tts|stt|rerank|moderation/i.test(entry.type)
    ) {
      continue;
    }
    const rawId =
      typeof entry.id === "string" && entry.id.length > 0
        ? entry.id
        : typeof entry.model === "string" && entry.model.length > 0
          ? entry.model
          : typeof entry.name === "string" && entry.name.length > 0
            ? entry.name
            : undefined;
    if (rawId === undefined) continue;
    const id = rawId.startsWith("models/")
      ? rawId.slice("models/".length)
      : rawId;
    if (seen.has(id) || NON_CHAT_MODEL_ID.test(id)) continue;
    if (!outputOutputsText(entry)) continue;
    const tools = supportsTools(entry);
    if (tools === false) continue;
    seen.add(id);
    const displayName =
      typeof entry.display_name === "string" && entry.display_name.length > 0
        ? entry.display_name
        : typeof entry.displayName === "string" && entry.displayName.length > 0
          ? entry.displayName
          : typeof entry.name === "string" &&
              entry.name !== rawId &&
              entry.name.length > 0
            ? entry.name
            : undefined;
    const top = isRecord(entry.top_provider) ? entry.top_provider : undefined;
    const contextWindow =
      firstNumber(entry, [
        "context_length",
        "context_window",
        "max_context_length",
        "max_model_len",
        "contextWindow",
      ]) ??
      (top !== undefined ? firstNumber(top, ["context_length"]) : undefined);
    const maxTokens =
      firstNumber(entry, [
        "max_output_tokens",
        "max_completion_tokens",
        "maxTokens",
      ]) ??
      (top !== undefined
        ? firstNumber(top, ["max_completion_tokens", "max_output_tokens"])
        : undefined);
    const input = inputModalities(entry);
    const reasoning = supportsReasoning(entry);
    out.push({
      id,
      ...(displayName !== undefined ? { name: displayName } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(tools !== undefined ? { tools } : {}),
    });
  }
  return out;
}

export const MODEL_LIST_TIMEOUT_MS = 5_000;

export type ProviderModelsFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Request a provider's own model list from GET <baseUrl>/models. */
export async function fetchProviderModelList(
  fetchFn: ProviderModelsFetch,
  baseUrl: string,
  headers: Record<string, string>,
  timeoutMs: number = MODEL_LIST_TIMEOUT_MS,
): Promise<ListedModel[]> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const response = await fetchFn(url, {
    headers: { accept: "application/json", ...headers },
    signal: withRequestTimeout(timeoutMs),
  });
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // The status is what matters.
    }
    throw new Error(
      `provider model list responded with status ${response.status}`,
    );
  }
  return parseProviderModelList(await response.json());
}

/** Build catalog models for the entries a provider's list endpoint adds.
 * A model that shares a prefix with an existing catalog model inherits its
 * API, modalities, limits and thinking map; otherwise the provider's
 * OpenAI-compatible default applies. Pricing is left unset because the
 * list endpoint does not carry it. */
export function discoveredModels(
  provider: Provider,
  entries: readonly ListedModel[],
): Model<Api>[] {
  const existing = provider.getModels();
  const existingIds = new Set(existing.map((m) => m.id));
  const templates = existing.filter((m) => m.api === "openai-completions");
  const fallback = templates[0];
  const out: Model<Api>[] = [];
  for (const entry of entries) {
    if (existingIds.has(entry.id)) continue;
    const lower = entry.id.toLowerCase();
    const base = [...existing]
      .filter((m) => lower.startsWith(m.id.toLowerCase()))
      .sort((a, b) => b.id.length - a.id.length)[0];
    const template = base ?? fallback;
    if (template === undefined) continue;
    const api = base?.api ?? "openai-completions";
    const contextWindow = entry.contextWindow ?? base?.contextWindow;
    const maxTokens = entry.maxTokens ?? base?.maxTokens;
    out.push({
      id: entry.id,
      name: entry.name ?? entry.id,
      api,
      provider: provider.id,
      baseUrl: base?.baseUrl ?? provider.baseUrl,
      reasoning: entry.reasoning ?? base?.reasoning ?? false,
      input: entry.input ?? base?.input ?? ["text"],
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(base?.maxInputTokens !== undefined
        ? { maxInputTokens: base.maxInputTokens }
        : {}),
      ...(base?.thinkingLevelMap !== undefined
        ? { thinkingLevelMap: base.thinkingLevelMap }
        : {}),
      ...(base?.compat !== undefined ? { compat: base.compat } : {}),
      ...(base?.headers !== undefined ? { headers: base.headers } : {}),
    });
  }
  return out;
}

/** A copy of the provider that also serves the discovered models. */
export function withDiscoveredModels(
  provider: Provider,
  models: readonly Model<Api>[],
): Provider {
  if (models.length === 0) return provider;
  const all = [...provider.getModels(), ...models];
  return {
    ...provider,
    getModels: () => all,
  };
}

import type { MessageKey } from "./i18n/mod.ts";

/** One choice of a per-model provider option. The empty value is the
 * provider's default: it is stored as none and never written to a request. */
export interface ModelOptionChoice {
  readonly value: string;
  readonly label: MessageKey;
}

/** A provider-specific request option chosen per model (OpenRouter's provider
 * sort, for example). `bodyPath` is the key path where the chosen value goes
 * in an OpenAI-compatible request body. */
export interface ModelOptionSpec {
  readonly key: string;
  readonly label: MessageKey;
  readonly choices: readonly ModelOptionChoice[];
  /** Keys to descend through the request body; the last one receives the
   * chosen value. */
  readonly bodyPath: readonly string[];
}

/** The per-model options each provider offers, in display order. The store,
 * the API validation and the settings UI read this one table, so another
 * provider's option needs no new plumbing. */
const PROVIDER_MODEL_OPTIONS: Readonly<
  Record<string, readonly ModelOptionSpec[]>
> = {
  openrouter: [
    {
      key: "sort",
      label: "settings.model.option.sort.label",
      choices: [
        { value: "", label: "settings.model.option.sort.default" },
        { value: "price", label: "settings.model.option.sort.price" },
        {
          value: "throughput",
          label: "settings.model.option.sort.throughput",
        },
        { value: "latency", label: "settings.model.option.sort.latency" },
      ],
      bodyPath: ["provider", "sort"],
    },
  ],
};

/** The options a provider offers for each of its models; empty when none. */
export function modelOptionsFor(
  providerId: string,
): readonly ModelOptionSpec[] {
  return PROVIDER_MODEL_OPTIONS[providerId] ?? [];
}

/** Write the stored values into an OpenAI-compatible request body, at each
 * option's bodyPath. Unknown keys, invalid choices and the default are
 * ignored. */
export function applyModelOptionsToBody(
  providerId: string,
  values: Readonly<Record<string, string>> | undefined,
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (values === undefined) return body;
  for (const spec of modelOptionsFor(providerId)) {
    const value = values[spec.key];
    if (value === undefined || value === "") continue;
    if (!spec.choices.some((choice) => choice.value === value)) continue;
    if (spec.bodyPath.length === 0) continue;
    let target = body;
    for (const key of spec.bodyPath.slice(0, -1)) {
      const next = target[key];
      if (typeof next !== "object" || next === null || Array.isArray(next)) {
        const created: Record<string, unknown> = {};
        target[key] = created;
        target = created;
      } else {
        target = next as Record<string, unknown>;
      }
    }
    target[spec.bodyPath[spec.bodyPath.length - 1]!] = value;
  }
  return body;
}

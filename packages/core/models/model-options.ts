import { CoreError } from "../errors.ts";
import { isRecord } from "../fs.ts";
import type { SettingsRepo } from "../settings/repo.ts";
import { modelOptionsFor } from "../shared/model-options.ts";
import { MODEL_OPTIONS_PREFIX } from "../shared/settings-keys.ts";

/** Per-model provider option values: option key → chosen value. Absent keys
 * mean the provider's default. */
export type ModelOptionValues = Record<string, string>;

function storageKey(providerId: string, modelId: string): string {
  return `${MODEL_OPTIONS_PREFIX}${providerId}:${modelId}`;
}

/**
 * The provider options chosen per model (e.g. OpenRouter's provider sort).
 * One settings row per model, holding a JSON object of option key to value.
 * Which providers offer which options is shared/model-options.ts's table; a
 * choice the provider no longer declares reads as unset.
 */
export class ModelOptionStore {
  constructor(private readonly settings: SettingsRepo) {}

  get(providerId: string, modelId: string): ModelOptionValues {
    return sanitize(
      providerId,
      this.settings.getJson<unknown>(storageKey(providerId, modelId)),
    );
  }

  /**
   * Validate a complete option map from a client and store it. The value
   * "" is the provider's default and is not stored; an all-default map
   * removes the settings row. Returns the stored values.
   */
  set(providerId: string, modelId: string, raw: unknown): ModelOptionValues {
    if (!isRecord(raw)) {
      throw new CoreError("options must be an object", "invalid");
    }
    const specs = modelOptionsFor(providerId);
    const values: ModelOptionValues = {};
    for (const [key, value] of Object.entries(raw)) {
      const spec = specs.find((option) => option.key === key);
      if (spec === undefined) {
        throw new CoreError(
          `Unknown option for ${providerId}: ${key}`,
          "invalid",
        );
      }
      if (typeof value !== "string") {
        throw new CoreError(`Option ${key} must be a string`, "invalid");
      }
      if (!spec.choices.some((choice) => choice.value === value)) {
        throw new CoreError(`Invalid value for ${key}: ${value}`, "invalid");
      }
      if (value !== "") values[key] = value;
    }
    const key = storageKey(providerId, modelId);
    if (Object.keys(values).length === 0) {
      this.settings.delete(key);
    } else {
      this.settings.setJson(key, values);
    }
    return values;
  }
}

function sanitize(providerId: string, raw: unknown): ModelOptionValues {
  if (!isRecord(raw)) return {};
  const values: ModelOptionValues = {};
  for (const spec of modelOptionsFor(providerId)) {
    const value = raw[spec.key];
    if (
      typeof value === "string" &&
      value !== "" &&
      spec.choices.some((choice) => choice.value === value)
    ) {
      values[spec.key] = value;
    }
  }
  return values;
}

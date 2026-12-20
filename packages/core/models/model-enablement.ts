import type { SettingsRepo } from "../settings/repo.ts";
import {
  MODEL_ENABLED_DEFAULT_PREFIX,
  MODEL_ENABLED_PREFIX,
} from "../shared/settings-keys.ts";

/**
 * Whether a model is offered in the UI's pickers.
 *
 * A model follows its provider's default unless a per-model row says
 * otherwise. Providers added before model selection existed default to
 * enabled (no row); a provider whose models were chosen after being added
 * stores "0" on MODEL_ENABLED_DEFAULT_PREFIX, so only explicitly enabled
 * models are offered and catalog refresh cannot turn new models on by
 * itself.
 */
export class ModelEnablement {
  constructor(private readonly settings: SettingsRepo) {}

  set(providerId: string, modelId: string, enabled: boolean): void {
    const key = keyOf(providerId, modelId);
    if (enabled === this.defaultEnabled(providerId)) {
      this.settings.delete(key);
    } else {
      this.settings.set(key, enabled ? "1" : "0");
    }
  }

  isEnabled(providerId: string, modelId: string): boolean {
    const stored = this.settings.get(keyOf(providerId, modelId));
    if (stored === "1") return true;
    if (stored === "0") return false;
    return this.defaultEnabled(providerId);
  }

  /** Replace the provider's enabled set: every other model of the provider
   * is disabled, including models added to the catalog later. */
  setEnabledModels(providerId: string, modelIds: readonly string[]): void {
    const prefix = keyOf(providerId, "");
    for (const key of this.settings.list().keys()) {
      if (key.startsWith(prefix)) this.settings.delete(key);
    }
    this.settings.set(defaultKeyOf(providerId), "0");
    for (const modelId of new Set(modelIds)) {
      this.settings.set(keyOf(providerId, modelId), "1");
    }
  }

  private defaultEnabled(providerId: string): boolean {
    return this.settings.get(defaultKeyOf(providerId)) !== "0";
  }
}

function keyOf(providerId: string, modelId: string): string {
  return `${MODEL_ENABLED_PREFIX}${providerId}:${modelId}`;
}

function defaultKeyOf(providerId: string): string {
  return `${MODEL_ENABLED_DEFAULT_PREFIX}${providerId}`;
}

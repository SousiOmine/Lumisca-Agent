import { errorMessage, modelOptionsFor } from "@lumisca/core/shared";
import { IconChevronRight } from "@tabler/icons-preact";
import { useMemo, useState } from "preact/hooks";
import { useT } from "../../i18n.ts";
import {
  matchesQuery,
  setModelEnabled,
  setModelOptions,
  useProviderModels,
} from "../../providers.ts";
import type { ModelInfo } from "../../types.ts";
import { Select } from "../Select.tsx";
import { Toggle } from "../SettingRow.tsx";
import { SettingsSection } from "./SettingsSection.tsx";

interface ProviderModels {
  providerId: string;
  providerName: string;
  models: ModelInfo[];
}

/** Settings → models: all models grouped by provider with toggle switches. */
export function ModelList() {
  const t = useT();
  const { providers, modelsByProvider, loading, error } = useProviderModels();
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [saveError, setSaveError] = useState<string | undefined>();

  const configured = useMemo(
    () => providers.filter((p) => p.configured !== false),
    [providers],
  );
  // Groups only for providers whose models have actually loaded: a failed
  // fetch (modelsByProvider empty) must not render empty groups.
  const providerModels: ProviderModels[] = useMemo(
    () =>
      configured
        .filter((p) => modelsByProvider.has(p.id))
        .map((p) => ({
          providerId: p.id,
          providerName: p.name,
          models: modelsByProvider.get(p.id) ?? [],
        })),
    [configured, modelsByProvider],
  );

  /** Persist a toggle. The helper writes the new value to the catalog store
   * before the request (and reverts it on failure), so the switch, the group
   * count and the model pickers all follow one source of truth — and the
   * value survives this list remounting (reopening the settings dialog). */
  const toggleModel = async (
    providerId: string,
    modelId: string,
    enabled: boolean,
  ) => {
    setSaveError(undefined);
    try {
      await setModelEnabled(providerId, modelId, enabled);
    } catch (e) {
      setSaveError(errorMessage(e));
    }
  };

  const toggleExpand = (providerId: string) => {
    setExpanded((prev) => ({ ...prev, [providerId]: !prev[providerId] }));
  };

  /** Persist one provider option of a model; the server validates the
   * choice and the catalog store applies the stored values. */
  const changeOption = async (
    providerId: string,
    model: ModelInfo,
    optionKey: string,
    value: string,
  ) => {
    setSaveError(undefined);
    try {
      await setModelOptions(providerId, model.id, {
        ...(model.modelOptions ?? {}),
        [optionKey]: value,
      });
    } catch (e) {
      setSaveError(errorMessage(e));
    }
  };

  const filtered = useMemo(() => {
    if (!search.trim()) return providerModels;
    return providerModels
      .map((pm) => ({
        ...pm,
        models: pm.models.filter((m) =>
          matchesQuery(
            [
              m.id,
              m.name,
              pm.providerId,
              pm.providerName,
              `${pm.providerId}/${m.id}`,
            ],
            search,
          ),
        ),
      }))
      .filter((pm) => pm.models.length > 0);
  }, [providerModels, search]);

  return (
    <SettingsSection
      title={t("settings.model.listTitle")}
      description={t("settings.model.listDescription")}
    >
      <input
        placeholder={t("settings.model.searchPlaceholder")}
        aria-label={t("settings.model.searchPlaceholder")}
        value={search}
        onChange={(e) => setSearch(e.currentTarget.value)}
      />

      {loading && <div className="faint-box">{t("common.loading")}</div>}

      {!loading && filtered.length === 0 && (
        <div className="faint-box">
          {configured.length === 0
            ? t("settings.model.noProviders")
            : t("settings.model.noMatch")}
        </div>
      )}

      <div className="model-groups">
        {filtered.map((pm) => {
          const isExpanded = expanded[pm.providerId] ?? false;
          // Enabled is the default; only a disabled model carries the flag.
          const enabledCount = pm.models.filter(
            (m) => m.enabled !== false,
          ).length;

          return (
            <div key={pm.providerId} className="model-group">
              <button
                type="button"
                className="model-group-header"
                aria-expanded={isExpanded}
                onClick={() => toggleExpand(pm.providerId)}
              >
                <IconChevronRight
                  size={14}
                  className={`model-group-chevron${
                    isExpanded ? " expanded" : ""
                  }`}
                />
                <span className="model-group-name">{pm.providerName}</span>
                <span className="model-group-count">
                  {enabledCount}/{pm.models.length}
                </span>
              </button>
              {isExpanded && (
                <div className="model-group-items">
                  {pm.models.map((m) => (
                    <div key={m.id} className="model-toggle-item">
                      <span className="model-toggle-name">
                        {m.name ?? m.id}
                      </span>
                      {modelOptionsFor(pm.providerId).map((spec) => (
                        <div key={spec.key} className="model-option">
                          <span className="model-option-label">
                            {t(spec.label)}
                          </span>
                          <Select
                            label={`${t(spec.label)}: ${m.name ?? m.id}`}
                            value={m.modelOptions?.[spec.key] ?? ""}
                            options={spec.choices.map((choice) => ({
                              value: choice.value,
                              label: t(choice.label),
                            }))}
                            onChange={(value) =>
                              void changeOption(
                                pm.providerId,
                                m,
                                spec.key,
                                value,
                              )
                            }
                          />
                        </div>
                      ))}
                      <Toggle
                        checked={m.enabled !== false}
                        onChange={(next) =>
                          toggleModel(pm.providerId, m.id, next)
                        }
                        label={m.name ?? m.id}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {error && <div className="error-text">{error.message}</div>}
      {saveError && (
        <div className="error-text">
          {t("settings.model.saveFailed", { error: saveError })}
        </div>
      )}
    </SettingsSection>
  );
}

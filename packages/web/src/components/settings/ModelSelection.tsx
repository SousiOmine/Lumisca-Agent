import { errorMessage, formatCompactTokens } from "@lumisca/core/shared";
import { useEffect, useMemo, useState } from "preact/hooks";
import { api } from "../../api.ts";
import { useT } from "../../i18n.ts";
import {
  filterByQuery,
  reloadCatalog,
  useProviderModels,
} from "../../providers.ts";
import { SettingsSubHeader } from "./SettingsSubHeader.tsx";

/**
 * Shown right after a provider is connected: pick which of its models are
 * offered in the pickers. Nothing starts enabled, and the choice is saved
 * as the provider's enabled set in one request.
 */
export function ModelSelection({
  providerId,
  onBack,
  onDone,
}: {
  providerId: string;
  onBack: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const { providers, modelsByProvider, loading, error } = useProviderModels("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>();

  const provider = providers.find((p) => p.id === providerId);
  const providerName = provider?.name ?? providerId;
  const models = useMemo(
    () => modelsByProvider.get(providerId) ?? [],
    [modelsByProvider, providerId],
  );
  const visible = useMemo(
    () => filterByQuery(models, search),
    [models, search],
  );

  // A newly added provider begins with no model enabled, including when the
  // reader leaves this screen without choosing any.
  useEffect(() => {
    let cancelled = false;
    setReady(false);
    api
      .setModelsEnabled(providerId, [])
      .then(() => {
        if (cancelled) return;
        setReady(true);
        reloadCatalog();
      })
      .catch((e) => {
        if (cancelled) return;
        setSaveError(errorMessage(e));
        setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [providerId]);

  const toggle = (modelId: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(modelId);
      else next.delete(modelId);
      return next;
    });
  };

  const save = async () => {
    setSaving(true);
    setSaveError(undefined);
    try {
      await api.setModelsEnabled(providerId, [...selected]);
      reloadCatalog();
      onDone();
    } catch (e) {
      setSaveError(errorMessage(e));
      setSaving(false);
    }
  };

  return (
    <>
      <SettingsSubHeader
        onBack={onBack}
        title={t("settings.modelSelect.title")}
      />
      <div className="stack-8">
        <p className="settings-note">
          {t("settings.modelSelect.description", { provider: providerName })}
        </p>
        <input
          placeholder={t("settings.model.searchPlaceholder")}
          aria-label={t("settings.model.searchPlaceholder")}
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
        {loading && <div className="faint-box">{t("common.loading")}</div>}
        {!loading && visible.length === 0 && (
          <div className="faint-box">
            {models.length === 0
              ? t("settings.modelSelect.noModels")
              : t("settings.model.noMatch")}
          </div>
        )}
        <div className="model-list" style={{ maxHeight: 360 }}>
          {visible.map((model) => {
            const checked = selected.has(model.id);
            const showId = model.name !== model.id;
            return (
              <label
                key={model.id}
                className={`model-item model-select-item${checked ? " selected" : ""}`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(e) => toggle(model.id, e.currentTarget.checked)}
                />
                <span className="model-id">{model.name ?? model.id}</span>
                {(showId || model.contextWindow !== undefined) && (
                  <span className="model-meta">
                    {showId && <span>{model.id}</span>}
                    {model.contextWindow !== undefined && (
                      <span>{formatCompactTokens(model.contextWindow)}</span>
                    )}
                  </span>
                )}
              </label>
            );
          })}
        </div>
        <p className="settings-note">{t("settings.modelSelect.hint")}</p>
        <div className="settings-actions">
          <button
            type="button"
            className="btn primary"
            onClick={() => void save()}
            disabled={!ready || saving || selected.size === 0}
          >
            {t("settings.modelSelect.save", { count: selected.size })}
          </button>
          <button
            type="button"
            className="btn"
            onClick={onDone}
            disabled={saving}
          >
            {t("settings.modelSelect.later")}
          </button>
        </div>
        {error && <div className="error-text">{error.message}</div>}
        {saveError && (
          <div className="error-text">
            {t("settings.model.saveFailed", { error: saveError })}
          </div>
        )}
      </div>
    </>
  );
}

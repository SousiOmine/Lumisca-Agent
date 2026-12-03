import { isAcpProviderId } from "@lumisca/core/shared";
import { IconPlugConnected, IconTerminal2 } from "@tabler/icons-preact";
import { useMemo, useState } from "preact/hooks";
import { useT } from "../../i18n.ts";
import { filterByQuery, useProviderModels } from "../../providers.ts";
import { SettingsSubHeader } from "./SettingsSubHeader.tsx";

/** Settings → add provider: searchable list of every known provider, plus
 * entries to add an arbitrary OpenAI-compatible provider or an ACP agent
 * by hand. */
export function AddProviderFlow({
  onSelect,
  onAddUser,
  onAddAcp,
  onBack,
}: {
  onSelect: (providerId: string) => void;
  onAddUser: () => void;
  /** Omitted where the screen has no ACP form to open (first-run setup). */
  onAddAcp?: () => void;
  onBack: () => void;
}) {
  const t = useT();
  const { providers } = useProviderModels("");
  const [search, setSearch] = useState("");

  // ACP harnesses are added through their own form, not by picking a
  // catalog provider.
  const visible = useMemo(
    () =>
      filterByQuery(providers, search).filter((p) => !isAcpProviderId(p.id)),
    [providers, search],
  );

  return (
    <>
      <SettingsSubHeader
        onBack={onBack}
        title={t("settings.provider.addProvider")}
      />
      <p className="settings-note">{t("settings.provider.selectToAdd")}</p>
      <input
        placeholder={t("settings.provider.searchPlaceholder")}
        aria-label={t("settings.provider.searchPlaceholder")}
        value={search}
        onChange={(e) => setSearch(e.currentTarget.value)}
      />
      <div className="model-list" style={{ maxHeight: 360 }}>
        {visible.map((p) => (
          <button
            key={p.id}
            type="button"
            className="model-item"
            onClick={() => onSelect(p.id)}
          >
            <span className="model-id">{p.name}</span>
            <span className="model-meta">{p.id}</span>
          </button>
        ))}
        {visible.length === 0 && (
          <div className="faint-box">{t("settings.provider.noMatch")}</div>
        )}
      </div>

      <p className="settings-note" style={{ marginTop: 12 }}>
        {t("settings.provider.notInList")}
      </p>
      <button type="button" className="btn" onClick={onAddUser}>
        <IconPlugConnected size={14} />
        {t("settings.provider.addCustomOpenAI")}
      </button>
      {onAddAcp !== undefined && (
        <button
          type="button"
          className="btn"
          style={{ marginLeft: 8 }}
          onClick={onAddAcp}
        >
          <IconTerminal2 size={14} />
          {t("settings.acp.add")}
        </button>
      )}
    </>
  );
}

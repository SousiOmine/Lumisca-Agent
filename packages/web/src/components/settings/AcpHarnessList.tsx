import type { Translator } from "@lumisca/core/shared";
import { IconPlus } from "@tabler/icons-preact";
import { useAcpHarnesses } from "../../acp.ts";
import { useT } from "../../i18n.ts";
import type { AcpHarnessStatus } from "../../types.ts";
import { ProviderRow } from "./ProviderRow.tsx";
import { SettingsSection } from "./SettingsSection.tsx";

/** The status word for one harness row. */
export function acpStatusLabel(
  status: AcpHarnessStatus,
  t: Translator,
): string {
  return status === "connected"
    ? t("settings.acp.statusConnected")
    : status === "error"
      ? t("settings.acp.statusError")
      : t("settings.acp.statusUnprobed");
}

/** Settings → プロバイダー: the ACP agents section under the AI provider
 * list. One row per harness: name, command, connection status and the
 * number of models the last probe cached. */
export function AcpHarnessList({
  onAdd,
  onOpen,
}: {
  onAdd: () => void;
  onOpen: (harnessId: string) => void;
}) {
  const t = useT();
  const { harnesses, error } = useAcpHarnesses();
  return (
    <SettingsSection
      title={t("settings.acp.sectionTitle")}
      divided
      action={
        <button type="button" className="btn" onClick={onAdd}>
          <IconPlus size={14} />
          {t("common.add")}
        </button>
      }
    >
      {error !== null && <p className="settings-note">{error}</p>}
      {harnesses.length === 0 && error === null && (
        <p className="settings-note">{t("settings.acp.noHarnesses")}</p>
      )}
      {harnesses.map((h) => (
        <ProviderRow
          key={h.id}
          name={h.name}
          status={`${acpStatusLabel(h.status, t)} · ${h.command} · ${t(
            "settings.acp.modelCount",
            { count: String(h.models.length) },
          )}`}
          onOpen={() => onOpen(h.id)}
        />
      ))}
    </SettingsSection>
  );
}

import { errorMessage, isDevinAcpCommand } from "@lumisca/core/shared";
import { IconCheck, IconRefresh, IconTrash } from "@tabler/icons-preact";
import { useState } from "preact/hooks";
import { useAcpHarnesses } from "../../acp.ts";
import { api } from "../../api.ts";
import { confirmAction } from "../../confirm.ts";
import { useT } from "../../i18n.ts";
import { Field } from "../Field.tsx";
import { Select } from "../Select.tsx";
import { acpStatusLabel } from "./AcpHarnessList.tsx";
import { SettingsSubHeader } from "./SettingsSubHeader.tsx";

/** Settings → one ACP agent: name and command (editable), the model list
 * and auth methods the last probe returned, the agent's other config
 * options as per-harness defaults, and refresh/delete. Env values never
 * come back from the server — the row shows key names only. */
export function AcpHarnessDetail({
  harnessId,
  onBack,
  onChanged,
}: {
  harnessId: string;
  onBack: () => void;
  /** After any mutation that the pickers must see (catalog, delete). */
  onChanged: () => void;
}) {
  const t = useT();
  const { harnesses, loaded } = useAcpHarnesses();
  const harness = harnesses.find((h) => h.id === harnessId);
  const [name, setName] = useState(harness?.name ?? "");
  const [command, setCommand] = useState(harness?.command ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  if (harness === undefined) {
    return (
      <>
        <SettingsSubHeader
          onBack={onBack}
          title={t("settings.acp.sectionTitle")}
        />
        {loaded && (
          <p className="settings-note">{t("settings.acp.notFound")}</p>
        )}
      </>
    );
  }

  const save = async (patch: Record<string, unknown>) => {
    setError(undefined);
    setBusy(true);
    try {
      await api.updateAcpHarness(harness.id, patch);
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    setError(undefined);
    setBusy(true);
    try {
      await api.probeAcpHarness(harness.id);
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirmAction(t("settings.acp.deleteConfirm"))) return;
    setBusy(true);
    try {
      await api.deleteAcpHarness(harness.id);
      onChanged();
      onBack();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <>
      <SettingsSubHeader onBack={onBack} title={harness.name}>
        {acpStatusLabel(harness.status, t)}
      </SettingsSubHeader>
      <div className="settings-pane" style={{ gap: 10 }}>
        {harness.status === "error" && harness.error !== undefined && (
          <div className="error-text">
            {t("settings.acp.probeFailed", { error: harness.error })}
          </div>
        )}

        <Field label={t("settings.acp.nameLabel")}>
          <input
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            onBlur={() => {
              const next = name.trim();
              if (next !== "" && next !== harness.name)
                void save({ name: next });
            }}
          />
        </Field>
        <Field label={t("settings.acp.commandLabel")}>
          <input
            value={command}
            onChange={(e) => setCommand(e.currentTarget.value)}
            onBlur={() => {
              const next = command.trim();
              if (next !== "" && next !== harness.command)
                void save({ command: next });
            }}
          />
          <p className="settings-note">
            {[harness.command, ...harness.args].join(" ")}
            {harness.envKeys.length > 0 &&
              ` · ${t("settings.acp.envKeysLabel")}: ${harness.envKeys.join(", ")}`}
            {` · ${
              harness.placement === "server"
                ? t("settings.acp.placementServer")
                : t("settings.acp.placementAgent")
            }`}
          </p>
        </Field>

        {(harness.auth !== undefined || harness.authMethods.length > 0) && (
          <div>
            <p className="settings-note">{t("settings.acp.authTitle")}</p>
            {harness.auth !== undefined && (
              <p className="settings-note">
                {harness.auth.state === "signed-in"
                  ? t("settings.acp.authSignedIn")
                  : harness.auth.state === "signed-out"
                    ? t("settings.acp.authSignedOut")
                    : t("settings.acp.authUnknown")}
                {harness.auth.detail !== "" && ` · ${harness.auth.detail}`}
              </p>
            )}
            {harness.auth?.state === "signed-out" ? (
              <p className="settings-note">
                {isDevinAcpCommand(harness.command)
                  ? t("settings.acp.authSignInHint")
                  : t("settings.acp.authSignInGeneric")}
              </p>
            ) : (
              (harness.auth === undefined ||
                harness.auth.state === "unknown") &&
              harness.authMethods.length > 0 && (
                <p className="settings-note">
                  {harness.authMethods.map((a) => a.name).join(" · ")}
                </p>
              )
            )}
          </div>
        )}

        <div>
          <p className="settings-note">
            {t("settings.acp.modelsTitle")} (
            {t("settings.acp.modelCount", {
              count: String(harness.models.length),
            })}
            )
          </p>
          {harness.models.length === 0 ? (
            <p className="settings-note">{t("settings.acp.noModels")}</p>
          ) : (
            <div className="model-list" style={{ maxHeight: 240 }}>
              {harness.models.map((m) => (
                <div key={m.id} className="model-item">
                  <span className="model-id">{m.name}</span>
                  <span className="model-meta">
                    {m.id}
                    {m.image ? ` · ${t("settings.acp.modelImage")}` : ""}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {harness.modes !== undefined &&
          harness.modes.availableModes.length > 0 && (
            <div>
              <p className="settings-note">{t("settings.acp.modesTitle")}</p>
              <p className="settings-note">
                {harness.modes.availableModes.map((o) => o.name).join(" · ")}
              </p>
            </div>
          )}

        {harness.configOptions.length > 0 && (
          <div style={{ display: "grid", gap: 10 }}>
            <p className="settings-note">{t("settings.acp.defaultsTitle")}</p>
            {harness.configOptions.map((opt) => (
              <Field key={opt.id} label={opt.name}>
                <Select
                  label={opt.name}
                  block
                  value={
                    harness.configDefaults[opt.id] ?? opt.currentValue ?? ""
                  }
                  options={opt.values.map((o) => ({
                    value: o.value,
                    label: o.name,
                    ...(o.description ? { description: o.description } : {}),
                  }))}
                  onChange={(value) =>
                    void save({
                      configDefaults: {
                        ...harness.configDefaults,
                        [opt.id]: value,
                      },
                    })
                  }
                />
              </Field>
            ))}
          </div>
        )}

        {error && <div className="error-text">{error}</div>}
      </div>
      <div className="modal-actions">
        <button
          type="button"
          className="btn danger"
          onClick={remove}
          disabled={busy}
        >
          <IconTrash size={14} /> {t("common.delete")}
        </button>
        <button type="button" className="btn" onClick={refresh} disabled={busy}>
          <IconRefresh size={14} />
          {busy ? t("settings.acp.probeRunning") : t("settings.acp.refresh")}
        </button>
        <button type="button" className="btn primary" onClick={onBack}>
          <IconCheck size={14} /> {t("common.close")}
        </button>
      </div>
    </>
  );
}

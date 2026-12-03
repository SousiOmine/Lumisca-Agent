import { errorMessage } from "@lumisca/core/shared";
import { IconCheck, IconPlus, IconTrash } from "@tabler/icons-preact";
import { useState } from "preact/hooks";
import { api } from "../../api.ts";
import { useT } from "../../i18n.ts";
import type { AcpHarnessView, AcpPlacement } from "../../types.ts";
import { Field } from "../Field.tsx";
import { Select } from "../Select.tsx";
import { SettingsSubHeader } from "./SettingsSubHeader.tsx";

interface EnvRow {
  key: string;
  value: string;
}

/** Settings → add ACP agent: the create form. Submitting registers the
 * harness and probes it on the server; the result (models found or the
 * failure the agent reported) is shown inline — the same outcome the
 * detail view's refresh button produces. */
export function AcpHarnessForm({
  onBack,
  onDone,
}: {
  onBack: () => void;
  /** Called with the created harness after a completed submit (probe
   * success or stored failure — the record exists either way). */
  onDone: (harness: AcpHarnessView) => void;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [envRows, setEnvRows] = useState<EnvRow[]>([]);
  const [placement, setPlacement] = useState<AcpPlacement>("agent");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [result, setResult] = useState<AcpHarnessView | undefined>();

  const submit = async () => {
    setError(undefined);
    const env: Record<string, string> = {};
    for (const row of envRows) {
      if (row.key.trim() === "") continue;
      if (row.key in env) {
        setError(t("settings.acp.duplicateEnv", { name: row.key }));
        return;
      }
      env[row.key] = row.value;
    }
    const args = argsText
      .split("\n")
      .map((a) => a.trim())
      .filter((a) => a !== "");
    setBusy(true);
    try {
      const { harness } = await api.createAcpHarness({
        name: name.trim(),
        command: command.trim(),
        ...(args.length ? { args } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        placement,
      });
      setResult(harness);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (result !== undefined) {
    const ok = result.status === "connected";
    return (
      <>
        <SettingsSubHeader onBack={() => onDone(result)} title={result.name} />
        <div className="settings-pane" style={{ gap: 10 }}>
          {ok ? (
            <p className="settings-note">
              {t("settings.acp.probeOk", {
                count: String(result.models.length),
              })}
            </p>
          ) : (
            <div className="error-text">
              {t("settings.acp.probeFailed", { error: result.error ?? "" })}
            </div>
          )}
          {result.models.length > 0 && (
            <div className="model-list" style={{ maxHeight: 240 }}>
              {result.models.map((m) => (
                <div key={m.id} className="model-item">
                  <span className="model-id">{m.name}</span>
                  <span className="model-meta">{m.id}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="modal-actions">
          <button
            type="button"
            className="btn primary"
            onClick={() => onDone(result)}
          >
            <IconCheck size={14} /> {t("common.close")}
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <SettingsSubHeader onBack={onBack} title={t("settings.acp.addTitle")} />
      <div className="settings-pane" style={{ gap: 10 }}>
        <Field label={t("settings.acp.nameLabel")}>
          <input
            placeholder="Devin"
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
          />
        </Field>
        <Field label={t("settings.acp.commandLabel")}>
          <input
            placeholder="devin"
            value={command}
            onChange={(e) => setCommand(e.currentTarget.value)}
          />
          <p className="settings-note">{t("settings.acp.commandHint")}</p>
        </Field>
        <Field label={t("settings.acp.argsLabel")}>
          <textarea
            rows={2}
            placeholder={"acp"}
            value={argsText}
            onChange={(e) => setArgsText(e.currentTarget.value)}
          />
          <p className="settings-note">{t("settings.acp.argsHint")}</p>
        </Field>
        <div>
          <p className="settings-note">{t("settings.acp.envHint")}</p>
          {envRows.map((row, i) => (
            <div key={i} style={{ display: "flex", gap: 6, marginBottom: 6 }}>
              <input
                placeholder={t("settings.acp.envNamePlaceholder")}
                aria-label={t("settings.acp.envNamePlaceholder")}
                value={row.key}
                onChange={(e) =>
                  setEnvRows((cur) =>
                    cur.map((r, j) =>
                      j === i ? { ...r, key: e.currentTarget.value } : r,
                    ),
                  )
                }
                style={{ flex: 1 }}
              />
              <input
                type="password"
                placeholder={t("settings.acp.envValuePlaceholder")}
                aria-label={t("settings.acp.envValuePlaceholder")}
                value={row.value}
                onChange={(e) =>
                  setEnvRows((cur) =>
                    cur.map((r, j) =>
                      j === i ? { ...r, value: e.currentTarget.value } : r,
                    ),
                  )
                }
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn small"
                aria-label={t("common.delete")}
                onClick={() =>
                  setEnvRows((cur) => cur.filter((_, j) => j !== i))
                }
              >
                <IconTrash size={14} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="btn small"
            onClick={() =>
              setEnvRows((cur) => [...cur, { key: "", value: "" }])
            }
          >
            <IconPlus size={14} /> {t("settings.acp.addEnv")}
          </button>
        </div>
        <Field label={t("settings.acp.placementLabel")}>
          <Select<AcpPlacement>
            label={t("settings.acp.placementLabel")}
            value={placement}
            block
            options={[
              {
                value: "agent",
                label: t("settings.acp.placementAgent"),
                description: t("settings.acp.placementAgentDesc"),
              },
              {
                value: "server",
                label: t("settings.acp.placementServer"),
                description: t("settings.acp.placementServerDesc"),
              },
            ]}
            onChange={setPlacement}
          />
          <p className="settings-note">{t("settings.acp.placementHint")}</p>
        </Field>
        {error && <div className="error-text">{error}</div>}
      </div>
      <div className="modal-actions">
        <button
          type="button"
          className="btn primary"
          onClick={submit}
          disabled={busy || name.trim() === "" || command.trim() === ""}
        >
          <IconCheck size={14} />
          {busy ? t("settings.acp.probeRunning") : t("common.add")}
        </button>
      </div>
    </>
  );
}

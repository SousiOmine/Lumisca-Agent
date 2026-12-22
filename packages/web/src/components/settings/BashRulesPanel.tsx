import {
  BASH_APPROVAL_RULES_KEY,
  BASH_RULES_MAX_CHARS,
  DEFAULT_BASH_RULES,
  errorMessage,
  parseBashRules,
} from "@lumisca/core/shared";
import { useEffect, useState } from "preact/hooks";
import { useSaveAction, useSavedNotice } from "../../hooks/useSave.ts";
import { useT } from "../../i18n.ts";
import { settingsStore, useSettings } from "../../settingsStore.ts";
import { SettingsSection } from "./SettingsSection.tsx";

/**
 * Settings → セキュリティ: the bash approval rules. One rule per line
 * (`allow`, `ask` or `deny` and a pattern; `otherwise` for the rest).
 * An allowed command runs, a denied one never runs, and an asked one waits
 * for the user's answer on a card in the conversation. An unset or blank
 * text leaves the gate off.
 *
 * The text is read by the session's agents on every command, so saving it
 * applies at once with no session rebuild. The lines the parser cannot read
 * are listed while typing; the gate skips them exactly as the parser does.
 */
export function BashRulesPanel() {
  const t = useT();
  const settings = useSettings();
  const loaded = settings.loaded;
  const stored = settings.values[BASH_APPROVAL_RULES_KEY] ?? "";
  const [text, setText] = useState(stored);
  const [seeded, setSeeded] = useState(false);
  const { saving, error, save } = useSaveAction(errorMessage);
  const { saved, flash } = useSavedNotice();

  useEffect(() => {
    if (!loaded || seeded) return;
    setSeeded(true);
    setText(stored);
  }, [loaded, seeded, stored]);

  const problems = parseBashRules(text).problems;
  const dirty = text !== stored;

  const persist = () => {
    void save(async () => {
      await settingsStore.set(BASH_APPROVAL_RULES_KEY, text);
      flash();
    });
  };

  return (
    <SettingsSection
      title={t("settings.bashRules.title")}
      description={t("settings.bashRules.description")}
    >
      <div className="bash-rules-editor">
        <textarea
          className="bash-rules-text mono"
          value={text}
          rows={10}
          maxLength={BASH_RULES_MAX_CHARS}
          spellcheck={false}
          disabled={!loaded}
          aria-label={t("settings.bashRules.title")}
          placeholder={DEFAULT_BASH_RULES}
          onChange={(e) => setText(e.currentTarget.value)}
        />
        <p className="settings-note">{t("settings.bashRules.inactive")}</p>
        {problems.length > 0 && (
          <p className="settings-warning" role="status">
            {t("settings.bashRules.problems", {
              lines: problems.map((problem) => problem.line).join(", "),
            })}
          </p>
        )}
        {error && (
          <p className="error-text" role="alert">
            {t("settings.security.operationFailed", { error })}
          </p>
        )}
        <div className="settings-actions">
          <button
            type="button"
            className="btn small"
            disabled={saving || text === DEFAULT_BASH_RULES}
            onClick={() => setText(DEFAULT_BASH_RULES)}
          >
            {t("settings.bashRules.defaults")}
          </button>
          <button
            type="button"
            className="btn primary small"
            disabled={saving || !loaded || !dirty}
            onClick={persist}
          >
            {saving ? t("common.saving") : t("common.save")}
          </button>
          {!saving && saved && (
            <span className="settings-saved" role="status">
              {t("common.saved")}
            </span>
          )}
        </div>
      </div>
    </SettingsSection>
  );
}

import { LOCALES } from "@lumisca/core/shared";
import type { UpdateControls } from "../../hooks/useUpdateStatus.ts";
import { useT } from "../../i18n.ts";
import type { Locale } from "../../types.ts";
import { Select } from "../Select.tsx";
import { SettingRow } from "../SettingRow.tsx";
import { LANGUAGE_OPTION_KEYS } from "./language-options.ts";
import { UpdateSection } from "./UpdateSection.tsx";

interface OverviewPanelProps {
  /** The updater's state and actions, passed to the section as they are. */
  update: UpdateControls;
  language: Locale;
  languageError: string | null;
  onLanguageChange: (language: Locale) => void;
}

/**
 * Settings → 概要: which server this page is served by, what it runs, and the
 * one value that reaches both the server and the screen.
 *
 * The language is here because the server reads it when a session starts;
 * the sentence under the row says that it also changes the screen, which is
 * the
 * coupling this page has to admit rather than hide. The server's address is
 * in the navigation heading, not here: one fact, one place.
 *
 * The updater is the server's own. When the desktop shell answers instead,
 * the app owns the running program and the update lives on the device's app
 * page; this page says so rather than drawing a toggle over a program it
 * cannot update.
 */
export function OverviewPanel({
  update,
  language,
  languageError,
  onLanguageChange,
}: OverviewPanelProps) {
  const t = useT();

  return (
    <div className="settings-pane">
      <SettingRow
        label={t("settings.language.label")}
        description={t("settings.language.description")}
      >
        <Select
          label={t("settings.language.label")}
          value={language}
          options={LOCALES.map((locale) => ({
            value: locale,
            label: t(LANGUAGE_OPTION_KEYS[locale]),
          }))}
          onChange={onLanguageChange}
        />
      </SettingRow>
      {languageError && (
        <p className="error-text" role="alert">
          {t("settings.language.saveFailed", { error: languageError })}
        </p>
      )}

      {update.source === "shell" ? (
        <p className="settings-note">{t("settings.overview.managedByApp")}</p>
      ) : (
        <UpdateSection update={update} />
      )}
    </div>
  );
}

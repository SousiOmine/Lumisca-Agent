import { IconCheck, IconSettings } from "@tabler/icons-preact";
import { useT } from "../i18n.ts";

/** One row of any model picker (chat models and speech-to-text models share
 * the list; only the source of the rows and the meta line differ). */
export interface PickerRow {
  provider: string;
  providerName: string;
  modelId: string;
  /** Shown as the row's title (hover tooltip); the id is the label. */
  modelName?: string;
  /** A short line at the right end of the row (e.g. the context window). */
  meta?: string;
}

/** One section of the list: the recent picks, or one provider's models. */
export interface PickerGroup {
  key: string;
  kind: "recent" | "provider";
  /** Heading text; empty for the recent section (its title comes from the
   * catalogue). */
  title: string;
  rows: PickerRow[];
}

export interface ModelPickerListProps {
  /** The model in effect, or null when the caller's subject has none. */
  value: { provider: string; modelId: string } | null;
  query: string;
  onQueryChange: (query: string) => void;
  groups: PickerGroup[];
  loading: boolean;
  /** Shown when the list is empty and not loading. */
  emptyText: string | null;
  searchPlaceholder: string;
  onSelect: (row: PickerRow) => void;
  onOpenSettings?: () => void;
}

/**
 * The model picker's one column — search field, recent picks, one section
 * per provider — shared by the chat-model picker and the voice-input (ASR)
 * model picker. The parent supplies the rows and how they are filtered, so
 * both kinds keep the same layout, names and behaviour.
 */
export function ModelPickerList({
  value,
  query,
  onQueryChange,
  groups,
  loading,
  emptyText,
  searchPlaceholder,
  onSelect,
  onOpenSettings,
}: ModelPickerListProps) {
  const t = useT();
  const isCurrent = (row: PickerRow): boolean =>
    value?.provider === row.provider && value.modelId === row.modelId;
  return (
    <div className="model-picker">
      <input
        className="mp-model-search"
        placeholder={searchPlaceholder}
        aria-label={searchPlaceholder}
        value={query}
        onInput={(e) => onQueryChange(e.currentTarget.value)}
      />
      {loading && <div className="mp-loading">{t("common.loading")}</div>}
      <div className="mp-model-list">
        {groups.map((group) => (
          <div className="mp-group" key={group.key}>
            <div className="mp-group-head">
              {group.kind === "recent"
                ? t("chrome.modelPicker.recent")
                : group.title}
            </div>
            {group.rows.map((row) => (
              <button
                key={`${row.provider}/${row.modelId}`}
                type="button"
                className={`mp-model${isCurrent(row) ? " selected" : ""}`}
                title={row.modelName || row.modelId}
                onClick={() => onSelect(row)}
              >
                <span className="mp-model-id">
                  {group.kind === "recent"
                    ? `${row.provider}/${row.modelId}`
                    : row.modelId}
                </span>
                {row.meta !== undefined && (
                  <span className="mp-model-meta">{row.meta}</span>
                )}
                {isCurrent(row) && <IconCheck size={14} className="mp-check" />}
              </button>
            ))}
          </div>
        ))}
        {emptyText !== null && !loading && groups.length === 0 && (
          <div className="mp-empty">{emptyText}</div>
        )}
      </div>
      <ManageRow onOpenSettings={onOpenSettings} />
    </div>
  );
}

/** The foot of the panel: the way to the provider settings. */
export function ManageRow({
  onOpenSettings,
}: {
  onOpenSettings?: (() => void) | undefined;
}) {
  const t = useT();
  if (onOpenSettings === undefined) return null;
  return (
    <button type="button" className="mp-manage" onClick={onOpenSettings}>
      <IconSettings size={14} />
      <span>{t("chrome.modelPicker.settingsLink")}</span>
    </button>
  );
}

import type { AsrProvidersView } from "@lumisca/core/shared";
import { useEffect, useMemo, useState } from "preact/hooks";
import { api } from "../api.ts";
import { buildAsrModelList } from "../asr-model-groups.ts";
import { useT } from "../i18n.ts";
import { recentModels, rememberRecentModel } from "../recentModels.ts";
import { ModelPickerList, type PickerRow } from "./ModelPickerList.tsx";

/** localStorage scope for the voice-input model recents: the chat-model
 * picker stores its picks under peer ids, so "asr" cannot collide. */
const ASR_RECENT_SCOPE = "asr";

export interface AsrModelPickerProps {
  value: { provider: string; modelId: string } | null;
  onSelect: (provider: string, modelId: string) => void;
  onClose: () => void;
  onOpenSettings?: () => void;
}

/**
 * The voice-input (speech-to-text) model picker. It shares the list layout
 * and search with the chat-model picker (ModelPickerList) but takes its rows
 * from the ASR provider table instead of the chat model catalog.
 */
export function AsrModelPicker({
  value,
  onSelect,
  onClose,
  onOpenSettings,
}: AsrModelPickerProps) {
  const t = useT();
  const [view, setView] = useState<AsrProvidersView | null>(null);
  const [error, setError] = useState(false);
  const [search, setSearch] = useState("");
  const [recent] = useState(() => recentModels(ASR_RECENT_SCOPE));

  useEffect(() => {
    let cancelled = false;
    api
      .getAsrProviders()
      .then((next) => {
        if (!cancelled) setView(next);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const providers = useMemo(() => {
    if (view === null) return [];
    const configured = view.providers.filter((p) => p.configured);
    const currentId = value?.provider;
    if (currentId && !configured.some((p) => p.id === currentId)) {
      const existing = view.providers.find((p) => p.id === currentId);
      return [
        ...configured,
        existing ?? {
          id: currentId,
          name: currentId,
          kind: "remote" as const,
          configured: false,
          models: [],
        },
      ];
    }
    return configured;
  }, [view, value?.provider]);

  const list = useMemo(
    () =>
      buildAsrModelList({
        providers,
        current: value,
        recent,
        query: search,
      }),
    [providers, value, recent, search],
  );

  if (error) {
    return (
      <div className="mp-notice">
        <div className="error-text">{t("chrome.modelPicker.asrLoadError")}</div>
      </div>
    );
  }

  const selectRow = (row: PickerRow) => {
    rememberRecentModel(ASR_RECENT_SCOPE, row.provider, row.modelId);
    onSelect(row.provider, row.modelId);
    onClose();
  };

  return (
    <ModelPickerList
      value={value}
      query={search}
      onQueryChange={setSearch}
      groups={list.groups}
      loading={view === null}
      emptyText={
        list.empty && view !== null
          ? search.trim() !== ""
            ? t("chrome.modelPicker.noMatch")
            : list.total === 0
              ? t("chrome.modelPicker.noAsrModels")
              : t("chrome.modelPicker.noMatch")
          : null
      }
      searchPlaceholder={t("chrome.modelPicker.search")}
      onSelect={selectRow}
      onOpenSettings={onOpenSettings}
    />
  );
}

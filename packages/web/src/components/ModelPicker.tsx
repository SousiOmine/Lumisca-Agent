import { formatModelMeta, type Translator } from "@lumisca/core/shared";
import { useMemo, useState } from "preact/hooks";
import { useT } from "../i18n.ts";
import {
  buildModelList,
  type ModelPickerList as ModelPickerListResult,
  type ModelPickerRow,
} from "../model-groups.ts";
import { useProviderModels } from "../providers.ts";
import { recentModels, rememberRecentModel } from "../recentModels.ts";
import type { ModelInfo } from "../types.ts";
import {
  ManageRow,
  ModelPickerList,
  type PickerGroup,
  type PickerRow,
} from "./ModelPickerList.tsx";

export interface ModelPickerProps {
  /** The model in effect, or null when the caller's subject has none (the
   * picker then opens on the providers' sections with no row marked). */
  value: { provider: string; modelId: string } | null;
  /** Only show models the user enabled in settings. Default true. */
  enabledOnly?: boolean;
  /** Only show models that accept image input. Used by the image-analysis
   * model picker, where a text-only model would be useless. */
  imageOnly?: boolean;
  /** Peer owning the session ("" = this server). When set, the provider
   * and model lists come from that peer, so remote sessions switch models
   * against the machine that runs the agent. */
  peerId?: string;
  /** Called with the selected model; the ModelInfo lets the caller know
   * the model's thinking levels without another fetch. */
  onSelect: (provider: string, modelId: string, info?: ModelInfo) => void;
  /** Open the provider settings (the row at the panel's foot). Omitted → no
   * row: a caller with no settings screen to reach from where it is (the
   * agent edit dialog) must not offer one that does nothing. */
  onOpenSettings?: () => void;
  /** Close the panel. Called after a pick: a choice answers the question the
   * panel was opened for, and the panel is small enough that leaving it up
   * would only show the choice again. */
  onClose: () => void;
}

/**
 * The chat-model picker: one column of sections — the recently used models,
 * then one section per provider — with a search field on top.
 *
 * One layout for every screen and every window. The cascading panes it
 * replaced needed three widths at once, so the same picker had to become a
 * different UI on a phone and in a short window (providers on one screen,
 * that provider's models on the next), and a reader who learned one of them
 * did not know the other. A single scrolled column with a search field and
 * sticky provider headings finds a model in a catalogue of dozens without
 * any of that. The layout itself lives in ModelPickerList and is shared
 * with the ASR model picker.
 *
 * Thinking strength is not here: it is a separate control beside this panel's
 * trigger (components/ThinkingLevelSelect.tsx), because the level belongs to
 * the model and is changed far more often than the model itself.
 */
export function ModelPicker({
  value,
  enabledOnly = true,
  imageOnly = false,
  peerId = "",
  onSelect,
  onOpenSettings,
  onClose,
}: ModelPickerProps) {
  const t = useT();
  const {
    providers: fetchedProviders,
    modelsByProvider,
    loading,
    error,
  } = useProviderModels(peerId);
  const [search, setSearch] = useState("");
  // Read once per opening: a pick records itself and closes the panel, so
  // nothing else can change the list while it is open.
  const [recent] = useState(() => recentModels(peerId));

  // Providers the user can actually pick: configured ones only, plus the
  // current provider (even when its credentials were removed, the selected
  // model must stay visible/selectable).
  const providers = useMemo(() => {
    const configured = fetchedProviders.filter((p) => p.configured !== false);
    const current = value?.provider;
    if (current && !configured.some((p) => p.id === current)) {
      return [
        ...configured,
        {
          id: current,
          name: fetchedProviders.find((p) => p.id === current)?.name ?? current,
        },
      ];
    }
    return configured;
  }, [fetchedProviders, value?.provider]);

  const list = useMemo(
    () =>
      buildModelList({
        providers,
        modelsByProvider,
        current: value,
        recent,
        query: search,
        enabledOnly,
        imageOnly,
      }),
    [
      providers,
      modelsByProvider,
      value,
      recent,
      search,
      enabledOnly,
      imageOnly,
    ],
  );

  const choose = (row: ModelPickerRow) => {
    rememberRecentModel(peerId, row.provider, row.model.id);
    onSelect(row.provider, row.model.id, row.model);
    onClose();
  };

  // The two dead ends (no catalog, nothing configured) still need a way out:
  // the panel covers the control that opened it.
  if (error !== null) {
    return (
      <div className="mp-notice">
        <div className="error-text">
          {error.phase === "providers"
            ? t("chrome.modelPicker.providersError")
            : t("chrome.modelPicker.modelsError")}
        </div>
      </div>
    );
  }
  if (providers.length === 0) {
    return (
      <div className="mp-notice">
        <div className="settings-note">
          {t("chrome.modelPicker.noProviders")}
        </div>
        <ManageRow onOpenSettings={onOpenSettings} />
      </div>
    );
  }

  const groups: PickerGroup[] = list.groups.map((group) => ({
    key: group.key,
    kind: group.kind,
    title: group.title,
    rows: group.rows.map((row) => ({
      provider: row.provider,
      providerName: row.providerName,
      modelId: row.model.id,
      ...(row.model.name !== "" ? { modelName: row.model.name } : {}),
      meta: formatModelMeta(row.model.contextWindow),
    })),
  }));

  const selectRow = (row: PickerRow) => {
    const original = list.groups
      .flatMap((group) => group.rows)
      .find(
        (candidate) =>
          candidate.provider === row.provider &&
          candidate.model.id === row.modelId,
      );
    if (original !== undefined) choose(original);
  };

  return (
    <ModelPickerList
      value={value}
      query={search}
      onQueryChange={setSearch}
      groups={groups}
      loading={loading}
      emptyText={
        list.empty && !loading
          ? emptyText(list, search, { imageOnly, enabledOnly, t })
          : null
      }
      searchPlaceholder={t("chrome.modelPicker.search")}
      onSelect={selectRow}
      onOpenSettings={onOpenSettings}
    />
  );
}

/** Why the list is empty. A search that matched nothing, a model the
 * settings disabled and a model that cannot take images are three different
 * answers, and the reader can act on only the ones that are theirs. */
function emptyText(
  list: ModelPickerListResult,
  search: string,
  options: {
    imageOnly: boolean;
    enabledOnly: boolean;
    t: Translator;
  },
): string {
  const { imageOnly, enabledOnly, t } = options;
  if (search.trim() !== "") return t("chrome.modelPicker.noMatch");
  if (list.total === 0) return t("chrome.modelPicker.noMatch");
  if (imageOnly) return t("chrome.modelPicker.noImageModels");
  if (enabledOnly) return t("chrome.modelPicker.noEnabledModels");
  return t("chrome.modelPicker.noMatch");
}

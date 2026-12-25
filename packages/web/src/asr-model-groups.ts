import type { AsrModelInfo } from "@lumisca/core/shared";
import type { PickerGroup, PickerRow } from "./components/ModelPickerList.tsx";
import { matchesQuery } from "./providers.ts";
import { RECENT_MODEL_LIMIT, type RecentModel } from "./recentModels.ts";

export interface AsrProviderChoice {
  id: string;
  name: string;
  models: readonly AsrModelInfo[];
}

export interface AsrListInput {
  /** Providers the picker offers, in order. */
  providers: readonly AsrProviderChoice[];
  current: { provider: string; modelId: string } | null;
  recent: readonly RecentModel[];
  query: string;
}

export interface AsrModelList {
  groups: PickerGroup[];
  empty: boolean;
  total: number;
}

export function buildAsrModelList(input: AsrListInput): AsrModelList {
  const { providers, current, recent, query } = input;
  const offered = new Map<string, readonly AsrModelInfo[]>();
  const offeredIds = new Map<string, Set<string>>();
  let total = 0;
  for (const provider of providers) {
    offered.set(provider.id, provider.models);
    offeredIds.set(provider.id, new Set(provider.models.map((m) => m.id)));
    total += provider.models.length;
  }
  const matches = (provider: AsrProviderChoice, model: AsrModelInfo): boolean =>
    matchesQuery(
      [
        model.id,
        model.name,
        provider.id,
        provider.name,
        `${provider.id}/${model.id}`,
      ],
      query,
    );
  const canOffer = (entry: RecentModel): boolean =>
    offeredIds.get(entry.provider)?.has(entry.modelId) === true;
  const ordered: RecentModel[] = [];
  if (current !== null && canOffer(current)) ordered.push(current);
  for (const entry of recent) {
    if (!canOffer(entry)) continue;
    if (
      ordered.some(
        (m) => m.provider === entry.provider && m.modelId === entry.modelId,
      )
    ) {
      continue;
    }
    ordered.push(entry);
    if (ordered.length >= RECENT_MODEL_LIMIT) break;
  }
  const names = new Map(providers.map((p) => [p.id, p.name]));
  const groupsToShow: PickerGroup[] = [];
  const recentRows: PickerRow[] = [];
  for (const entry of ordered) {
    const provider =
      providers.find((p) => p.id === entry.provider) ??
      ({
        id: entry.provider,
        name: names.get(entry.provider) ?? entry.provider,
        models: [],
      } satisfies AsrProviderChoice);
    const model = offered
      .get(entry.provider)
      ?.find((m) => m.id === entry.modelId);
    if (model === undefined) continue;
    if (!matches(provider, model)) continue;
    recentRows.push(rowOf(provider, model));
  }
  if (recentRows.length > 0) {
    groupsToShow.push({
      key: "recent",
      kind: "recent",
      title: "",
      rows: recentRows,
    });
  }
  for (const provider of providers) {
    const rows = provider.models
      .filter((model) => matches(provider, model))
      .map((model) => rowOf(provider, model));
    if (rows.length === 0) continue;
    groupsToShow.push({
      key: provider.id,
      kind: "provider",
      title: provider.name,
      rows,
    });
  }
  return { groups: groupsToShow, empty: groupsToShow.length === 0, total };
}

function rowOf(provider: AsrProviderChoice, model: AsrModelInfo): PickerRow {
  return {
    provider: provider.id,
    providerName: provider.name,
    modelId: model.id,
    ...(model.name !== undefined && model.name !== ""
      ? { modelName: model.name }
      : {}),
  };
}

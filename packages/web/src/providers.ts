import { useSyncExternalStore } from "preact/compat";
import { useCallback } from "preact/hooks";
import { api, modelApi } from "./api.ts";
import { modelCatalog, type PeerCatalogState } from "./modelCatalog.ts";
import { createResourceStore, useStore } from "./store.ts";
import { splitTabKey } from "./tabs.ts";
import type {
  SessionView,
  ThinkingLevel,
  UserProviderSummary,
} from "./types.ts";

/** User-defined OpenAI-compatible providers, as one shared store.
 *
 * The settings dialog and the provider detail panel both ask the same
 * question ("is this provider one the user added?"), and each used to hold
 * its own copy: `SettingsModal` called `reload()` after a save, which
 * refreshed ITS list while the detail panel beside it kept the previous
 * answer. One store, one read, and a write is visible everywhere. */
interface UserProvidersValue {
  providers: UserProviderSummary[];
}

const userProvidersStore = createResourceStore<UserProvidersValue, string>({
  initial: { providers: [] },
  load: async () => ({ providers: await api.listUserProviders() }),
  // The list is rebuilt on every read; compare it by content so an unchanged
  // catalog does not re-render the settings dialog.
  same: (a, b) =>
    a.providers.length === b.providers.length &&
    a.providers.every(
      (provider, index) =>
        provider.id === b.providers[index]?.id &&
        provider.name === b.providers[index]?.name,
    ),
});

/**
 * User-defined OpenAI-compatible providers (the settings UI manages these).
 * The API key is never returned — `hasApiKey` reports whether one is set.
 */
export function useUserProviders(): {
  providers: UserProviderSummary[];
  error: string | null;
  reload: () => void;
  /** Set of user provider ids, for quick membership checks (e.g. showing a
   * delete button in ProviderDetail). */
  ids: Set<string>;
} {
  const state = useStore(userProvidersStore);
  return {
    providers: state.providers,
    error: state.error,
    reload: () => void userProvidersStore.reload(),
    ids: new Set(state.providers.map((p) => p.id)),
  };
}

/** One peer's catalog ("" = this server) plus a reload trigger. */
export type UseProviderModelsResult = PeerCatalogState & {
  /** Re-fetch providers and models. */
  reload: () => void;
};

/** Providers → models of a peer ("" = this server) with a stale guard
 * (only the latest fetch may write state), loading/error, and reload.
 * Shared by the settings provider list / add-provider flow / provider
 * detail, the model picker, the settings model list and the model
 * preference panel, so the fetch bookkeeping never varies.
 *
 * The state lives in the catalog store keyed by peer (see modelCatalog.ts):
 * the chat view and the model picker inside its composer both mount this
 * hook for the same peer — and every open tab's pane mounts the chat view —
 * so a per-mount fetch would re-request the same catalog several times per
 * page load. The settings dialog shows providers and models side by side, so a
 * second provider-only fetch would hit the same endpoint twice. */
export function useProviderModels(peerId = ""): UseProviderModelsResult {
  const subscribe = useCallback(
    (listener: () => void) => modelCatalog.subscribe(peerId, listener),
    [peerId],
  );
  const state = useSyncExternalStore(subscribe, () =>
    modelCatalog.state(peerId),
  );
  const reload = useCallback(() => {
    void modelCatalog.reload(peerId);
  }, [peerId]);
  return { ...state, reload };
}

/** Re-fetch this server's provider/model catalog into the shared store
 * (peer "" = this server). For flows that change provider configuration
 * outside a component already subscribed to the store — the settings
 * dialog's provider screens save a key, add a user-defined provider, or
 * delete one. The store is what the pickers, the settings list and the
 * composer's send gate read, so the change must land there right away;
 * without this, the next mount would keep showing the pre-change
 * `configured` flags for the rest of the page session. */
export function reloadCatalog(): void {
  void modelCatalog.reload("");
}

/** Persist a model's enabled flag (an app setting of this server: the
 * settings UI has no peer switcher) and apply it to the catalog store, so
 * the settings list and every model picker follow at once — and still show
 * it when they remount, since they read the store rather than a per-mount
 * copy. The store is patched optimistically and reverted when the save
 * fails, so a failed toggle never sticks. */
export async function setModelEnabled(
  providerId: string,
  modelId: string,
  enabled: boolean,
): Promise<void> {
  modelCatalog.applyModelEnabled("", providerId, modelId, enabled);
  try {
    await api.setModelEnabled(providerId, modelId, enabled);
  } catch (error) {
    modelCatalog.applyModelEnabled("", providerId, modelId, !enabled);
    throw error;
  }
}

/** Persist a model's provider options (shared/model-options.ts) and apply
 * the values the server stored to the catalog store, so the settings control
 * keeps the choice after a remount. */
export async function setModelOptions(
  providerId: string,
  modelId: string,
  options: Record<string, string>,
): Promise<Record<string, string>> {
  const result = await api.setModelOptions(providerId, modelId, options);
  modelCatalog.applyModelOptions("", providerId, modelId, result.options);
  return result.options;
}

/** Set the thinking level of a model on the peer that owns the session
 * ("" = this server) and return the stored level. Shared by every caller
 * (App, the draft tab, the settings panel) so the response is applied the
 * same way everywhere: the catalog store carries it, so the control that
 * shows it keeps the choice after a remount instead of reverting to the
 * value its fetch happened to carry. */
export async function setModelThinkingLevel(
  peerId: string,
  provider: string,
  modelId: string,
  level: ThinkingLevel,
): Promise<ThinkingLevel> {
  const { thinkingLevel } = await modelApi(peerId).setThinkingLevel(
    provider,
    modelId,
    level,
  );
  rememberModelThinkingLevel(peerId, provider, modelId, thinkingLevel);
  return thinkingLevel;
}

/** Record a thinking level the server has already stored (the value a fetch
 * would return), so every view reads it without a second request. For a save
 * that carried the level together with other fields — the agent edit
 * dialog's PATCH — where no response carries the level back. */
export function rememberModelThinkingLevel(
  peerId: string,
  provider: string,
  modelId: string,
  level: ThinkingLevel,
): void {
  modelCatalog.applyModelThinkingLevel(peerId, provider, modelId, level);
}

/** Apply a stored thinking level to every open view whose session runs
 * the model on the given peer (the level is a per-model server setting,
 * so all sessions using it stay in sync). Returns the input map when
 * nothing changed, a new map otherwise. */
export function syncThinkingLevelInViews(
  views: Map<string, SessionView>,
  peerId: string,
  provider: string,
  modelId: string,
  thinkingLevel: ThinkingLevel,
): Map<string, SessionView> {
  const next = new Map(views);
  let changed = false;
  for (const [id, v] of next) {
    if (splitTabKey(id).peerId !== peerId) continue;
    if (v.info.modelProvider !== provider || v.info.modelId !== modelId) {
      continue;
    }
    if (v.info.thinkingLevel === thinkingLevel) continue;
    next.set(id, { ...v, info: { ...v.info, thinkingLevel } });
    changed = true;
  }
  return changed ? next : views;
}

/** Case-insensitive substring match over labels; every whitespace-separated
 * term must match at least one label. Empty query matches everything. */
export function matchesQuery(
  labels: readonly (string | undefined)[],
  query: string,
): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystacks = labels.map((label) => (label ?? "").toLowerCase());
  return terms.every((term) =>
    haystacks.some((haystack) => haystack.includes(term)),
  );
}

/** Case-insensitive filter on id/name; empty query returns all. */
export function filterByQuery<T extends { id: string; name?: string }>(
  items: readonly T[],
  query: string,
): T[] {
  return items.filter((m) => matchesQuery([m.id, m.name], query));
}

/** Human-readable error string, used across every async UI surface (the
 * canonical helper lives in the core). */

/**
 * ACP harnesses as one shared store (same rule as userProvidersStore: the
 * settings list, the add flow and the detail view must see one answer).
 * The catalog store (modelCatalog) is reloaded by callers after a probe,
 * since a fresh catalog changes the `acp:` provider's model list.
 */

import { api } from "./api.ts";
import { createResourceStore, useStore } from "./store.ts";
import type { AcpHarnessView } from "./types.ts";

interface AcpHarnessesValue {
  harnesses: AcpHarnessView[];
}

const acpStore = createResourceStore<AcpHarnessesValue, string>({
  initial: { harnesses: [] },
  load: async () => ({ harnesses: (await api.listAcpHarnesses()).harnesses }),
  same: (a, b) =>
    a.harnesses.length === b.harnesses.length &&
    a.harnesses.every((h, i) => {
      const o = b.harnesses[i];
      return (
        o !== undefined &&
        h.id === o.id &&
        h.name === o.name &&
        h.command === o.command &&
        h.status === o.status &&
        h.error === o.error &&
        h.placement === o.placement &&
        h.models.length === o.models.length &&
        h.configOptions.length === o.configOptions.length &&
        h.auth?.state === o.auth?.state &&
        h.auth?.detail === o.auth?.detail &&
        Object.keys(h.configDefaults).length ===
          Object.keys(o.configDefaults).length
      );
    }),
});

export function useAcpHarnesses(): {
  harnesses: AcpHarnessView[];
  loaded: boolean;
  error: string | null;
  reload: () => void;
} {
  const state = useStore(acpStore);
  return {
    harnesses: state.harnesses,
    loaded: state.loaded,
    error: state.error,
    reload: () => void acpStore.reload(),
  };
}

/** Re-read the harness list (after create/update/probe/delete). */
export function reloadAcpHarnesses(): void {
  void acpStore.reload();
}

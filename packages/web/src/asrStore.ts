import type { AsrStatusView } from "@lumisca/core/shared";
import { useSyncExternalStore } from "preact/compat";
import { api } from "./api.ts";

/**
 * Whether the composer should offer voice input: one status for the whole
 * page. The three composers (code mode, stella, new session) mount in
 * different views, so each would otherwise re-request the same answer; the
 * settings page invalidates this after saving the ASR model.
 */

const OFF: AsrStatusView = {
  configured: false,
  provider: null,
  modelId: null,
  mode: null,
};

let state: AsrStatusView = OFF;
let loaded = false;
let generation = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Re-read the status from the server. A slower earlier answer never
 * overwrites a later one (the settings page saves and immediately reloads). */
export function reloadAsrStatus(): void {
  const mine = ++generation;
  void api
    .getAsrStatus()
    .then((view) => {
      if (mine !== generation) return;
      state = view;
      loaded = true;
      notify();
    })
    .catch(() => {
      if (mine !== generation) return;
      state = OFF;
      loaded = true;
      notify();
    });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!loaded) reloadAsrStatus();
  return () => listeners.delete(listener);
}

function snapshot(): AsrStatusView {
  return state;
}

export function useAsrStatus(): AsrStatusView {
  return useSyncExternalStore(subscribe, snapshot);
}

import type { AccentSetting } from "./types.ts";

/** Where this client keeps the chosen accent colour. Per browser profile and
 * per origin, the same scope the theme has: the accent describes the window
 * in front of the reader, not the server it shows. */
export const ACCENT_STORAGE_KEY = "lumisca.accent";

/** The accent a client that has never chosen starts in. Violet is the
 * refresh's own accent and the stylesheet's default block (no `data-accent`
 * attribute); the other presets are explicit choices. */
export const DEFAULT_ACCENT: AccentSetting = "violet";

/** Whether a stored string is one of the accent values this version knows.
 * A value from an older version or a hand-edited profile reads as no choice,
 * never as an error screen. */
export function isAccentSetting(value: unknown): value is AccentSetting {
  return (
    value === "violet" ||
    value === "blue" ||
    value === "green" ||
    value === "orange"
  );
}

/** localStorage, or undefined where the webview refuses it. Accessing the
 * property itself can throw (a storage-disabled profile), not only reads. */
function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The accent this client stored, or the default. Never throws. */
export function readStoredAccent(): AccentSetting {
  try {
    const stored = storage()?.getItem(ACCENT_STORAGE_KEY);
    return isAccentSetting(stored) ? stored : DEFAULT_ACCENT;
  } catch {
    return DEFAULT_ACCENT;
  }
}

/** Persist the chosen accent on this client. Never throws: a storage that
 * refuses writes only costs the choice at the next launch, while the
 * in-memory selection stays in effect for this page. */
export function storeAccent(setting: AccentSetting): void {
  try {
    storage()?.setItem(ACCENT_STORAGE_KEY, setting);
  } catch {
    // See the doc comment.
  }
}

/** Paint the chosen accent on <html data-accent>, which picks the preset
 * block in tokens.css. "violet" is written as the attribute too: the
 * stylesheet pairs light and dark blocks by the attribute's value, and
 * leaving it off would leave the previous preset's blocks matching. */
export function applyAccent(setting: AccentSetting): void {
  document.documentElement.dataset.accent = setting;
}

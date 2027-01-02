import { useCallback, useLayoutEffect, useState } from "preact/hooks";
import { applyAccent, readStoredAccent, storeAccent } from "../accent.ts";
import type { AccentSetting } from "../types.ts";

/**
 * Accent colour state for this client. The choice is stored in this browser
 * profile (see accent.ts), not in the server's settings: it describes the
 * window the reader is looking at, and two clients showing one server may
 * want different accents.
 *
 * The stored value is applied before the first paint by theme-boot.ts; this
 * hook keeps it in step while the page is open. A switch swaps the accent
 * tokens only, so it lands immediately instead of taking the theme's
 * cross-fade.
 */
export function useAccent(): {
  accent: AccentSetting;
  setAccent: (next: AccentSetting) => void;
} {
  const [accent, setAccentState] = useState<AccentSetting>(readStoredAccent);

  const setAccent = useCallback((next: AccentSetting) => {
    setAccentState(next);
    storeAccent(next);
  }, []);

  useLayoutEffect(() => {
    applyAccent(accent);
  }, [accent]);

  return { accent, setAccent };
}

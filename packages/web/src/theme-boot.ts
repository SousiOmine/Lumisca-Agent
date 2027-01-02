/**
 * Apply this client's stored theme and accent before the stylesheet paints.
 *
 * The document loads this file as a classic script in the head, so it runs
 * before the first frame; doing it from the app bundle would show the
 * default theme and accent for a moment on every load. It is deliberately
 * separate from the app entry and built without splitting, so it carries no
 * imports of its own once bundled.
 */
import { applyAccent, readStoredAccent } from "./accent.ts";
import { applyTheme, readStoredTheme } from "./theme.ts";

// The Windows shell marks the document when DWM paints the Mica backdrop, so
// the stylesheet clears its opaque canvas before the first frame.
if (globalThis.__LUMISCA_MICA__ === true) {
  document.documentElement.dataset.mica = "true";
}

applyTheme(readStoredTheme());
applyAccent(readStoredAccent());

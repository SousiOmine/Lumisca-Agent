import { inDesktopShell, shellPlatform, windowApi } from "./shell.ts";
import { readStoredTheme, resolveTheme } from "./theme.ts";

/** Tell the Windows shell which scheme the page is painting, so the native
 * Mica backdrop follows the client's theme instead of the OS one. No-op in a
 * browser and in the non-Windows desktop shell. With no scheme, reads the
 * stored setting for the boot-time sync before the app has mounted. */
export function syncWindowTheme(
  scheme: "light" | "dark" = resolveTheme(readStoredTheme()),
): void {
  if (shellPlatform() !== "windows" || !inDesktopShell()) return;
  void windowApi.setTheme(scheme).catch(() => {
    // The page theme is already applied; a missed call only leaves the
    // backdrop on its previous scheme.
  });
}

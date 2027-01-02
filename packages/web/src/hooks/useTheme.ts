import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import { playScreenTransition } from "../screen-transition.ts";
import {
  applyTheme,
  readStoredTheme,
  resolveTheme,
  storeTheme,
} from "../theme.ts";
import type { ThemeSetting } from "../types.ts";
import { syncWindowTheme } from "../window-theme.ts";

function paintTheme(theme: ThemeSetting): void {
  syncWindowTheme(applyTheme(theme));
}

/**
 * Theme state for this client. The choice is stored in this browser profile
 * (see theme.ts), not in the server's settings: it describes the window the
 * reader is looking at, and two clients showing one server may want
 * different themes.
 *
 * The stored value is applied before the first paint by theme-boot.ts; this
 * hook keeps it in step while the page is open, including an OS switch while
 * "system" is selected.
 */
export function useTheme(): {
  theme: ThemeSetting;
  setTheme: (next: ThemeSetting) => void;
} {
  const [theme, setThemeState] = useState<ThemeSetting>(readStoredTheme);
  // 画面へ実際に適用した最後の設定。初回適用はブートスクリプトの続きなので
  // 遷移を掛けず、切替でだけクロスフェードする。
  const applied = useRef<ThemeSetting | null>(null);

  const setTheme = useCallback((next: ThemeSetting) => {
    setThemeState(next);
    storeTheme(next);
  }, []);

  useLayoutEffect(() => {
    const previous = applied.current;
    applied.current = theme;
    // 解決後の配色が同じ切替（暗い OS に system を選ぶ、など）に
    // クロスフェードは掛けない。新旧のスナップショットが一致するなら
    // フェードはただの1拍の点滅になる。
    if (previous === null || resolveTheme(previous) === resolveTheme(theme)) {
      paintTheme(theme);
    } else {
      // data-theme は全トークンの一括入替なので、View Transition の中で
      // 適用して画面全体をクロスフェードさせる。API のないブラウザでは
      // 従来どおり即時に変わる。
      playScreenTransition("fade", () => paintTheme(theme));
    }
    if (theme !== "system" || typeof matchMedia !== "function") return;
    const query = matchMedia("(prefers-color-scheme: dark)");
    const onChange = () =>
      playScreenTransition("fade", () => paintTheme(theme));
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [theme]);

  return { theme, setTheme };
}

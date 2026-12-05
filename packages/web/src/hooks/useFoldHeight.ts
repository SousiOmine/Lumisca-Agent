import type { RefObject } from "preact/compat";
import { useCallback, useEffect, useLayoutEffect, useRef } from "preact/hooks";

/**
 * line-clamp で畳んだテキストの展開を `grid-template-rows` の遷移で
 * 補間するための、ラッパとクリップ用 inner の ref。
 *
 * `.collapse` の `0fr ⇄ 1fr` は「閉じた高さ = 0」しか書けないが、
 * こちらの閉じた高さは「N 行」なので fr では表せない。代わりに inner の
 * `scrollHeight`（clamp が効いた現在の内容の全高。overflow:hidden が
 * margin を内側に収めるのでテキストの margin も含まれる）を px で
 * ラッパの style に書き、px どうしの変化を `.fold-text` の transition
 * が拾う。中身は静止テキストなので、測った値は次の計測まで有効。
 *
 * 使い方: `.fold-text` のラッパに `foldRef`、`.fold-text-inner` に
 * `innerRef` を付ける。開閉で内容の高さが変わる（clamp の付け外し）
 * ので、`open` の切替を含む描画の直後に同期し、リサイズにも追従する
 * （同じ px を書き直すだけなので余分な遷移は起きない）。
 */
export function useFoldHeight<
  Wrapper extends HTMLElement,
  Inner extends HTMLElement,
>(): {
  foldRef: RefObject<Wrapper | null>;
  innerRef: RefObject<Inner | null>;
} {
  const foldRef = useRef<Wrapper>(null);
  const innerRef = useRef<Inner>(null);

  const sync = useCallback(() => {
    const fold = foldRef.current;
    const inner = innerRef.current;
    if (fold === null || inner === null) return;
    fold.style.gridTemplateRows = `${inner.scrollHeight}px`;
  }, []);

  // 開閉の切替を含む描画の直後（paint 前）に同期する。遷移の起点と終点が
  // 両方 px で揃った状態で値が変わるので、CSS 側の transition がそのまま
  // 補間する。
  useLayoutEffect(sync);

  // 開いたまま幅が変わると全高も変わるので、サイズ変化にも追従する。
  useEffect(() => {
    const inner = innerRef.current;
    if (inner === null) return;
    const observer = new ResizeObserver(sync);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [sync]);

  return { foldRef, innerRef };
}

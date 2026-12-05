import { useCallback, useEffect } from "preact/hooks";
import { useReducedMotion } from "./useMediaQuery.ts";
import { usePresence } from "./usePresence.ts";

/**
 * ポップオーバーやメニューの「閉じる」に退出アニメを付けるための状態。
 *
 * 閉じる判定は呼び出し側が今までどおり即時に行い、このフックは DOM の
 * 除去だけを `--lum-dur-fast` の間遅らせる。退出中は要素に `data-exit`
 * を立て、見た目は styles/motion.css の `lum-vanish-small` が決める。
 */
export interface ExitAnimation {
  /** true の間は面を描く（退出中を含む）。 */
  mounted: boolean;
  /** true の間は面のルートに `data-exit` を立てる。 */
  exiting: boolean;
  /** 面のルートにそのまま渡す animationend ハンドラ。 */
  onAnimationEnd: (event: AnimationEvent) => void;
}

/** 退出キーフレームの名前（styles/motion.css）。子孫のアニメーションが
 * バブルしてきてもこれだけで閉じるようにするための合図。 */
const EXIT_KEYFRAMES = "lum-vanish-small";

/** animationend が来ない経路の保険（hidden 化やエンジンのイベント省略）。
 * --lum-dur-fast（120ms）より十分長く、done は冪等なので遅れて届いた
 * 本物のイベントと重なってもよい。 */
const EXIT_SAFETY_MS = 400;

/**
 * `open` が false になった面を、退出アニメが終わるまでマウントし続ける。
 *
 * usePresence の薄いラッパで、各ポップオーバーが個別に組み立てると毎回
 * 必要になる3つの決まりをまとめたもの:
 *
 *   1. reduced-motion の読者は待たせない（instant で即時アンマウント）。
 *   2. 退出の終了は `lum-vanish-small` の animationend で検出する。
 *      子孫のアニメーションもバブルしてくるため名前で絞る。
 *   3. animationend が届かない経路に備えてタイマーで done() する。
 *
 * 退出の途中で `open` が true に戻ると usePresence が exiting を解除する。
 * その時点では要素は一度も消えていないので、入場アニメがもう一度頭から
 * 再生される（中断からの回帰を破綻なく見せるための既存の答え）。
 */
export function useExitAnimation(
  open: boolean,
  // 退出キーフレームが lum-vanish-small 以外の面（transform を
  // レイアウトに使っていて動かせないもの）は名前を渡す。
  keyframes: string = EXIT_KEYFRAMES,
): ExitAnimation {
  const instant = useReducedMotion();
  const { mounted, exiting, done } = usePresence(open, { instant });

  useEffect(() => {
    if (!exiting) return;
    const timer = setTimeout(done, EXIT_SAFETY_MS);
    return () => clearTimeout(timer);
  }, [exiting, done]);

  const onAnimationEnd = useCallback(
    (event: AnimationEvent) => {
      if (event.animationName === keyframes) done();
    },
    [done, keyframes],
  );

  return { mounted, exiting, onAnimationEnd };
}

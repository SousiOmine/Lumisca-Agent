import { IconChevronDown, IconChevronUp } from "@tabler/icons-preact";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { useReducedMotion } from "../hooks/useMediaQuery.ts";
import { usePresence } from "../hooks/usePresence.ts";
import { useT } from "../i18n.ts";

/** transitionend が来ない経路の保険（タブの hidden 化やエンジンのイベント
 * 省略）。--lum-dur-collapse（260ms）より十分長く、done は冪等なので
 * 遅れて届いた本物のイベントと重なってもよい。 */
const FOLD_SAFETY_MS = 600;

/**
 * 消える面を `.collapse` で畳むラッパ（styles/motion.css の disclosure）。
 *
 * `open` が false になっても中身とラッパを grid-template-rows の遷移が
 * 終わるまで保持し、畳み切ったらアンマウントする。閉じる判定自体は
 * 呼び出し側の条件で即時に行い、高さの消失だけが遷移になる。
 *
 * 中身は `open` が true だった最後の描画を保持する: inner の中身が先に
 * 消えると `1fr` が中身の高さを失い、畳む動きが見えなくなるため。
 * `open` が true のままマウントした場合は遷移が走らないので、要素が
 * 持つ入場アニメ（lum-rise-small 等）はそのまま一度だけ再生される。
 */
export function Fold({
  open,
  children,
}: {
  open: boolean;
  children: ComponentChildren;
}) {
  // reduced-motion の読者は待たせない（transition は off なので畳みも出ない）。
  const instant = useReducedMotion();
  const { mounted, done } = usePresence(open, { instant });
  const last = useRef(children);
  if (open) last.current = children;

  useEffect(() => {
    if (open || !mounted) return;
    const timer = setTimeout(done, FOLD_SAFETY_MS);
    return () => clearTimeout(timer);
  }, [open, mounted, done]);

  const onTransitionEnd = useCallback(
    (event: TransitionEvent) => {
      // 畳みの主役は高さ。visibility も同じ transition に乗っているので、
      // 終了は grid-template-rows のイベントだけで判定する。
      if (event.propertyName === "grid-template-rows") done();
    },
    [done],
  );

  if (!mounted) return null;
  return (
    <div
      className="collapse"
      data-open={open}
      onTransitionEnd={onTransitionEnd}
    >
      <div className="collapse-inner">{open ? children : last.current}</div>
    </div>
  );
}

interface CollapsiblePanelProps {
  /** Row class name; the header/title/detail/summary/body children follow
   * it. */
  kind: string;
  icon: ComponentChildren;
  title: string;
  /** What is happening inside the panel right now (the running task's name,
   * the running command, the goal's text), shown beside the title so the row
   * answers "what is it doing" without being opened. Truncated to one line;
   * the whole value is in its own tooltip. */
  detail?: string;
  /** The right-aligned count (done/total, running processes): a number, not
   * prose, so it keeps its width when the detail ellipsizes. */
  summary: string;
  children: ComponentChildren;
}

/** One row of the progress stack above the composer (todo, goal, tasks,
 * background): a header that toggles the body. Starts collapsed — the stack
 * shares the input area's height with the composer, so an open body would
 * push the field the reader is typing into up the screen. */
export function CollapsiblePanel({
  kind,
  icon,
  title,
  detail,
  summary,
  children,
}: CollapsiblePanelProps) {
  const t = useT();
  const [collapsed, setCollapsed] = useState(true);
  const open = !collapsed;
  return (
    <div className={`${kind}${collapsed ? " collapsed" : ""}`}>
      <button
        type="button"
        className={`${kind}-header`}
        title={
          collapsed ? t("common.expandPanel") : t("panels.common.collapse")
        }
        aria-expanded={open}
        onClick={() => setCollapsed((c) => !c)}
      >
        {icon}
        <span className={`${kind}-title`}>{title}</span>
        {detail !== undefined && (
          // One truncated line; the tooltip carries the rest. It sits on the
          // span, not on the button, so the header's own tooltip keeps
          // saying what a click does.
          <span className={`${kind}-detail`} title={detail}>
            {detail}
          </span>
        )}
        <span className={`${kind}-summary`}>{summary}</span>
        {collapsed ? (
          <IconChevronDown size={14} />
        ) : (
          <IconChevronUp size={14} />
        )}
      </button>
      {/* Always mounted, with `data-open` carrying the state: a body that
       * unmounts cannot animate its height, and the collapse is the whole
       * movement (styles/motion.css, `.collapse`). */}
      <div className="collapse" data-open={open}>
        <div className="collapse-inner">
          <div className={`${kind}-body`}>{children}</div>
        </div>
      </div>
    </div>
  );
}

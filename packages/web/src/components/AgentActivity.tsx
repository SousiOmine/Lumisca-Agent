import { IconChevronRight, IconLoader2 } from "@tabler/icons-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { useT } from "../i18n.ts";

/** Format elapsed milliseconds as "Xm Ys" or "Ys". */
function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const hour = Math.floor(totalSec / 3600);
  const min = Math.floor((totalSec % 3600) / 60);
  const sec = totalSec % 60;
  if (hour > 0) return `${hour}h ${min}m ${sec}s`;
  if (min > 0) return `${min}m ${sec}s`;
  return `${sec}s`;
}

/**
 * The status line as the turn moves on: thinking, working, done.
 *
 * What the line says is a phase, not a string: the working label carries the
 * elapsed time and is rewritten every second, and that is a counter ticking,
 * not the line being replaced. Only a change of phase swaps the text.
 */
type Phase = "thinking" | "working" | "completed";

/** How long the outgoing line stays mounted. The exit animation is shorter
 * (see the CSS); the rest is room for a browser that never reports it, which
 * is what a reduced-motion reader gets when the animation is switched off. */
const LABEL_EXIT_MS = 300;

interface AgentActivityProps {
  startedAt: number;
  endedAt?: number;
  running: boolean;
  /** True while the turn is waiting for its first token or thinking before
   * tool/text output arrives. */
  thinking?: boolean;
  expanded: boolean;
  expandable: boolean;
  onToggle: () => void;
}

/**
 * One turn's work summary. While the agent is running it acts as a live
 * timer; after completion it toggles the intermediate messages and tools.
 */
export function AgentActivity({
  startedAt,
  endedAt,
  running,
  thinking = false,
  expanded,
  expandable,
  onToggle,
}: AgentActivityProps) {
  const t = useT();
  // Live-update the elapsed counter every second while running.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [running]);

  const elapsed = Math.max(0, (endedAt ?? Date.now()) - startedAt);
  const time = formatElapsed(elapsed);
  const showThinking = running && thinking;
  const phase: Phase = showThinking
    ? "thinking"
    : running
      ? "working"
      : "completed";
  const label = showThinking
    ? t("panels.activity.thinking")
    : running
      ? t("panels.activity.working", { time })
      : t("panels.activity.completed");
  // The line the reader currently sees, and the one on its way out. A swap is
  // applied in the render that sees the new phase rather than from an effect:
  // an effect would paint the new text in place for one frame and only then
  // start the animation. The previous text is read from the last render, so
  // the outgoing line is the one that was really on screen, elapsed time and
  // all.
  const [shownPhase, setShownPhase] = useState(phase);
  const [leaving, setLeaving] = useState<{
    phase: Phase;
    text: string;
  } | null>(null);
  const shownText = useRef(label);
  if (shownPhase !== phase) {
    setLeaving({ phase: shownPhase, text: shownText.current });
    setShownPhase(phase);
  }
  shownText.current = label;
  // A second line of defence for the exit: a reduced-motion reader has the
  // animation switched off, so nothing would report that it finished.
  useEffect(() => {
    if (leaving === null) return;
    const timer = setTimeout(() => setLeaving(null), LABEL_EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving]);

  return (
    <button
      type="button"
      className={`agent-activity${expanded ? " expanded" : ""}`}
      onClick={onToggle}
      aria-expanded={expandable ? expanded : undefined}
      disabled={!expandable}
    >
      {running ? (
        <IconLoader2 size={14} className="spin" />
      ) : expandable ? (
        <IconChevronRight size={14} className="agent-activity-chevron" />
      ) : (
        <span className="agent-activity-spacer" />
      )}
      <span
        className={`activity-status${showThinking ? " agent-activity-thinking" : ""}`}
      >
        {leaving !== null && (
          <span
            key={`out-${leaving.phase}`}
            className="activity-status-text"
            data-exit="true"
            aria-hidden="true"
            onAnimationEnd={(event) => {
              // Bubbled from a child would end the swap early; these lines have
              // no children, but the check costs nothing.
              if (event.target === event.currentTarget) setLeaving(null);
            }}
          >
            {leaving.text}
          </span>
        )}
        <span
          key={`in-${phase}`}
          className="activity-status-text"
          data-enter="true"
        >
          {label}
        </span>
      </span>
    </button>
  );
}

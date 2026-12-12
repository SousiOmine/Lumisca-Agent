import type { MessageKey } from "@lumisca/core/shared";
import { useT } from "../../i18n.ts";
import type { StellaActivity } from "../../types.ts";

const ACTIVITY_LABEL: Record<StellaActivity, MessageKey> = {
  thinking: "chat.stella.activity.thinking",
  working: "chat.stella.working",
  browsing: "chat.stella.activity.browsing",
  searching: "chat.stella.activity.searching",
  files: "chat.stella.activity.files",
};

/** The run's presence in a transcript that shows no work log (stella): the
 * typing dots and a quiet high-level phase label, where the reply will go,
 * so long-running turns still feel alive.
 */
export function RunningIndicator({
  activity,
}: {
  activity?: StellaActivity | null;
}) {
  const t = useT();
  const label = t(activity ? ACTIVITY_LABEL[activity] : "chat.stella.working");
  return (
    <div className="stella-msg stella-running" role="status">
      <div className="stella-msg-main">
        <div className="stella-typing">
          <span className="stella-typing-dot" aria-hidden="true" />
          <span className="stella-typing-dot" aria-hidden="true" />
          <span className="stella-typing-dot" aria-hidden="true" />
          <span key={label} className="stella-activity-label">
            {label}
          </span>
        </div>
      </div>
    </div>
  );
}

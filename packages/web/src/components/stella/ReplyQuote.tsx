import type { Translator } from "@lumisca/core/shared";
import { IconCornerUpLeft, IconX } from "@tabler/icons-preact";
import { useT } from "../../i18n.ts";
import type { ReplyTarget } from "../../types.ts";

/** Who wrote the message a reply points at, as the reader knows them. */
export function replySenderName(
  target: ReplyTarget,
  agentName: string,
  t: Translator,
): string {
  if (target.role === "assistant") {
    return agentName.length > 0 ? agentName : t("chat.message.reply.agent");
  }
  return t("chat.message.reply.you");
}

/** The target's words on one line. A message with no words (files or a card
 * alone) has nothing to quote, so the preview says so. */
export function replyPreviewText(target: ReplyTarget, t: Translator): string {
  const text = target.text.replace(/\s+/g, " ").trim();
  return text.length > 0 ? text : t("chat.message.reply.attachment");
}

/** The quoted target, inside the replying message's bubble. Tapping it
 * jumps to the original. */
export function ReplyQuote({
  replyTo,
  agentName,
  onJump,
}: {
  replyTo: ReplyTarget;
  agentName: string;
  onJump?: (target: ReplyTarget) => void;
}) {
  const t = useT();
  const quote = (
    <>
      <span className="msg-reply-quote-name">
        {replySenderName(replyTo, agentName, t)}
      </span>
      <span className="msg-reply-quote-text">
        {replyPreviewText(replyTo, t)}
      </span>
    </>
  );
  if (onJump === undefined) {
    return (
      <div className="msg-reply-quote msg-reply-quote-static">{quote}</div>
    );
  }
  return (
    <button
      type="button"
      className="msg-reply-quote"
      title={t("chat.message.reply.jump")}
      onClick={(event) => {
        event.stopPropagation();
        onJump(replyTo);
      }}
    >
      {quote}
    </button>
  );
}

/** The reply target above the composer's field: what is being answered,
 * with a cancel control. */
export function ReplyComposeBar({
  replyTo,
  agentName,
  onCancel,
}: {
  replyTo: ReplyTarget;
  agentName: string;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <div
      className="reply-compose"
      role="group"
      aria-label={t("chat.message.reply")}
    >
      <span className="reply-compose-icon" aria-hidden="true">
        <IconCornerUpLeft size={16} stroke={1.5} />
      </span>
      <div className="reply-compose-body">
        <span className="reply-compose-name">
          {replySenderName(replyTo, agentName, t)}
        </span>
        <span className="reply-compose-text">
          {replyPreviewText(replyTo, t)}
        </span>
      </div>
      <button
        type="button"
        className="reply-compose-cancel"
        aria-label={t("chat.message.reply.cancel")}
        title={t("chat.message.reply.cancel")}
        onClick={onCancel}
      >
        <IconX size={16} stroke={1.5} />
      </button>
    </div>
  );
}

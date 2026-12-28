import { IconArrowBackUp, IconCornerUpLeft } from "@tabler/icons-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { formatClockTime } from "../../format.ts";
import { useLocale, useT } from "../../i18n.ts";
import type { ReplyTarget, StellaEntry } from "../../types.ts";
import { AttachmentCard } from "../chat/AttachmentCard.tsx";
import { MessageCopyButton } from "../chat/MessageCopyButton.tsx";
import { SegmentView } from "../chat/SegmentView.tsx";
import { PromptAttachments } from "./PromptAttachments.tsx";
import { ReplyQuote } from "./ReplyQuote.tsx";

/**
 * One message of a stella conversation, as a message app draws it: the
 * speaker's capsule, then the time under it.
 *
 * Both speakers wear the same capsule. The reader's is blue and right
 * aligned; the agent's is the neutral bubble and left aligned, so the side
 * and the fill say who spoke while the shape stays one. A `continued` true
 * is the agent speaking twice in a row: the gap above closes, so the run
 * reads as one answer without merging the bubbles.
 *
 * What a stella bubble can hold is what the server sends (see the core's
 * stella-stream projection): the agent's reply (its text), the card it sent
 * with it, and the files. There is no work log and no tool row to draw,
 * because none ever arrives — a turn's narration is dropped by the same
 * projection, so a bubble is always something the agent addressed to the
 * user. A routine's prompt is never drawn either, and it does not reach
 * here: the transcript filters it out (see transcriptEntries in
 * stella-state.ts).
 */
export function StellaMessage({
  entry,
  continued,
  entering,
  entryKeyAttr,
  highlighted,
  agentName,
  visualBase,
  attachBase,
  uploadBase,
  onRewind,
  onSend,
  onReply,
  onOpenMenu,
  onJumpToReply,
}: {
  entry: StellaEntry;
  /** True when the previous entry was the same speaker: a continuation
   * closes the gap above it. */
  continued: boolean;
  /** True when this message just arrived at the live edge of the
   * conversation, so it may animate in (see hooks/useArrivals). A message
   * drawn by the first paint — the loaded window, a page of history read
   * back — must not: staging a hundred rows, or flashing history under the
   * reader, is not an arrival. */
  entering: boolean;
  /** Stable entry key written to `data-entry-key` for in-conversation search
   * jump targets. */
  entryKeyAttr?: string;
  /** Temporarily true right after jumping here from search results. */
  highlighted?: boolean;
  /** The agent's name, shown on a quoted reply to its own message. */
  agentName: string;
  /** Asset base of the conversation (see MarkdownBlock). */
  visualBase: string;
  /** Attachment base of the conversation (the files send_chat sent). */
  attachBase: string;
  /** Where the files a prompt brought in are read back from (the machine,
   * through the conversation's upload route). */
  uploadBase: string;
  /** Rewind from this entry onward (its timestamp names it). Omitted in a
   * read-only conversation: the control is not drawn. */
  onRewind?: (timestamp: number, text: string) => void;
  /** Send a card's answer as the user's next message. Omitted for the same
   * reason: the card's controls are drawn inert. */
  onSend?: (text: string) => void;
  /** Make this message the reply target. Omitted in a read-only
   * conversation. */
  onReply?: (entry: StellaEntry) => void;
  /** Open the long-press / right-click menu at a point. */
  onOpenMenu?: (entry: StellaEntry, x: number, y: number) => void;
  /** Jump to the message this entry replies to. */
  onJumpToReply?: (target: ReplyTarget) => void;
}) {
  const locale = useLocale();
  /** The time under the bubble: the clock alone, because the day is the
   * separator's job (see StellaTranscript). */
  const time = (
    <time
      className="msg-time"
      dateTime={new Date(entry.timestamp).toISOString()}
    >
      {formatClockTime(entry.timestamp, locale)}
    </time>
  );

  if (entry.role === "user") {
    return (
      <UserBubble
        entry={entry}
        onRewind={onRewind}
        time={time}
        uploadBase={uploadBase}
        entryKeyAttr={entryKeyAttr}
        highlighted={highlighted}
        agentName={agentName}
        onReply={onReply}
        onOpenMenu={onOpenMenu}
        onJumpToReply={onJumpToReply}
      />
    );
  }
  return (
    <AgentBubble
      entry={entry}
      continued={continued}
      entering={entering}
      entryKeyAttr={entryKeyAttr}
      highlighted={highlighted}
      agentName={agentName}
      visualBase={visualBase}
      attachBase={attachBase}
      onSend={onSend}
      onReply={onReply}
      onOpenMenu={onOpenMenu}
      onJumpToReply={onJumpToReply}
      time={time}
    />
  );
}

/** Pointer handlers for a message's long-press menu: a half-second hold on
 * a touch screen, or a right click, opens the menu. Moving the pointer
 * cancels the hold so scrolling through the conversation never opens it. */
function useMessagePress(
  entry: StellaEntry,
  onOpenMenu?: (entry: StellaEntry, x: number, y: number) => void,
) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const clear = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    origin.current = null;
  };
  useEffect(() => clear, []);
  if (onOpenMenu === undefined) return {};
  return {
    onPointerDown: (event: PointerEvent) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const target = event.target;
      if (target instanceof Element && target.closest("button, a")) return;
      clear();
      const x = event.clientX;
      const y = event.clientY;
      origin.current = { x, y };
      timer.current = setTimeout(() => {
        timer.current = null;
        origin.current = null;
        onOpenMenu(entry, x, y);
      }, 500);
    },
    onPointerMove: (event: PointerEvent) => {
      const start = origin.current;
      if (
        start !== null &&
        Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10
      ) {
        clear();
      }
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onContextMenu: (event: MouseEvent) => {
      event.preventDefault();
      clear();
      onOpenMenu(entry, event.clientX, event.clientY);
    },
  };
}

/** The reader's own message: the shared capsule, then its attachments, then
 * the time. The rewind and copy actions live in the same row and appear on
 * hover (and always on a touch screen, see chat.css).
 *
 * The attachments are siblings of the capsule rather than its contents: the
 * words are one object and the files are another, the way a message app
 * draws them. A prompt that carried only files draws no capsule at all. */
function UserBubble({
  entry,
  onRewind,
  time,
  uploadBase,
  entryKeyAttr,
  highlighted,
  agentName,
  onReply,
  onOpenMenu,
  onJumpToReply,
}: {
  entry: StellaEntry;
  onRewind?: (timestamp: number, text: string) => void;
  time: ComponentChildren;
  uploadBase: string;
  entryKeyAttr?: string;
  highlighted?: boolean;
  agentName: string;
  onReply?: (entry: StellaEntry) => void;
  onOpenMenu?: (entry: StellaEntry, x: number, y: number) => void;
  onJumpToReply?: (target: ReplyTarget) => void;
}) {
  const t = useT();
  const press = useMessagePress(entry, onOpenMenu);
  return (
    <div
      className="msg-user-wrap"
      data-entry-key={entryKeyAttr}
      data-highlight={highlighted ? "true" : undefined}
      {...press}
    >
      {entry.text ? (
        <div className="msg user">
          <div className="msg-body">
            {entry.replyTo && (
              <ReplyQuote
                replyTo={entry.replyTo}
                agentName={agentName}
                onJump={onJumpToReply}
              />
            )}
            <p className="msg-user-text">{entry.text}</p>
          </div>
        </div>
      ) : (
        entry.replyTo && (
          <div className="msg-reply-only">
            <ReplyQuote
              replyTo={entry.replyTo}
              agentName={agentName}
              onJump={onJumpToReply}
            />
          </div>
        )
      )}
      {/* A prompt's pictures and files are what came with the words, so they
          are a block of their own under the capsule, not a list inside it.
          Their bytes are read back from the machine, where they live. */}
      {entry.files.length > 0 && (
        <PromptAttachments files={entry.files} base={uploadBase} />
      )}
      <div className="msg-meta">
        {/* An attachment-only prompt has no words to restore. Its files live
            in the machine and cannot be put back into the composer, so the
            control would open an empty field. */}
        {onReply && (
          <button
            type="button"
            className="msg-action-btn"
            aria-label={t("chat.message.reply")}
            title={t("chat.message.reply")}
            onClick={() => onReply(entry)}
          >
            <IconCornerUpLeft size={16} stroke={1.5} />
          </button>
        )}
        {entry.text && onRewind !== undefined && (
          <button
            type="button"
            className="msg-action-btn"
            aria-label={t("chat.message.rewind")}
            onClick={() => onRewind(entry.timestamp, entry.text)}
          >
            <IconArrowBackUp size={16} stroke={1.5} />
          </button>
        )}
        {entry.text && <MessageCopyButton text={entry.text} />}
        {time}
      </div>
    </div>
  );
}

/** The agent's message: the reader's capsule mirrored to the left, in the
 * neutral bubble colour. */
function AgentBubble({
  entry,
  continued,
  entering,
  entryKeyAttr,
  highlighted,
  agentName,
  visualBase,
  attachBase,
  onSend,
  onReply,
  onOpenMenu,
  onJumpToReply,
  time,
}: {
  entry: StellaEntry;
  continued: boolean;
  /** See StellaMessage's `entering`. */
  entering: boolean;
  entryKeyAttr?: string;
  highlighted?: boolean;
  agentName: string;
  visualBase: string;
  attachBase: string;
  onSend?: (text: string) => void;
  onReply?: (entry: StellaEntry) => void;
  onOpenMenu?: (entry: StellaEntry, x: number, y: number) => void;
  onJumpToReply?: (target: ReplyTarget) => void;
  time: ComponentChildren;
}) {
  const t = useT();
  const press = useMessagePress(entry, onOpenMenu);
  return (
    <div
      className={`stella-msg${continued ? " continued" : ""}`}
      data-enter={entering || undefined}
      data-entry-key={entryKeyAttr}
      data-highlight={highlighted ? "true" : undefined}
      {...press}
    >
      <div className="stella-msg-main">
        <div className="stella-msg-bubble">
          {/* `msg-body` as well as stella's own class: the body's shared
           * language (code blocks, inline code, paragraph rhythm) is written
           * once, in chat.css, keyed on that class — the same one the user's
           * bubble and every code-mode body carry. Without it a `<pre>` is
           * an unstyled element with `overflow-x: visible`, so one long line
           * stretched the column and made the whole transcript scroll
           * sideways instead of the code block scrolling inside itself. */}
          <div className="stella-msg-body msg-body markdown">
            {entry.replyTo && (
              <ReplyQuote
                replyTo={entry.replyTo}
                agentName={agentName}
                onJump={onJumpToReply}
              />
            )}
            {/* The message in the order it was written: its words and the
             * cards the agent put between them (see
             * shared/chat-ui/segments.ts). */}
            {entry.segments.map((segment, index) => (
              <SegmentView
                key={index}
                segment={segment}
                onSend={onSend}
                visualBase={visualBase}
              />
            ))}
            <AttachmentCard attachments={entry.attachments} base={attachBase} />
          </div>
        </div>
        {/* The time, then the copy control — the same shape as the reader's
         * own message, only mirrored: there the buttons come before the
         * clock because the bubble is right-aligned, here the text starts
         * on the left, so the clock comes first and the button closes the
         * row. Copying the agent's words is what a reader does with an
         * answer (a command, a path, a paragraph) and it was the one
         * message they could not take away. This control is the one drawn
         * at rest: the answer is what the reader came for, and a button
         * waiting for a hover had no wrapper here to wait on. */}
        <div className="msg-meta start">
          {time}
          {onReply && (
            <button
              type="button"
              className="msg-action-btn rest"
              aria-label={t("chat.message.reply")}
              title={t("chat.message.reply")}
              onClick={() => onReply(entry)}
            >
              <IconCornerUpLeft size={16} stroke={1.5} />
            </button>
          )}
          {entry.text && <MessageCopyButton text={entry.text} rest />}
        </div>
      </div>
    </div>
  );
}

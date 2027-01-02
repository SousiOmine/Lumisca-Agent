import { IconArrowBackUp, IconCornerUpLeft } from "@tabler/icons-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { allowsNativeContextMenu } from "../../context-menu-guard.ts";
import { formatClockTime } from "../../format.ts";
import { useLocale, useT } from "../../i18n.ts";
import type { ReplyTarget, StellaEntry } from "../../types.ts";
import { AttachmentCard } from "../chat/AttachmentCard.tsx";
import { MessageCopyButton } from "../chat/MessageCopyButton.tsx";
import { SegmentView } from "../chat/SegmentView.tsx";
import { AgentAvatar } from "./AgentAvatar.tsx";
import { PromptAttachments } from "./PromptAttachments.tsx";
import { ReplyQuote } from "./ReplyQuote.tsx";

/**
 * One message of a stella conversation, as a message app draws it: the
 * agent's face, name and time, then its prose on the sheet without a bubble
 * fill; the reader's own words in an accent-tinted bubble on the right.
 *
 * The agent's message carries a small avatar and a name line on the first
 * message of a run. A `continued` true is the same speaker carrying on: the
 * gap above closes and the avatar and name are not repeated, so a run reads
 * as one answer without printing the face on every line. A message from
 * another agent (`fromAgent`) is a different speaker: it keeps its sender's
 * name and sits in an outlined card so the reader never mistakes it for this
 * agent's own words.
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
  agentId = "",
  agentIcon = "",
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
  /** The agent's name, shown on a quoted reply to its own message and on the
   * message's own name line. */
  agentName: string;
  /** The agent's id, for the avatar's colour derivation. */
  agentId?: string;
  /** The agent's stored icon name, or "" for the initial. */
  agentIcon?: string;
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
      agentId={agentId}
      agentIcon={agentIcon}
      visualBase={visualBase}
      attachBase={attachBase}
      onSend={onSend}
      onReply={onReply}
      onOpenMenu={onOpenMenu}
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
      // A mouse opens the menu with a right click; holding the left button
      // down is how a reader selects text.
      if (event.pointerType === "mouse") return;
      const target = event.target;
      if (
        target instanceof Element &&
        (target.closest("button, a") || allowsNativeContextMenu(target))
      ) {
        return;
      }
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
      if (allowsNativeContextMenu(event.target)) return;
      event.preventDefault();
      clear();
      onOpenMenu(entry, event.clientX, event.clientY);
    },
  };
}

/** The reader's own message: the accent-tinted bubble, then its attachments,
 * then the time. The rewind and copy actions live in the same row and appear
 * on hover (and always on a touch screen, see chat.css).
 *
 * The attachments are siblings of the bubble rather than its contents: the
 * words are one object and the files are another, the way a message app
 * draws them. A prompt that carried only files draws no bubble at all. */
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
      {entry.replyTo && (
        <div className="msg-reply-outside">
          <ReplyQuote
            replyTo={entry.replyTo}
            agentName={agentName}
            onJump={onJumpToReply}
          />
        </div>
      )}
      {entry.text && (
        <div className="msg user">
          <div className="msg-body">
            <p className="msg-user-text">{entry.text}</p>
          </div>
        </div>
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

/** The agent's message: flat prose on the sheet, with the speaker's small
 * avatar and a name-and-time line above it. Another agent's message keeps
 * its sender's name and an outlined card around the body. */
function AgentBubble({
  entry,
  continued,
  entering,
  entryKeyAttr,
  highlighted,
  agentName,
  agentId,
  agentIcon,
  visualBase,
  attachBase,
  onSend,
  onReply,
  onOpenMenu,
  time,
}: {
  entry: StellaEntry;
  continued: boolean;
  /** See StellaMessage's `entering`. */
  entering: boolean;
  entryKeyAttr?: string;
  highlighted?: boolean;
  agentName: string;
  agentId: string;
  agentIcon: string;
  visualBase: string;
  attachBase: string;
  onSend?: (text: string) => void;
  onReply?: (entry: StellaEntry) => void;
  onOpenMenu?: (entry: StellaEntry, x: number, y: number) => void;
  time: ComponentChildren;
}) {
  const t = useT();
  const press = useMessagePress(entry, onOpenMenu);
  const fromAgent = entry.fromAgent;
  const speakerName = fromAgent?.name ?? agentName;
  // The sender label of another agent stays on every one of its messages;
  // this agent's own name is printed once per run (see `continued`).
  const showName = fromAgent !== undefined || !continued;
  const showAvatar = !continued;
  return (
    <div
      className={`stella-msg stella-msg-agent${continued ? " continued" : ""}`}
      data-enter={entering || undefined}
      data-entry-key={entryKeyAttr}
      data-highlight={highlighted ? "true" : undefined}
      data-from-agent={fromAgent !== undefined ? "true" : undefined}
      {...press}
    >
      {showAvatar && (
        <AgentAvatar
          agentId={fromAgent?.id ?? agentId}
          name={speakerName}
          icon={fromAgent === undefined ? agentIcon : ""}
          size={28}
          className="stella-msg-avatar"
        />
      )}
      <div className="stella-msg-main">
        <div className="stella-msg-who">
          {showName && speakerName !== "" && (
            <span
              className={
                fromAgent !== undefined ? "stella-msg-from" : "stella-msg-name"
              }
            >
              {speakerName}
            </span>
          )}
          {time}
        </div>
        <div className="stella-msg-bubble">
          {/* `msg-body` as well as stella's own class: the body's shared
           * language (code blocks, inline code, paragraph rhythm) is written
           * once, in chat.css, keyed on that class — the same one the user's
           * bubble and every code-mode body carry. Without it a `<pre>` is
           * an unstyled element with `overflow-x: visible`, so one long line
           * stretched the column and made the whole transcript scroll
           * sideways instead of the code block scrolling inside itself. */}
          <div className="stella-msg-body msg-body markdown">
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
        {/* The reply and copy controls sit under the body, at rest: the
         * answer is what the reader came for, and a button waiting for a
         * hover had no wrapper here to wait on. The clock is in the name
         * line above, so the row holds actions only. */}
        <div className="msg-meta start">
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

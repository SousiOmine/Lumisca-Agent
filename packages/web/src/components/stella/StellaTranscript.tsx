import { Fragment } from "preact";
import { useMemo, useState } from "preact/hooks";
import { formatDaySeparator, startOfDay } from "../../format.ts";
import type { TranscriptPositionStore } from "../../hooks/transcript-positions.ts";
import { useArrivals } from "../../hooks/useArrivals.ts";
import { useTranscriptScroll } from "../../hooks/useTranscriptScroll.ts";
import { useLocale, useT } from "../../i18n.ts";
import {
  entryKey,
  type StellaConversationState,
  transcriptEntries,
} from "../../stella-state.ts";
import type {
  AskAnswer,
  PendingPrompt as PendingPromptData,
  ReplyTarget,
  StellaEntry,
} from "../../types.ts";
import { AppCard } from "../chat/AppCard.tsx";
import { PendingPrompt } from "../chat/PendingPrompt.tsx";
import { RunningIndicator } from "../chat/RunningIndicator.tsx";
import { ScrollToBottomButton } from "../chat/ScrollToBottomButton.tsx";
import { Fold } from "../Panel.tsx";
import { QuestionPanel } from "../QuestionPanel.tsx";
import { EnvRequestCard } from "./EnvRequestCard.tsx";
import { ShareRequestCard } from "./ShareRequestCard.tsx";
import { StellaMessage } from "./StellaMessage.tsx";
import { StellaMessageMenu } from "./StellaMessageMenu.tsx";

/**
 * A stella conversation: the user's words and the messages the agent sent,
 * one after another, with the day they were said under a separator — the
 * shape a message app has.
 *
 * There is no turn header, no work log, no tool row and no streaming reply,
 * because none of them is ever sent (see the server's stella-stream
 * projection): a message appears whole when its turn ends — the agent's
 * final text, or what it sent with `send_chat`. A run that says nothing (its
 * turn wrote the silence sentinel) therefore shows only the typing dots,
 * then nothing — this component cannot accidentally draw the agent's
 * narration.
 */
export function StellaTranscript({
  conversation,
  pending,
  agentName = "",
  agentId = "",
  agentIcon = "",
  visualBase,
  attachBase,
  uploadBase,
  onRewind,
  onSend,
  onReply,
  onJumpToReply,
  onAnswer,
  onProvideEnv,
  onDeclineEnv,
  onPickShare,
  onDeclineShare,
  onLoadOlder,
  loadingOlder,
  pinToken,
  highlightedKey,
  scrollKey,
  scrollPositions,
}: {
  conversation: StellaConversationState;
  /** A prompt sent whose server entry has not arrived yet. */
  pending?: PendingPromptData;
  /** The agent's name, for quoting its messages in a reply and for the name
   * line above its own messages. */
  agentName?: string;
  /** The agent's id, for the avatar beside its messages. */
  agentId?: string;
  /** The agent's stored icon, or "" for the initial. */
  agentIcon?: string;
  /** Asset base of the conversation (see MarkdownBlock). */
  visualBase: string;
  /** Attachment base of the conversation (the files send_chat sent). */
  attachBase: string;
  /** Where a prompt's own files are read back from: the machine, through the
   * conversation's upload route (their bytes live there, not in the
   * transcript). */
  uploadBase: string;
  /** Rewind from an entry onward (the entry's timestamp names it). Omitted
   * for a read-only conversation (a disabled agent's): there is no
   * transcript to rewrite, so the control is not drawn. */
  onRewind?: (timestamp: number, text: string) => void;
  /** Send a card's answer as the user's next message. Omitted for the same
   * reason: the card is history, and its choices are drawn inert. */
  onSend?: (text: string) => void;
  /** Make this message the reply target. Omitted in a read-only
   * conversation. */
  onReply?: (entry: StellaEntry) => void;
  /** Jump to the message a reply points at. */
  onJumpToReply?: (target: ReplyTarget) => void;
  /** The user answered a pending ask (an ACP permission request): the answer
   * goes to the blocked run, and the card disappears when the server says
   * so. */
  onAnswer: (toolCallId: string, answers: AskAnswer[]) => Promise<void>;
  /** The user entered the value `vm_env` asked for. The card that asks is
   * drawn here rather than over the window: the request is a turn of the
   * conversation (see EnvRequestCard). */
  onProvideEnv: (value: string, toolCallId: string) => Promise<void>;
  /** The user refused to give the value. */
  onDeclineEnv: (toolCallId: string) => Promise<void>;
  /** Open the folder dialog (the card's button). It is the view's one sheet,
   * not a child of the transcript. */
  onPickShare: () => void;
  /** The user refused to lend one. */
  onDeclineShare: (toolCallId: string) => Promise<void>;
  /** Read the entries before the loaded window (the reader reached the
   * top). Returns whether a read started. */
  onLoadOlder: () => boolean;
  /** Whether that read is still in flight. */
  loadingOlder: boolean;
  /** Bumped on submit: this component owns the scroll element, so the jump
   * to the newest entry has to arrive as a prop (see useTranscriptScroll's
   * pinToken). */
  pinToken?: number;
  highlightedKey?: string | null;
  /** Which conversation the scroll element is drawing. This component is
   * kept mounted while the view swaps the conversation underneath it, so
   * the position has to be kept under the conversation's key rather than
   * in the element (see useTranscriptScroll's scrollKey). */
  scrollKey?: string;
  /** The positions by scroll key, owned by the view so the memory
   * survives this component's unmount (the loading skeleton replaces
   * it). */
  scrollPositions?: TranscriptPositionStore;
}) {
  // The transcript holds a WINDOW of the conversation (see the core's
  // session/transcript-window.ts): reaching the top reads the page before it
  // and keeps the entry the reader was looking at in place.
  const t = useT();
  const locale = useLocale();
  const [menu, setMenu] = useState<{
    entry: StellaEntry;
    x: number;
    y: number;
  } | null>(null);
  // The prompt a routine ran is not drawn (see transcriptEntries). Everything
  // below derives from the drawn list, not from the state: a hidden row would
  // otherwise open a day separator above nothing, break the avatar runs, and
  // give the scroll anchor a key that is not in the document.
  const entries = useMemo(
    () => transcriptEntries(conversation.entries),
    [conversation.entries],
  );
  const first = entries[0];
  const { scrollRef, scrolledUp, scrollToBottom } = useTranscriptScroll({
    onReachTop: () => conversation.older !== null && onLoadOlder(),
    loadingOlder,
    firstMessageKey: first === undefined ? undefined : entryKey(first),
    pinToken,
    scrollKey,
    scrollPositions,
  });

  // Which messages may animate in: only the ones that arrived at the live
  // edge of the conversation. The first paint draws the whole loaded window,
  // and paging back inserts history above the reader (see hooks/useArrivals) —
  // neither is an arrival. The keys are memoized: a stella conversation also
  // re-renders on tokens (the run's status), and entryKey rebuilds a string
  // per entry from its attachments and files.
  const keys = useMemo(
    () => entries.map((entry) => entryKey(entry)),
    [entries],
  );
  const entering = useArrivals(keys);

  // The separators are derived, not stored: the day an entry belongs to is
  // a fact about its timestamp, so a re-render (a language switch, a new
  // entry) never leaves a stale label behind. Only an entry that falls on a
  // different day than the one before it opens a separator.
  let previousDay: number | null = null;

  return (
    // stella-transcript は読み込み表示からの切替を面の入場として
    // フェードさせるための印。code mode の Transcript は hidden で保持
    // されるのでこのクラスは付けない。
    <div className="chat-scroll-wrap stella-transcript">
      <div className="chat-scroll" ref={scrollRef}>
        <div className="chat-column stella-column">
          {loadingOlder && (
            <p className="chat-history-note" role="status" key="loading-older">
              {t("chat.history.loadingOlder")}
            </p>
          )}
          {entries.length === 0 &&
            pending === undefined &&
            !conversation.running && (
              <p className="stella-loading" role="status" key="empty">
                {t("chat.stella.transcript.empty")}
              </p>
            )}
          {entries.map((entry, index) => {
            const day = startOfDay(entry.timestamp);
            const newDay = day !== previousDay;
            previousDay = day;
            const previous = entries[index - 1];
            // A run of the agent's messages reads as one answer: the gap
            // belongs to the first of the run only. A message from another
            // agent is a different speaker and starts its own run.
            const speaker = (item: typeof entry) =>
              item.role === "user"
                ? "user"
                : item.fromAgent !== undefined
                  ? `agent:${item.fromAgent.id}`
                  : "self";
            const continued =
              entry.role !== "user" &&
              !newDay &&
              previous !== undefined &&
              previous.role !== "user" &&
              speaker(previous) === speaker(entry);
            const key = entryKey(entry);
            return (
              <Fragment key={`${entry.role}-${entry.timestamp}-${index}`}>
                {newDay && (
                  <div className="stella-day" role="separator">
                    <span>{formatDaySeparator(entry.timestamp, locale)}</span>
                  </div>
                )}
                <StellaMessage
                  entry={entry}
                  continued={continued}
                  entering={entering.has(key)}
                  entryKeyAttr={key}
                  highlighted={highlightedKey === key}
                  agentName={agentName}
                  agentId={agentId}
                  agentIcon={agentIcon}
                  visualBase={visualBase}
                  attachBase={attachBase}
                  uploadBase={uploadBase}
                  onRewind={onRewind}
                  onSend={onSend}
                  onReply={onReply}
                  onOpenMenu={(target, x, y) =>
                    setMenu({ entry: target, x, y })
                  }
                  onJumpToReply={onJumpToReply}
                />
              </Fragment>
            );
          })}
          {pending !== undefined && (
            <PendingPrompt
              key="pending"
              text={pending.text}
              images={pending.images}
              files={pending.files ?? []}
              replyTo={pending.replyTo}
              agentName={agentName}
              variant="stella"
            />
          )}
          {conversation.liveUi !== null && (
            <AppCard
              key="live-ui"
              json={conversation.liveUi.json}
              streaming
              onSend={onSend}
            />
          )}
          {/* An ask the run is blocked on, at the live edge where the
           * answer belongs. It sits in the message column like a message:
           * the agent is the one asking. ACP permission requests arrive
           * here (the ask tool is not part of a stella session's set). */}
          <Fold key="questions" open={conversation.questions.length > 0}>
            {conversation.questions.length > 0 && (
              <div className="stella-msg">
                <div className="stella-msg-main">
                  <QuestionPanel
                    pending={conversation.questions}
                    onAnswer={onAnswer}
                  />
                </div>
              </div>
            )}
          </Fold>
          {/* The question the run is blocked on, at the live edge where the
           * answer belongs. It sits in the message column like a message:
           * the agent is the one asking. */}
          {/* 回答・切断で消える判定は即時に行い、DOM の除去だけは Fold が
           * 高さを畳むまで遅らせる（消えた瞬間に下の行が跳ばないように）。 */}
          <Fold key="env-request" open={conversation.envRequest !== null}>
            {conversation.envRequest !== null && (
              <div className="stella-msg">
                <div className="stella-msg-main">
                  <EnvRequestCard
                    // A different request is a different field: without this,
                    // a resync that replaces one request with another would keep
                    // the value typed for the first.
                    key={conversation.envRequest.toolCallId}
                    request={conversation.envRequest}
                    onProvide={onProvideEnv}
                    onDecline={onDeclineEnv}
                  />
                  {/* The sheet announced itself (a dialog takes the attention);
                   * a card does not, so the request says its sentence once for
                   * a screen reader. Silent otherwise: the same sentence is
                   * written in the card right beside it. */}
                  <span className="visually-hidden" role="status">
                    {t("chat.stella.env.request", {
                      name: conversation.envRequest.name,
                    })}
                  </span>
                </div>
              </div>
            )}
          </Fold>
          {/* The agent wants a folder from this computer. Like the env card it
           * sits in the message column: the agent is the one asking.
           * 消える判定は即時に行い、除去だけを Fold の畳みに遅らせる。 */}
          <Fold
            key="share-request"
            open={conversation.shareRequest?.kind === "lend"}
          >
            {conversation.shareRequest?.kind === "lend" && (
              <div className="stella-msg">
                <div className="stella-msg-main">
                  <ShareRequestCard
                    key={conversation.shareRequest.toolCallId}
                    request={conversation.shareRequest}
                    onPick={onPickShare}
                    onDecline={onDeclineShare}
                  />
                  <span className="visually-hidden" role="status">
                    {t("chat.stella.share.request.announce")}
                  </span>
                </div>
              </div>
            )}
          </Fold>
          {/* The dots say "the agent is composing". While the run waits for
           * the user it is not composing but blocked, and the card above says
           * so — two opposite signals in one column would read as a stuck
           * run. */}
          {conversation.running &&
            conversation.questions.length === 0 &&
            conversation.envRequest === null &&
            conversation.shareRequest?.kind !== "lend" && (
              <RunningIndicator
                key="running"
                activity={conversation.activity}
              />
            )}
          {conversation.error !== undefined && (
            <p className="error-text" role="alert" key="error">
              {conversation.error}
            </p>
          )}
        </div>
      </div>
      <ScrollToBottomButton open={scrolledUp} onClick={scrollToBottom} />
      {menu !== null && (
        <StellaMessageMenu
          entry={menu.entry}
          x={menu.x}
          y={menu.y}
          canReply={onReply !== undefined}
          canRewind={onRewind !== undefined && menu.entry.role === "user"}
          onReply={(entry) => onReply?.(entry)}
          onRewind={(entry) => onRewind?.(entry.timestamp, entry.text)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

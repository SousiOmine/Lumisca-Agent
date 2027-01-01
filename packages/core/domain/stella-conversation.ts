/**
 * What a client of a stella conversation receives.
 *
 * A stella conversation is a chat with a counterpart: the user's words and
 * the agent's replies (the final text of a turn, and what `send_chat` sent
 * with it), nothing about how the work was done. The model's history is a
 * different thing — it also carries the agent's narration, context
 * publications, tool calls and results, notifications and compaction
 * checkpoints — so the two are separate types on separate endpoints
 * (`/api/stella/conversations/:agentId`), instead of one transcript that
 * every viewer filters for itself.
 *
 * The split is what keeps the mode's promise (a conversation, not a work
 * log) from depending on a client remembering to hide rows. A client that
 * never receives a `Date: …` publication cannot show it — and one that never
 * receives a turn's narration cannot leak it into a conversation the agent
 * was not addressing.
 */

import type { AttachmentRef, PromptFileRef } from "../shared/attachments.ts";
import type { UiSegment } from "../shared/chat-ui/types.ts";
import type { AskTurn } from "../shared/interaction.ts";
import type { ThinkingLevel } from "../shared/providers.ts";
import type { ReplyTarget } from "./message.ts";
import type { FolderShare } from "./share.ts";

/** One thing the user or the agent said, as the conversation shows it.
 *
 * **An agent's entry is a reply: the text of its final turn, and what
 * `send_chat` sent alongside it (the words, the card, the files).** A model
 * asked anything has to produce text, and a turn that ends without a tool
 * call is that answer — the default, so a forgotten `send_chat` cannot leave
 * the user waiting. A turn that stopped to call a tool is narration, not an
 * entry, and neither is the silence sentinel (`NO_RESPONSE`); see
 * agent/stella-stream.ts. */
export interface StellaEntry {
  /** `user` is the person talking; `assistant` is the agent. There is no
   * other role in a conversation (stella has no modes, no notifications). */
  role: "user" | "assistant";
  /** The message's words, with the cards taken out ("" for a message that
   * only showed cards or files). This is what a preview, a notification and
   * the conversation search read. */
  text: string;
  /** What the message draws, in the order it was written: its prose and the
   * cards the agent put between the words (see shared/chat-ui/segments.ts).
   * A card is a block of the reply itself, so a message may hold several and
   * the text before and after each of them. The user's own message has one
   * text segment: their words are never read as markup. */
  segments: UiSegment[];
  /** Files the agent sent with `send_chat`, in the order it named them.
   * Like a card, the files ARE part of the message (something to look at or
   * keep), so they travel with it while the tool call itself stays in the
   * model's history. Empty for a message that sent none. */
  attachments: AttachmentRef[];
  /** Files and pictures the user attached to the prompt (a drop or a
   * paste). They are the message's content, so they are drawn under its
   * text as a block of their own, outside the capsule. The bytes live in the
   * machine, not here: a client asks for one by `ref` (see the
   * prompt-upload route) and draws what comes back, or says the file is gone
   * when the machine no longer has it. Empty for the agent's entries. */
  files: PromptFileRef[];
  /** The routine whose run asked this (its name), when the user did not
   * type the message. Its text is the routine's standing instruction — the
   * request the agent wrote down when the routine was created — so a client
   * must NOT draw the entry as the user's words: a request they scheduled is
   * not a sentence they wrote, and the agent list's second line does not
   * speak for it either (see shared/stella-preview.ts). The name still
   * travels — it is part of the entry's identity and what rewind and the
   * cursor key on. Absent for everything they typed. */
  routine?: string;
  /** The message this prompt replies to, as it was when the prompt was
   * sent. A user entry only; the agent's replies never carry one. */
  replyTo?: ReplyTarget;
  /** Set when another agent wrote this entry: the primary agent's message to
   * this conversation's agent. The entry is drawn on the agent's side but
   * labelled with the sender's name. */
  fromAgent?: { id: string; name: string };
  /** Epoch ms, from the message itself: rewind names a message by it. */
  timestamp: number;
}

/** How a client matches an entry to the transcript messages a rewind removed:
 * the role the entry is drawn as and the message's timestamp.
 *
 * A message is not what the conversation draws. A `send_chat` result is an
 * assistant entry, a narration message before a tool call is nothing at all,
 * and a routine's prompt is a user entry whether it arrived as a user or a
 * mode message — so the server maps the transcript's identities to this pair
 * where the projection knows the rule (agent/stella-stream.ts). The pair is
 * coarser than an entry's own key, which separates entries that share a
 * millisecond by what they said. */
export interface StellaEntryIdentity {
  role: StellaEntry["role"];
  timestamp: number;
}

/** A pending ask (the `ask` tool): the questions the run is blocked on. */
export type StellaQuestion = AskTurn;

/** The screen hand-over the run waits on (`vm_ask_user`). */
export interface StellaHandover {
  toolCallId: string;
  reason: string;
  instructions: string | null;
  /** When the wait ends on its own (epoch ms). The pane says when, so a
   * user who returns late knows the run resumed without them. */
  expiresAt: number;
}

/** The environment variable the run waits on (`vm_env`).
 *
 * There is no value field, and that is the whole contract: the user types
 * the value in the client and posts it to the conversation's env endpoint,
 * which writes it into the machine. Nothing that reaches a client's state,
 * the event stream or the transcript carries it. */
export interface StellaEnvRequest {
  toolCallId: string;
  name: string;
  /** The name already had a value: the card says the entry is replaced. */
  exists: boolean;
  /** When the wait ends on its own (epoch ms). */
  expiresAt: number;
}

/** What the run waits on while it asks about a lent folder: the request for
 * one (`share_request`), or the withdrawal of one (`share_disconnect`).
 *
 * Both are one field in the conversation because both can block the same run
 * and a client can only be asked one thing at a time. A `disconnect` is not
 * a question for the user: the page forwards it to the desktop shell, which
 * owns the loan, and the user is only told if it fails. */
export type StellaShareRequest =
  | {
      kind: "lend";
      toolCallId: string;
      /** Why the agent needs a folder, in its own words. */
      reason: string;
      /** When the wait ends on its own (epoch ms). */
      expiresAt: number;
    }
  | {
      kind: "disconnect";
      toolCallId: string;
      /** The grant's id: what the page passes to the shell's
       * `share/revoke`. */
      id: string;
      /** The folder's name in the namespace (`/lend/<name>`). */
      name: string;
      expiresAt: number;
    };

/** Everything a client needs to draw a conversation from nothing: the
 * messages, whether a run is going right now, and what is blocking it.
 * Read in one handler so the pieces describe the same instant. */
export interface StellaConversationSnapshot {
  entries: StellaEntry[];
  /** The cursor for the window before these entries, or null at the
   * conversation's beginning. A conversation is served one window at a time
   * (see core's session/transcript-window.ts): a long one must not be sent
   * whole on every reconnect, so a client reads further only when the reader
   * scrolls up. */
  older: string | null;
  /** A run is active (its `agent_start` is never replayed). */
  running: boolean;
  /** Questions awaiting the user's answers; empty when none. */
  questions: StellaQuestion[];
  /** The screen hand-over the run is blocked on, or null. */
  handover: StellaHandover | null;
  /** The environment variable the run is waiting for the user to fill in
   * (`vm_env`), or null. Carries the name and whether it already has a
   * value — never a value. */
  envRequest: StellaEnvRequest | null;
  /** The folder the run is waiting on (`share_request` /
   * `share_disconnect`), or null. */
  shareRequest: StellaShareRequest | null;
  /** The folders the user lent this conversation from their own computer
   * (see core/share). Empty when none — the usual case. */
  shares: FolderShare[];
  /** The last run's failure, cleared when a new run starts. */
  error?: string;
  /** The agent's name: the conversation's title. */
  agentName: string;
  /** Whether the agent is switched off. A disabled conversation is
   * read-only: its entries come from the store, nothing about it is running,
   * and the client draws no composer, no screen and no rewind. */
  disabled: boolean;
  /** Where the conversation's published images live (`visual:` references).
   * The client addresses the conversation by agent, so this id is the one
   * thing it learns about the session — objects, not addressing.
   *
   * Null when the agent is disabled and its conversation was never opened:
   * there is no session row to name, and nothing to read from one. */
  sessionId: string | null;
  /** The model this conversation runs on, so the composer's model line shows
   * it and can switch it (POST `…/model`). The session row is the source of
   * truth; reading it here keeps a reopened conversation honest even when the
   * app default has changed since. Null for the case `sessionId` describes:
   * no row exists, and a disabled conversation cannot be run on anything. */
  model: { provider: string; modelId: string } | null;
  /** The thinking level the conversation's model runs at, and the levels it
   * supports. The composer's model line shows a strength control beside the
   * model when there is more than one level, the same as code mode's: a
   * stella conversation is where a long, multi-step request is most likely
   * to need one.
   *
   * The level belongs to the MODEL (the settings store keys it by provider
   * and model), so this is not the conversation's state — it is what the
   * model's row says right now, read through the session's model. */
  thinkingLevel?: ThinkingLevel;
  thinkingLevels?: ThinkingLevel[];
  /** The conversation's revision at the moment of this snapshot, so a
   * later `GET …/revision` can tell whether anything was missed. */
  rev: number;
}

/** The event stream of one conversation. Deliberately small: there is no
 * tool, todo, task, background or goal event, because the conversation has
 * none of those surfaces. A `null` result from the projection means the
 * model-only event ends here.
 *
 * There is no streaming event for TEXT. A message arrives whole when its turn
 * ends: the agent's final text is the reply, so there is nothing to watch
 * being written — the run shows itself with the typing indicator until the
 * answer is finished.
 *
 * A card is the exception: it is presentation rather than words, so it is
 * drawn while the model writes it (a long table appearing row by row reads as
 * progress, not as a half-sentence). The card is cut out of the reply's own
 * text as it streams (agent/run-events.ts), because a stella client never
 * receives that text; the finished `entry` carries the whole card as one of
 * its segments and replaces what was drawn from the fragments. */
/** High-level phase shown beside the typing dots while a run is active.
 * Deliberately coarse so the conversation never leaks tool names or logs. */
export type StellaActivity =
  "thinking" | "working" | "browsing" | "searching" | "files";

export type StellaEvent =
  | { type: "agent_start" }
  /** The run ended. `silent` marks a routine's run that said nothing and was
   * removed from the conversation. */
  | { type: "agent_end"; silent?: boolean }
  /** Coarse phase of an active run, derived from tool traffic without
   * exposing tool names or arguments. */
  | { type: "activity"; activity: StellaActivity }
  /** One finished message (a prompt, or what the agent sent). */
  | { type: "entry"; entry: StellaEntry }
  /** A fragment of an app card being written into a reply: the JSON appended
   * since the previous fragment of that card. */
  | { type: "ui_delta"; toolCallId: string; delta: string }
  /** The message that was being written ended without becoming one (a turn
   * that stopped to call a tool is narration, not a reply, and a reply whose
   * card did not parse is discarded): whatever card was being drawn goes. */
  | { type: "ui_end" }
  /** The pending questions changed (asked, answered, or dropped). */
  | { type: "questions"; questions: StellaQuestion[] }
  /** The screen hand-over began or ended (`null`). */
  | { type: "handover"; handover: StellaHandover | null }
  /** The environment-variable request began or ended (`null`). */
  | { type: "env_request"; request: StellaEnvRequest | null }
  /** The folder request began or ended (`null`). */
  | { type: "share_request"; request: StellaShareRequest | null }
  /** The folders lent to this conversation from the user's own computer
   * changed. The whole list travels, so the client replaces it. */
  | { type: "shares"; shares: FolderShare[] }
  /** The conversation was rewound from a message onward: these entries were
   * deleted, and so was everything after them.
   *
   * Named rather than described as a cut, because the entries are what a
   * client holds: it drops exactly these and never has to decide where the
   * boundary was. A re-read cannot carry the same fact — merging a window
   * only adds — so this event is the only way a deleted turn leaves a screen
   * that is already showing it. */
  | { type: "truncated"; removed: StellaEntryIdentity[] }
  | { type: "error"; message: string };

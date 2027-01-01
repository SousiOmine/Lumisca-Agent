import { REPLY_TEXT_CHARS, sameAsks } from "@lumisca/core/shared";
import {
  type MergeRules,
  mergeWindow,
  prependHistoricWindow as prependHistoric,
} from "./events.ts";
import type {
  FolderShare,
  PendingPrompt,
  ReplyTarget,
  StellaActivity,
  StellaConversationSnapshot,
  StellaEntry,
  StellaEntryIdentity,
  StellaEnvRequest,
  StellaEvent,
  StellaHandover,
  StellaQuestion,
  StellaShareRequest,
  ThinkingLevel,
} from "./types.ts";

/**
 * One stella conversation's state, and the reducer that advances it.
 *
 * Deliberately not `SessionView`: that type carries what a code-mode tab
 * needs (tool timers, todo/task/background panels, rewind tombstones for a
 * session list that stella does not have). A conversation is entries and what
 * is blocking the run — so this store holds exactly that, and its reducer can
 * be read in one sitting.
 *
 * There is no streaming text. A message arrives whole when its turn ends —
 * the agent's final text, or what it sent with `send_chat` — so there is no
 * half-written reply to hold. The run's presence is `running` alone (the
 * transcript draws its typing dots from it).
 *
 * The reducer is pure so the event handling can be tested without a socket,
 * a browser or a server: the hook that owns the connection only calls
 * `applyStellaEvent`.
 */

export interface StellaConversationState {
  /** The loaded window of the conversation, oldest first (a long
   * conversation is read one window at a time; see the core's
   * session/transcript-window.ts). */
  entries: StellaEntry[];
  /** The cursor for the entries before `entries[0]`, or null at the
   * conversation's beginning. */
  older: string | null;
  running: boolean;
  /** Coarse phase of an active run, or null when idle. */
  activity: StellaActivity | null;
  /** The app card being written into the reply right now, as far as it has
   * arrived, or null. The run has no streaming TEXT (a reply arrives whole),
   * but a card is presentation: drawing it while it is written reads as
   * progress. The finished entry carries the whole spec and clears this;
   * `ui_end` clears it when the message turns out to be narration. */
  liveUi: { toolCallId: string; json: string } | null;
  questions: StellaQuestion[];
  handover: StellaHandover | null;
  /** The environment variable the run waits for the user to fill in, or
   * null. Carries the name only — a value never reaches the client. */
  envRequest: StellaEnvRequest | null;
  /** The folder the run waits on: a request to lend one, or the withdrawal
   * of one, or null. A `disconnect` is not a question for the user — the
   * page forwards it to the shell — so only a `lend` draws a card. */
  shareRequest: StellaShareRequest | null;
  /** The folders the user lent this conversation from their own computer.
   * A security fact, not progress: the view shows it for as long as it
   * lasts, and the whole list travels on every change. */
  shares: FolderShare[];
  error?: string;
  /** The agent's name: the conversation's title. */
  agentName: string;
  /** The agent is switched off, so the conversation is read-only: no
   * composer, no screen, no rewind, and no event stream to keep open. */
  disabled: boolean;
  /** The model the conversation runs on (the session row's choice), shown in
   * the composer's model line. Null before the first snapshot arrives. */
  model: { provider: string; modelId: string } | null;
  /** The thinking strength the conversation's model runs at, and the levels
   * it supports. Read from the model's own settings row: it is not the
   * conversation's state, and a change made in the settings panel applies
   * here too. Null before the first snapshot arrives. */
  thinking: {
    level: ThinkingLevel;
    levels: ThinkingLevel[];
  } | null;
}

/**
 * The state of a conversation just read from the server, merged into what the
 * client already holds.
 *
 * The snapshot is a WINDOW of the conversation (see the core's
 * session/transcript-window.ts), and it is read again after every WS drop and
 * revision gap. The entries are merged by identity rather than replaced: a
 * reader who paged back through older windows keeps them, and the window that
 * just arrived adds what the socket never delivered. A window that shares
 * nothing with the state means the client is not at the conversation's end any
 * more; it is taken as the state, cursor included.
 */
export function stellaStateOf(
  snapshot: StellaConversationSnapshot,
  current?: StellaConversationState,
): StellaConversationState {
  const merged =
    current === undefined
      ? { entries: snapshot.entries, replaced: true }
      : mergeEntries(current.entries, snapshot.entries);
  return {
    entries: merged.entries,
    // The client keeps the cursor of the oldest entry it loaded unless the
    // whole window replaced it: a window that starts inside what it holds
    // must not lose the reader's way back.
    older: merged.replaced ? snapshot.older : current!.older,
    running: snapshot.running,
    activity: snapshot.running ? (current?.activity ?? "thinking") : null,
    // A snapshot is the finished conversation; a card being written belongs
    // to the run that is still going, and a reconnect picks the rest up from
    // the events that follow.
    liveUi: null,
    questions: snapshot.questions,
    handover: snapshot.handover,
    envRequest: snapshot.envRequest,
    shareRequest: snapshot.shareRequest,
    shares: snapshot.shares,
    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
    agentName: snapshot.agentName,
    disabled: snapshot.disabled,
    model: snapshot.model,
    thinking: {
      level: snapshot.thinkingLevel ?? "off",
      levels: snapshot.thinkingLevels ?? [],
    },
  };
}

/**
 * Merge the newest window of a conversation into the entries a client holds.
 * The rule is the one both transcripts share (events/merge.ts): entries are
 * ordered by the transcript, so the window anchors on the ones with the same
 * identity and anything the client lacks goes in front of the anchor it
 * precedes; anything after the last anchor extends the end. A window that
 * shares nothing replaces the entries (the client fell behind by more than a
 * page), and a window that changes nothing returns what was passed in.
 *
 * What differs from a code-mode session is only the identity: a conversation
 * entry is identified by what it says (see entryKey), and a key is unique by
 * construction, so one position per key is matched.
 */
function mergeEntries(
  existing: StellaEntry[],
  fetched: StellaEntry[],
): { entries: StellaEntry[]; replaced: boolean } {
  if (fetched.length === 0) return { entries: existing, replaced: false };
  if (existing.length === 0) return { entries: fetched, replaced: false };
  const merged = mergeWindow(
    { items: existing, older: null },
    { items: fetched, older: null },
    ENTRY_RULES,
  );
  return { entries: merged.items, replaced: merged.items === fetched };
}

/** How the merge identifies one conversation entry. */
const ENTRY_RULES: MergeRules<StellaEntry> = {
  key: (entry) => entryKey(entry),
};

/**
 * Put a page the reader asked for (the entries before `older`) in front of
 * what the client holds.
 *
 * The page is asked for by cursor, but the cursor names a point in a
 * conversation that keeps growing: by the time the answer arrives, a run may
 * have appended entries AFTER the cursor. Those are not this page's to insert
 * (see events/merge.ts: the rule stated once for both transcripts).
 */
export function prependOlderEntries(
  state: StellaConversationState,
  fetched: StellaEntry[],
  nextOlder: string | null,
): StellaConversationState {
  const merged = prependHistoric(
    { items: state.entries, older: state.older },
    fetched,
    nextOlder,
    { key: (entry) => entryKey(entry), timestamp: (entry) => entry.timestamp },
  );
  return { ...state, entries: merged.items, older: merged.older };
}

/** Read the pages before the loaded window until one holds `key`.
 *
 * A conversation's transcript holds one window (see the core's
 * session/transcript-window.ts) while search reads the whole stored history,
 * so a match can name an entry the client has not loaded. Jumping there means
 * reading the pages between the window and that entry; this walks them
 * newest-first, hands each page to `apply` as it lands, and stops at the
 * entry or at the history's beginning. `maxPages` bounds the walk: a hit
 * further back is answered as unreachable rather than read page by page.
 *
 * `apply` is a callback rather than a merge done here because the caller
 * applies each page to the LIVE state: a run may append entries while the
 * walk is in flight, and a state rebuilt from `start` would drop them.
 * `readPage` returns the page before its cursor, with the cursor that
 * follows it (see StellaConversationSnapshot). */
/** An entry to walk back to: its key, or a predicate (a reply jump knows
 * the target's role, time and words rather than a full entry key). */
export type EntryMatch = string | ((entry: StellaEntry) => boolean);

function matchesEntry(entry: StellaEntry, match: EntryMatch): boolean {
  return typeof match === "string" ? entryKey(entry) === match : match(entry);
}

export async function readBackToEntry(
  start: Pick<StellaConversationState, "entries" | "older">,
  match: EntryMatch,
  readPage: (
    cursor: string,
  ) => Promise<{ entries: StellaEntry[]; older: string | null }>,
  apply: (cursor: string, entries: StellaEntry[], older: string | null) => void,
  maxPages: number,
): Promise<boolean> {
  if (start.entries.some((entry) => matchesEntry(entry, match))) return true;
  let cursor = start.older;
  for (let page = 0; page < maxPages; page += 1) {
    if (cursor === null) return false;
    const read = await readPage(cursor);
    if (read.entries.length === 0) return false;
    apply(cursor, read.entries, read.older);
    if (read.entries.some((entry) => matchesEntry(entry, match))) return true;
    cursor = read.older;
  }
  return false;
}

/** The reply reference a client sends for one entry: its role and time,
 * and the start of its words to tell entries of one millisecond apart. */
export function replyTargetOfEntry(entry: StellaEntry): ReplyTarget {
  const text = entry.text.slice(0, REPLY_TEXT_CHARS);
  return {
    role: entry.role,
    timestamp: entry.timestamp,
    text,
    ...(entry.text.length > REPLY_TEXT_CHARS ? { truncated: true } : {}),
  };
}

/** Whether an entry is the message a stored reply reference names. */
export function entryMatchesReplyTarget(
  entry: StellaEntry,
  target: ReplyTarget,
): boolean {
  return (
    entry.role === target.role &&
    entry.timestamp === target.timestamp &&
    (target.text === ""
      ? entry.text === ""
      : entry.text.startsWith(target.text))
  );
}

/** Identity of an entry for dedup.
 *
 * An entry arrives more than once — the synthetic start/end pair an injected
 * message emits, and the prompt's placeholder followed by the finished copy —
 * so the client has to recognise "the same entry". Role, timestamp and the
 * attachments' names are NOT enough: the clock is a millisecond, and two
 * sends inside one millisecond (a burst of Enter, an agent that called
 * send_chat twice in one turn) are two different messages that must not
 * collapse into one. The text is what tells them apart, so it is the last
 * component of the key.
 *
 * The one case that must still collide is the pair above: the same message
 * announced twice carries the same text. A message that is republished after
 * an edit would arrive as a new entry, which is the honest reading — the
 * transcript has no edit concept. */
export function entryKey(entry: StellaEntry): string {
  const attachments = entry.attachments.map((file) => file.name).join(",");
  // A prompt's own files are part of its identity: an image-only prompt and
  // an empty prompt of the same millisecond would otherwise be one entry.
  const files = entry.files.map((file) => file.ref).join(",");
  // Two prompts of one millisecond that say the same words differ when one
  // of them came from a routine: the name is part of the identity.
  const cards = entry.segments
    .filter((segment) => segment.type === "app")
    .map((segment) => segment.json)
    .join(",");
  const base = `${entry.role}:${entry.timestamp}:${attachments}:${files}:${cards}:${
    entry.routine ?? ""
  }:${entry.text}`;
  return entry.fromAgent === undefined ? base : `${base}:${entry.fromAgent.id}`;
}

/** Whether a newly arrived entry is the server's copy of a pending prompt.
 * The words and the number of attached files are what the client knows
 * before the server answers; a routine prompt is never one the reader typed. */
export function stellaEntryMatchesPending(
  pending: PendingPrompt,
  entry: StellaEntry,
): boolean {
  return (
    entry.role === "user" &&
    entry.routine === undefined &&
    entry.timestamp > pending.since &&
    entry.text === pending.text &&
    entry.files.length === pending.attachments
  );
}

/** The entries a conversation draws, in order: every entry but a routine's
 * prompt.
 *
 * A routine's run is delivered as the user's prompt, but its text is the
 * instruction the agent wrote down when the routine was created — a standing
 * order, not a sentence the user typed. Drawing it in the reader's own bubble
 * credits them with a request they never made, so the transcript skips the
 * entry and shows only what the run answered. The entry stays in the state:
 * it is the identity of that run (see entryKey) and it is what the agent
 * list's second line names, so it must keep arriving.
 *
 * The caller must derive the transcript from this list rather than skipping
 * rows while rendering: the day separators, the avatar runs and the scroll
 * anchor all read "the entry before this one", and a skipped row would leave
 * a separator with nothing under it or an anchor that is not in the document. */
export function transcriptEntries(
  entries: readonly StellaEntry[],
): StellaEntry[] {
  return entries.filter((entry) => entry.routine === undefined);
}

/** Insert or replace an entry at its existing position (dedup by key), or
 * append it. The position is kept so a later copy of the same message cannot
 * reorder the conversation. */
function upsertEntry(
  entries: StellaEntry[],
  entry: StellaEntry,
): StellaEntry[] {
  const key = entryKey(entry);
  const index = entries.findIndex((e) => entryKey(e) === key);
  if (index === -1) return [...entries, entry];
  if (entries[index] === entry) return entries;
  const next = [...entries];
  next[index] = entry;
  return next;
}

/** The conversation's next state for one event. Returns `null` when nothing
 * changed (the caller then keeps the previous object, so a memoized view does
 * not re-render for a no-op). */
export function applyStellaEvent(
  state: StellaConversationState,
  event: StellaEvent,
): StellaConversationState | null {
  switch (event.type) {
    case "agent_start":
      return state.running &&
        state.activity === "thinking" &&
        state.error === undefined &&
        state.liveUi === null
        ? null
        : {
            ...state,
            running: true,
            activity: "thinking",
            error: undefined,
            liveUi: null,
          };
    case "agent_end":
      return !state.running && state.activity === null && state.liveUi === null
        ? null
        : { ...state, running: false, activity: null, liveUi: null };
    case "activity":
      return state.activity === event.activity
        ? null
        : { ...state, activity: event.activity };
    case "ui_delta": {
      const json =
        state.liveUi?.toolCallId === event.toolCallId
          ? state.liveUi.json + event.delta
          : event.delta;
      return {
        ...state,
        liveUi: { toolCallId: event.toolCallId, json },
      };
    }
    case "ui_end":
      return state.liveUi === null ? null : { ...state, liveUi: null };
    case "truncated":
      return truncateEntries(state, event.removed);
    case "entry": {
      const entries = upsertEntry(state.entries, event.entry);
      // A message arrives whole, so an unchanged list means nothing to
      // re-render — unless a card was being drawn, which the finished entry
      // now replaces.
      return entries === state.entries && state.liveUi === null
        ? null
        : { ...state, entries, liveUi: null };
    }
    case "questions":
      return sameAsks(event.questions, state.questions)
        ? null
        : {
            ...state,
            questions: event.questions,
          };
    case "handover":
      return sameHandover(event.handover, state.handover)
        ? null
        : {
            ...state,
            handover: event.handover,
          };
    case "env_request":
      return sameEnvRequest(event.request, state.envRequest)
        ? null
        : {
            ...state,
            envRequest: event.request,
          };
    case "share_request":
      return sameShareRequest(event.request, state.shareRequest)
        ? null
        : {
            ...state,
            shareRequest: event.request,
          };
    case "shares":
      return sameShares(event.shares, state.shares)
        ? null
        : { ...state, shares: event.shares };
    case "error":
      return { ...state, error: event.message, activity: null, liveUi: null };
  }
}

/**
 * The conversation after a rewind, as the stream reports it: the entries it
 * named are gone.
 *
 * A snapshot cannot express this — `stellaStateOf` merges append-only, so
 * re-reading the conversation keeps the deleted tail — which is why the
 * answer is a function of the event and not of a read. Returns null when
 * nothing changed, so a memoized view keeps its state.
 */
export function truncateEntries(
  state: StellaConversationState,
  removed: readonly StellaEntryIdentity[],
): StellaConversationState | null {
  const keys = new Set(removed.map(identityKeyOf));
  return withEntries(
    state,
    state.entries.filter((entry) => !keys.has(identityKeyOf(entry))),
  );
}

/**
 * The conversation after a rewind THIS window asked for: everything from the
 * entry at `at` onward is gone.
 *
 * The answer to a rewind does not say what it deleted, and waiting for the
 * stream's `truncated` event would leave the view unchanged while the socket
 * is between connections. A rewind deletes a contiguous tail starting at the
 * first user message with that timestamp (the core's Rewinder), so the cut
 * alone says what to drop here: the entry drawn at that moment and every
 * entry after it. Returns null when the entry is not loaded, which leaves the
 * event to say what went.
 */
export function truncateFrom(
  state: StellaConversationState,
  at: StellaEntryIdentity,
): StellaConversationState | null {
  const key = identityKeyOf(at);
  const cut = state.entries.findIndex((entry) => identityKeyOf(entry) === key);
  return cut === -1 ? null : withEntries(state, state.entries.slice(0, cut));
}

/** What a shorter entry list means for the rest of the conversation.
 *
 * The cursor for the older window survives only while the entry it starts at
 * survives, the same rule the code-mode reducer applies to a rewound
 * transcript: the next read of the newest window restores one otherwise. The
 * card being drawn belonged to the run the rewind ended; `agent_end` clears it
 * too when that run was live. Returns null when nothing was dropped.
 */
function withEntries(
  state: StellaConversationState,
  entries: StellaEntry[],
): StellaConversationState | null {
  if (entries.length === state.entries.length) return null;
  return {
    ...state,
    entries,
    older: keepsFront(state.entries, entries) ? state.older : null,
    liveUi: null,
  };
}

/** The pair an entry and the event that removed it name the same thing by
 * (see StellaEntryIdentity). */
function identityKeyOf(item: {
  role: StellaEntryIdentity["role"];
  timestamp: number;
}): string {
  return `${item.role}:${item.timestamp}`;
}

/** Whether a filter kept the entry the cursor starts at: `older` names the
 * window before the oldest loaded entry, so it stays true exactly while that
 * entry survives. */
function keepsFront(
  before: readonly StellaEntry[],
  after: readonly StellaEntry[],
): boolean {
  const front = before[0];
  const next = after[0];
  return (
    front !== undefined &&
    next !== undefined &&
    entryKey(front) === entryKey(next)
  );
}

function sameHandover(
  a: StellaHandover | null,
  b: StellaHandover | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.toolCallId === b.toolCallId &&
    a.reason === b.reason &&
    a.instructions === b.instructions &&
    a.expiresAt === b.expiresAt
  );
}

function sameEnvRequest(
  a: StellaEnvRequest | null,
  b: StellaEnvRequest | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.toolCallId === b.toolCallId &&
    a.name === b.name &&
    a.exists === b.exists &&
    a.expiresAt === b.expiresAt
  );
}

function sameShareRequest(
  a: StellaShareRequest | null,
  b: StellaShareRequest | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (a.toolCallId !== b.toolCallId || a.expiresAt !== b.expiresAt) {
    return false;
  }
  if (a.kind === "lend") {
    return b.kind === "lend" && a.reason === b.reason;
  }
  return b.kind === "disconnect" && a.id === b.id && a.name === b.name;
}

/** Whether two loan lists say the same thing. Every field is compared: a
 * folder re-lent with narrower terms (writing taken away, the shell closed) is
 * a different fact even though the folder is the same one. */
function sameShares(
  a: readonly FolderShare[],
  b: readonly FolderShare[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((share, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      share.id === other.id &&
      share.name === other.name &&
      share.write === other.write &&
      share.expiresAt === other.expiresAt &&
      share.host.platform === other.host.platform &&
      share.host.shell === other.host.shell
    );
  });
}

/** An empty conversation (the sidebar can be shown before one is open). The
 * model, and with it the thinking strength, is unknown until a snapshot
 * arrives; the picker stays hidden while it is `null`. */
export function emptyStellaState(agentName: string): StellaConversationState {
  return {
    entries: [],
    older: null,
    running: false,
    activity: null,
    disabled: false,
    liveUi: null,
    questions: [],
    handover: null,
    envRequest: null,
    shareRequest: null,
    shares: [],
    agentName,
    model: null,
    thinking: null,
  };
}

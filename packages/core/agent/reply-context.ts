import type { ReplyReference, ReplyTarget } from "../domain/message.ts";
import type { StellaEntry } from "../domain/stella-conversation.ts";
import { REPLY_TEXT_CHARS } from "../shared/content.ts";
import { formatLocalDateTime } from "../shared/misc.ts";
import { truncateHead } from "../tools/truncate.ts";

/** The reply target the conversation keeps for one entry: its visible words
 * (empty for a message that only carried files, pictures or cards), cut to
 * REPLY_TEXT_CHARS. */
export function replyTargetOf(entry: StellaEntry): ReplyTarget {
  const { text, truncated } = truncateHead(entry.text, REPLY_TEXT_CHARS);
  return {
    role: entry.role,
    timestamp: entry.timestamp,
    text,
    ...(truncated ? { truncated: true } : {}),
  };
}

/** The block the model reads for a reply. It goes to the model as
 * modelOnly, never into the user's own words: the timestamp is the one
 * history_search takes as `around`, and the head line has the same shape as
 * a search result, so the model can match the two. */
export function replyNoticeOf(target: ReplyTarget): string {
  const lines = [
    "[Replying to]",
    `[${formatLocalDateTime(target.timestamp)}] ${target.role} (timestamp ${target.timestamp})`,
    target.text,
  ];
  if (target.truncated === true) {
    lines.push(
      "",
      "The message above is shortened. Call history_search with around " +
        `${target.timestamp} to read more of it and see the messages around it.`,
    );
  }
  return lines.join("\n");
}

/** Whether one conversation entry is the message a reference names.
 *
 * A reference is the pair the transcript uses (role and millisecond). Two
 * entries of one program can share that millisecond, so the start of the
 * words the client saw, when it sent one, tells them apart. An empty
 * string names an entry that showed no words, and a reference without the
 * field takes the first entry at that millisecond. */
export function entryMatchesReply(
  entry: StellaEntry,
  reference: ReplyReference,
): boolean {
  if (
    entry.role !== reference.role ||
    entry.timestamp !== reference.timestamp
  ) {
    return false;
  }
  if (reference.text === undefined) return true;
  if (reference.text === "") return entry.text === "";
  return entry.text.startsWith(reference.text);
}

import { stellaEntriesOf } from "../agent/stella-stream.ts";
import type { MessageRepo } from "../session/messages.ts";
import { previewOf, type StellaPreview } from "../shared/stella-preview.ts";

/**
 * What each agent's conversation last said, for the sidebar's second line.
 *
 * The conversation is read from the STORE rather than from an open agent: the
 * sidebar lists every agent, while only the one being looked at has a session
 * open. A conversation that was never opened has no rows and nothing to say.
 *
 * What the row may say is the conversation's own projection
 * ({@link stellaEntriesOf}), so the list cannot show something the conversation
 * would not: the agent's working notes, tool traffic and context publications
 * are not entries, and neither is an empty `send_chat` row. The store query
 * returns CANDIDATES ({@link MessageRepo.newestConversationRows}) — because
 * the projection, not SQL, is what decides — so a candidate that projects to
 * nothing is skipped and the next one is read.
 */

/** Candidates one call reads. A row that the projection drops is rare (an
 * empty `send_chat`, a prompt with neither words nor files), so this covers
 * the newest entry with room to spare; a conversation whose every candidate
 * was dropped is asked for again with a larger limit, up to
 * {@link MAX_PREVIEW_CANDIDATES}. */
const PREVIEW_CANDIDATES = 8;

/** Most rows one lookup reads. A bound exists because this runs once per
 * agent per list refresh: a transcript that is entirely dropped candidates
 * (which would mean a broken projection) must cost a fixed number of reads,
 * not the length of the conversation. A null preview is the honest answer
 * for such a conversation — the list says nothing rather than scanning it
 * every 30 seconds. */
const MAX_PREVIEW_CANDIDATES = 64;

/**
 * The newest thing a conversation shows, or null when it has said nothing.
 *
 * `mainAgentId` is the agent row the conversation's transcript belongs to; a
 * conversation that does not exist yet has no agent and no preview.
 */
export function latestPreview(
  messages: MessageRepo,
  mainAgentId: string | undefined,
): StellaPreview | null {
  if (mainAgentId === undefined) return null;
  for (
    let limit = PREVIEW_CANDIDATES;
    limit <= MAX_PREVIEW_CANDIDATES;
    limit *= 2
  ) {
    const rows = messages.newestConversationRows(mainAgentId, limit);
    for (const row of rows) {
      // A row can carry several messages (a program's `send_chat` calls; see
      // stella-stream.ts), and the newest of them is the last one it sent.
      const entries = stellaEntriesOf(row.message);
      for (let at = entries.length - 1; at >= 0; at--) {
        const preview = previewOf(entries[at]!);
        // `previewOf` returns null for the entries the conversation does not
        // draw (a routine's prompt) and for one with nothing to show, so the
        // search continues past both: the answer is the newest entry the
        // conversation would actually show.
        if (preview !== null) return preview;
      }
    }
    // The query answered fewer rows than it was allowed: that is the whole
    // candidate set, so a larger limit would read the same rows again.
    if (rows.length < limit) return null;
  }
  return null;
}

/** The agent's replies in a conversation newer than `after` (a read
 * marker's timestamp).
 *
 * Only the agent's side counts: the user's own prompts, including the ones
 * a routine sends, are not something the user has to come back to read. A
 * message a program sent through `send_chat` is its own entry and counts
 * like any other reply. Rewound and pruned rows leave the store, so the
 * count follows them without being kept anywhere else. */
export function unreadRepliesSince(
  messages: MessageRepo,
  mainAgentId: string | undefined,
  after: number,
): number {
  if (mainAgentId === undefined) return 0;
  const rows = messages.listBetween(mainAgentId, { from: after + 1, to: null });
  let count = 0;
  for (const row of rows) {
    for (const entry of stellaEntriesOf(row.message)) {
      if (entry.role === "assistant" && entry.timestamp > after) count++;
    }
  }
  return count;
}

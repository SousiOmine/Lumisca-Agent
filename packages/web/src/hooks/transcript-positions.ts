/**
 * Where each transcript's reader left it, kept across conversation
 * switches.
 *
 * A stella transcript stays mounted while the view swaps the conversation
 * underneath it (see StellaView): the scroll element's pixel offset
 * belongs to whatever it is drawing, so without a memory keyed by
 * conversation the next one opens at the offset the previous one was left
 * at — a long conversation's scroll bled into the next. What is kept here
 * is the DOM's truth at the last scroll event, nothing more: whether the
 * position is worth restoring (scrolled up) or the conversation was at
 * its live edge, where new messages land.
 */

/** One transcript's last scroll offset, with whether the reader was away
 * from the live edge. `top` alone cannot say that: a reader at the bottom
 * of a long conversation and one at the top of a short one can share an
 * offset, and only the second must open at the bottom again. */
export interface TranscriptPosition {
  top: number;
  scrolledUp: boolean;
}

/** How many conversations' positions are kept. The reader moves among a
 * handful of agents; positions for the ones used last survive and the
 * memory of the rest goes — the same bound ConversationCache puts on the
 * states themselves. */
export const TRANSCRIPT_POSITIONS_SIZE = 32;

/**
 * Last-known scroll positions by scroll key, newest use last.
 *
 * Insertion order is the use order: a key is moved to the end each time it
 * is written, and the oldest is dropped when the bound is crossed — the
 * same LRU shape as ConversationCache.
 */
export class TranscriptPositionStore {
  readonly #positions = new Map<string, TranscriptPosition>();

  get(key: string): TranscriptPosition | undefined {
    return this.#positions.get(key);
  }

  remember(key: string, position: TranscriptPosition): void {
    // Delete first so the write moves an existing key to the newest slot.
    this.#positions.delete(key);
    this.#positions.set(key, position);
    while (this.#positions.size > TRANSCRIPT_POSITIONS_SIZE) {
      const oldest = this.#positions.keys().next().value;
      if (oldest === undefined) break;
      this.#positions.delete(oldest);
    }
  }
}

/** The scrollTop a transcript opens at for a key.
 *
 * A conversation with nothing saved — or one the reader left at its live
 * edge — opens at the bottom, where messages that arrived while they were
 * away land (assigning scrollHeight clamps to the last scrollable
 * offset). One they were reading part-way up opens on the line they left,
 * clamped to the content that is there now: a rewind or a shorter window
 * must not leave the offset pointing past the end. */
export function restoreScrollTop(
  saved: TranscriptPosition | undefined,
  scrollHeight: number,
  clientHeight: number,
): number {
  if (saved === undefined || !saved.scrolledUp) return scrollHeight;
  return Math.min(saved.top, Math.max(0, scrollHeight - clientHeight));
}

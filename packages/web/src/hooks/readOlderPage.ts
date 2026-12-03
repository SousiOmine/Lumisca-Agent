/**
 * Read one older page of a cursor-paged transcript: the fetch, the
 * cursor-identity apply and the recovery re-read, in the order both mode
 * transcripts (the code-mode tabs, the stella conversation) orchestrate
 * them.
 *
 * Why the orchestration — and not just the merge — is shared: the invariants
 * are easy to lose one at a time when each mode keeps its own copy.
 *
 * - The apply is answered with the cursor the read was started from, and the
 *   caller applies nothing when the window's cursor has moved since: a
 *   resync or a rewind may have replaced the history while the page was in
 *   flight, and placing the answer then would splice two windows together.
 * - A failed read means the cursor is gone (a rewind dropped its message)
 *   or the connection dropped. The recovery re-reads the newest window,
 *   which leaves the transcript with a cursor that exists — so the next
 *   reach for the top starts from a real place instead of failing forever
 *   against a tombstone.
 *
 * What stays with the caller is everything positional: the guards that
 * decide whether a read may start at all, and the in-flight bookkeeping
 * (a single conversation has one flag; the tab strip has one per tab).
 */
export async function readOlderPage<TPage>(options: {
  /** The cursor the loaded window ends at: where the page belongs. */
  cursor: string;
  /** Fetch the window ending just before the cursor (the server round-trip). */
  read: (cursor: string) => Promise<TPage>;
  /** Prepend the page to the loaded window. Applies nothing when the
   * window's cursor no longer equals `cursor` (see above). */
  apply: (page: TPage, cursor: string) => void;
  /** Re-read the newest window after a failed read. */
  recover: () => Promise<void> | void;
}): Promise<void> {
  try {
    const page = await options.read(options.cursor);
    options.apply(page, options.cursor);
  } catch {
    try {
      await options.recover();
    } catch {
      // The next reach for the top tries again: a recovery that fails leaves
      // the window as it is, and the cursor it holds is no worse than the
      // one the read failed on.
    }
  }
}

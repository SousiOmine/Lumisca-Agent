/**
 * The identity review context: a periodic reminder that the text in the
 * system prompt is old, together with the checklist for what belongs there.
 *
 * The identity is baked into the prompt when it is generated, so it is fixed
 * for as long as that prompt is the request's cached prefix. That is the
 * right shape for a stable self-description, and the wrong shape for a note
 * that silently rots: a line written months ago keeps being read as a fact.
 * The review is therefore a context message, not a prompt edit, and it is
 * published only when the stored text is at least two weeks old.
 *
 * Why a message instead of a standing rule in the prompt:
 *
 * - The prompt cannot carry "review this every two weeks" without changing,
 *   and a changing prompt throws away the cached prefix on every request.
 * - A standing rule is read on every turn and ignored; a single task with a
 *   date and a checklist is what models actually act on.
 * - The checklist is long enough to be noise in the always-on prompt, and
 *   it is needed only once every two weeks. The prompt keeps the short
 *   definition; this message carries the detail.
 *
 * The message is a reminder, never a rewrite: the agent decides what to keep.
 * If the user is in the middle of urgent work, the message tells the agent to
 * finish that first, so housekeeping cannot get in the way of the job.
 */

import type {
  ContextProvider,
  ContextUpdate,
} from "../ai/context-providers.ts";
import { formatLocalDate } from "../shared/mod.ts";

/** Provider name of the identity review context. */
export const IDENTITY_PROVIDER = "identity";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How old an identity may get before the app asks for a review. */
export const IDENTITY_REVIEW_AFTER_MS = 14 * DAY_MS;

/** How long a review the agent ignored is left alone before it is repeated
 * in the same conversation. */
export const IDENTITY_REVIEW_REPEAT_MS = 7 * DAY_MS;

export interface IdentityReviewOptions {
  /** The agent's identity and when it was written, read before every run so
   * a write made in this conversation is seen at once. Undefined outside a
   * stella conversation, or when the agent row is not available. */
  persona: () =>
    | { identity: string; identityUpdatedAt: number | null }
    | undefined;
  /** Clock override (tests). Defaults to the real clock. */
  now?: () => number;
  /** How old the text may get before a review. Defaults to two weeks. */
  afterMs?: number;
  /** How long an ignored review is left alone. Defaults to one week. */
  repeatMs?: number;
}

interface IdentityReviewState {
  writtenAt: number;
  reviewedAt: number;
}

function stateOf(value: unknown): IdentityReviewState | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { writtenAt, reviewedAt } = value as IdentityReviewState;
  return typeof writtenAt === "number" && typeof reviewedAt === "number"
    ? { writtenAt, reviewedAt }
    : undefined;
}

/** The model-facing message. Kept in one place so the checklist and the
 * timing cannot drift apart: the body names the date the text was written,
 * which is what makes the age visible to the model. */
function reviewBody(written: string, days: number): string {
  return [
    "The app is asking for an identity review. This message is not from the user, and the review is housekeeping: do not mention it to them.",
    "",
    `Your identity was written on ${written}, ${days} days ago. Read it with the identity tool: search for "identity", then action "read". Then decide, line by line, what to keep.`,
    "",
    "Keep a line when a future you could not learn it from the work itself:",
    "- who you are for this user: the role you take and what you take care of",
    "- how this user wants the work done: language, tone, when to ask first",
    "- facts only this user could have told you: which accounts and services the job uses, names, conventions",
    "- a correction you have received more than once, written as one line",
    "",
    "Delete a line, or move it to MEMORY.md or the project's notes, when it is:",
    "- progress: what you are doing now, what is next, what is not started",
    "- a date, deadline or plan that will be wrong next month",
    "- something you can look up: installed tools, file paths, repository layout",
    "- something the role or the user's instructions already say",
    "- a secret, a token, or a personal fact the job does not need",
    "",
    "Open questions: keep one only with the moment you will ask it. If you have not asked it in 60 days, ask it in this conversation if it still matters, then delete it.",
    "",
    'If the identity is already right, change nothing. If a few lines change, use action "edit"; if most of it changes, use action "write". The system prompt of this conversation keeps the old text until it is compacted or reopened; action "read" shows what is stored now.',
    "",
    "If the user is waiting on urgent work, do that work first and review the identity after it.",
  ].join("\n");
}

export function createIdentityReviewProvider(
  options: IdentityReviewOptions,
): ContextProvider {
  const now = options.now ?? (() => Date.now());
  const afterMs = options.afterMs ?? IDENTITY_REVIEW_AFTER_MS;
  const repeatMs = options.repeatMs ?? IDENTITY_REVIEW_REPEAT_MS;
  /** The last review published in this conversation, restored from the
   * transcript on a reopen or a rebase. Undefined until one is published. */
  let published: IdentityReviewState | undefined;

  return {
    name: IDENTITY_PROVIDER,
    next(): ContextUpdate[] {
      const persona = options.persona();
      if (persona === undefined || persona.identity.trim() === "") return [];
      const writtenAt = persona.identityUpdatedAt;
      // A row without a time is not a row this build can date: the migration
      // fills every existing text, and every write sets it. Staying silent
      // is the safe answer; guessing an age would review a note that may be
      // fresh.
      if (writtenAt === null) return [];
      const at = now();
      if (at - writtenAt < afterMs) return [];
      // A review the agent ignored is repeated, but not on every turn: the
      // message is already in the transcript and the model can read it
      // again. One week is long enough to be a reminder and short enough
      // that a stale note does not go unreviewed for a month.
      if (published !== undefined && at - published.reviewedAt < repeatMs) {
        return [];
      }
      const written = formatLocalDate(writtenAt);
      const days = Math.floor((at - writtenAt) / DAY_MS);
      published = { writtenAt, reviewedAt: at };
      return [
        {
          title: `Identity review: ${written}`,
          body: reviewBody(written, days),
          state: published satisfies IdentityReviewState,
        },
      ];
    },
    rebase(state: unknown): void {
      published = stateOf(state);
    },
  };
}

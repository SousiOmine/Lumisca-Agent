import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  createIdentityReviewProvider,
  IDENTITY_PROVIDER,
  IDENTITY_REVIEW_AFTER_MS,
  IDENTITY_REVIEW_REPEAT_MS,
} from "./identity-context.ts";

const DAY = 24 * 60 * 60 * 1000;
/** Noon local time, so the local-date rendering is the same day in every
 * timezone the test machine may run in. */
const WRITTEN = new Date(2026, 9, 1, 12).getTime();

function provider(
  identity: string,
  identityUpdatedAt: number | null,
  now: number,
) {
  return createIdentityReviewProvider({
    persona: () => ({ identity, identityUpdatedAt }),
    now: () => now,
  });
}

test("identity review: silent until the text is two weeks old", () => {
  const fresh = provider(
    "I keep the notes.",
    WRITTEN,
    WRITTEN + IDENTITY_REVIEW_AFTER_MS - DAY,
  );
  assertEquals(fresh.name, IDENTITY_PROVIDER);
  assertEquals(fresh.next(), []);

  const due = provider(
    "I keep the notes.",
    WRITTEN,
    WRITTEN + IDENTITY_REVIEW_AFTER_MS,
  );
  const updates = due.next();
  assertEquals(updates.length, 1);
  const update = updates[0]!;
  assertEquals(update.title, "Identity review: 2026-10-01");
  assertEquals(
    update.body.includes("Your identity was written on 2026-10-01"),
    true,
  );
  // The checklist is the point of the message: what stays, what moves out,
  // and what to do with an open question.
  assertEquals(update.body.includes("Keep a line when a future you"), true);
  assertEquals(update.body.includes("Delete a line"), true);
  assertEquals(update.body.includes("project's notes"), true);
  assertEquals(update.body.includes("Open questions"), true);
  assertEquals(update.body.includes("do not mention it to them"), true);
  assertEquals(update.body.includes("urgent work"), true);
  // The state is small: the body is paid once, and a reopened conversation
  // only needs to know that this review already happened.
  assertEquals(update.state, {
    writtenAt: WRITTEN,
    reviewedAt: WRITTEN + IDENTITY_REVIEW_AFTER_MS,
  });

  // A second check on the same day is not a second message.
  assertEquals(due.next(), []);
});

test("identity review: an ignored review is repeated after a week", () => {
  let now = WRITTEN + IDENTITY_REVIEW_AFTER_MS;
  const review = createIdentityReviewProvider({
    persona: () => ({
      identity: "I keep the notes.",
      identityUpdatedAt: WRITTEN,
    }),
    now: () => now,
  });
  assertEquals(review.next().length, 1);
  now += IDENTITY_REVIEW_REPEAT_MS - DAY;
  assertEquals(review.next(), []);
  now += DAY;
  assertEquals(review.next().length, 1);
});

test("identity review: a write resets the age and a reopen keeps the review", () => {
  let writtenAt: number | null = WRITTEN;
  let now = WRITTEN + IDENTITY_REVIEW_AFTER_MS;
  const review = createIdentityReviewProvider({
    persona: () => ({
      identity: "I keep the notes.",
      identityUpdatedAt: writtenAt,
    }),
    now: () => now,
  });
  const published = review.next()[0]!;

  // Opening the conversation again restores the publication from the
  // transcript, so the same review does not appear twice.
  review.rebase(published.state);
  assertEquals(review.next(), []);

  // The agent rewrote the text: its age starts again even though the clock
  // has not moved.
  writtenAt = now;
  review.rebase(undefined);
  assertEquals(review.next(), []);

  // A rewind that removed the message does not resurrect a review that is
  // no longer due.
  now += 13 * DAY;
  assertEquals(review.next(), []);
});

test("identity review: an empty or undated identity is left alone", () => {
  const at = WRITTEN + 100 * DAY;
  assertEquals(provider("", null, at).next(), []);
  // A row this build cannot date stays silent rather than guessing an age.
  assertEquals(provider("I keep the notes.", null, at).next(), []);
});

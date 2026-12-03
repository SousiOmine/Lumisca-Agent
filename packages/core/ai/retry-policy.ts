import type {
  AssistantMessage,
  NotificationMessage,
} from "../domain/message.ts";
import { sleepAbortable as sleepAbortableShared } from "../shared/misc.ts";
import { isContextOverflowText } from "./context-overflow.ts";
import { notificationMessage } from "./notification.ts";
import type { StreamFn } from "./transport.ts";

/** Maximum consecutive vacant responses (no text, no tool call) to retry
 * before giving up and ending the run normally. Shared by both retry
 * mechanisms — in-run vacant retries and silent-error restarts — so a
 * model that keeps failing can never loop forever. */
export const MAX_EMPTY_RESPONSE_RETRIES = 3;

/** True when the response produced nothing the user can see: no text and
 * no tool call. Thinking blocks alone don't count as output (the user
 * never sees them). */
export function hasNoVisibleOutput(message: AssistantMessage): boolean {
  return message.content.every(
    (block) =>
      block.type !== "toolCall" &&
      (block.type !== "text" || block.text.trim().length === 0),
  );
}

/** Error-message signatures of transient transport failures: streams cut
 * off mid-flight (the observed "Stream ended without finish_reason"),
 * connection resets, provider-side blips, and the AI SDK's own wrapper for
 * a body read that failed after a 2xx response ("Failed to process
 * successful response" / "Invalid JSON response" — the real cause lives in
 * the SDK's `APICallError.cause`, which the transport renders into the
 * message). Only these qualify for automatic restarts — a silent
 * PERMANENT failure (unconfigured or unauthorized provider, content
 * filter) has no chance of recovering, so it must surface immediately
 * instead of burning through the retry limit.
 *
 * Context overflow is deliberately NOT here: it is recoverable, but only by
 * shrinking the history first (see isContextOverflowError). */
const TRANSIENT_STREAM_ERROR_PATTERN =
  /without finish_reason|finish_reason: network_error|failed to process successful response|invalid json response|fetch failed|network|socket hang up|connection|terminated|premature close|timed out|\b(?:500|502|503|504|529)\b|overloaded/i;

/** True when the provider rejected the request for exceeding the model's
 * window: the wording classifier is shared with the transport (see
 * ai/context-overflow.ts), which may already have repaired the request by
 * shrinking its completion cap; the policy sees only the failures that
 * repair could not fix. This is the trigger the compactor's overflow
 * recovery hangs off: the request cannot succeed unchanged, and the only
 * remaining repair is a smaller history. */
export function isContextOverflowError(message: AssistantMessage): boolean {
  if (message.stopReason !== "error") return false;
  return isContextOverflowText(message.errorMessage ?? "");
}

/** True when an error-stopped response failed for a transport reason that
 * may recover. The provider's own flag (`APICallError.isRetryable`, carried
 * as `message.errorRetryable`) decides first; the wording is the fallback
 * for failures the provider did not classify. */
export function isTransientStreamError(message: AssistantMessage): boolean {
  if (message.stopReason !== "error") return false;
  if (message.errorRetryable === true) return true;
  return TRANSIENT_STREAM_ERROR_PATTERN.test(message.errorMessage ?? "");
}

/** True when the stream died before the model produced anything: an
 * error-stopped response with zero output (thinking alone doesn't count —
 * the user never sees it) whose cause looks transient. The agent loop
 * exits immediately on these turns without draining the follow-up queue,
 * so the in-run vacant-retry cannot fire; SessionAgent restarts the run
 * itself once it settles (see handleTurnEnd / resumeAfterErrorRun). An
 * unknown error message is conservatively treated as permanent. */
export function isSilentErrorResponse(message: AssistantMessage): boolean {
  return isTransientStreamError(message) && hasNoVisibleOutput(message);
}

/** The notification queued to continue a response the transport cut off
 * mid-stream. The partial text is already in the transcript, so the model
 * is told to resume rather than repeat. */
export function buildInterruptedRetryNotification(
  attempt: number,
): NotificationMessage {
  return notificationMessage({
    kind: "retry",
    title: `Previous response was cut off (retry ${attempt})`,
    body:
      "Your previous response was interrupted by a transport failure. " +
      "Continue from where it stopped — do not repeat what you already wrote.",
    status: "neutral",
  });
}

/** True when the provider cut the response at the output cap: the model was
 * still talking, so the answer is incomplete even though it looks fine.
 * Treated like an interrupted stream (continue from where it stopped), with
 * its own budget: cutting an answer short is not a transport failure. */
export function isOutputCapStop(message: AssistantMessage): boolean {
  return message.stopReason === "length";
}

/** The notification queued to continue a response the provider cut at the
 * output cap. The partial text is already in the transcript. */
export function buildOutputCapRetryNotification(
  attempt: number,
): NotificationMessage {
  return notificationMessage({
    kind: "retry",
    title: `Output limit reached (retry ${attempt})`,
    body:
      "Your previous response hit the model's output limit and was cut " +
      "off. Continue from where it stopped — do not repeat what you already " +
      "wrote.",
    status: "neutral",
  });
}

/** The notification queued to retry a vacant response. The text is
 * self-contained (no system-prompt prefix contract): the model reads it as
 * a user message telling it its previous response was empty. */
export function buildRetryNotification(attempt: number): NotificationMessage {
  return notificationMessage({
    kind: "retry",
    title: `Previous response was empty (retry ${attempt})`,
    body: "You produced neither text nor a tool call. Continue: respond with text or call a tool.",
    status: "neutral",
  });
}

/** The notification queued to retry after a provider rate-limit (429) turn.
 * Unlike the vacant-response retry, the model was cut off by throttling, not
 * by producing nothing — so the text tells it to wait and then continue. */
export function buildRateLimitRetryNotification(
  attempt: number,
): NotificationMessage {
  return notificationMessage({
    kind: "retry",
    title: `Rate limited by provider (retry ${attempt})`,
    body:
      "The provider returned a rate-limit error. Wait a moment, then continue: " +
      "respond with text or call a tool.",
    status: "neutral",
  });
}

/** The notification queued to restart a run whose request exceeded the
 * model's context window. The history is condensed before the restart (see
 * SessionAgent's compaction), so the retry asks the model to pick the work
 * back up from the checkpoint — the transcript it sees is the condensed
 * one, not the request that was rejected. */
export function buildContextOverflowRetryNotification(
  attempt: number,
): NotificationMessage {
  return notificationMessage({
    kind: "retry",
    title: `Context window exceeded (retry ${attempt})`,
    body:
      "The previous request exceeded the model's context window, so older " +
      "history was condensed into a checkpoint. Continue the work from the " +
      "current state: respond with text or call a tool.",
    status: "neutral",
  });
}

// ---- budgets --------------------------------------------------------------

/** Retries of one call after a 429 (rate limit). */
export const MAX_RATE_LIMIT_RETRIES = 5;
/** First rate-limit backoff (doubling from there). */
export const RATE_LIMIT_BASE_DELAY_MS = 2000;
/** Backoff ceiling. */
export const RATE_LIMIT_MAX_DELAY_MS = 60_000;

/** Attempts the AI SDK itself makes on the initial request
 * (`StreamOptions.maxRetries`). */
export const PROVIDER_DEFAULT_MAX_RETRIES = 5;

/** Recoveries from a context overflow. One is enough (the forced compaction
 * shrinks the history): a second rejection means compaction was not enough,
 * so the provider's error is surfaced instead. */
export const MAX_OVERFLOW_RETRIES = 1;

/** Continuations of an answer the output cap cut off. */
export const MAX_OUTPUT_CAP_RETRIES = 2;

// ---- classifiers ----------------------------------------------------------

/** Account/subscription limits. Not a transient throttle, so the call fails
 * immediately rather than burning through the retry budget. */
const NON_RETRYABLE_PATTERN = buildPattern([
  "insufficient_quota",
  "out of budget",
  "quota exceeded",
  "billing",
  "GoUsageLimitError",
  "FreeUsageLimitError",
  "Monthly usage limit reached",
  "available balance",
]);

/** Signatures of a retryable rate limit: the 429 wording and the gateways'
 * phrasings. */
const RETRYABLE_PATTERN = buildPattern([
  "rate.?limit",
  "rate_limit_exceeded",
  "too many requests",
  "\\b429\\b",
]);

function buildPattern(patterns: string[]): RegExp {
  return new RegExp(patterns.join("|"), "i");
}

/** Classify a raw error message. The Error variant and the assistant-message
 * variant both go through this one judgement, so the two can never
 * disagree. */
export function isRetryableRateLimitMessage(message: string): boolean {
  if (NON_RETRYABLE_PATTERN.test(message)) return false;
  return RETRYABLE_PATTERN.test(message);
}

export function isRetryableRateLimitError(error: unknown): boolean {
  if (!(error instanceof Error) || !error.message) return false;
  return isRetryableRateLimitMessage(error.message);
}

/** Whether an error-stopped turn is a retryable rate limit. */
export function isRetryableRateLimit(message: AssistantMessage): boolean {
  if (message.stopReason !== "error" || !message.errorMessage) return false;
  return isRetryableRateLimitMessage(message.errorMessage);
}

/** Backoff for attempt n (with up to -25% jitter, capped). */
export function rateLimitRetryDelayMs(attempt: number): number {
  return Math.round(
    Math.min(
      RATE_LIMIT_BASE_DELAY_MS * 2 ** (attempt - 1),
      RATE_LIMIT_MAX_DELAY_MS,
    ) *
      (1 - Math.random() * 0.25),
  );
}

/** Thrown when the backoff wait is interrupted; the caller maps it onto its
 * own end state (aborted, given up). */
export class RetryAbortError extends Error {
  constructor() {
    super("Aborted during rate-limit retry backoff");
    this.name = "RetryAbortError";
  }
}

/** A wait that rejects with RetryAbortError when `signal` fires. */
export function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  return sleepAbortableShared(ms, signal, () => new RetryAbortError());
}

/** Put the provider's attempt count on every LLM call. */
export function withProviderRetryDefaults(base: StreamFn): StreamFn {
  return (model, context, options) =>
    base(model, context, applyProviderRetryDefaults(options));
}

/** Fill in the provider's default only where the caller did not say. */
export function applyProviderRetryDefaults(
  options: Parameters<StreamFn>[2],
): Parameters<StreamFn>[2] {
  if (options === undefined) {
    return { maxRetries: PROVIDER_DEFAULT_MAX_RETRIES };
  }
  if (options.maxRetries === undefined) {
    return { ...options, maxRetries: PROVIDER_DEFAULT_MAX_RETRIES };
  }
  return options;
}

/** How the next attempt is shaped: what is sent next, how long to wait, and
 * why the retry happens. `RetryManager` only returns these; the loop itself
 * is `driveRetries`'s to run. */
export interface RetryAttempt {
  notification: NotificationMessage;
  /** Milliseconds to wait before this attempt (0 = try at once). */
  delayMs: number;
  /** What is being retried: the caller's cleanup (removing the vacant turn,
   * compacting the history) is keyed on this. */
  reason: "vacant" | "interrupted" | "output-cap" | "rate-limit" | "overflow";
}

/** The result of one attempt, failure included as a value: the loop and the
 * waiting belong to the driver, what to retry belongs to the policy. */
export type RetryOutcome<T> = { value: T } | { error: unknown };

/** The three functions the retry driver calls: `plan` decides what to try
 * next, `perform` tries it once, `delayMs` is the wait before it. */
export interface RetryDriver<A> {
  /** What to try next; null ends the loop (success, cut short, budget spent). */
  plan(): A | null;
  /** Try once. Returning false cuts the loop short (abort, conflict). */
  perform(attempt: A): Promise<boolean>;
  /** Milliseconds to wait before the attempt. */
  delayMs(attempt: A): number;
}

export interface RetryLoopOptions {
  /** The backoff wait (swapped out in tests). Defaults to sleepAbortable. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Abort signal. Already fired before the wait → bail out without waiting. */
  signal?: AbortSignal;
}

/** The single loop every retry path goes through: `plan` → wait → `perform`,
 * repeated until `plan` returns null. The return value is whether the loop
 * ran to its end (false = bailed out on an abort or a conflict).
 *
 * The whole-call retry of an auxiliary call (streamText), a session's
 * restart (RetryManager) and a sub-agent's re-run (SubagentRunner) all go
 * through the same loop, so the waiting and the abort handling live in one
 * place. */
export async function driveRetries<A>(
  driver: RetryDriver<A>,
  opts: RetryLoopOptions = {},
): Promise<boolean> {
  const sleepFn = opts.sleep ?? sleepAbortable;
  for (;;) {
    const attempt = driver.plan();
    if (attempt === null) return true;
    const delayMs = driver.delayMs(attempt);
    if (delayMs > 0) {
      if (opts.signal?.aborted === true) return false;
      try {
        await sleepFn(delayMs, opts.signal);
      } catch {
        // Interrupted mid-wait: bail out without retrying (the original
        // failure is what surfaces).
        return false;
      }
    }
    if (!(await driver.perform(attempt))) return false;
  }
}

/** The slot one attempt's outcome is kept in; `plan` reads it to decide what
 * comes next. */
interface AttemptState<T> {
  outcome: RetryOutcome<T> | null;
}

/** The rate-limit retry policy's budget, handed to the driver. */
export interface RateLimitRetryOptions extends RetryLoopOptions {
  maxRetries?: number;
}

/** Retry a call that failed with a 429 (rate limit) through the shared
 * driver. `isRetryable` is injected because it differs per path (an Error
 * or an assistant message). */
export async function retryOnRateLimitError<T>(
  attempt: () => Promise<T>,
  isRetryable: (error: unknown) => boolean,
  opts: RateLimitRetryOptions = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? MAX_RATE_LIMIT_RETRIES;
  const state: AttemptState<T> = { outcome: null };
  let calls = 0;
  let abortedBeforeRetry = false;
  await driveRetries<{ delayMs: number }>(
    {
      plan: () => {
        if (state.outcome === null) return { delayMs: 0 };
        if ("value" in state.outcome) return null;
        if (opts.signal?.aborted === true) {
          abortedBeforeRetry = true;
          return null;
        }
        if (calls > maxRetries || !isRetryable(state.outcome.error)) {
          return null;
        }
        return { delayMs: rateLimitRetryDelayMs(calls) };
      },
      perform: async () => {
        calls++;
        try {
          state.outcome = { value: await attempt() };
        } catch (error) {
          state.outcome = { error };
        }
        return true;
      },
      delayMs: (plan) => plan.delayMs,
    },
    opts,
  );
  const outcome = state.outcome as RetryOutcome<T> | null;
  if (abortedBeforeRetry) throw new RetryAbortError();
  if (outcome === null) throw new Error("retryOnRateLimitError ran no attempt");
  // An interruption mid-wait returns the last failure as it is: the caller
  // only needs the reason the call could not be retried.
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

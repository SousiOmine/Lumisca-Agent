/** A prompt this client sent that the server has not echoed back yet.
 *
 * The transcript draws it at the tail from the words and pictures the
 * composer already holds, so a slow image preparation never leaves the send
 * invisible. The server's own message replaces it in the same state update
 * that adds that message: the text and attachment count it will carry are
 * known here, and the keys present before the send keep an older message
 * with the same words from matching.
 */

import { contentImages, contentText } from "@lumisca/core/shared";
import type {
  AgentMessage,
  ModePrompt,
  PendingImage,
  PendingPrompt,
} from "../types.ts";
import { messageKey } from "./identity.ts";

/** How long an accepted prompt waits for its server message before the
 * optimistic row is dropped anyway. A lost event must not lock the composer. */
export const PENDING_GIVE_UP_MS = 60_000;

/** The newest timestamp in a transcript window, or 0 when it is empty. */
export function latestTimestamp(
  messages: readonly { timestamp: number }[],
): number {
  let latest = 0;
  for (const message of messages) {
    if (message.timestamp > latest) latest = message.timestamp;
  }
  return latest;
}

/** Build the pending entry for one send. `since` is the newest timestamp the
 * window held; the server stamps the prompt after every message already in
 * the transcript, so anything at or before it is history. */
export function createPendingPrompt(
  text: string,
  images: PendingImage[],
  mode: ModePrompt | undefined,
  knownKeys: Iterable<string>,
  since = 0,
  attachments = images.length,
): PendingPrompt {
  return {
    id: crypto.randomUUID(),
    text: mode?.shortText ?? text,
    images,
    ...(mode === undefined ? {} : { modeLabel: mode.modeLabel }),
    attachments,
    knownKeys: new Set(knownKeys),
    since,
  };
}

/** Whether `message` is the server's copy of `pending`. */
export function pendingMatchesMessage(
  pending: PendingPrompt,
  message: AgentMessage,
): boolean {
  if (message.role === "user") {
    if (pending.modeLabel !== undefined) return false;
    return (
      message.timestamp > pending.since &&
      contentText(message.content) === pending.text &&
      contentImages(message.content).length === pending.attachments
    );
  }
  if (message.role === "mode") {
    return (
      message.timestamp > pending.since &&
      pending.modeLabel === message.modeLabel &&
      message.shortText === pending.text &&
      message.images.length === pending.attachments
    );
  }
  return false;
}

/** Whether a transcript row is the server's answer to the pending prompt,
 * rather than a message that was already in the window when it was sent. */
export function pendingSatisfiedBy(
  pending: PendingPrompt,
  messages: readonly AgentMessage[],
): boolean {
  return messages.some(
    (message) =>
      !pending.knownKeys.has(messageKey(message)) &&
      pendingMatchesMessage(pending, message),
  );
}

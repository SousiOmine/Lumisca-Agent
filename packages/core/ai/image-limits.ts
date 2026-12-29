/**
 * Image budgets for providers that document a hard ceiling on one request.
 *
 * The transcript keeps every picture so the user can see it and rewind to
 * it. A provider's request limit is a property of the wire, not the
 * history, so only the outgoing copy is trimmed: the newest pictures stay
 * and the older ones become a note the model can ask the user to replace.
 *
 * Only providers with a known limit are listed. A provider absent from the
 * table gets no count or size cap; a guess would remove pictures the
 * provider would have accepted.
 */

import type { LlmMessage } from "../domain/message.ts";

export interface ProviderImageLimits {
  /** Most image parts one request may carry, including earlier messages. */
  readonly maxImagesPerRequest?: number;
  /** Most base64 image bytes one request may carry. */
  readonly maxImageBase64Bytes?: number;
}

/** Hard-coded provider limits, keyed by provider id. */
export const PROVIDER_IMAGE_LIMITS: Readonly<
  Record<string, ProviderImageLimits>
> = {
  "fireworks-ai": {
    maxImagesPerRequest: 120,
    maxImageBase64Bytes: 10_000_000,
  },
  "fireworks-nexus": {
    maxImagesPerRequest: 120,
    maxImageBase64Bytes: 10_000_000,
  },
};

/** Once a limit is crossed, trim down to this share of it. The gap keeps
 * the cut from moving on every new picture, which would rewrite the start
 * of the prompt and lose the provider's prompt cache. */
const TARGET_SHARE = 0.75;

/** The text left in place of an image the request budget removed. */
export const OMITTED_IMAGE_TEXT =
  "[Earlier image omitted: this request exceeded the provider's image limit. " +
  "Do not describe its contents from memory. If you need it, ask the user " +
  "to attach it again or read the file again.]";

interface ImagePlace {
  readonly message: number;
  readonly block: number;
  readonly data: string;
}

function imagePlaces(messages: readonly LlmMessage[]): ImagePlace[] {
  const places: ImagePlace[] = [];
  for (let message = 0; message < messages.length; message++) {
    const content = messages[message]!.content;
    if (!Array.isArray(content)) continue;
    for (let block = 0; block < content.length; block++) {
      const entry = content[block]!;
      if (entry.type === "image" && typeof entry.data === "string") {
        places.push({ message, block, data: entry.data });
      }
    }
  }
  return places;
}

function target(limit: number): number {
  return Math.max(1, Math.floor(limit * TARGET_SHARE));
}

/**
 * A copy of `messages` whose oldest images beyond the provider's budget
 * are replaced with {@link OMITTED_IMAGE_TEXT}. The input and its blocks
 * are never mutated; messages without a removed image keep their identity.
 */
export function limitProviderImages(
  provider: string,
  messages: LlmMessage[],
): LlmMessage[] {
  const limits = PROVIDER_IMAGE_LIMITS[provider];
  if (limits === undefined) return messages;
  const places = imagePlaces(messages);
  if (places.length === 0) return messages;
  const totalBytes = places.reduce((sum, place) => sum + place.data.length, 0);
  const overCount =
    limits.maxImagesPerRequest !== undefined &&
    places.length > limits.maxImagesPerRequest;
  const overBytes =
    limits.maxImageBase64Bytes !== undefined &&
    totalBytes >= limits.maxImageBase64Bytes;
  if (!overCount && !overBytes) return messages;

  const keepCount =
    limits.maxImagesPerRequest === undefined
      ? Infinity
      : target(limits.maxImagesPerRequest);
  const keepBytes =
    limits.maxImageBase64Bytes === undefined
      ? Infinity
      : target(limits.maxImageBase64Bytes);
  const kept = new Set<number>();
  let bytes = 0;
  for (let index = places.length - 1; index >= 0; index--) {
    const place = places[index]!;
    const fits =
      kept.size < keepCount && bytes + place.data.length <= keepBytes;
    if (!fits && kept.size > 0) break;
    kept.add(index);
    bytes += place.data.length;
  }

  const dropped = new Set(
    places.flatMap((place, index) =>
      kept.has(index) ? [] : [`${place.message}:${place.block}`],
    ),
  );
  if (dropped.size === 0) return messages;
  return messages.map((message, messageIndex) => {
    const content = message.content;
    if (!Array.isArray(content)) return message;
    let changed = false;
    const next = content.map((block, blockIndex) => {
      if (!dropped.has(`${messageIndex}:${blockIndex}`)) return block;
      changed = true;
      return { type: "text" as const, text: OMITTED_IMAGE_TEXT };
    });
    return changed ? { ...message, content: next } : message;
  });
}

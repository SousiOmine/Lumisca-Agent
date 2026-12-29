/**
 * Image formats a provider accepts on the wire.
 *
 * The transcript keeps the image it was given. A provider that documents
 * the formats it takes can still be handed an older picture in a format it
 * refuses — a WebP stored before the transcript normalized them, or an
 * image written by a tool. Every later request of that conversation then
 * fails with the same 400, so the outgoing copy is converted here.
 *
 * Only providers with a known accepted set are listed. A provider absent
 * from the table gets its images as they are.
 */

import { base64ToBytes, bytesToBase64 } from "../base64.ts";
import type { LlmMessage } from "../domain/message.ts";
import { prepareStoredImage } from "../media/stored-image.ts";
import { stripDataUrlHeader } from "../shared/content.ts";

/** Inline image types Fireworks reads: .png, .jpg, .jpeg, .gif, .bmp, .tiff,
 * .ppm (https://docs.fireworks.ai/guides/querying-vision-language-models).
 * WebP is the one format this app stores that is missing from the list. */
const FIREWORKS_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/bmp",
  "image/tiff",
  "image/x-portable-pixmap",
]);

/** Accepted inline image MIME types per provider id. */
const PROVIDER_IMAGE_TYPES: Readonly<Record<string, ReadonlySet<string>>> = {
  "fireworks-ai": FIREWORKS_IMAGE_TYPES,
  "fireworks-nexus": FIREWORKS_IMAGE_TYPES,
};

/** The text left in place of an image the provider cannot take and that
 * could not be converted either (an undecodable WebP, a decoder that is not
 * installed). */
export const UNSUPPORTED_IMAGE_TEXT =
  "[Image omitted: this provider does not accept this image format. " +
  "Do not describe its contents from memory. If you need it, ask the user " +
  "to attach it again as PNG or JPEG.]";

/** Replace an image the provider does not accept with nothing (the text
 * note above is the replacement when it cannot be converted). */
type Replacement =
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "text"; readonly text: string };

function acceptedType(mimeType: string): string {
  const lower = mimeType.trim().toLowerCase();
  return lower === "image/jpg" || lower === "image/pjpeg"
    ? "image/jpeg"
    : lower;
}

/**
 * A copy of `messages` in which every image the provider refuses is
 * converted to a format it accepts — a WebP becomes PNG for Fireworks — or
 * replaced with {@link UNSUPPORTED_IMAGE_TEXT} when conversion is not
 * possible. Messages without such an image keep their identity.
 */
export async function normalizeProviderImages(
  provider: string,
  messages: LlmMessage[],
): Promise<LlmMessage[]> {
  const accepted = PROVIDER_IMAGE_TYPES[provider];
  if (accepted === undefined) return messages;
  const places: Array<{
    message: number;
    block: number;
    data: string;
    mimeType: string;
  }> = [];
  for (let message = 0; message < messages.length; message++) {
    const content = messages[message]!.content;
    if (!Array.isArray(content)) continue;
    for (let block = 0; block < content.length; block++) {
      const entry = content[block]!;
      if (
        entry.type !== "image" ||
        typeof entry.data !== "string" ||
        typeof entry.mimeType !== "string"
      ) {
        continue;
      }
      if (accepted.has(acceptedType(entry.mimeType))) continue;
      places.push({
        message,
        block,
        data: entry.data,
        mimeType: entry.mimeType,
      });
    }
  }
  if (places.length === 0) return messages;

  const replacements = new Map<string, Replacement>();
  for (const place of places) {
    const key = `${place.message}:${place.block}`;
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(stripDataUrlHeader(place.data));
    } catch {
      replacements.set(key, {
        type: "text",
        text: UNSUPPORTED_IMAGE_TEXT,
      });
      continue;
    }
    const stored = await prepareStoredImage(
      bytes,
      acceptedType(place.mimeType),
    );
    replacements.set(
      key,
      stored.changed && accepted.has(acceptedType(stored.mimeType))
        ? {
            type: "image",
            data: bytesToBase64(stored.bytes),
            mimeType: stored.mimeType,
          }
        : { type: "text", text: UNSUPPORTED_IMAGE_TEXT },
    );
  }

  return messages.map((message, messageIndex) => {
    const content = message.content;
    if (!Array.isArray(content)) return message;
    let changed = false;
    const next = content.map((block, blockIndex) => {
      const replacement = replacements.get(`${messageIndex}:${blockIndex}`);
      if (replacement === undefined) return block;
      changed = true;
      return replacement;
    });
    return changed ? ({ ...message, content: next } as LlmMessage) : message;
  });
}

import { test } from "bun:test";
import { createCanvas } from "@napi-rs/canvas";
import { assert, assertEquals } from "@std/assert";
import { bytesToBase64 } from "../base64.ts";
import type { LlmMessage } from "../domain/message.ts";
import {
  normalizeProviderImages,
  UNSUPPORTED_IMAGE_TEXT,
} from "./image-format.ts";

function webpBase64(): string {
  const canvas = createCanvas(8, 8);
  const context = canvas.getContext("2d");
  context.fillStyle = "#cc3300";
  context.fillRect(0, 0, 8, 8);
  return bytesToBase64(new Uint8Array(canvas.toBuffer("image/webp", 80)));
}

function imageMessage(data: string, mimeType: string): LlmMessage {
  return {
    role: "user",
    content: [
      { type: "text", text: "look" },
      { type: "image", data, mimeType },
    ],
  } as unknown as LlmMessage;
}

test("provider formats: a stored WebP is converted to PNG for Fireworks", async () => {
  const original = imageMessage(webpBase64(), "image/webp");
  const normalized = await normalizeProviderImages("fireworks-ai", [original]);
  const block = (
    normalized[0]!.content as unknown as Array<Record<string, unknown>>
  )[1]!;
  assertEquals(block.type, "image");
  assertEquals(block.mimeType, "image/png");
  assert(
    String(block.data).startsWith("iVBORw0KGgo"),
    "PNG base64 should start with the PNG signature",
  );
  // The transcript itself is not mutated.
  const source = (
    original.content as unknown as Array<Record<string, unknown>>
  )[1]!;
  assertEquals(source.mimeType, "image/webp");
});

test("provider formats: Fireworks Nexus converts a stored WebP like Fireworks", async () => {
  const original = imageMessage(webpBase64(), "image/webp");
  const normalized = await normalizeProviderImages("fireworks-nexus", [
    original,
  ]);
  const block = (
    normalized[0]!.content as unknown as Array<Record<string, unknown>>
  )[1]!;
  assertEquals(block.type, "image");
  assertEquals(block.mimeType, "image/png");
});

test("provider formats: an accepted image and the array keep their identity", async () => {
  const messages = [imageMessage("AAAA", "image/png")];
  assertEquals(
    await normalizeProviderImages("fireworks-ai", messages),
    messages,
  );
});

test("provider formats: a provider without a format table is untouched", async () => {
  const messages = [imageMessage("AAAA", "image/webp")];
  assertEquals(await normalizeProviderImages("openai", messages), messages);
});

test("provider formats: an undecodable WebP becomes an omission note", async () => {
  const messages = [
    imageMessage(bytesToBase64(new Uint8Array(32).fill(0xff)), "image/webp"),
  ];
  const normalized = await normalizeProviderImages("fireworks-ai", messages);
  const content = normalized[0]!.content as unknown as Array<
    Record<string, unknown>
  >;
  assertEquals(content[1], { type: "text", text: UNSUPPORTED_IMAGE_TEXT });
});

import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import type { LlmMessage } from "../domain/message.ts";
import { limitProviderImages, OMITTED_IMAGE_TEXT } from "./image-limits.ts";
import {
  IMAGE_UNSUPPORTED_BY_MODEL_TEXT,
  toCoreMessages,
} from "./stream-messages.ts";

const image = (data = "AAAA") => ({
  type: "image" as const,
  data,
  mimeType: "image/png",
});

function messagesWithImages(count: number, data = "AAAA"): LlmMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text: `m${index}` }, image(data)],
  }));
}

function imageCount(messages: readonly LlmMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    count += message.content.filter((block) => block.type === "image").length;
  }
  return count;
}

test("provider image limit: Fireworks keeps the newest 90 of 121 images", () => {
  const messages = messagesWithImages(121);
  const limited = limitProviderImages("fireworks-ai", messages);
  assertEquals(imageCount(limited), 90);
  assertEquals(imageCount(messages), 121);
  for (let index = 0; index < 31; index++) {
    const content = limited[index]!.content;
    assert(Array.isArray(content));
    assertEquals(content[1], { type: "text", text: OMITTED_IMAGE_TEXT });
  }
  for (let index = 31; index < 121; index++) {
    assertEquals(limited[index], messages[index]);
  }
});

test("provider image limit: Fireworks Nexus shares the Fireworks budget", () => {
  const messages = messagesWithImages(121);
  assertEquals(
    imageCount(limitProviderImages("fireworks-nexus", messages)),
    90,
  );
});

test("provider image limit: exactly 120 images pass unchanged", () => {
  const messages = messagesWithImages(120);
  assertEquals(limitProviderImages("fireworks-ai", messages), messages);
});

test("provider image limit: a provider without a limit is untouched", () => {
  const messages = messagesWithImages(200);
  assertEquals(limitProviderImages("openai", messages), messages);
});

test("provider image limit: the base64 budget keeps the newest images", () => {
  const messages = messagesWithImages(10, "A".repeat(1_000_000));
  const limited = limitProviderImages("fireworks-ai", messages);
  assertEquals(imageCount(limited), 7);
  for (let index = 0; index < 3; index++) {
    const content = limited[index]!.content;
    assert(Array.isArray(content));
    assertEquals(content[1], { type: "text", text: OMITTED_IMAGE_TEXT });
  }
  for (let index = 3; index < 10; index++) {
    assertEquals(limited[index], messages[index]);
  }
});

test("provider image limit: tool-result images count and are replaced", () => {
  const messages: LlmMessage[] = [
    {
      role: "toolResult",
      content: [
        { type: "text", text: "read file" },
        image("A".repeat(500)),
        image("B".repeat(500)),
      ],
    },
    ...messagesWithImages(119, "C".repeat(500)),
  ];
  const limited = limitProviderImages("fireworks-ai", messages);
  assertEquals(imageCount(limited), 90);
  const first = limited[0]!.content;
  assert(Array.isArray(first));
  assertEquals(first[1], { type: "text", text: OMITTED_IMAGE_TEXT });
  assertEquals(first[2], { type: "text", text: OMITTED_IMAGE_TEXT });
});

test("provider image limit: a text-only model gets a note instead of the picture", () => {
  const model = {
    id: "m",
    name: "m",
    api: "openai-completions" as const,
    provider: "fireworks-ai",
    input: ["text"] as ("text" | "image")[],
  };
  const converted = toCoreMessages(model, messagesWithImages(1));
  const content = converted[0]!.content as Array<Record<string, unknown>>;
  assertEquals(
    content.some((part) => part.type === "file"),
    false,
  );
  assertEquals(content[1], {
    type: "text",
    text: IMAGE_UNSUPPORTED_BY_MODEL_TEXT,
  });
});

test("provider image limit: toCoreMessages applies the Fireworks budget", () => {
  const model = {
    id: "accounts/fireworks/models/test",
    name: "test",
    api: "openai-completions" as const,
    provider: "fireworks-ai",
    input: ["text", "image"] as ("text" | "image")[],
  };
  const converted = toCoreMessages(model, messagesWithImages(121));
  let files = 0;
  let placeholders = 0;
  for (const message of converted) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "file") files += 1;
      if (part.type === "text" && part.text === OMITTED_IMAGE_TEXT) {
        placeholders += 1;
      }
    }
  }
  assertEquals(files, 90);
  assertEquals(placeholders, 31);
});

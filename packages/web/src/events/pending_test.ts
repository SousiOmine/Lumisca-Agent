import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import type { AgentMessage, ModePrompt, PendingImage } from "../types.ts";
import {
  createPendingPrompt,
  latestTimestamp,
  pendingMatchesMessage,
  pendingSatisfiedBy,
} from "./pending.ts";

const picture: PendingImage = {
  data: "data:image/png;base64,AA==",
  mimeType: "image/png",
  name: "shot.png",
};

function userMessage(text: string, images = 0, timestamp = 5): AgentMessage {
  return {
    role: "user",
    content: [
      { type: "text", text },
      ...Array.from({ length: images }, () => ({
        type: "image" as const,
        data: "AA==",
        mimeType: "image/png",
      })),
    ],
    timestamp,
  };
}

test("pending prompt: the server's user message matches its words and pictures", () => {
  const pending = createPendingPrompt("hello", [picture], undefined, []);
  assertEquals(pending.text, "hello");
  assertEquals(pending.images, [picture]);
  assertEquals(pendingMatchesMessage(pending, userMessage("hello", 1)), true);
  assertEquals(pendingSatisfiedBy(pending, [userMessage("hello", 1)]), true);
  // One fewer picture is a different prompt.
  assertEquals(pendingMatchesMessage(pending, userMessage("hello", 0)), false);
});

test("pending prompt: an older identical message is not the echo", () => {
  const pending = createPendingPrompt("hello", [], undefined, ["user:1"]);
  const old = userMessage("hello", 0, 1);
  assertEquals(pendingMatchesMessage(pending, old), true);
  assertEquals(pendingSatisfiedBy(pending, [old]), false);
  assertEquals(
    pendingSatisfiedBy(pending, [old, userMessage("hello", 0, 5)]),
    true,
  );
});

test("pending prompt: a message at or before the send time is not the echo", () => {
  const pending = createPendingPrompt("hello", [], undefined, [], 10);
  assertEquals(pending.since, 10);
  assertEquals(
    pendingMatchesMessage(pending, userMessage("hello", 0, 10)),
    false,
  );
  assertEquals(
    pendingSatisfiedBy(pending, [userMessage("hello", 0, 10)]),
    false,
  );
  assertEquals(
    pendingMatchesMessage(pending, userMessage("hello", 0, 11)),
    true,
  );
  assertEquals(
    pendingSatisfiedBy(pending, [userMessage("hello", 0, 11)]),
    true,
  );
});

test("latestTimestamp: the newest stamp of the window, or 0 when empty", () => {
  assertEquals(latestTimestamp([]), 0);
  assertEquals(
    latestTimestamp([{ timestamp: 3 }, { timestamp: 12 }, { timestamp: 7 }]),
    12,
  );
});

test("pending prompt: a mode prompt matches its short text and badge", () => {
  const mode: ModePrompt = {
    modeId: "plan",
    optionId: "plan",
    modeLabel: "Plan",
    shortText: "plan the change",
  };
  const pending = createPendingPrompt("full prompt", [picture], mode, []);
  assertEquals(pending.text, "plan the change");
  assertEquals(pending.modeLabel, "Plan");
  const message = {
    role: "mode",
    modeId: "plan",
    optionId: "plan",
    modeLabel: "Plan",
    shortText: "plan the change",
    fullPrompt: "full prompt",
    images: [{ type: "image", data: "AA==", mimeType: "image/png" }],
    timestamp: 9,
  } as AgentMessage;
  assertEquals(pendingMatchesMessage(pending, message), true);
  // The same words as a plain user message are not the mode message.
  assertEquals(
    pendingMatchesMessage(pending, userMessage("plan the change", 1, 9)),
    false,
  );
});

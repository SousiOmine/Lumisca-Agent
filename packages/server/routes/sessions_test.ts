import { test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@lumisca/core/base64";
import { MINI_PNG, noisyPng } from "@lumisca/core/test-utils";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { parsePromptBody, preparePromptImages } from "./session-requests.ts";
import { AppError } from "./util.ts";

test("parsePromptBody passes text-only prompts through", () => {
  assertEquals(parsePromptBody({ text: "hello" }), {
    text: "hello",
    images: undefined,
    uploads: undefined,
    mode: undefined,
  });
});

test("parsePromptBody passes mode metadata through", () => {
  const { text, mode } = parsePromptBody({
    text: "full mode prompt",
    mode: {
      modeId: "plan",
      optionId: "",
      modeLabel: "プラン作成モード",
      shortText: "設計を立てる",
    },
  });
  assertEquals(text, "full mode prompt");
  assertEquals(mode, {
    modeId: "plan",
    optionId: "",
    modeLabel: "プラン作成モード",
    shortText: "設計を立てる",
  });
});

test("parsePromptBody converts data-URL images to content blocks", () => {
  const { text, images } = parsePromptBody({
    text: "what is this?",
    images: [
      { data: "aGVsbG8=", mimeType: "image/png" },
      { data: "d29ybGQ=", mimeType: "image/jpeg" },
    ],
  });
  assertEquals(text, "what is this?");
  assertEquals(images, [
    { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    { type: "image", data: "d29ybGQ=", mimeType: "image/jpeg" },
  ]);
});

test("parsePromptBody treats an empty image array as no images", () => {
  const { images } = parsePromptBody({ text: "hi", images: [] });
  assertEquals(images, undefined);
});

test("parsePromptBody allows image-only prompts (empty text)", () => {
  const { text, images } = parsePromptBody({
    text: "",
    images: [{ data: "aGk=", mimeType: "image/png" }],
  });
  assertEquals(text, "");
  assertEquals(images?.length, 1);
  // An omitted `text` field also works when images are attached.
  const noText = parsePromptBody({
    images: [{ data: "aGk=", mimeType: "image/png" }],
  });
  assertEquals(noText.text, "");
});

test("parsePromptBody rejects invalid bodies", () => {
  const expect400 = (body: unknown, fragment: string) => {
    const thrown = assertThrows(() =>
      parsePromptBody(body as { text?: unknown; images?: unknown }),
    );
    assert(thrown instanceof AppError, "must be an AppError");
    const error = thrown as AppError;
    assertEquals(error.status, 400);
    assert(
      error.message.includes(fragment),
      `message should mention "${fragment}": ${error.message}`,
    );
  };

  expect400({}, "text");
  expect400({ text: "" }, "text");
  expect400({ text: 42 }, "text");
  expect400({ text: "hi", images: "not-an-array" }, "images");
  expect400(
    {
      text: "hi",
      images: Array.from({ length: 9 }, () => ({
        data: "x",
        mimeType: "image/png",
      })),
    },
    "8",
  );
  expect400(
    { text: "hi", images: [{ data: "x", mimeType: "text/plain" }] },
    "image/*",
  );
  expect400(
    { text: "hi", images: [{ data: "x", mimeType: "image/svg+xml" }] },
    "image/*",
  );
  expect400(
    { text: "hi", images: [{ data: "x", mimeType: "image/tiff" }] },
    "image/*",
  );
  expect400(
    { text: "hi", images: [{ data: 42, mimeType: "image/png" }] },
    "data",
  );
  expect400(
    {
      text: "hi",
      images: [{ data: "x".repeat(21 * 1024 * 1024), mimeType: "image/png" }],
    },
    "size limit",
  );
});

test("parsePromptBody passes uploaded file ids through", () => {
  const { text, uploads } = parsePromptBody({
    text: "このログを見て",
    uploads: ["0123456789abcdef", "fedcba9876543210"],
  });
  assertEquals(text, "このログを見て");
  assertEquals(uploads, ["0123456789abcdef", "fedcba9876543210"]);
});

test("parsePromptBody: an uploaded file alone is a prompt", () => {
  const { text, uploads } = parsePromptBody({
    uploads: ["0123456789abcdef"],
  });
  assertEquals(text, "");
  assertEquals(uploads, ["0123456789abcdef"]);
});

test("parsePromptBody: a malformed upload id is a 400, not a crash", () => {
  assertThrows(
    () => parsePromptBody({ text: "x", uploads: [42] as unknown[] }),
    AppError,
  );
  assertThrows(() => parsePromptBody({ text: "x", uploads: [""] }), AppError);
});

test("parsePromptBody refuses the old base64 files shape", () => {
  const error = assertThrows(
    () =>
      parsePromptBody({
        text: "x",
        files: [{ name: "run.log", data: "aGVsbG8=" }],
      }),
    AppError,
  );
  assertEquals(
    (error as AppError).message.includes("files are no longer accepted"),
    true,
  );
});

test("parsePromptBody: uploads are bounded like the files they name", () => {
  assertThrows(
    () =>
      parsePromptBody({
        text: "x",
        uploads: Array.from({ length: 9 }, (_, index) => `upload-${index}`),
      }),
    AppError,
  );
});

test("preparePromptImages: a picture inside the budget is passed through", async () => {
  const image = {
    type: "image" as const,
    data: bytesToBase64(MINI_PNG),
    mimeType: "image/png",
  };
  assertEquals(await preparePromptImages([image]), [image]);
});

test("preparePromptImages: a heavy picture is bounded before it is stored", async () => {
  const png = await noisyPng(1800, 1200);
  const prepared = await preparePromptImages([
    {
      type: "image",
      data: bytesToBase64(png),
      mimeType: "image/png",
    },
  ]);
  assertEquals(prepared?.length, 1);
  const stored = prepared![0]!;
  assert(
    stored.data.length < bytesToBase64(png).length,
    "the stored base64 must be smaller than the attachment",
  );
  // The content type follows the bytes: an opaque picture over budget is
  // stored as the JPEG it became.
  const decoded = base64ToBytes(stored.data);
  assertEquals(
    stored.mimeType,
    decoded[0] === 0x89 ? "image/png" : "image/jpeg",
  );
});

test("preparePromptImages: no pictures stay no pictures", async () => {
  assertEquals(await preparePromptImages(undefined), undefined);
  assertEquals(await preparePromptImages([]), undefined);
});

test("preparePromptImages: a payload that is not base64 is a 400", async () => {
  const error = await assertRejects(() =>
    preparePromptImages([
      { type: "image", data: "%%%", mimeType: "image/png" },
    ]),
  );
  assert(error instanceof AppError, "must be an AppError");
  assertEquals((error as AppError).status, 400);
});

test("parsePromptBody passes a reply reference through", () => {
  const { replyTo } = parsePromptBody({
    text: "これについて",
    replyTo: { role: "assistant", timestamp: 1798432980123, text: "元の文" },
  });
  assertEquals(replyTo, {
    role: "assistant",
    timestamp: 1798432980123,
    text: "元の文",
  });
});

test("parsePromptBody rejects a malformed reply reference", () => {
  const expect400 = (replyTo: unknown) => {
    const thrown = assertThrows(() => parsePromptBody({ text: "x", replyTo }));
    assert(thrown instanceof AppError, "must be an AppError");
    assertEquals((thrown as AppError).status, 400);
  };
  expect400("assistant");
  expect400({ role: "toolResult", timestamp: 1 });
  expect400({ role: "user", timestamp: -1 });
  expect400({ role: "user", timestamp: "1" });
  expect400({ role: "user", timestamp: 1, text: 5 });
  expect400({ role: "user", timestamp: 1, text: "a".repeat(1001) });
});

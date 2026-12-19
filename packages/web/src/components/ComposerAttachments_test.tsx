import { test } from "bun:test";
import { assert, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../i18n.ts";
import type { PendingImage } from "../types.ts";
import { ComposerAttachments } from "./ComposerAttachments.tsx";

function render(parts: {
  images: PendingImage[];
  reading: Array<{ id: string; name: string; order: number }>;
}): string {
  initLocale("ja");
  return renderToString(
    createElement(ComposerAttachments, {
      error: null,
      files: [],
      images: parts.images,
      reading: parts.reading,
      onImagesChange: () => {},
      onRemoveFile: () => {},
      onRemoveReading: () => {},
    }),
  );
}

test("ComposerAttachments: pictures stay in the order they were picked", () => {
  const html = render({
    images: [
      {
        data: "data:image/png;base64,BB",
        mimeType: "image/png",
        name: "second.png",
        order: 1,
      },
    ],
    reading: [{ id: "r1", name: "first.png", order: 0 }],
  });
  assert(html.indexOf("first.png") !== -1);
  assert(html.indexOf("first.png") < html.indexOf("second.png"));
});

test("ComposerAttachments: pictures already in the draft come first", () => {
  const html = render({
    images: [
      {
        data: "data:image/png;base64,AA",
        mimeType: "image/png",
        name: "old.png",
      },
    ],
    reading: [{ id: "r2", name: "new.png", order: 0 }],
  });
  assert(html.indexOf("old.png") < html.indexOf("new.png"));
});

test("ComposerAttachments: the reading tile's remove button has a name", () => {
  const html = render({
    images: [],
    reading: [{ id: "r3", name: "wait.png", order: 0 }],
  });
  assertStringIncludes(html, 'aria-label="添付画像を削除"');
});

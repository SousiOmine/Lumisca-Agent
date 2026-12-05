import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../../i18n.ts";
import {
  type AttachmentView,
  MessageAttachments,
} from "./MessageAttachments.tsx";

function render(items: AttachmentView[]): string {
  initLocale("ja");
  return renderToString(createElement(MessageAttachments, { items }));
}

test("MessageAttachments: audio is a row with the browser's player", () => {
  const html = render([
    {
      key: "a1.mp3",
      kind: "audio",
      name: "song.mp3",
      size: 1536,
      src: "/api/sessions/s/attachment/a1.mp3",
    },
  ]);
  // The element owns play, seek and volume; the card only frames it.
  assertEquals(/<audio[^>]*\bcontrols\b/.test(html), true, html);
  assertStringIncludes(html, 'preload="metadata"');
  assertStringIncludes(html, 'src="/api/sessions/s/attachment/a1.mp3"');
  assertEquals(/<audio[^>]*\bautoplay\b/.test(html), false, html);
  // Name, size and the download stay on the card.
  assertStringIncludes(html, "song.mp3");
  assertStringIncludes(html, "1.5 KB");
  assertStringIncludes(html, 'download="song.mp3"');
});

test("MessageAttachments: video plays inline in its own frame", () => {
  const html = render([
    {
      key: "v1.mp4",
      kind: "video",
      name: "clip.mp4",
      size: 2048,
      src: "/api/sessions/s/attachment/v1.mp4",
    },
  ]);
  assertEquals(/<video[^>]*\bcontrols\b/.test(html), true, html);
  assertStringIncludes(html, 'preload="metadata"');
  // Without playsinline a phone would take the video fullscreen.
  assertEquals(/<video[^>]*\bplaysinline\b/.test(html), true, html);
  assertStringIncludes(html, 'src="/api/sessions/s/attachment/v1.mp4"');
  assertStringIncludes(html, 'download="clip.mp4"');
});

test("MessageAttachments: a media item keeps its download even with an empty src", () => {
  // An empty src errors the player in a real browser (the gone state takes
  // over); the download link is what still reaches the file, so it must be
  // there from the first render.
  const html = render([
    { key: "a1.mp3", kind: "audio", name: "song.mp3", size: 1, src: "" },
  ]);
  assertStringIncludes(html, "msg-attachment-media-download");
  assertStringIncludes(html, "song.mp3");
});

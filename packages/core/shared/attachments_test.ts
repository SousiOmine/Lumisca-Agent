import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  attachmentMediaKind,
  attachmentMimeType,
  attachmentsOfDetails,
  formatAttachmentSize,
  isAttachmentMediaExtension,
} from "./attachments.ts";

test("formatAttachmentSize: bytes stay bytes", () => {
  assertEquals(formatAttachmentSize(0), "0 B");
  assertEquals(formatAttachmentSize(1023), "1023 B");
});

test("formatAttachmentSize: a value between 10 KB and 1 MB keeps the KB unit", () => {
  // The old loop stepped up on `>= 10`, so 52 KB became 0 MB.
  assertEquals(formatAttachmentSize(52_000), "51 KB");
  assertEquals(formatAttachmentSize(10_240), "10 KB");
  assertEquals(formatAttachmentSize(999_000), "976 KB");
});

test("formatAttachmentSize: units change only when the value does not fit", () => {
  assertEquals(formatAttachmentSize(1024), "1 KB");
  assertEquals(formatAttachmentSize(1536), "1.5 KB");
  assertEquals(formatAttachmentSize(1_048_576), "1 MB");
  assertEquals(formatAttachmentSize(1_204_224), "1.1 MB");
  assertEquals(formatAttachmentSize(16_777_216), "16 MB");
});

test("attachmentMediaKind: the extension names the element, in any case", () => {
  for (const extension of [
    ".mp3",
    ".m4a",
    ".wav",
    ".ogg",
    ".oga",
    ".opus",
    ".flac",
  ]) {
    assertEquals(attachmentMediaKind(extension), "audio", extension);
  }
  for (const extension of [".mp4", ".m4v", ".webm", ".mov"]) {
    assertEquals(attachmentMediaKind(extension), "video", extension);
  }
  assertEquals(attachmentMediaKind(".MP4"), "video");
  assertEquals(attachmentMediaKind(".Ogg"), "audio");
  assertEquals(attachmentMediaKind(".png"), null);
  assertEquals(attachmentMediaKind(".pdf"), null);
  assertEquals(attachmentMediaKind("mp3"), null, "the dot is part of the key");
  assertEquals(isAttachmentMediaExtension(".MOV"), true);
  assertEquals(isAttachmentMediaExtension(".txt"), false);
});

test("attachmentMimeType: media extensions are named, others unchanged", () => {
  // These used to fall through to application/octet-stream.
  assertEquals(attachmentMimeType(".mov"), "video/quicktime");
  assertEquals(attachmentMimeType(".m4a"), "audio/mp4");
  assertEquals(attachmentMimeType(".flac"), "audio/flac");
  assertEquals(attachmentMimeType(".m4v"), "video/mp4");
  // The existing answers do not move.
  assertEquals(attachmentMimeType(".png"), "image/png");
  assertEquals(attachmentMimeType(".pdf"), "application/pdf");
  assertEquals(attachmentMimeType(".xlsx"), "application/octet-stream");
});

test("attachmentsOfDetails: media is kept when known, ignored when not", () => {
  const details = {
    attachments: [
      {
        name: "a1.mp3",
        displayName: "clip.mp3",
        size: 9,
        inline: true,
        media: "audio",
      },
      {
        name: "b2.mp4",
        displayName: "movie.mp4",
        size: 9,
        inline: true,
        media: "video",
      },
      // A stored result from before the field existed.
      { name: "c3.png", displayName: "pic.png", size: 9, inline: true },
      // A malformed value does not drop the row.
      {
        name: "d4.mp3",
        displayName: "odd.mp3",
        size: 9,
        inline: true,
        media: "loud",
      },
    ],
  };
  const refs = attachmentsOfDetails(details);
  assertEquals(refs.length, 4);
  assertEquals(refs[0]!.media, "audio");
  assertEquals(refs[1]!.media, "video");
  assertEquals(refs[2]!.media, undefined);
  assertEquals(refs[3]!.media, undefined);
});

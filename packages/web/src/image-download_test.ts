import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  base64OfBytes,
  imageDownloadName,
  parseDataUrl,
} from "./image-download.ts";

test("imageDownloadName: the attachment's name wins", () => {
  assertEquals(
    imageDownloadName("/api/sessions/s/visual/abc.png?preview=0", "写真.png"),
    "写真.png",
  );
});

test("imageDownloadName: a URL names the file by its last segment", () => {
  assertEquals(
    imageDownloadName("/api/sessions/s/visual/abc.png?preview=0"),
    "abc.png",
  );
  assertEquals(
    imageDownloadName("https://example.test/a/%E7%94%BB%E5%83%8F.jpg"),
    "画像.jpg",
  );
});

test("imageDownloadName: a data URL gets its extension from the MIME type", () => {
  assertEquals(imageDownloadName("data:image/jpeg;base64,AAAA"), "image.jpg");
  assertEquals(imageDownloadName("data:image/png;base64,AAAA"), "image.png");
  assertEquals(imageDownloadName("data:image/webp;base64,AAAA"), "image.webp");
});

test("imageDownloadName: an unreadable source still gets a name", () => {
  assertEquals(imageDownloadName(""), "image.png");
  assertEquals(imageDownloadName("data:text/plain,hello"), "image.png");
});

test("parseDataUrl: decodes base64 and percent-encoded bodies", () => {
  const png = parseDataUrl("data:image/png;base64,iVBORw0KGgo=");
  assertEquals(png?.mime, "image/png");
  assertEquals(Array.from(png?.bytes.slice(0, 4) ?? []), [137, 80, 78, 71]);
  assertEquals(base64OfBytes(png!.bytes), "iVBORw0KGgo=");
  const svg = parseDataUrl("data:image/svg+xml,%3Csvg%2F%3E");
  assertEquals(new TextDecoder().decode(svg?.bytes), "<svg/>");
  assertEquals(parseDataUrl("data:image/png;base64,!!!"), null);
  assertEquals(parseDataUrl("not-a-data-url"), null);
});

test("parseDataUrl: a data URL without a MIME type defaults to PNG", () => {
  assertEquals(parseDataUrl("data:;base64,AAAA")?.mime, "image/png");
});

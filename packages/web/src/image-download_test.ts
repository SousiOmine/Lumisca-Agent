import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { imageDownloadName } from "./image-download.ts";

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

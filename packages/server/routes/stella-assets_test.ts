import { test } from "bun:test";
import { MINI_PNG } from "@lumisca/core/test-utils";
import { assertEquals } from "@std/assert";
import { type StellaAssetApi, stellaAssetRoutes } from "./stella-assets.ts";
import { jsonError } from "./util.ts";

/** The conversation's upload endpoint, over a core stub whose machine
 * answers with the given files — a ref's extension decided the MIME and the
 * cap upstream (session-assets), so the route only sees bytes and a type. */
function setup(files: Record<string, { bytes: Uint8Array; mimeType: string }>) {
  const core: StellaAssetApi = {
    getStellaAgent: (id) =>
      id === "a1"
        ? {
            id: "a1",
            name: "Aide",
            role: "",
            identity: "",
            identityUpdatedAt: null,
            icon: "",
            model: null,
            onboardedAt: null,
            disabledAt: null,
            createdAt: 0,
            updatedAt: 0,
          }
        : undefined,
    resolveStellaAgentIcon: () => Promise.resolve(undefined),
    resolvePromptUpload: (_agentId, ref) => Promise.resolve(files[ref]),
  };
  const app = stellaAssetRoutes(core);
  // The same error table the app mounts (app.ts's onError): a route mounted
  // on its own would answer Hono's default 500 for an AppError.
  app.onError((error, c) => jsonError(c, error));
  return app;
}

const REF = "uploads/1-aaaaaaaa/01-song.mp3";
const URL = `/stella/conversations/a1/upload?ref=${encodeURIComponent(REF)}`;

test("stella upload: a media file answers a byte range with a 206", async () => {
  const bytes = new TextEncoder().encode("0123456789abcdef");
  const app = setup({ [REF]: { bytes, mimeType: "audio/mpeg" } });

  const res = await app.request(URL, { headers: { range: "bytes=0-9" } });
  assertEquals(res.status, 206);
  assertEquals(res.headers.get("content-range"), "bytes 0-9/16");
  assertEquals(res.headers.get("content-length"), "10");
  assertEquals(res.headers.get("content-type"), "audio/mpeg");
  assertEquals(res.headers.get("accept-ranges"), "bytes");
  assertEquals(await res.text(), "0123456789");

  // A suffix range resolves against the stored length, the same rule the
  // session attachment route follows.
  const suffix = await app.request(URL, { headers: { range: "bytes=-4" } });
  assertEquals(suffix.status, 206);
  assertEquals(suffix.headers.get("content-range"), "bytes 12-15/16");
  assertEquals(await suffix.text(), "cdef");

  // A request without a range is the whole file, and says ranges answer.
  const whole = await app.request(URL);
  assertEquals(whole.status, 200);
  assertEquals(whole.headers.get("accept-ranges"), "bytes");
  assertEquals(await whole.text(), "0123456789abcdef");
});

test("stella upload: a range past the end answers 416", async () => {
  const bytes = new TextEncoder().encode("0123456789abcdef");
  const app = setup({ [REF]: { bytes, mimeType: "audio/mpeg" } });
  const res = await app.request(URL, { headers: { range: "bytes=100-" } });
  assertEquals(res.status, 416);
  assertEquals(res.headers.get("content-range"), "bytes */16");
  assertEquals(await res.text(), "");

  // A header that does not parse is ignored: the whole file comes back.
  const bad = await app.request(URL, { headers: { range: "items=0-4" } });
  assertEquals(bad.status, 200);
});

test("stella upload: a picture still answers 200 with its preview behaviour", async () => {
  const ref = "uploads/1-aaaaaaaa/01-shot.png";
  const app = setup({
    [ref]: { bytes: MINI_PNG, mimeType: "image/png" },
  });
  const url = `/stella/conversations/a1/upload?ref=${encodeURIComponent(ref)}`;
  const res = await app.request(url);
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-type"), "image/png");
  // Too small to downscale: the original is the preview answer.
  assertEquals((await res.arrayBuffer()).byteLength, MINI_PNG.byteLength);
});

test("stella upload: a file the machine lost is a 404, range or not", async () => {
  const app = setup({});
  const res = await app.request(URL);
  assertEquals(res.status, 404);
  const ranged = await app.request(URL, { headers: { range: "bytes=0-9" } });
  assertEquals(ranged.status, 404);
});

import { test } from "bun:test";
import { MAX_ASR_AUDIO_BYTES } from "@lumisca/core/shared";
import { assertEquals } from "@std/assert";
import { Hono } from "hono";
import { type AsrApi, asrRoutes } from "./asr.ts";
import { jsonError } from "./util.ts";

function appWith(core: AsrApi): Hono {
  const app = new Hono();
  app.route("/api", asrRoutes(core));
  app.onError((error, c) => jsonError(c, error));
  return app;
}

const stub: AsrApi = {
  status: () =>
    Promise.resolve({
      configured: true,
      provider: "groq",
      modelId: "whisper-large-v3-turbo",
      mode: "remote",
    }),
  providers: () => Promise.resolve({ providers: [], value: null }),
  transcribe: (wav) => Promise.resolve({ text: `got ${wav.length}` }),
};

test("GET /api/asr answers the status", async () => {
  const res = await appWith(stub).request("/api/asr");
  assertEquals(res.status, 200);
  assertEquals(await res.json(), {
    configured: true,
    provider: "groq",
    modelId: "whisper-large-v3-turbo",
    mode: "remote",
  });
});

test("POST /api/asr/transcribe passes the raw WAV body through", async () => {
  const body = new Uint8Array([1, 2, 3, 4, 5]);
  const res = await appWith(stub).request("/api/asr/transcribe", {
    method: "POST",
    body,
    headers: { "content-type": "audio/wav" },
  });
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { text: "got 5" });
});

test("POST /api/asr/transcribe refuses an empty body", async () => {
  const res = await appWith(stub).request("/api/asr/transcribe", {
    method: "POST",
    body: new Uint8Array(0),
  });
  assertEquals(res.status, 400);
});

test("POST /api/asr/transcribe refuses an oversized audio body", async () => {
  const res = await appWith(stub).request("/api/asr/transcribe", {
    method: "POST",
    body: new Uint8Array(MAX_ASR_AUDIO_BYTES + 1),
  });
  assertEquals(res.status, 413);
});

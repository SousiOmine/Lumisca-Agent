import { test } from "bun:test";
import { assertEquals, assertRejects } from "@std/assert";
import { createDbCredentialStore, setApiKey } from "../settings/credentials.ts";
import { createInMemorySettingsRepo } from "../settings/repo.ts";
import {
  ASR_MODEL_KEY,
  ASR_PROVIDER_SPECS,
  serializeModelPreference,
} from "../shared/mod.ts";
import { type AsrFetch, AsrService } from "./service.ts";
import { testWav } from "./test-wav.ts";

const WAV = testWav(new Int16Array([1, 2, 3, 4]));

async function fixture(options: {
  provider?: string;
  modelId?: string;
  keys?: Record<string, string>;
  env?: Record<string, string>;
  fetch?: AsrFetch;
  chibiText?: string;
}) {
  const settings = createInMemorySettingsRepo();
  if (options.provider !== undefined && options.modelId !== undefined) {
    settings.set(
      ASR_MODEL_KEY,
      serializeModelPreference({
        provider: options.provider,
        modelId: options.modelId,
      }),
    );
  }
  const credentials = createDbCredentialStore(settings);
  for (const [id, key] of Object.entries(options.keys ?? {})) {
    await setApiKey(credentials, id, key);
  }
  const chibiCalls: Int16Array[] = [];
  const chibiModels: string[] = [];
  const service = new AsrService({
    settings,
    credentials,
    dataDir: "/nonexistent-asr-dir",
    language: () => "ja",
    env: () => options.env ?? {},
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    chibi: {
      transcribe: (samples: Int16Array, modelId: string) => {
        chibiCalls.push(samples);
        chibiModels.push(modelId);
        return Promise.resolve(options.chibiText ?? "こんにちは");
      },
    },
  });
  return { settings, credentials, service, chibiCalls, chibiModels };
}

test("status is off when no ASR model is set", async () => {
  const { service } = await fixture({});
  assertEquals(await service.status(), {
    configured: false,
    provider: null,
    modelId: null,
    mode: null,
  });
});

test("status requires the remote provider's API key", async () => {
  const withoutKey = await fixture({
    provider: "groq",
    modelId: "whisper-large-v3-turbo",
  });
  assertEquals((await withoutKey.service.status()).configured, false);

  const withKey = await fixture({
    provider: "groq",
    modelId: "whisper-large-v3-turbo",
    keys: { groq: "gsk-test" },
  });
  assertEquals(await withKey.service.status(), {
    configured: true,
    provider: "groq",
    modelId: "whisper-large-v3-turbo",
    mode: "remote",
  });
});

test("status counts an environment key", async () => {
  const { service } = await fixture({
    provider: "openrouter",
    modelId: "openai/whisper-large-v3",
    env: { OPENROUTER_API_KEY: "or-test" },
  });
  assertEquals((await service.status()).configured, true);
});

test("chibi-asr is usable without an API key", async () => {
  const { service } = await fixture({
    provider: "chibi-asr",
    modelId: "chibi-asr",
  });
  assertEquals(await service.status(), {
    configured: true,
    provider: "chibi-asr",
    modelId: "chibi-asr",
    mode: "local",
  });
});

test("transcribe posts the WAV to the OpenAI-compatible endpoint", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const fetchStub: AsrFetch = (url, init) => {
    seenUrl = url;
    seenInit = init;
    return Promise.resolve(
      new Response(JSON.stringify({ text: " こんにちは " }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const { service } = await fixture({
    provider: "groq",
    modelId: "whisper-large-v3-turbo",
    keys: { groq: "gsk-test" },
    fetch: fetchStub,
  });
  const result = await service.transcribe(WAV);
  assertEquals(result, { text: "こんにちは" });
  assertEquals(seenUrl, "https://api.groq.com/openai/v1/audio/transcriptions");
  assertEquals(seenInit?.method, "POST");
  const headers = new Headers(seenInit?.headers);
  assertEquals(headers.get("authorization"), "Bearer gsk-test");
  const form = seenInit?.body as FormData;
  assertEquals(form.get("model"), "whisper-large-v3-turbo");
  assertEquals(form.get("language"), "ja");
  assertEquals(form.get("response_format"), "json");
  const file = form.get("file") as Blob;
  assertEquals(file instanceof Blob, true);
  assertEquals(new Uint8Array(await file.arrayBuffer()).length, WAV.length);
});

test("transcribe uses the environment key when no credential is stored", async () => {
  let auth = "";
  const fetchStub: AsrFetch = (_url, init) => {
    auth = new Headers(init?.headers).get("authorization") ?? "";
    return Promise.resolve(
      new Response(JSON.stringify({ text: "ok" }), { status: 200 }),
    );
  };
  const { service } = await fixture({
    provider: "openrouter",
    modelId: "openai/whisper-large-v3",
    env: { OPENROUTER_API_KEY: "or-test" },
    fetch: fetchStub,
  });
  assertEquals(await service.transcribe(WAV), { text: "ok" });
  assertEquals(auth, "Bearer or-test");
});

test("an upstream error names the provider and its message", async () => {
  const fetchStub: AsrFetch = () =>
    Promise.resolve(
      new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
        status: 401,
      }),
    );
  const { service } = await fixture({
    provider: "groq",
    modelId: "whisper-large-v3-turbo",
    keys: { groq: "bad" },
    fetch: fetchStub,
  });
  await assertRejects(
    () => service.transcribe(WAV),
    Error,
    "Groq transcription failed (401): Invalid API key",
  );
});

test("transcribe runs chibi-asr locally and returns its text", async () => {
  let called = 0;
  const fetchStub: AsrFetch = () => {
    called++;
    return Promise.reject(new Error("no network for local"));
  };
  const { service, chibiCalls, chibiModels } = await fixture({
    provider: "chibi-asr",
    modelId: "chibi-asr",
    fetch: fetchStub,
    chibiText: " 今日はいい天気ですね。 ",
  });
  const result = await service.transcribe(WAV);
  assertEquals(result, { text: "今日はいい天気ですね。" });
  assertEquals(called, 0);
  assertEquals(chibiCalls.length, 1);
  assertEquals(Array.from(chibiCalls[0]!), [1, 2, 3, 4]);
  assertEquals(chibiModels, ["chibi-asr"]);
});

test("transcribe sends the chosen local model id for chibi-asr-v2", async () => {
  const { service, chibiModels } = await fixture({
    provider: "chibi-asr",
    modelId: "chibi-asr-v2",
    fetch: () => Promise.reject(new Error("no network for local")),
  });
  assertEquals(await service.status(), {
    configured: true,
    provider: "chibi-asr",
    modelId: "chibi-asr-v2",
    mode: "local",
  });
  assertEquals(await service.transcribe(WAV), { text: "こんにちは" });
  assertEquals(chibiModels, ["chibi-asr-v2"]);
});

test("invalid audio is refused before reaching a provider", async () => {
  let called = 0;
  const { service } = await fixture({
    provider: "groq",
    modelId: "whisper-large-v3-turbo",
    keys: { groq: "gsk-test" },
    fetch: () => {
      called++;
      return Promise.resolve(new Response("{}", { status: 200 }));
    },
  });
  await assertRejects(
    () => service.transcribe(new Uint8Array([1, 2, 3])),
    Error,
    "Invalid audio",
  );
  assertEquals(called, 0);
});

test("providers lists the three choices with configured flags and the stored value", async () => {
  const fetchStub: AsrFetch = (url) => {
    if (url.endsWith("/audio/transcriptions/models")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { id: "openai/whisper-large-v3", name: "Whisper Large V3" },
              { id: "acme/transcribe-1", name: "Acme Transcribe" },
            ],
          }),
          { status: 200 },
        ),
      );
    }
    return Promise.reject(new Error(`unexpected ${url}`));
  };
  const { service } = await fixture({
    provider: "groq",
    modelId: "whisper-large-v3",
    keys: { openrouter: "or-test" },
    fetch: fetchStub,
  });
  const view = await service.providers();
  assertEquals(
    view.providers.map((p) => p.id),
    ASR_PROVIDER_SPECS.map((s) => s.id),
  );
  const byId = new Map(view.providers.map((p) => [p.id, p]));
  assertEquals(byId.get("groq")?.configured, false);
  assertEquals(byId.get("openrouter")?.configured, true);
  assertEquals(byId.get("chibi-asr")?.configured, true);
  assertEquals(
    byId.get("openrouter")?.models.map((m) => m.id),
    ["openai/whisper-large-v3", "acme/transcribe-1"],
  );
  assertEquals(view.value, { provider: "groq", modelId: "whisper-large-v3" });
});

test("providers falls back to the static OpenRouter list when the list fetch fails", async () => {
  const { service } = await fixture({
    fetch: () => Promise.reject(new Error("offline")),
  });
  const view = await service.providers();
  const openrouter = view.providers.find((p) => p.id === "openrouter");
  assertEquals(openrouter?.models.length, 5);
  assertEquals(view.value, null);
});

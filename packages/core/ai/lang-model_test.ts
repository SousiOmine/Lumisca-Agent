import { test } from "bun:test";
import { assertEquals, assertThrows } from "@std/assert";
import type { Api } from "../domain/model.ts";
import { builtinProvider, opencodeGoProvider } from "../models/dev-catalog.ts";
import type { Model } from "./catalog.ts";
import {
  expandBaseUrl,
  languageModelFor,
  sessionHeadersFor,
  toolResultTakesImages,
} from "./lang-model.ts";
import { reasoningForceOption } from "./stream.ts";

/** A plain first-party OpenAI model (no session affinity). */
const openaiModel: Model<Api> = {
  id: "gpt-test",
  name: "gpt-test",
  api: "openai-completions",
  provider: "openai",
};

test("base URL environment placeholders resolve from the provider env", () => {
  assertEquals(
    expandBaseUrl("https://api.example/accounts/${ACCOUNT_ID}/ai/v1", {
      ACCOUNT_ID: "acct-1",
    }),
    "https://api.example/accounts/acct-1/ai/v1",
  );
  // An unresolved placeholder stays as written instead of hitting a guessed
  // account.
  assertEquals(
    expandBaseUrl("https://api.example/accounts/${ACCOUNT_ID}/ai/v1", {}),
    "https://api.example/accounts/${ACCOUNT_ID}/ai/v1",
  );
  assertEquals(
    expandBaseUrl("https://api.example/${GATEWAY:-default}/v1", {}),
    "https://api.example/default/v1",
  );
  assertEquals(expandBaseUrl(undefined, {}), undefined);
});

test("Cloudflare Workers AI builds its account URL from the resolved env", () => {
  const model = builtinProvider("cloudflare-workers-ai")!.getModels()[0]!;
  const lm = languageModelFor(model, {
    apiKey: "test-key",
    source: "test",
    env: { CLOUDFLARE_ACCOUNT_ID: "acct-1" },
  }) as unknown as { config?: { url?: (p: { path: string }) => string } };
  assertEquals(
    lm.config?.url?.({ path: "/chat/completions" }),
    "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/v1/chat/completions",
  );
});

test("sessionHeadersFor sends the conversation id as x-opencode-session for OpenCode Go", () => {
  // The model comes from the real models.dev catalog so the test also
  // pins the transport's provider-id constant against catalog renames.
  const model = opencodeGoProvider().getModels()[0]!;
  assertEquals(sessionHeadersFor(model, { sessionId: "conv-1" }), {
    "x-opencode-session": "conv-1",
  });
});

test("sessionHeadersFor is a no-op for providers without session affinity", () => {
  assertEquals(
    sessionHeadersFor(openaiModel, { sessionId: "conv-1" }),
    undefined,
  );
  assertEquals(sessionHeadersFor(openaiModel), undefined);
});

test("sessionHeadersFor fails fast when an OpenCode Go request has no conversation id", () => {
  const model = opencodeGoProvider().getModels()[0]!;
  assertThrows(() => sessionHeadersFor(model), Error, "x-opencode-session");
  assertThrows(
    () => sessionHeadersFor(model, { sessionId: "" }),
    Error,
    "x-opencode-session",
  );
});

test("openai-responses resolves to the official Responses model even for third-party gateways", () => {
  const go = opencodeGoProvider();
  const muse = go
    .getModels()
    .find((m) => m.id === "muse-spark-1.3-contributor")!;
  assertEquals(muse.api, "openai-responses");

  const lm = languageModelFor(muse, { apiKey: "test-key", source: "test" });
  const unwrapped = lm as unknown as {
    provider?: string;
    modelId?: string;
    config?: { baseURL?: string };
  };
  // The @ai-sdk/openai responses model, not the chat-completions fallback.
  assertEquals(unwrapped.modelId, "muse-spark-1.3-contributor");
  assertEquals(
    unwrapped.provider?.endsWith(".responses"),
    true,
    `expected a .responses provider, got ${unwrapped.provider}`,
  );
  // It still targets the gateway's base URL and appends /responses.
  assertEquals(
    unwrapped.config?.baseURL,
    "https://opencode.ai/inference/go/openai/v1",
  );
});

test("OpenCode Go chat/anthropic models resolve to their declared transports", () => {
  const go = opencodeGoProvider();
  const byId = new Map(go.getModels().map((m) => [m.id, m]));
  const key = { apiKey: "test-key", source: "test" };

  // Chat surface: the OpenAI-compatible chat model on the gateway base URL.
  const flash = byId.get("deepseek-v4.1-flash")!;
  assertEquals(flash.api, "openai-completions");
  const chatLm = languageModelFor(flash, key) as unknown as {
    provider?: string;
    modelId?: string;
  };
  assertEquals(chatLm.provider, "opencode-go:deepseek-v4.1-flash.chat");
  assertEquals(chatLm.modelId, "deepseek-v4.1-flash");

  // Anthropic surface: model id stays plain while the base URL receives
  // the appended `/messages` path.
  const minimax = byId.get("minimax-m3")!;
  assertEquals(minimax.api, "anthropic-messages");
  const anthropicLm = languageModelFor(minimax, key) as unknown as {
    provider?: string;
    modelId?: string;
  };
  assertEquals(anthropicLm.modelId, "minimax-m3");
});

test("model options are written into the OpenAI-compatible request body", () => {
  const provider = builtinProvider("openrouter")!;
  const base = provider.getModels()[0]!;
  const model: Model<Api> = {
    ...base,
    modelOptions: { sort: "throughput" },
  };
  const unwrapped = languageModelFor(model, {
    apiKey: "test-key",
    source: "test",
  }) as unknown as {
    config?: {
      transformRequestBody?: (
        body: Record<string, unknown>,
      ) => Record<string, unknown>;
    };
  };
  const transform = unwrapped.config?.transformRequestBody;
  assertEquals(typeof transform, "function");
  assertEquals(transform?.({ model: model.id }), {
    model: model.id,
    provider: { sort: "throughput" },
  });

  // Without options the compatible request body is left untouched.
  const plain = languageModelFor(base, {
    apiKey: "test-key",
    source: "test",
  }) as unknown as { config?: { transformRequestBody?: unknown } };
  assertEquals(plain.config?.transformRequestBody, undefined);
});

test("Sarashina's request rewrite renames the cap and replays reasoning", () => {
  const sarashina = builtinProvider("sarashina")!;
  const key = { apiKey: "test-key", source: "test" };
  const transformOf = (id: string) => {
    const model = sarashina.getModels().find((m) => m.id === id)!;
    const lm = languageModelFor(model, key) as unknown as {
      config?: {
        transformRequestBody?: (
          body: Record<string, unknown>,
        ) => Record<string, unknown>;
      };
    };
    const transform = lm.config?.transformRequestBody;
    assertEquals(typeof transform, "function", id);
    return transform!;
  };

  const out = transformOf("sarashina3.2-mini-thinking")({
    model: "sarashina3.2-mini-thinking",
    max_tokens: 1234,
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: null,
        reasoning_content: "encrypted-thinking",
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "read", arguments: "{}" },
          },
        ],
      },
      { role: "tool", content: "ok", tool_call_id: "call-1" },
    ],
  });
  assertEquals(out.max_completion_tokens, 1234);
  assertEquals("max_tokens" in out, false);
  const assistant = (out.messages as Array<Record<string, unknown>>)[1]!;
  assertEquals(assistant.reasoning, "encrypted-thinking");
  assertEquals("reasoning_content" in assistant, false);
  assertEquals(assistant.content, null);

  // The non-thinking model gets the cap rename without a reasoning field.
  const nano = transformOf("sarashina3-nano")({
    model: "sarashina3-nano",
    max_tokens: 500,
    messages: [{ role: "assistant", reasoning_content: "kept-as-is" }],
  });
  assertEquals(nano.max_completion_tokens, 500);
  assertEquals("max_tokens" in nano, false);
  assertEquals(
    (nano.messages as Array<Record<string, unknown>>)[0]?.reasoning_content,
    "kept-as-is",
  );
});

test("reasoningForceOption forces unknown Responses-API models into reasoning mode", () => {
  const go = opencodeGoProvider();
  const muse = go
    .getModels()
    .find((m) => m.id === "muse-spark-1.3-contributor")!;
  // A reasoning hint is sent, so the SDK must be told this unknown model
  // id is a reasoning model — otherwise the hint is dropped silently.
  assertEquals(reasoningForceOption(muse, "xhigh"), {
    openai: { forceReasoning: true },
  });
  // No hint, no option: non-thinking calls keep their previous shape.
  assertEquals(reasoningForceOption(muse, undefined), undefined);
  // Chat-surface models send reasoning_effort unconditionally and need
  // no override.
  const flash = go.getModels().find((m) => m.id === "deepseek-v4.1-flash")!;
  assertEquals(reasoningForceOption(flash, "high"), undefined);
  // Non-reasoning models never get the override, even on Responses.
  const plain: Model<Api> = {
    id: "plain",
    name: "plain",
    api: "openai-responses",
    provider: "custom",
    reasoning: false,
  };
  assertEquals(reasoningForceOption(plain, "high"), undefined);
});

test("muse-spark actually sends reasoning.effort on the wire", async () => {
  // End-to-end through the real @ai-sdk/openai Responses model: the SDK
  // classifies unknown model ids as non-reasoning and drops the hint, so
  // the transport must attach forceReasoning (see reasoningForceOption).
  const go = opencodeGoProvider();
  const muse = go
    .getModels()
    .find((m) => m.id === "muse-spark-1.3-contributor")!;
  const lm = languageModelFor(muse, {
    apiKey: "test-key",
    source: "test",
  }) as unknown as {
    getArgs: (o: unknown) => Promise<{ args: Record<string, unknown> }>;
  };
  const prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const without = await lm.getArgs({ prompt, reasoning: "xhigh" });
  // Sanity: without the override the SDK drops the hint (the reported bug).
  assertEquals((without.args as Record<string, unknown>).reasoning, undefined);
  const forced = await lm.getArgs({
    prompt,
    reasoning: "xhigh",
    providerOptions: reasoningForceOption(muse, "xhigh"),
  });
  assertEquals((forced.args as Record<string, unknown>).reasoning, {
    effort: "xhigh",
    summary: "detailed",
  });
});

test("toolResultTakesImages follows the transport that carries the result", () => {
  const gateway = (api: Api, provider: string, baseUrl?: string): Model<Api> =>
    ({ id: "m", name: "m", api, provider, baseUrl }) as Model<Api>;

  // The native transports map an image part of a tool result onto their
  // own image form...
  assertEquals(
    toolResultTakesImages(
      gateway("anthropic-messages", "anthropic", "https://api.anthropic.com"),
    ),
    true,
  );
  assertEquals(
    toolResultTakesImages(
      gateway("openai-responses", "opencode-go", "https://opencode.ai/zen/v1"),
    ),
    true,
  );
  assertEquals(
    toolResultTakesImages(
      gateway(
        "google-generative-ai",
        "google",
        "https://generativelanguage.googleapis.com",
      ),
    ),
    true,
  );
  assertEquals(
    toolResultTakesImages(gateway("bedrock-converse-stream", "amazon-bedrock")),
    true,
  );
  // ...and so does the compatible factory, which this app builds with
  // supportsMultiPartToolContent (see compatibleSettings) — the reason a
  // tool image reaches a gateway's chat model inside the tool message.
  assertEquals(
    toolResultTakesImages(
      gateway("openai-completions", "groq", "https://api.groq.com/openai/v1"),
    ),
    true,
  );
  // The OpenCode gateway (Zen and Go) is a compatible endpoint that cannot
  // carry one: its gRPC upstream accepts text parts only in a tool message
  // (the 400 "tool message content part 1 is not text"). The images follow
  // in a user message instead.
  assertEquals(
    toolResultTakesImages(
      gateway(
        "openai-completions",
        "opencode-go",
        "https://opencode.ai/inference/go/openai/v1",
      ),
    ),
    false,
  );
  assertEquals(
    toolResultTakesImages(
      gateway(
        "openai-completions",
        "opencode",
        "https://opencode.ai/inference/openai/v1",
      ),
    ),
    false,
  );
  // Earlier catalogs published the zen paths; the host is what identifies
  // the gateway.
  assertEquals(
    toolResultTakesImages(
      gateway(
        "openai-completions",
        "opencode-go",
        "https://opencode.ai/zen/go/v1",
      ),
    ),
    false,
  );
  // A different host is a different gateway: the compatible factory's
  // multi-part tool content stays on.
  assertEquals(
    toolResultTakesImages(
      gateway(
        "openai-completions",
        "custom",
        "https://opencode.ai.example.com/v1",
      ),
    ),
    true,
  );
  // A model without a base URL is served by the official OpenAI chat model
  // (see isFirstPartyOpenAI), which has no multi-part tool content: the
  // images follow in a user message instead.
  assertEquals(
    toolResultTakesImages(gateway("openai-completions", "openai")),
    false,
  );
  assertEquals(
    toolResultTakesImages(
      gateway("openai-completions", "custom", "https://api.openai.com/v1"),
    ),
    false,
  );
  // @ai-sdk/mistral serializes a content output as JSON.
  assertEquals(
    toolResultTakesImages(
      gateway("mistral-conversations", "mistral", "https://api.mistral.ai"),
    ),
    false,
  );
});

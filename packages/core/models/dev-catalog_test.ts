import { test } from "bun:test";
import type { ProviderMap } from "@opencode-ai/models";
import snapshot from "@opencode-ai/models/snapshot";
import { assert, assertEquals } from "@std/assert";
import {
  buildCatalogProviders,
  builtinProvider,
  DEV_PROVIDER_IDS,
} from "./dev-catalog.ts";

/** A models.dev catalog holding the given openai models, so the catalog
 * builder's model selection can be exercised without the snapshot. Only
 * the fields under test are spelled out; the rest (name, limits, dates)
 * are filled in as `isProviderMap`/`toLumiscaModel` expect them. */
function catalogWith(
  models: Array<{ id: string } & Record<string, unknown>>,
): ProviderMap {
  return {
    openai: {
      id: "openai",
      env: ["OPENAI_API_KEY"],
      npm: "@ai-sdk/openai",
      name: "OpenAI",
      doc: "https://example.test/openai",
      models: Object.fromEntries(
        models.map(({ id, ...overrides }) => [
          id,
          {
            id,
            name: id,
            description: "",
            attachment: false,
            reasoning: false,
            release_date: "2026-01-01",
            last_updated: "2026-01-01",
            modalities: { input: ["text"], output: ["text"] },
            open_weights: false,
            limit: { context: 1000, output: 100 },
            ...overrides,
          },
        ]),
      ),
    },
  } as unknown as ProviderMap;
}

function listedModels(
  models: Array<{ id: string } & Record<string, unknown>>,
): string[] {
  const built = buildCatalogProviders(catalogWith(models));
  assertEquals(
    built.map((p) => p.id),
    ["openai"],
  );
  return built[0]!.getModels().map((m) => m.id);
}

test("catalog lists only models that support tool calling", () => {
  assertEquals(
    listedModels([
      { id: "agent", tool_call: true },
      {
        id: "agent-unspecified-output",
        tool_call: true,
        modalities: undefined,
      },
      { id: "embedding", tool_call: false },
      { id: "tool-call-unset" },
      {
        id: "tool-call-false-no-modalities",
        tool_call: false,
        modalities: undefined,
      },
    ]),
    ["agent", "agent-unspecified-output"],
  );
});

test("catalog carries the documented input cap onto the model", () => {
  const built = buildCatalogProviders(
    catalogWith([
      {
        id: "capped",
        tool_call: true,
        limit: { context: 1_050_000, input: 922_000, output: 128_000 },
      },
      { id: "window-only", tool_call: true },
    ]),
  );
  const byId = new Map(built[0]!.getModels().map((m) => [m.id, m]));
  // The window counts the completion, the cap is what one request may
  // carry: both travel, so the budgets can hang off the smaller number.
  assertEquals(byId.get("capped")?.contextWindow, 1_050_000);
  assertEquals(byId.get("capped")?.maxInputTokens, 922_000);
  // A model that publishes no cap stays measured by its window.
  assertEquals(byId.get("window-only")?.maxInputTokens, undefined);
});

test("catalog still drops models that cannot answer in text", () => {
  assertEquals(
    listedModels([
      { id: "agent", tool_call: true },
      {
        id: "image-generator",
        tool_call: true,
        modalities: { input: ["text"], output: ["image"] },
      },
      {
        id: "audio-only",
        tool_call: true,
        modalities: { input: ["audio"], output: [] },
      },
    ]),
    ["agent"],
  );
});

test("catalog preserves reasoning_content replay requirements", () => {
  const providers = buildCatalogProviders(
    catalogWith([
      {
        id: "interleaved-reasoner",
        tool_call: true,
        reasoning: true,
        interleaved: { field: "reasoning_content" },
      },
    ]),
  );
  const model = providers[0]!.getModels()[0]!;

  assertEquals(model.compat, {
    requiresReasoningContentOnAssistantMessages: true,
  });
});

test("catalog declares the gateway limits beside the models", () => {
  // The OpenCode Go models name the conversation-id header their gateway
  // requires and state that it cannot carry an image inside a tool result,
  // so no transport code has to know the provider exists.
  for (const model of builtinProvider("opencode-go")!.getModels()) {
    assertEquals(
      model.compat?.sessionHeaderName,
      "x-opencode-session",
      model.id,
    );
    assertEquals(model.compat?.toolResultCarriesImages, false, model.id);
  }
  // Zen's models keep the image limitation (same gateway) but need no
  // conversation id.
  for (const model of builtinProvider("opencode")!.getModels()) {
    assertEquals(model.compat?.sessionHeaderName, undefined, model.id);
    assertEquals(model.compat?.toolResultCarriesImages, false, model.id);
  }
  // A provider the app does not ship declares neither.
  const groq = builtinProvider("groq")!.getModels()[0]!;
  assertEquals(groq.compat?.sessionHeaderName, undefined);
  assertEquals(groq.compat?.toolResultCarriesImages, undefined);
});

test("a Responses-API model carries the reasoning override", () => {
  // The SDK classifies a model as reasoning from its id alone, so a gateway
  // model served over the Responses API needs the override on its compat
  // entry or its effort hint is dropped silently (see ai/stream.ts
  // reasoningForceOption).
  const models = builtinProvider("opencode-go")!.getModels();
  const responses = models.filter((m) => m.api === "openai-responses");
  assert(responses.length > 0, "expected a Responses-API model");
  for (const model of responses) {
    assertEquals(model.compat?.forceReasoning, true, model.id);
  }
  // A chat-completions model sends reasoning_effort unconditionally and
  // needs no override.
  for (const model of models.filter((m) => m.api === "openai-completions")) {
    assertEquals(model.compat?.forceReasoning, undefined, model.id);
  }
});

test("every listed snapshot model declares tool calling", () => {
  for (const id of DEV_PROVIDER_IDS) {
    const source = snapshot.providers[id];
    const provider = builtinProvider(id);
    if (source === undefined || provider === undefined) continue;
    const models = provider.getModels();
    assert(models.length > 0, `provider exposed no model: ${id}`);
    for (const model of models) {
      assertEquals(
        source.models[model.id]?.tool_call,
        true,
        `${id}/${model.id} must declare tool calling`,
      );
      assert(
        source.models[model.id]?.modalities?.output?.includes("text") !== false,
        `${id}/${model.id} must not be known to lack text output`,
      );
    }
  }
});

test("snapshot hides embeddings, transcription and image models", () => {
  const ids = (providerId: string) =>
    builtinProvider(providerId)!
      .getModels()
      .map((m) => m.id);

  // Non-agent models the pickers used to offer.
  assertEquals(ids("openai").includes("text-embedding-3-small"), false);
  assertEquals(ids("openai").includes("text-embedding-ada-002"), false);
  assertEquals(ids("mistral").includes("mistral-embed"), false);
  assertEquals(ids("groq").includes("whisper-large-v3"), false);

  // The agent models the pickers rely on stay.
  for (const id of ["gpt-5.2", "gpt-5.2-pro", "gpt-5.4"]) {
    assertEquals(ids("openai").includes(id), true, id);
  }
  assertEquals(ids("anthropic").includes("claude-opus-4-8"), true);
});

import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import type { Model, Provider } from "../ai/catalog.ts";
import {
  discoveredModels,
  parseProviderModelList,
  withDiscoveredModels,
} from "./provider-models.ts";

function providerWith(models: Model[]): Provider {
  return {
    id: "modal",
    name: "Modal",
    baseUrl: "https://inference.us-west.modal.direct/v1",
    auth: {},
    getModels: () => models,
    resolveCredential: () => Promise.resolve(undefined),
  };
}

test("parseProviderModelList keeps chat models and reads their metadata", () => {
  const entries = parseProviderModelList({
    object: "list",
    data: [
      { id: "deepseek-ai/DeepSeek-V4.1-Flash-1214-Fast", object: "model" },
      { id: "text-embedding-3-small", object: "model" },
      { id: "gpt-4o-audio-preview", object: "model" },
      { id: "no-tools", supported_parameters: ["temperature"] },
      {
        id: "thinking",
        name: "Thinking Model",
        context_length: 128000,
        max_output_tokens: 8192,
        architecture: {
          input_modalities: ["text", "image"],
          output_modalities: ["text"],
        },
        supported_parameters: ["tools", "reasoning"],
      },
      { id: "mod", type: "embedding" },
      { id: "image-only", architecture: { output_modalities: ["image"] } },
    ],
  });
  assertEquals(
    entries.map((entry) => entry.id),
    ["deepseek-ai/DeepSeek-V4.1-Flash-1214-Fast", "thinking"],
  );
  const thinking = entries[1]!;
  assertEquals(thinking.name, "Thinking Model");
  assertEquals(thinking.contextWindow, 128000);
  assertEquals(thinking.maxTokens, 8192);
  assertEquals(thinking.input, ["text", "image"]);
  assertEquals(thinking.reasoning, true);
  assertEquals(thinking.tools, true);
});

test("parseProviderModelList accepts a models wrapper and strips models/", () => {
  const entries = parseProviderModelList({
    models: [{ name: "models/gemini-test", displayName: "Gemini Test" }],
  });
  assertEquals(entries.length, 1);
  assertEquals(entries[0]!.id, "gemini-test");
  assertEquals(entries[0]!.name, "Gemini Test");
});

test("discoveredModels inherits metadata from the closest prefix model", () => {
  const baseModel: Model = {
    id: "deepseek-ai/DeepSeek-V4.1-Flash",
    name: "DeepSeek V4.1 Flash",
    api: "openai-completions",
    provider: "modal",
    baseUrl: "https://inference.us-west.modal.direct/v1",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    thinkingLevelMap: { off: null, low: "low", high: "high" },
  };
  const provider = providerWith([baseModel]);
  const models = discoveredModels(provider, [
    { id: "deepseek-ai/DeepSeek-V4.1-Flash-1214-Fast" },
    { id: "deepseek-ai/DeepSeek-V4.1-Flash" },
    { id: "brand-new", contextWindow: 64000, reasoning: false },
  ]);
  assertEquals(
    models.map((model) => model.id),
    ["deepseek-ai/DeepSeek-V4.1-Flash-1214-Fast", "brand-new"],
  );
  const fast = models[0]!;
  assertEquals(fast.reasoning, true);
  assertEquals(fast.input, ["text", "image"]);
  assertEquals(fast.contextWindow, 1_000_000);
  assertEquals(fast.maxTokens, 384_000);
  assertEquals(fast.thinkingLevelMap, baseModel.thinkingLevelMap);
  assertEquals(fast.cost, undefined);
  const brandNew = models[1]!;
  assertEquals(brandNew.reasoning, false);
  assertEquals(brandNew.input, ["text"]);
  assertEquals(brandNew.contextWindow, 64000);
  assertEquals(brandNew.baseUrl, provider.baseUrl);
});

test("withDiscoveredModels exposes the old and discovered models", () => {
  const baseModel: Model = {
    id: "base",
    name: "Base",
    api: "openai-completions",
    provider: "modal",
  };
  const extra: Model = { ...baseModel, id: "extra", name: "Extra" };
  const provider = withDiscoveredModels(providerWith([baseModel]), [extra]);
  assert(provider !== undefined);
  assertEquals(
    provider?.getModels().map((model) => model.id),
    ["base", "extra"],
  );
});

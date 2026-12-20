import { test } from "bun:test";
import { forTestingCore } from "@lumisca/core";
import { assertEquals, assertThrows } from "@std/assert";
import { MODEL_OPTIONS_PREFIX } from "./shared/mod.ts";

const NO_ENV = () => ({});

test("setModelOptions stores a provider option per model and exposes it", () => {
  const core = forTestingCore([], NO_ENV);
  try {
    const first = core.services.models.listModelsDetailed("openrouter")[0]!;
    assertEquals(first.modelOptions, undefined);

    assertEquals(
      core.services.models.setModelOptions("openrouter", first.id, {
        sort: "throughput",
      }),
      { sort: "throughput" },
    );
    const after = core.services.models
      .listModelsDetailed("openrouter")
      .find((m) => m.id === first.id)!;
    assertEquals(after.modelOptions, { sort: "throughput" });
    // The resolved model carries the options so the transport reads them.
    assertEquals(
      core.services.models.getModel("openrouter", first.id)?.modelOptions,
      { sort: "throughput" },
    );
    assertEquals(
      core.settings.get(`${MODEL_OPTIONS_PREFIX}openrouter:${first.id}`),
      '{"sort":"throughput"}',
    );

    // The default choice is not stored and removes the item from the model.
    assertEquals(
      core.services.models.setModelOptions("openrouter", first.id, {
        sort: "",
      }),
      {},
    );
    const cleared = core.services.models
      .listModelsDetailed("openrouter")
      .find((m) => m.id === first.id)!;
    assertEquals(cleared.modelOptions, undefined);
    assertEquals(
      core.settings.get(`${MODEL_OPTIONS_PREFIX}openrouter:${first.id}`),
      undefined,
    );
  } finally {
    core.close();
  }
});

test("setModelOptions refuses unknown models, options and choices", () => {
  const core = forTestingCore([], NO_ENV);
  try {
    const first = core.services.models.listModelsDetailed("openrouter")[0]!;
    assertThrows(
      () =>
        core.services.models.setModelOptions("openrouter", "missing", {
          sort: "price",
        }),
      Error,
      "Model not found",
    );
    assertThrows(
      () =>
        core.services.models.setModelOptions("openrouter", first.id, {
          sort: "fastest",
        }),
      Error,
      "Invalid value",
    );
    assertThrows(
      () =>
        core.services.models.setModelOptions("openrouter", first.id, {
          speed: "throughput",
        }),
      Error,
      "Unknown option",
    );
    assertThrows(
      () =>
        core.services.models.setModelOptions("openrouter", first.id, "sort"),
      Error,
      "options must be an object",
    );
    const openai = core.services.models.listModelsDetailed("openai")[0]!;
    assertThrows(
      () =>
        core.services.models.setModelOptions("openai", openai.id, {
          sort: "throughput",
        }),
      Error,
      "Unknown option",
    );
  } finally {
    core.close();
  }
});

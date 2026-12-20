import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { applyModelOptionsToBody, modelOptionsFor } from "./model-options.ts";

test("OpenRouter offers the three provider sorts and the default", () => {
  const specs = modelOptionsFor("openrouter");
  assertEquals(specs.length, 1);
  assertEquals(specs[0]?.key, "sort");
  assertEquals(
    specs[0]?.choices.map((choice) => choice.value),
    ["", "price", "throughput", "latency"],
  );
  assertEquals(modelOptionsFor("openai"), []);
});

test("applyModelOptionsToBody writes the chosen value at the body path", () => {
  const body: Record<string, unknown> = { model: "x" };
  applyModelOptionsToBody("openrouter", { sort: "throughput" }, body);
  assertEquals(body, { model: "x", provider: { sort: "throughput" } });
});

test("applyModelOptionsToBody ignores defaults, unknown choices and other providers", () => {
  const body: Record<string, unknown> = { model: "x" };
  applyModelOptionsToBody("openrouter", { sort: "" }, body);
  applyModelOptionsToBody("openrouter", { sort: "nope" }, body);
  applyModelOptionsToBody("openai", { sort: "throughput" }, body);
  applyModelOptionsToBody("openrouter", undefined, body);
  assertEquals(body, { model: "x" });
});

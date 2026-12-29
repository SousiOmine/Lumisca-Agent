import { test } from "bun:test";
import { forTestingCore } from "@lumisca/core";
import { assert, assertEquals } from "@std/assert";
import { LumiscaCore } from "../mod.ts";
import { inputBudgetTokens } from "../shared/context-usage.ts";
import {
  builtinProvider,
  builtinProviders,
  clinepassProvider,
  commandcodeProvider,
  deepinfraProvider,
  opencodeGoProvider,
} from "./dev-catalog.ts";
import { getSupportedThinkingLevels } from "./thinking.ts";

/** The providers this suite covers: the ids the catalog must register and
 * the endpoints they must be served from. Written out here instead of
 * imported — an expectation that mirrors a production constant cannot
 * catch that constant drifting. */
const DEEPINFRA_PROVIDER_ID = "deepinfra";
const CLINEPASS_PROVIDER_ID = "cline-pass";
const OPENCODE_GO_PROVIDER_ID = "opencode-go";
const COMMANDCODE_PROVIDER_ID = "commandcode";
const CLINEPASS_BASE_URL = "https://api.cline.bot/api/v1";
/** Every CommandCode plan with API access — all but Go — is served from
 * this one base URL. */
const COMMANDCODE_BASE_URL = "https://api.commandcode.ai/provider/v1";
/** The API key CommandCode's CLI and API share. */
const COMMANDCODE_ENV_VAR = "CMD_API_KEY";
/** OrcaRouter's OpenAI-compatible endpoint, and the Gemini-native surface
 * the same gateway exposes beside it. */
const ORCAROUTER_PROVIDER_ID = "orcarouter";
const ORCAROUTER_BASE_URL = "https://api.orcarouter.ai/v1";
const ORCAROUTER_GEMINI_BASE_URL = "https://api.orcarouter.ai/v1beta/models";
/** OpenRouter's OpenAI-compatible endpoint. Its model ids carry the vendor
 * prefix (anthropic/claude-sonnet-4.5); the compatible transport sends the
 * id in the request body. */
const OPENROUTER_PROVIDER_ID = "openrouter";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
/** Fireworks AI's OpenAI-compatible endpoint. Model ids carry the
 * `accounts/fireworks/models/` prefix. */
const FIREWORKS_PROVIDER_ID = "fireworks-ai";
const FIREWORKS_BASE_URL = "https://api.fireworks.ai/inference/v1/";
/** Some Fireworks models are served from the US endpoint (models.dev
 * publishes it per model instead of the shared base). */
const FIREWORKS_US_BASE_URL = "https://us.api.fireworks.ai/inference/v1";
/** OpenCode's gateway publishes one base URL per wire protocol; a model
 * carries the base its transport needs (models.dev's model-level `api`). */
const OPENCODE_GO_BASE_URLS = new Set([
  "https://opencode.ai/inference/go/openai/v1",
  "https://opencode.ai/inference/go/anthropic/v1",
  "https://opencode.ai/inference/go/google/v1beta",
]);

/** The model layer reads its environment through this, so a test never
 * mutates `process.env` — the test runner shares ONE process environment
 * across every test file. */
function envOf(vars: Record<string, string>) {
  return () => vars;
}

/** No ambient keys for the extra providers: nothing may look configured
 * just because the machine running the tests has a key exported. */
const NO_ENV = envOf({});

test("models.dev catalog registers DeepInfra, ClinePass, OpenCode Go and CommandCode", () => {
  const providers = builtinProviders();
  const ids = providers.map((p) => p.id);
  assertEquals(ids.includes(DEEPINFRA_PROVIDER_ID), true);
  assertEquals(ids.includes(CLINEPASS_PROVIDER_ID), true);
  assertEquals(ids.includes(OPENCODE_GO_PROVIDER_ID), true);
  assertEquals(ids.includes(COMMANDCODE_PROVIDER_ID), true);

  const deepinfra = deepinfraProvider();
  assertEquals(deepinfra.id, "deepinfra");
  assertEquals(deepinfra.getModels().length > 0, true);
  assertEquals(deepinfra.auth.apiKey !== undefined, true);

  const clinepass = clinepassProvider();
  assertEquals(clinepass.id, "cline-pass");
  assertEquals(clinepass.getModels().length > 0, true);
  assertEquals(clinepass.baseUrl, CLINEPASS_BASE_URL);
  assertEquals(clinepass.auth.apiKey !== undefined, true);

  const opencodeGo = opencodeGoProvider();
  assertEquals(opencodeGo.id, "opencode-go");
  assertEquals(opencodeGo.getModels().length > 0, true);
  assertEquals(opencodeGo.auth.apiKey !== undefined, true);

  const commandcode = commandcodeProvider();
  assertEquals(commandcode.id, COMMANDCODE_PROVIDER_ID);
  assertEquals(commandcode.getModels().length > 0, true);
  assertEquals(commandcode.baseUrl, COMMANDCODE_BASE_URL);
  assertEquals(commandcode.auth.apiKey !== undefined, true);
});

test("OrcaRouter is registered and its Gemini models use the Gemini surface", () => {
  const provider = builtinProvider(ORCAROUTER_PROVIDER_ID)!;
  assertEquals(provider.id, ORCAROUTER_PROVIDER_ID);
  assertEquals(provider.baseUrl, ORCAROUTER_BASE_URL);
  assertEquals(provider.getModels().length > 0, true);
  assertEquals(provider.auth.apiKey !== undefined, true);

  const gemini = provider
    .getModels()
    .filter((m) => m.id.startsWith("google/gemini-"));
  assert(gemini.length > 0, "expected the gateway's Gemini models");
  for (const model of gemini) {
    if (model.id.startsWith("google/gemini-4-argon")) {
      // Argon has no Gemini surface at OrcaRouter: OpenAI and Anthropic only.
      assertEquals(model.api, "openai-completions", model.id);
      assertEquals(model.baseUrl, ORCAROUTER_BASE_URL, model.id);
      continue;
    }
    assertEquals(model.api, "google-generative-ai", model.id);
    assertEquals(model.baseUrl, ORCAROUTER_GEMINI_BASE_URL, model.id);
  }

  // Everything else stays on the gateway's OpenAI-compatible endpoint.
  const gpt = provider.getModels().find((m) => m.id === "openai/gpt-5.4")!;
  assertEquals(gpt.api, "openai-completions");
  assertEquals(gpt.baseUrl, ORCAROUTER_BASE_URL);
});

test("OpenCode Go routes each model over the transport models.dev declares", () => {
  const go = opencodeGoProvider();
  const byId = new Map(go.getModels().map((m) => [m.id, m]));

  // Responses-only models (docs: /v1/responses, @ai-sdk/openai) — Muse
  // Spark and friends are rejected when asked over /chat/completions.
  for (const id of [
    "muse-spark-1.2-contributor",
    "muse-spark-1.3-contributor",
    "grok-4.7",
    "gpt-5.6-luna",
  ]) {
    assertEquals(
      byId.get(id)?.api,
      "openai-responses",
      `${id} must use the Responses API`,
    );
  }
  // Anthropic-shape models (docs: /v1/messages, @ai-sdk/anthropic).
  for (const id of ["minimax-m3", "qwen3.8-flash"]) {
    assertEquals(byId.get(id)?.api, "anthropic-messages", id);
  }
  // The rest stay on the OpenAI-compatible chat surface
  // (docs: /v1/chat/completions, @ai-sdk/openai-compatible).
  for (const id of ["deepseek-v4.1-flash", "glm-5.3"]) {
    assertEquals(byId.get(id)?.api, "openai-completions", id);
  }
  // The gateway publishes one base URL per wire protocol; each model
  // carries its transport's base and the SDK appends /responses, /messages
  // or /chat/completions to it.
  for (const m of go.getModels()) {
    assertEquals(m.provider, OPENCODE_GO_PROVIDER_ID);
    assertEquals(
      OPENCODE_GO_BASE_URLS.has(m.baseUrl ?? ""),
      true,
      `${m.id} must carry one of the gateway base URLs, got ${m.baseUrl}`,
    );
  }
});

test("the catalog's input caps stay inside the prompt budget", () => {
  let capped = 0;
  for (const provider of builtinProviders()) {
    for (const model of provider.getModels()) {
      if (model.maxInputTokens === undefined) continue;
      capped++;
      const budget = inputBudgetTokens(model);
      // The budget is the smaller of the two numbers. models.dev publishes
      // one entry that breaks the order (hy3-free: an input cap of 192,000
      // against a 190,000 window), which is exactly why the rule lives in
      // one helper instead of at the call sites.
      assert(
        budget !== undefined &&
          model.contextWindow !== undefined &&
          budget <= model.contextWindow,
        `${provider.id}/${model.id}: budget above the window`,
      );
    }
  }
  // models.dev publishes an input cap for a subset of its models; a catalog
  // that stopped carrying them would leave every budget on the window.
  assert(capped > 0, "no catalog model carries an input cap");
});

test("OpenCode Zen routes npm-overridden models over their native transport", () => {
  const zen = builtinProvider("opencode")!;
  const byId = new Map(zen.getModels().map((m) => [m.id, m]));
  assertEquals(byId.get("gpt-5.4")?.api, "openai-responses");
  assertEquals(byId.get("claude-sonnet-4-6")?.api, "anthropic-messages");
  assertEquals(byId.get("gemini-3.5-flash")?.api, "google-generative-ai");
  assertEquals(byId.get("deepseek-v4-flash")?.api, "openai-completions");
  // Each transport talks to its own base URL of the gateway.
  assertEquals(
    byId.get("gpt-5.4")?.baseUrl,
    "https://opencode.ai/inference/openai/v1",
  );
  assertEquals(
    byId.get("claude-sonnet-4-6")?.baseUrl,
    "https://opencode.ai/inference/anthropic/v1",
  );
  assertEquals(
    byId.get("gemini-3.5-flash")?.baseUrl,
    "https://opencode.ai/inference/google/v1beta",
  );
});

test("CommandCode serves Claude over Anthropic messages and the rest over chat", () => {
  const commandcode = commandcodeProvider();
  const byId = new Map(commandcode.getModels().map((m) => [m.id, m]));

  // Claude models answer on /messages only (@ai-sdk/anthropic), with the
  // bare model id; the vendor-prefixed ids (deepseek/…, Qwen/…) stay on
  // the OpenAI-compatible chat surface, which carries them in the body.
  for (const id of ["claude-sonnet-4-6", "claude-opus-4-8"]) {
    assertEquals(byId.get(id)?.api, "anthropic-messages", id);
  }
  for (const id of ["deepseek/deepseek-v4-flash", "Qwen/Qwen3.8-Max"]) {
    assertEquals(byId.get(id)?.api, "openai-completions", id);
  }
  // The gateway rejects a model sent to the other surface (400), so pin the
  // rule for every entry: models.dev encodes it per model as a Claude id on
  // @ai-sdk/anthropic, and everything else on the chat surface. One base URL
  // serves both; the SDK appends /messages or /chat/completions.
  for (const m of commandcode.getModels()) {
    assertEquals(
      m.api,
      m.id.startsWith("claude-") ? "anthropic-messages" : "openai-completions",
      m.id,
    );
    assertEquals(m.provider, COMMANDCODE_PROVIDER_ID);
    assertEquals(m.baseUrl, COMMANDCODE_BASE_URL, m.id);
  }
});

test("OpenRouter is registered as an OpenAI-compatible provider", async () => {
  const provider = builtinProvider(OPENROUTER_PROVIDER_ID)!;
  assertEquals(provider.id, OPENROUTER_PROVIDER_ID);
  assertEquals(provider.name, "OpenRouter");
  assertEquals(provider.baseUrl, OPENROUTER_BASE_URL);
  assert(provider.getModels().length > 0, "expected OpenRouter models");
  assert(provider.auth.apiKey !== undefined, "expected API-key auth");

  const models = provider.getModels();
  assert(
    models.some((m) => m.id.includes("/")),
    "expected vendor-prefixed model ids",
  );
  for (const m of models) {
    assertEquals(m.api, "openai-completions", m.id);
    assertEquals(m.baseUrl, OPENROUTER_BASE_URL, m.id);
  }

  const resolved = await provider.auth.apiKey.resolve({
    env: { OPENROUTER_API_KEY: "sk-or-test" },
  });
  assertEquals(resolved?.auth.apiKey, "sk-or-test");
  assertEquals(resolved?.source, "OPENROUTER_API_KEY");
});

test("Fireworks AI is registered as an OpenAI-compatible provider", async () => {
  const provider = builtinProvider(FIREWORKS_PROVIDER_ID)!;
  assertEquals(provider.id, FIREWORKS_PROVIDER_ID);
  assertEquals(provider.name, "Fireworks AI");
  assertEquals(provider.baseUrl, FIREWORKS_BASE_URL);
  assert(provider.getModels().length > 0, "expected Fireworks AI models");
  assert(provider.auth.apiKey !== undefined, "expected API-key auth");
  for (const m of provider.getModels()) {
    assertEquals(m.api, "openai-completions", m.id);
    assertEquals(
      m.baseUrl === FIREWORKS_BASE_URL || m.baseUrl === FIREWORKS_US_BASE_URL,
      true,
      m.id,
    );
  }
  const resolved = await provider.auth.apiKey.resolve({
    env: { FIREWORKS_API_KEY: "fw-test" },
  });
  assertEquals(resolved?.auth.apiKey, "fw-test");
  assertEquals(resolved?.source, "FIREWORKS_API_KEY");
});

test("DeepInfra models are OpenAI-compatible with documented fields", () => {
  const models = deepinfraProvider().getModels();
  const byId = new Map(models.map((m) => [m.id, m]));
  // A model pulled from the models.dev catalog.
  const m3 = byId.get("MiniMaxAI/MiniMax-M3")!;
  assertEquals(m3.provider, DEEPINFRA_PROVIDER_ID);
  assertEquals(m3.reasoning, true);
  assertEquals(
    (m3.input ?? []).every((i) => i === "text" || i === "image"),
    true,
  );
});

test("ClinePass models use the cline-pass slug", () => {
  const models = clinepassProvider().getModels();
  for (const model of models) {
    assertEquals(model.id.startsWith("cline-pass/"), true);
    assertEquals(model.provider, CLINEPASS_PROVIDER_ID);
    assertEquals(model.baseUrl, CLINEPASS_BASE_URL);
  }
  const ids = models.map((m) => m.id);
  assertEquals(ids.includes("cline-pass/deepseek-v4-flash"), true);
});

test("reasoning models expose the levels models.dev documents", () => {
  const flash = clinepassProvider()
    .getModels()
    .find((m) => m.id === "cline-pass/deepseek-v4-flash")!;
  // models.dev lists its reasoning_options (effort: none/low/high/max),
  // so the model supports exactly those — no minimal/medium/xhigh.
  assertEquals(getSupportedThinkingLevels(flash), [
    "off",
    "low",
    "high",
    "max",
  ]);
});

test("OpenCode Go models expose distinct per-model thinking levels", () => {
  // Every reasoning model used to collapse to the same provider-default set
  // (off/minimal/low/medium/high) because models.dev's per-model
  // reasoning_options were never mapped into a thinkingLevelMap. Now each
  // model's levels come from its own reasoning_options.
  const go = opencodeGoProvider();
  const levels = (id: string) => {
    const m = go.getModels().find((x) => x.id === id)!;
    return getSupportedThinkingLevels(m);
  };

  // Effort: low/high/max (no minimal/medium, off via "none" absent here).
  assertEquals(levels("deepseek-v4.1-flash"), ["low", "high", "max"]);
  // Effort: minimal/low/medium/high/xhigh (max off; thinking cannot be off).
  assertEquals(levels("muse-spark-1.3-contributor"), [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  // Effort: low/medium/high/xhigh only.
  assertEquals(levels("grok-4.7"), ["low", "medium", "high", "xhigh"]);
  // Effort: only max.
  assertEquals(levels("kimi-k3"), ["max"]);
  // Effort: low/high/max.
  assertEquals(levels("glm-5.3"), ["low", "high", "max"]);

  // At least two of these must actually differ (the original bug made them
  // all identical).
  const sets = new Set([
    JSON.stringify(levels("deepseek-v4.1-flash")),
    JSON.stringify(levels("muse-spark-1.3-contributor")),
    JSON.stringify(levels("grok-4.7")),
    JSON.stringify(levels("kimi-k3")),
  ]);
  assert(sets.size >= 3, "opencode-go models must expose distinct levels");
});

test("other providers derive per-model levels from reasoning_options", () => {
  // The same mapping applies to every models.dev provider, not just
  // OpenCode Go — verify a representative spread differs per model.
  const openai = builtinProvider("openai")!;
  const openaiLevels = (id: string) => {
    const m = openai.getModels().find((x) => x.id === id)!;
    return getSupportedThinkingLevels(m);
  };
  // gpt-5.2: none/low/medium/high/xhigh.
  assertEquals(openaiLevels("gpt-5.2"), [
    "off",
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  // gpt-5.2-pro: medium/high/xhigh.
  assertEquals(openaiLevels("gpt-5.2-pro"), ["medium", "high", "xhigh"]);
  // gpt-5.1: none/low/medium/high.
  assertEquals(openaiLevels("gpt-5.1"), ["off", "low", "medium", "high"]);

  // Anthropic: claude-opus-4-8 toggle plus effort low/medium/high/xhigh/max.
  const anthropic = builtinProvider("anthropic")!;
  const opus48 = anthropic.getModels().find((m) => m.id === "claude-opus-4-8")!;
  assertEquals(getSupportedThinkingLevels(opus48), [
    "off",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);

  // CommandCode's gateway publishes its own per-model efforts: Claude keeps
  // the Anthropic ladder, and the DeepSeek route takes a narrower one.
  const commandcode = commandcodeProvider();
  const commandcodeLevels = (id: string) => {
    const m = commandcode.getModels().find((x) => x.id === id)!;
    return getSupportedThinkingLevels(m);
  };
  assertEquals(commandcodeLevels("claude-opus-4-8"), [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assertEquals(commandcodeLevels("deepseek/deepseek-v4-flash"), [
    "off",
    "low",
    "high",
    "max",
  ]);
});

test("extra providers register in LumiscaCore and need a stored key", async () => {
  const core = forTestingCore([], NO_ENV);
  try {
    const deepinfra = core.services.models
      .listProviders()
      .find((p) => p.id === DEEPINFRA_PROVIDER_ID)!;
    const clinepass = core.services.models
      .listProviders()
      .find((p) => p.id === CLINEPASS_PROVIDER_ID)!;
    const commandcode = core.services.models
      .listProviders()
      .find((p) => p.id === COMMANDCODE_PROVIDER_ID)!;
    assertEquals(deepinfra.getModels().length > 0, true);
    assertEquals(clinepass.getModels().length > 0, true);
    assertEquals(commandcode.getModels().length > 0, true);

    // Ambient auth must not make them look configured in Lumisca...
    assertEquals(
      await core.services.models.hasConfiguredAuth(DEEPINFRA_PROVIDER_ID),
      false,
    );
    assertEquals(
      await core.services.models.hasConfiguredAuth(CLINEPASS_PROVIDER_ID),
      false,
    );
    assertEquals(
      await core.services.models.hasConfiguredAuth(COMMANDCODE_PROVIDER_ID),
      false,
    );

    // ...but the settings UI offers API-key entry for all of them.
    assertEquals(
      core.services.models.getProviderAuthType(DEEPINFRA_PROVIDER_ID),
      "api_key",
    );
    assertEquals(
      core.services.models.getProviderAuthType(CLINEPASS_PROVIDER_ID),
      "api_key",
    );
    assertEquals(
      core.services.models.getProviderAuthType(OPENCODE_GO_PROVIDER_ID),
      "api_key",
    );
    assertEquals(
      core.services.models.getProviderAuthType(COMMANDCODE_PROVIDER_ID),
      "api_key",
    );

    // A stored key is the "configured" signal.
    await core.services.models.setProviderApiKey(
      DEEPINFRA_PROVIDER_ID,
      "di-key",
    );
    await core.services.models.setProviderApiKey(
      CLINEPASS_PROVIDER_ID,
      "cp-key",
    );
    await core.services.models.setProviderApiKey(
      COMMANDCODE_PROVIDER_ID,
      "cc-key",
    );
    assertEquals(
      await core.services.models.hasConfiguredAuth(DEEPINFRA_PROVIDER_ID),
      true,
    );
    assertEquals(
      await core.services.models.hasConfiguredAuth(CLINEPASS_PROVIDER_ID),
      true,
    );
    assertEquals(
      await core.services.models.hasConfiguredAuth(COMMANDCODE_PROVIDER_ID),
      true,
    );
    assertEquals(
      await core.services.models.hasProviderAuth(DEEPINFRA_PROVIDER_ID),
      true,
    );
    assertEquals(
      await core.services.models.hasProviderAuth(CLINEPASS_PROVIDER_ID),
      true,
    );
    assertEquals(
      await core.services.models.hasProviderAuth(COMMANDCODE_PROVIDER_ID),
      true,
    );
  } finally {
    core.close();
  }
});

test("extra providers resolve their env API keys", async () => {
  const core = forTestingCore(
    [],
    envOf({
      DEEPINFRA_API_KEY: "di-env-key",
      CLINE_API_KEY: "cp-env-key",
      [COMMANDCODE_ENV_VAR]: "cc-env-key",
    }),
  );
  try {
    assertEquals(
      await core.services.models.hasProviderAuth(DEEPINFRA_PROVIDER_ID),
      true,
    );
    assertEquals(
      await core.services.models.hasProviderAuth(CLINEPASS_PROVIDER_ID),
      true,
    );
    const di = await core.services.models.checkAuth(DEEPINFRA_PROVIDER_ID);
    assertEquals(di?.source, "DEEPINFRA_API_KEY");
    const cp = await core.services.models.checkAuth(CLINEPASS_PROVIDER_ID);
    assertEquals(cp?.source, "CLINE_API_KEY");
    // CommandCode names its key CMD_API_KEY (the CLI and the Provider API
    // share one key, whatever the plan).
    assertEquals(
      await core.services.models.hasProviderAuth(COMMANDCODE_PROVIDER_ID),
      true,
    );
    const cc = await core.services.models.checkAuth(COMMANDCODE_PROVIDER_ID);
    assertEquals(cc?.source, COMMANDCODE_ENV_VAR);
  } finally {
    core.close();
  }
});

const MODAL_PROVIDER_ID = "modal";
const MODAL_BASE_URL = "https://inference.us-west.modal.direct/v1";
const CHEAPER_INFERENCE_PROVIDER_ID = "cheaperinference";
const CHEAPER_INFERENCE_BASE_URL = "https://api.cheaperinference.com/v1";
const OPENGATEWAY_PROVIDER_ID = "opengateway";
const OPENGATEWAY_BASE_URL = "https://apis.opengateway.ai/v1";

test("Modal, Cheaper Inference and OpenGateway are registered", () => {
  const ids = builtinProviders().map((p) => p.id);
  assertEquals(ids.includes(MODAL_PROVIDER_ID), true);
  assertEquals(ids.includes(CHEAPER_INFERENCE_PROVIDER_ID), true);
  assertEquals(ids.includes(OPENGATEWAY_PROVIDER_ID), true);

  const modal = builtinProvider(MODAL_PROVIDER_ID)!;
  assertEquals(modal.baseUrl, MODAL_BASE_URL);
  assert(modal.getModels().length > 0);

  const cheaper = builtinProvider(CHEAPER_INFERENCE_PROVIDER_ID)!;
  assertEquals(cheaper.baseUrl, CHEAPER_INFERENCE_BASE_URL);
  assert(cheaper.getModels().length > 0);
  for (const model of cheaper.getModels()) {
    assertEquals(model.api, "openai-completions");
    assertEquals(model.provider, CHEAPER_INFERENCE_PROVIDER_ID);
  }
  const haiku = cheaper.getModels().find((m) => m.id === "claude-haiku-4.5")!;
  assertEquals(haiku.contextWindow, 200000);
  assertEquals(haiku.maxTokens, 64000);
  assertEquals(haiku.input, ["text", "image"]);
  assertEquals(haiku.reasoning, true);
  assertEquals(haiku.cost?.input, 0.65);
  assertEquals(haiku.cost?.output, 3.25);

  const gateway = builtinProvider(OPENGATEWAY_PROVIDER_ID)!;
  assertEquals(gateway.baseUrl, OPENGATEWAY_BASE_URL);
  assert(gateway.getModels().length > 0);
  const responses = gateway
    .getModels()
    .filter((m) => m.api === "openai-responses");
  assert(responses.length > 0, "expected Responses-only models");
  for (const model of responses) {
    assertEquals(model.compat?.forceReasoning, true, model.id);
  }
  for (const model of gateway
    .getModels()
    .filter((m) => m.api === "openai-completions")) {
    assertEquals(model.compat, undefined, model.id);
  }
});

test("Modal, Cheaper Inference and OpenGateway resolve their env API keys", async () => {
  const core = forTestingCore(
    [],
    envOf({
      MODAL_PROXY_TOKEN: "modal-env-key",
      CHEAPER_INFERENCE_API_KEY: "ci-env-key",
      OPENGATEWAY_API_KEY: "og-env-key",
    }),
  );
  try {
    for (const [id, source] of [
      [MODAL_PROVIDER_ID, "MODAL_PROXY_TOKEN"],
      [CHEAPER_INFERENCE_PROVIDER_ID, "CHEAPER_INFERENCE_API_KEY"],
      [OPENGATEWAY_PROVIDER_ID, "OPENGATEWAY_API_KEY"],
    ] as const) {
      assertEquals(await core.services.models.hasProviderAuth(id), true);
      const check = await core.services.models.checkAuth(id);
      assertEquals(check?.source, source);
    }
  } finally {
    core.close();
  }
});

const OPENKODO_PROVIDER_ID = "openkodo";
const OPENKODO_BASE_URL = "https://api.openkodo.ai/v1";

test("OpenKodo is registered with the transport each model advertises", () => {
  const ids = builtinProviders().map((p) => p.id);
  assertEquals(ids.includes(OPENKODO_PROVIDER_ID), true);

  const provider = builtinProvider(OPENKODO_PROVIDER_ID)!;
  assertEquals(provider.id, OPENKODO_PROVIDER_ID);
  assertEquals(provider.name, "OpenKodo");
  assertEquals(provider.baseUrl, OPENKODO_BASE_URL);
  assertEquals(provider.auth.apiKey !== undefined, true);
  const models = provider.getModels();
  assert(models.length > 0, "expected OpenKodo chat models");

  // GPT models need the Responses API for function calling with reasoning.
  const astra = models.find((m) => m.id === "gpt-6.3-astra")!;
  assertEquals(astra.api, "openai-responses");
  assertEquals(astra.baseUrl, OPENKODO_BASE_URL);
  assertEquals(astra.compat?.forceReasoning, true);
  assertEquals(astra.contextWindow, 1052672);
  assertEquals(astra.maxTokens, 128000);
  assertEquals(astra.input, ["text", "image"]);
  assertEquals(astra.cost?.input, 8);
  assertEquals(astra.cost?.output, 40);
  assertEquals(astra.thinkingLevelMap?.high, "high");
  assertEquals(astra.thinkingLevelMap?.off, null);

  // Models without a Responses surface stay on chat completions.
  for (const id of ["claude-sonnet-5-5", "glm-5.3", "MiniMax-M4"]) {
    const model = models.find((m) => m.id === id)!;
    assertEquals(model.api, "openai-completions", id);
    assertEquals(model.baseUrl, OPENKODO_BASE_URL, id);
    assertEquals(model.compat, undefined, id);
  }

  // DeepSeek accepts "none" as reasoning_effort: choosing off must send it
  // instead of falling back to the provider's default.
  const deepseek = models.find((m) => m.id === "deepseek-v4.1-flash-1017")!;
  assertEquals(deepseek.thinkingLevelMap?.off, "none");
  assertEquals(deepseek.thinkingLevelMap?.low, "low");
  assertEquals(deepseek.thinkingLevelMap?.medium, null);
  assertEquals(deepseek.thinkingLevelMap?.max, "max");
  assertEquals(deepseek.input, ["text", "image"]);
  assertEquals(deepseek.cost?.input, 0.3);
  assertEquals(deepseek.cost?.output, 1.2);

  // Video and image models are not session models.
  assertEquals(
    models.some((m) => m.id.includes("kling") || m.id.includes("viduq")),
    false,
  );
});

test("OpenKodo resolves its env API keys", async () => {
  for (const [source, value] of [
    ["OPENKODO_API_KEY", "ok-env-key"],
    ["OPENKODO_KEY", "ok-short-key"],
  ] as const) {
    const core = forTestingCore([], envOf({ [source]: value }));
    try {
      assertEquals(
        await core.services.models.hasProviderAuth(OPENKODO_PROVIDER_ID),
        true,
      );
      const check = await core.services.models.checkAuth(OPENKODO_PROVIDER_ID);
      assertEquals(check?.source, source);
    } finally {
      core.close();
    }
  }
});

const VERCEL_TOKEN_PASS_PROVIDER_ID = "vercel-token-pass";
const VERCEL_TOKEN_PASS_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const SARASHINA_PROVIDER_ID = "sarashina";
const SARASHINA_BASE_URL = "https://api.sarashina.ai/v1";

test("Vercel Token Pass is registered with only its featured models", () => {
  const ids = builtinProviders().map((p) => p.id);
  assertEquals(ids.includes(VERCEL_TOKEN_PASS_PROVIDER_ID), true);

  const provider = builtinProvider(VERCEL_TOKEN_PASS_PROVIDER_ID)!;
  assertEquals(provider.id, VERCEL_TOKEN_PASS_PROVIDER_ID);
  assertEquals(provider.name, "Vercel Token Pass");
  assertEquals(provider.baseUrl, VERCEL_TOKEN_PASS_BASE_URL);
  assertEquals(provider.auth.apiKey !== undefined, true);
  const models = provider.getModels();
  assertEquals(
    new Set(models.map((m) => m.id)),
    new Set([
      "amazon/ergo-1.0",
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-1017",
      "deepseek/deepseek-v4.1-flash-1214",
      "moonshotai/kimi-k3",
      "moonshotai/kimi-k3.1-pro",
      "zai/glm-5.3",
      "zai/glm-5.3-flash",
    ]),
  );
  for (const model of models) {
    assertEquals(model.provider, VERCEL_TOKEN_PASS_PROVIDER_ID, model.id);
    assertEquals(model.api, "openai-completions", model.id);
    assertEquals(model.baseUrl, VERCEL_TOKEN_PASS_BASE_URL, model.id);
    assertEquals(model.reasoning, true, model.id);
  }
  const glm = models.find((m) => m.id === "zai/glm-5.3")!;
  assertEquals(glm.contextWindow, 1000000);
  assertEquals(glm.cost?.input, 1.4);
  assertEquals(glm.cost?.output, 4.4);
});

test("Sarashina is registered with its chat models and request compat", () => {
  const ids = builtinProviders().map((p) => p.id);
  assertEquals(ids.includes(SARASHINA_PROVIDER_ID), true);

  const provider = builtinProvider(SARASHINA_PROVIDER_ID)!;
  assertEquals(provider.name, "Sarashina");
  assertEquals(provider.baseUrl, SARASHINA_BASE_URL);
  assertEquals(provider.auth.apiKey !== undefined, true);
  const models = provider.getModels();
  assertEquals(models.map((m) => m.id).sort(), [
    "sarashina3-nano",
    "sarashina3.2-mini-thinking",
    "sarashina3.2v-nano-thinking",
  ]);
  // Moderation, embedding, rerank, audio and translation models are not
  // session models.
  for (const id of [
    "sarashina3-guard",
    "sarashina3-embedding",
    "sarashina3-rerank",
    "sarashina3.2-asr",
    "sarashina3.2-tts",
    "sarashina3.2-translate",
  ]) {
    assertEquals(
      models.some((m) => m.id === id),
      false,
      id,
    );
  }

  const mini = models.find((m) => m.id === "sarashina3.2-mini-thinking")!;
  assertEquals(mini.api, "openai-completions");
  assertEquals(mini.baseUrl, SARASHINA_BASE_URL);
  assertEquals(mini.reasoning, true);
  assertEquals(mini.input, ["text"]);
  assertEquals(mini.contextWindow, 128000);
  assertEquals(mini.maxTokens, 32768);
  assertEquals(mini.cost?.input, 0);
  assertEquals(mini.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  });
  assertEquals(mini.compat, {
    maxCompletionTokens: true,
    assistantReasoningField: "reasoning",
  });

  const vision = models.find((m) => m.id === "sarashina3.2v-nano-thinking")!;
  assertEquals(vision.reasoning, true);
  assertEquals(vision.input, ["text", "image"]);
  assertEquals(vision.contextWindow, 32768);
  assertEquals(vision.maxTokens, 32768);
  assertEquals(vision.compat, {
    maxCompletionTokens: true,
    assistantReasoningField: "reasoning",
  });

  const nano = models.find((m) => m.id === "sarashina3-nano")!;
  assertEquals(nano.reasoning, false);
  assertEquals(nano.maxTokens, 8000);
  assertEquals(nano.compat, { maxCompletionTokens: true });
});

test("Vercel Token Pass and Sarashina resolve their env API keys", async () => {
  const core = forTestingCore(
    [],
    envOf({
      AI_GATEWAY_API_KEY: "gateway-key",
      SARASHINA_API_KEY: "sarashina-key",
    }),
  );
  try {
    for (const [id, source] of [
      [VERCEL_TOKEN_PASS_PROVIDER_ID, "AI_GATEWAY_API_KEY"],
      [SARASHINA_PROVIDER_ID, "SARASHINA_API_KEY"],
    ] as const) {
      assertEquals(await core.services.models.hasProviderAuth(id), true, id);
      const check = await core.services.models.checkAuth(id);
      assertEquals(check?.source, source, id);
    }
  } finally {
    core.close();
  }
});

const OPENDESIGN_GO_PROVIDER_ID = "opendesign-go";
const OPENDESIGN_GO_BASE_URL = "https://amr-link.open-design.ai/v1";

test("OpenDesign Go is registered with its chat models", () => {
  const ids = builtinProviders().map((p) => p.id);
  assertEquals(ids.includes(OPENDESIGN_GO_PROVIDER_ID), true);

  const provider = builtinProvider(OPENDESIGN_GO_PROVIDER_ID)!;
  assertEquals(provider.id, OPENDESIGN_GO_PROVIDER_ID);
  assertEquals(provider.name, "OpenDesign Go");
  assertEquals(provider.baseUrl, OPENDESIGN_GO_BASE_URL);
  assertEquals(provider.auth.apiKey !== undefined, true);
  const models = provider.getModels();
  assertEquals(models.length, 68);

  for (const model of models) {
    assertEquals(model.api, "openai-completions", model.id);
    assertEquals(model.baseUrl, OPENDESIGN_GO_BASE_URL, model.id);
    assertEquals(model.provider, OPENDESIGN_GO_PROVIDER_ID, model.id);
  }

  const astra = models.find((m) => m.id === "gpt-6.3-astra")!;
  assertEquals(astra.name, "GPT-6.3 Astra");
  assertEquals(astra.reasoning, true);
  assertEquals(astra.input, ["text", "image"]);
  assertEquals(astra.contextWindow, 1050000);
  assertEquals(astra.maxTokens, 128000);
  assertEquals(astra.cost, {
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
  });
  assertEquals(astra.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  });

  const deepseek = models.find((m) => m.id === "deepseek-v4.1-flash-1214")!;
  assertEquals(deepseek.maxTokens, 393216);
  assertEquals(deepseek.input, ["text", "image"]);
  assertEquals(deepseek.cost, {
    input: 0.06,
    output: 0.24,
    cacheRead: 0.0012,
    cacheWrite: 0,
  });
  assertEquals(deepseek.thinkingLevelMap?.off, null);
  assertEquals(deepseek.thinkingLevelMap?.max, "max");

  const qwen = models.find((m) => m.id === "qwen4-max")!;
  assertEquals(qwen.input, ["text", "image"]);
  assertEquals(qwen.thinkingLevelMap?.off, "none");
  assertEquals(qwen.thinkingLevelMap?.xhigh, null);
  assertEquals(qwen.thinkingLevelMap?.max, null);
  assertEquals(qwen.cost?.input, 1.425);
  assertEquals(qwen.cost?.output, 4.275);
  assertEquals(qwen.cost?.cacheWrite, 1.78125);

  const opus = models.find((m) => m.id === "claude-opus-5.6")!;
  assertEquals(opus.input, ["text", "image"]);
  assertEquals(opus.maxTokens, undefined);
  assertEquals(opus.thinkingLevelMap?.medium, "medium");
  assertEquals(opus.thinkingLevelMap?.high, null);

  const seed = models.find((m) => m.id === "seed-2.2-turbo")!;
  assertEquals(seed.reasoning, false);
  assertEquals(seed.thinkingLevelMap, undefined);
  assertEquals(seed.input, ["text"]);
  assertEquals(seed.maxTokens, undefined);

  const minimax = models.find((m) => m.id === "minimax-m4")!;
  assertEquals(minimax.reasoning, false);
  assertEquals(minimax.maxTokens, 32000);
});

test("OpenDesign Go resolves its env API keys", async () => {
  for (const [source, value] of [
    ["COROUTER_API_KEY", "corouter-env-key"],
    ["OPENDESIGN_API_KEY", "opendesign-env-key"],
  ] as const) {
    const core = forTestingCore([], envOf({ [source]: value }));
    try {
      assertEquals(
        await core.services.models.hasProviderAuth(OPENDESIGN_GO_PROVIDER_ID),
        true,
      );
      const check = await core.services.models.checkAuth(
        OPENDESIGN_GO_PROVIDER_ID,
      );
      assertEquals(check?.source, source);
    } finally {
      core.close();
    }
  }
});

const ROUTERPLUS_DEEPSEEK_PASS_PROVIDER_ID = "routerplus-deepseek-pass";
const ROUTERPLUS_DEEPSEEK_PASS_BASE_URL = "https://api.routerplus.com/v1";

test("RouterPlus DeepSeek Pass is registered with its pass model", () => {
  const ids = builtinProviders().map((p) => p.id);
  assertEquals(ids.includes(ROUTERPLUS_DEEPSEEK_PASS_PROVIDER_ID), true);

  const provider = builtinProvider(ROUTERPLUS_DEEPSEEK_PASS_PROVIDER_ID)!;
  assertEquals(provider.id, ROUTERPLUS_DEEPSEEK_PASS_PROVIDER_ID);
  assertEquals(provider.name, "RouterPlus DeepSeek Pass");
  assertEquals(provider.baseUrl, ROUTERPLUS_DEEPSEEK_PASS_BASE_URL);
  assertEquals(provider.auth.apiKey !== undefined, true);
  const models = provider.getModels();
  assertEquals(models.length, 1);

  const model = models[0]!;
  assertEquals(model.id, "deepseek/deepseek-v4.1-flash-1214");
  assertEquals(model.name, "DeepSeek V4.1 Flash 1214");
  assertEquals(model.api, "openai-completions");
  assertEquals(model.provider, ROUTERPLUS_DEEPSEEK_PASS_PROVIDER_ID);
  assertEquals(model.baseUrl, ROUTERPLUS_DEEPSEEK_PASS_BASE_URL);
  assertEquals(model.reasoning, true);
  assertEquals(model.input, ["text", "image"]);
  assertEquals(model.cost, {
    input: 0.3,
    output: 1.2,
    cacheRead: 0.006,
    cacheWrite: 0,
  });
  assertEquals(model.contextWindow, 1048576);
  assertEquals(model.maxTokens, 393216);
  assertEquals(model.thinkingLevelMap, {
    off: "none",
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  });
});

test("RouterPlus DeepSeek Pass resolves its env API keys", async () => {
  for (const [source, value] of [
    ["ROUTERPLUS_API_KEY", "routerplus-env-key"],
    ["TM_API_KEY", "tm-env-key"],
  ] as const) {
    const core = forTestingCore([], envOf({ [source]: value }));
    try {
      assertEquals(
        await core.services.models.hasProviderAuth(
          ROUTERPLUS_DEEPSEEK_PASS_PROVIDER_ID,
        ),
        true,
      );
      const check = await core.services.models.checkAuth(
        ROUTERPLUS_DEEPSEEK_PASS_PROVIDER_ID,
      );
      assertEquals(check?.source, source);
    } finally {
      core.close();
    }
  }
});

const FIREWORKS_NEXUS_PROVIDER_ID = "fireworks-nexus";
const FIREWORKS_NEXUS_BASE_URL = "https://api.fireworks.ai/inference/v1";

test("Fireworks Nexus is registered with auto and its open models", () => {
  const ids = builtinProviders().map((p) => p.id);
  assertEquals(ids.includes(FIREWORKS_NEXUS_PROVIDER_ID), true);

  const provider = builtinProvider(FIREWORKS_NEXUS_PROVIDER_ID)!;
  assertEquals(provider.id, FIREWORKS_NEXUS_PROVIDER_ID);
  assertEquals(provider.name, "Fireworks Nexus");
  assertEquals(provider.baseUrl, FIREWORKS_NEXUS_BASE_URL);
  assertEquals(provider.auth.apiKey !== undefined, true);

  const models = provider.getModels();
  const byId = new Map(models.map((m) => [m.id, m]));
  for (const model of models) {
    assertEquals(model.api, "openai-completions", model.id);
    assertEquals(model.provider, FIREWORKS_NEXUS_PROVIDER_ID, model.id);
    assertEquals(model.baseUrl, FIREWORKS_NEXUS_BASE_URL, model.id);
    assertEquals(model.reasoning, true, model.id);
    assertEquals(model.id.includes("/"), false, model.id);
  }

  const auto = byId.get("auto")!;
  assertEquals(auto.name, "Nexus Auto");
  assertEquals(auto.input, ["text", "image"]);
  assertEquals(auto.contextWindow, 1048575);
  assertEquals(auto.maxTokens, 131072);
  assertEquals(getSupportedThinkingLevels(auto), [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);

  const deepseek = byId.get("deepseek-v4p1-flash-1214")!;
  assertEquals(deepseek.name, "DeepSeek V4.1 Flash 1214");
  assertEquals(deepseek.input, ["text", "image"]);
  assertEquals(deepseek.cost, {
    input: 0.15,
    output: 0.6,
    cacheRead: 0.003,
    cacheWrite: 0,
  });
  assertEquals(deepseek.contextWindow, 1048576);
  assertEquals(deepseek.maxTokens, 384000);
  assertEquals(getSupportedThinkingLevels(deepseek), [
    "off",
    "low",
    "high",
    "max",
  ]);

  const glm = byId.get("glm-latest")!;
  assertEquals(glm.name, "GLM Latest");
  assertEquals(glm.input, ["text"]);
  assertEquals(getSupportedThinkingLevels(glm), ["low", "high", "max"]);

  const kimi = byId.get("kimi-latest")!;
  assertEquals(kimi.input, ["text", "image"]);
  assertEquals(getSupportedThinkingLevels(kimi), [
    "off",
    "low",
    "medium",
    "high",
    "max",
  ]);

  const minimax = byId.get("minimax-m3")!;
  assertEquals(minimax.input, ["text"]);
  assertEquals(getSupportedThinkingLevels(minimax), ["low", "medium", "high"]);

  // Fireworks' interleaved reasoning shape: earlier assistant turns must
  // carry reasoning_content back on every request of the conversation.
  assertEquals(
    deepseek.compat?.requiresReasoningContentOnAssistantMessages,
    true,
  );
  assertEquals(glm.compat?.requiresReasoningContentOnAssistantMessages, true);
  assertEquals(auto.compat, undefined);
  assertEquals(byId.get("muse-spark-open")!.compat, undefined);
});

test("Fireworks Nexus resolves its env API keys", async () => {
  for (const [source, value] of [
    ["FIREWORKS_NEXUS_API_KEY", "fw-nexus-env-key"],
    ["FIREWORKS_API_KEY", "fw-env-key"],
  ] as const) {
    const core = forTestingCore([], envOf({ [source]: value }));
    try {
      assertEquals(
        await core.services.models.hasProviderAuth(FIREWORKS_NEXUS_PROVIDER_ID),
        true,
      );
      const check = await core.services.models.checkAuth(
        FIREWORKS_NEXUS_PROVIDER_ID,
      );
      assertEquals(check?.source, source);
    } finally {
      core.close();
    }
  }
});

const BASETEN_PROVIDER_ID = "baseten";
const BASETEN_BASE_URL = "https://inference.baseten.co/v1";
const CRUSOE_PROVIDER_ID = "crusoe";
const CRUSOE_BASE_URL = "https://api.inference.crusoecloud.com/v1";
const PRIME_PROVIDER_ID = "prime";
const PRIME_BASE_URL = "https://api.pinference.ai/api/v1";
const MORPH_PROVIDER_ID = "morph";
const MORPH_BASE_URL = "https://api.morphllm.com/v1";
const VERCEL_PROVIDER_ID = "vercel";
const VERCEL_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const CLOUDFLARE_WORKERS_AI_PROVIDER_ID = "cloudflare-workers-ai";
const CLOUDFLARE_WORKERS_AI_BASE_URL =
  "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1";
const CLOUDFLARE_AI_GATEWAY_PROVIDER_ID = "cloudflare-ai-gateway";
const CLOUDFLARE_AI_GATEWAY_BASE_URL =
  "https://gateway.ai.cloudflare.com/v1/${CLOUDFLARE_ACCOUNT_ID}/${CLOUDFLARE_GATEWAY_ID:-default}/compat";

test("Baseten, Crusoe, Prime Inference, Morph, Vercel and Cloudflare are registered", () => {
  const providers = builtinProviders();
  const ids = new Set(providers.map((p) => p.id));
  for (const id of [
    BASETEN_PROVIDER_ID,
    CRUSOE_PROVIDER_ID,
    PRIME_PROVIDER_ID,
    MORPH_PROVIDER_ID,
    VERCEL_PROVIDER_ID,
    CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
    CLOUDFLARE_AI_GATEWAY_PROVIDER_ID,
  ]) {
    assertEquals(ids.has(id), true, id);
  }

  for (const [id, baseUrl] of [
    [BASETEN_PROVIDER_ID, BASETEN_BASE_URL],
    [CRUSOE_PROVIDER_ID, CRUSOE_BASE_URL],
    [PRIME_PROVIDER_ID, PRIME_BASE_URL],
    [MORPH_PROVIDER_ID, MORPH_BASE_URL],
    [VERCEL_PROVIDER_ID, VERCEL_BASE_URL],
    [CLOUDFLARE_WORKERS_AI_PROVIDER_ID, CLOUDFLARE_WORKERS_AI_BASE_URL],
    [CLOUDFLARE_AI_GATEWAY_PROVIDER_ID, CLOUDFLARE_AI_GATEWAY_BASE_URL],
  ] as const) {
    const provider = builtinProvider(id)!;
    assertEquals(provider.baseUrl, baseUrl, id);
    assert(provider.getModels().length > 0, id);
    assertEquals(provider.auth.apiKey !== undefined, true, id);
  }

  // Vercel's live/realtime models need the Realtime API, not chat
  // completions, so the agent catalog leaves them out.
  const vercel = builtinProvider(VERCEL_PROVIDER_ID)!;
  for (const model of vercel.getModels()) {
    assertEquals(model.api, "openai-completions", model.id);
    assertEquals(model.baseUrl, VERCEL_BASE_URL, model.id);
  }
  assertEquals(
    vercel.getModels().some((m) => m.id.includes("realtime")),
    false,
  );

  // Cloudflare AI Gateway's unified endpoint takes provider/model ids on
  // the OpenAI-compatible surface for every model.
  const gateway = builtinProvider(CLOUDFLARE_AI_GATEWAY_PROVIDER_ID)!;
  for (const model of gateway.getModels()) {
    assertEquals(model.api, "openai-completions", model.id);
    assertEquals(model.baseUrl, CLOUDFLARE_AI_GATEWAY_BASE_URL, model.id);
  }
  const workers = builtinProvider(CLOUDFLARE_WORKERS_AI_PROVIDER_ID)!;
  for (const model of workers.getModels()) {
    assertEquals(model.api, "openai-completions", model.id);
    assertEquals(model.baseUrl, CLOUDFLARE_WORKERS_AI_BASE_URL, model.id);
  }
});

test("Baseten, Crusoe, Prime Inference, Morph, Vercel and Cloudflare resolve their env API keys", async () => {
  const core = forTestingCore(
    [],
    envOf({
      BASETEN_API_KEY: "baseten-key",
      CRUSOE_API_KEY: "crusoe-key",
      PRIME_API_KEY: "prime-key",
      MORPH_API_KEY: "morph-key",
      AI_GATEWAY_API_KEY: "vercel-key",
      CLOUDFLARE_API_KEY: "cf-workers-key",
      CLOUDFLARE_API_TOKEN: "cf-gateway-key",
    }),
  );
  try {
    for (const [id, source] of [
      [BASETEN_PROVIDER_ID, "BASETEN_API_KEY"],
      [CRUSOE_PROVIDER_ID, "CRUSOE_API_KEY"],
      [PRIME_PROVIDER_ID, "PRIME_API_KEY"],
      [MORPH_PROVIDER_ID, "MORPH_API_KEY"],
      [VERCEL_PROVIDER_ID, "AI_GATEWAY_API_KEY"],
      [CLOUDFLARE_WORKERS_AI_PROVIDER_ID, "CLOUDFLARE_API_KEY"],
      [CLOUDFLARE_AI_GATEWAY_PROVIDER_ID, "CLOUDFLARE_API_TOKEN"],
    ] as const) {
      assertEquals(await core.services.models.hasProviderAuth(id), true, id);
      const check = await core.services.models.checkAuth(id);
      assertEquals(check?.source, source, id);
    }
  } finally {
    core.close();
  }
});

// (completions compat narrowing is exercised in the DeepInfra/ClinePass
// shape tests above; models.dev models do not carry a compat map.)

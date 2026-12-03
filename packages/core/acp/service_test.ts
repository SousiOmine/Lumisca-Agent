import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import type { CredentialStore } from "../ai/catalog.ts";
import type { StreamEvent } from "../ai/transport.ts";
import { ModelManager } from "../models/mod.ts";
import { createInMemorySettingsRepo } from "../settings/repo.ts";
import type { AcpAuthCheck } from "../shared/acp.ts";
import { AcpService } from "./service.ts";
import type { AcpCatalogRecord } from "./store.ts";

/** A credential store that never holds anything — a harness has no API
 * key to store. */
const emptyCredentials: CredentialStore = {
  read: () => Promise.resolve(undefined),
  list: () => Promise.resolve([]),
  modify: (_providerId, modify) => modify(undefined),
  delete: () => Promise.resolve(),
};

const CATALOG: AcpCatalogRecord = {
  models: [
    { id: "auto", name: "Auto" },
    { id: "speed", name: "Speed", image: true },
  ],
  configOptions: [
    {
      id: "thought",
      name: "Thinking",
      category: "thought_level",
      values: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ],
  authMethods: [{ id: "devin-browser", name: "Browser" }],
  modes: {
    currentModeId: "normal",
    availableModes: [{ value: "normal", name: "Normal" }],
  },
};

function setup(
  catalog: AcpCatalogRecord | null = CATALOG,
  authCheck: () => Promise<AcpAuthCheck> = () =>
    Promise.resolve({ state: "unknown", detail: "", checkedAt: 1 }),
) {
  const settings = createInMemorySettingsRepo();
  const models = new ModelManager(emptyCredentials, settings, () => ({}));
  const acp = new AcpService({
    settings,
    models,
    runError: () => "cannot run yet",
    probe: () =>
      Promise.resolve(
        catalog === null
          ? { ok: false as const, error: "probe failed" }
          : { ok: true as const, catalog },
      ),
    authCheck,
  });
  return { settings, models, acp };
}

test("create registers the acp: provider and probe fills its models", async () => {
  const { models, acp } = setup();
  const view = acp.create({
    name: "Devin",
    command: "devin",
    args: ["acp"],
    env: { TOKEN: "secret" },
  });
  assertEquals(view.id, "devin");
  assertEquals(view.status, "unprobed");
  assertEquals(view.envKeys, ["TOKEN"]);
  // The provider exists (configured, auth resolves) before the catalog does.
  const provider = models.getProvider("acp:devin");
  assert(provider !== undefined);
  assert(await models.hasConfiguredAuth("acp:devin"));

  const probed = await acp.probe("devin");
  assertEquals(probed.status, "connected");
  assertEquals(probed.models.length, 2);
  const model = models.getModel("acp:devin", "auto");
  assert(model !== undefined);
  assertEquals(model.provider, "acp:devin");
  // The thought_level option becomes a thinking map the UI can offer.
  assertEquals(model.reasoning, true);
  assertEquals(model.thinkingLevelMap, { low: "low", high: "high" });
  const imaged = models.getModel("acp:devin", "speed");
  assertEquals(imaged?.input, ["text", "image"]);
});

test("a failed probe stores the error on the harness view", async () => {
  const { acp } = setup(null);
  acp.create({ name: "x", command: "x", args: [] });
  const view = await acp.probe("x");
  assertEquals(view.status, "error");
  assertEquals(view.error, "probe failed");
});

test("a run against an acp model fails with the localized guard text", async () => {
  const { models, acp } = setup();
  acp.create({ name: "Devin", command: "devin", args: [] });
  await acp.probe("devin");
  const model = models.getModel("acp:devin", "auto");
  assert(model !== undefined);
  const stream = models.models.streamFn()(model, { messages: [] });
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  assertEquals(events.length, 1);
  assertEquals(events[0], { type: "error", errorMessage: "cannot run yet" });
});

test("remove unregisters the provider but keeps it retired", async () => {
  const { models, acp } = setup();
  acp.create({ name: "Devin", command: "devin", args: [] });
  await acp.probe("devin");
  acp.remove("devin");
  assertEquals(models.getProvider("acp:devin"), undefined);
  assert(models.getProviderWithRetired("acp:devin") !== undefined);
  assert(models.getModelWithRetired("acp:devin", "auto") !== undefined);
});

test("update of the spawn spec drops the catalog and re-probes later", async () => {
  const { models, acp } = setup();
  acp.create({ name: "Devin", command: "devin", args: [] });
  await acp.probe("devin");
  const updated = acp.update("devin", { command: "other" });
  assertEquals(updated.status, "unprobed");
  assertEquals(models.getModels("acp:devin").length, 0);
});

test("update and remove of a missing harness are not_found", () => {
  const { acp } = setup();
  for (const call of [
    () => acp.update("nope", { name: "x" }),
    () => acp.remove("nope"),
  ]) {
    let kind = "";
    try {
      call();
    } catch (error) {
      kind = (error as { kind?: string }).kind ?? "";
    }
    assertEquals(kind, "not_found");
  }
});

test("probe also runs the sign-in check and stores its outcome", async () => {
  const checked = {
    state: "signed-out",
    detail: "Not logged in.",
    checkedAt: 7,
  };
  const { acp } = setup(CATALOG, () =>
    Promise.resolve(checked as AcpAuthCheck),
  );
  acp.create({ name: "Devin", command: "devin", args: ["acp"] });
  const view = await acp.probe("devin");
  assertEquals(view.auth, checked);
});

test("configDefaults persist through the service", async () => {
  const { acp } = setup();
  acp.create({ name: "Devin", command: "devin", args: [] });
  const view = acp.update("devin", { configDefaults: { mode: "auto" } });
  assertEquals(view.configDefaults, { mode: "auto" });
  assertEquals(acp.get("devin")?.configDefaults, { mode: "auto" });
});

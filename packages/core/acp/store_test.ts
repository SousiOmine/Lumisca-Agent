import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import { createInMemorySettingsRepo } from "../settings/repo.ts";
import { ACP_HARNESSES_KEY } from "../shared/settings-keys.ts";
import { AcpHarnessStore, acpSlugOf, harnessViewOf } from "./store.ts";

function setup() {
  const settings = createInMemorySettingsRepo();
  return { settings, store: new AcpHarnessStore(settings) };
}

test("create derives a slug id from the name and dedupes it", () => {
  const { store } = setup();
  const first = store.create({
    name: "Devin",
    command: "devin",
    args: ["acp"],
  });
  assertEquals(first.id, "devin");
  const second = store.create({
    name: "Devin 2",
    command: "devin",
    args: [],
  });
  // "Devin 2" slugs to devin-2 naturally; a repeat of the first name must
  // not collide either.
  const third = store.create({ name: "Devin", command: "devin", args: [] });
  assert(third.id !== first.id && third.id !== second.id);
});

test("acpSlugOf strips unusable characters", () => {
  assertEquals(acpSlugOf("Gemini CLI"), "gemini-cli");
  assertEquals(acpSlugOf("---"), "");
});

test("a created harness persists under acp_harnesses and round-trips", () => {
  const { settings, store } = setup();
  store.create({
    name: "Devin",
    command: "devin",
    args: ["acp"],
    env: { TOKEN: "secret-value" },
    placement: "server",
  });
  const reread = new AcpHarnessStore(settings);
  const record = reread.get("devin");
  assert(record !== undefined);
  assertEquals(record.env, { TOKEN: "secret-value" });
  assertEquals(record.placement, "server");
  const raw = settings.get(ACP_HARNESSES_KEY);
  assert(raw !== undefined && raw.includes("devin"));
});

test("the view carries env key names only, never values", () => {
  const { store } = setup();
  const record = store.create({
    name: "Devin",
    command: "devin",
    args: [],
    env: { API_KEY: "shh", OTHER: "x" },
  });
  const view = harnessViewOf(record);
  assertEquals(view.envKeys, ["API_KEY", "OTHER"]);
  assert(!JSON.stringify(view).includes("shh"));
});

test("status reflects the probe state", () => {
  const { store } = setup();
  const record = store.create({ name: "a", command: "x", args: [] });
  assertEquals(harnessViewOf(record).status, "unprobed");
  store.saveProbeError("a", "spawn failed");
  assertEquals(harnessViewOf(store.get("a")!).status, "error");
  store.saveCatalog("a", {
    models: [{ id: "m", name: "M" }],
    configOptions: [],
    authMethods: [],
  });
  const view = harnessViewOf(store.get("a")!);
  assertEquals(view.status, "connected");
  assertEquals(view.models.length, 1);
});

test("updating the spawn spec clears the cached catalog back to unprobed", () => {
  const { store } = setup();
  store.create({ name: "a", command: "x", args: [] });
  store.saveCatalog("a", {
    models: [{ id: "m", name: "M" }],
    configOptions: [],
    authMethods: [],
  });
  const updated = store.update("a", { command: "y" })!;
  assertEquals(updated.catalog, undefined);
  assertEquals(harnessViewOf(updated).status, "unprobed");
  // A patch that leaves the spec alone keeps the catalog.
  const renamed = store.update("a", { name: "A 2" })!;
  store.saveCatalog("a", {
    models: [{ id: "m", name: "M" }],
    configOptions: [],
    authMethods: [],
  });
  store.update("a", { configDefaults: { mode: "auto" } });
  assert(store.get("a")!.catalog !== undefined);
  assertEquals(renamed.name, "A 2");
});

test("remove drops the record; unknown ids miss cleanly", () => {
  const { store } = setup();
  store.create({ name: "a", command: "x", args: [] });
  assertEquals(store.remove("a"), true);
  assertEquals(store.remove("a"), false);
  assertEquals(store.get("a"), undefined);
  assertEquals(store.update("a", { name: "b" }), undefined);
});

test("malformed stored entries are skipped, valid ones survive", () => {
  const { settings, store } = setup();
  settings.setJson(ACP_HARNESSES_KEY, {
    harnesses: [
      {
        id: "ok",
        name: "Ok",
        command: "x",
        args: [],
        env: {},
        placement: "agent",
        configDefaults: {},
      },
      { id: "BAD ID", name: "bad", command: "x" },
      "garbage",
      { name: "no id" },
    ],
  });
  const list = store.list();
  assertEquals(list.length, 1);
  assertEquals(list[0]!.id, "ok");
});
test("authStatus and auth round-trip through persistence and the view", () => {
  const { settings, store } = setup();
  store.create({
    name: "Devin",
    command: "devin",
    args: ["acp"],
    authStatus: ["devin", "auth", "status", "--json"],
  });
  store.saveAuth("devin", {
    state: "signed-out",
    detail: "Not logged in.",
    checkedAt: 42,
  });
  const reread = new AcpHarnessStore(settings);
  const record = reread.get("devin");
  assert(record !== undefined);
  assertEquals(record.authStatus, ["devin", "auth", "status", "--json"]);
  assertEquals(record.auth, {
    state: "signed-out",
    detail: "Not logged in.",
    checkedAt: 42,
  });
  const view = harnessViewOf(record);
  assertEquals(view.authStatus, ["devin", "auth", "status", "--json"]);
  assertEquals(view.auth?.state, "signed-out");
});

test("a spawn-spec change drops the stored sign-in check too", () => {
  const { store } = setup();
  store.create({ name: "a", command: "x", args: [] });
  store.saveAuth("a", { state: "signed-in", detail: "user@x", checkedAt: 1 });
  const updated = store.update("a", { args: ["acp"] });
  assertEquals(updated?.auth, undefined);
  // A patch that leaves the spec alone keeps it.
  store.saveAuth("a", { state: "signed-in", detail: "user@x", checkedAt: 1 });
  store.update("a", { name: "b" });
  assert(store.get("a")!.auth !== undefined);
});

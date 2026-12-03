import { test } from "bun:test";
import type {
  AcpHarnessInput,
  AcpHarnessPatch,
  AcpHarnessView,
} from "@lumisca/core/shared";
import { apiPath, paths } from "@lumisca/core/shared";
import { assert, assertEquals } from "@std/assert";
import { type AcpApi, acpRoutes } from "./acp.ts";
import { jsonError } from "./util.ts";

const BASE: AcpHarnessView = {
  id: "devin",
  name: "Devin",
  command: "devin",
  args: ["acp"],
  envKeys: ["TOKEN"],
  placement: "agent",
  status: "connected",
  probedAt: 1,
  models: [{ id: "auto", name: "Auto" }],
  configOptions: [],
  configDefaults: {},
  authMethods: [],
};

/** In-memory AcpApi: records calls, probes flip status like the real one. */
class FakeAcpApi implements AcpApi {
  harnesses: AcpHarnessView[] = [BASE];
  probeCalls: string[] = [];

  list(): AcpHarnessView[] {
    return this.harnesses;
  }
  create(input: AcpHarnessInput): AcpHarnessView {
    const harness: AcpHarnessView = {
      id: input.name.toLowerCase(),
      name: input.name,
      command: input.command,
      args: input.args ?? [],
      envKeys: Object.keys(input.env ?? {}).sort(),
      placement: input.placement ?? "agent",
      status: "unprobed",
      models: [],
      configOptions: [],
      configDefaults: {},
      authMethods: [],
    };
    this.harnesses.push(harness);
    return harness;
  }
  update(id: string, patch: AcpHarnessPatch): AcpHarnessView {
    const index = this.harnesses.findIndex((h) => h.id === id);
    if (index < 0) {
      throw new Error(`not found: ${id}`);
    }
    const current = this.harnesses[index]!;
    const next = { ...current, ...patch } as AcpHarnessView;
    this.harnesses[index] = next;
    return next;
  }
  remove(id: string): void {
    const before = this.harnesses.length;
    this.harnesses = this.harnesses.filter((h) => h.id !== id);
    if (this.harnesses.length === before) {
      throw new Error(`not found: ${id}`);
    }
  }
  probe(id: string): Promise<AcpHarnessView> {
    this.probeCalls.push(id);
    const harness = this.harnesses.find((h) => h.id === id);
    if (harness === undefined) return Promise.reject(new Error("not found"));
    return Promise.resolve({ ...harness, status: "connected" });
  }
}

function app(api: AcpApi) {
  const routes = acpRoutes(api);
  routes.onError((error, c) => jsonError(c, error));
  return routes;
}

test("GET lists the harnesses", async () => {
  const res = await app(new FakeAcpApi()).request("/acp/harnesses");
  assertEquals(res.status, 200);
  const body = (await res.json()) as { harnesses: AcpHarnessView[] };
  assertEquals(body.harnesses.length, 1);
  assertEquals(body.harnesses[0]!.id, "devin");
  // The stored env VALUES never leave the server: only their names do.
  assertEquals(body.harnesses[0]!.envKeys, ["TOKEN"]);
  assert(!JSON.stringify(body).includes("secret"));
});

test("POST creates, then probes, and returns the probed view", async () => {
  const api = new FakeAcpApi();
  const res = await app(api).request("/acp/harnesses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Gemini",
      command: "gemini",
      args: ["--acp"],
      env: { KEY: "v" },
      placement: "server",
    }),
  });
  assertEquals(res.status, 200);
  const body = (await res.json()) as { harness: AcpHarnessView };
  assertEquals(body.harness.id, "gemini");
  assertEquals(body.harness.placement, "server");
  assertEquals(body.harness.status, "connected");
  assertEquals(api.probeCalls, ["gemini"]);
});

test("POST without a command is a 400", async () => {
  const res = await app(new FakeAcpApi()).request("/acp/harnesses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "x" }),
  });
  assertEquals(res.status, 400);
});

test("POST with a non-object env is a 400", async () => {
  const res = await app(new FakeAcpApi()).request("/acp/harnesses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "x", command: "c", env: ["a"] }),
  });
  assertEquals(res.status, 400);
});

test("PUT applies a patch to the named harness", async () => {
  const res = await app(new FakeAcpApi()).request(
    apiPath(paths.acpHarness, { id: "devin" }),
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Devin Two",
        configDefaults: { mode: "auto" },
      }),
    },
  );
  assertEquals(res.status, 200);
  const body = (await res.json()) as { harness: AcpHarnessView };
  assertEquals(body.harness.name, "Devin Two");
  assertEquals(body.harness.configDefaults, { mode: "auto" });
});

test("DELETE removes the named harness", async () => {
  const api = new FakeAcpApi();
  const res = await app(api).request(
    apiPath(paths.acpHarness, { id: "devin" }),
    { method: "DELETE" },
  );
  assertEquals(res.status, 200);
  assertEquals(api.list().length, 0);
});

test("POST probe re-runs the handshake and returns the view", async () => {
  const api = new FakeAcpApi();
  const res = await app(api).request(
    apiPath(paths.acpHarnessProbe, { id: "devin" }),
    { method: "POST" },
  );
  assertEquals(res.status, 200);
  assertEquals(api.probeCalls, ["devin"]);
  const body = (await res.json()) as { harness: AcpHarnessView };
  assertEquals(body.harness.status, "connected");
});

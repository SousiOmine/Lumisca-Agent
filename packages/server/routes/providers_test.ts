import { test } from "bun:test";
import type {
  AuthCheck,
  AuthInteraction,
  AuthType,
  CatalogStatus,
  ModelInfo,
  Provider,
  ProviderAuthType,
  ProviderLoginSnapshot,
} from "@lumisca/core";
import { assert, assertEquals } from "@std/assert";
import { type ProviderApi, providerRoutes } from "./providers.ts";
import { jsonError } from "./util.ts";

/** Deterministic stand-in for the core: the login script drives the
 * interaction and "persists" a credential on success, mirroring what the
 * real core does after `models.login`. */
class FakeProviderApi implements ProviderApi {
  oauthProviders = new Set(["openai-codex"]);
  oauthTransfer = true;
  exportedCredential: unknown = {
    version: 1,
    provider: "openai-codex",
    clientId: "oaiapp_test",
  };
  imported: unknown[] = [];
  loggedIn = new Set<string>();
  /** Providers whose auth resolves through an ambient env var (the SDK
   * resolves them, but they are not stored in Lumisca). */
  envAuth = new Set<string>();
  logoutCalls: string[] = [];
  loginScript:
    | ((interaction: AuthInteraction) => Promise<void> | void)
    | undefined;

  listProviders(): readonly Provider[] {
    return [...this.oauthProviders, "anthropic"].map(
      (id) =>
        ({
          id,
          name: id,
          getModels: () => [],
          resolveCredential: () => Promise.resolve(undefined),
          auth: this.oauthProviders.has(id)
            ? {
                oauth: {
                  name: id,
                  methods: ["browser", "device_code"] as const,
                  transfer: this.oauthTransfer,
                  login: () => Promise.reject(new Error("unused")),
                },
              }
            : {
                apiKey: {
                  name: id,
                  resolve: () => Promise.resolve(undefined),
                },
              },
        }) as Provider,
    );
  }
  listModelsDetailed(): ModelInfo[] {
    return [];
  }
  setModelEnabled(): void {}
  modelsEnabledCalls: Array<{ providerId: string; models: string[] }> = [];
  setModelsEnabled(providerId: string, models: string[]): void {
    this.modelsEnabledCalls.push({ providerId, models });
  }
  setModelThinkingLevel(): string {
    return "off";
  }
  modelOptionsCalls: Array<{
    providerId: string;
    modelId: string;
    options: unknown;
  }> = [];
  setModelOptions(
    providerId: string,
    modelId: string,
    options: unknown,
  ): Record<string, string> {
    this.modelOptionsCalls.push({ providerId, modelId, options });
    return options as Record<string, string>;
  }
  checkAuth(providerId: string): Promise<AuthCheck | undefined> {
    if (this.loggedIn.has(providerId)) {
      return Promise.resolve({ type: "oauth" as const, source: "OAuth" });
    }
    if (this.envAuth.has(providerId)) {
      return Promise.resolve({
        type: "api_key" as const,
        source: "ANTHROPIC_API_KEY",
      });
    }
    return Promise.resolve(undefined);
  }
  hasConfiguredAuth(providerId: string): Promise<boolean> {
    return Promise.resolve(this.loggedIn.has(providerId));
  }
  setProviderApiKey(): Promise<void> {
    return Promise.resolve();
  }
  getProviderAuthType(providerId: string): ProviderAuthType | undefined {
    return this.oauthProviders.has(providerId) ? "oauth" : "api_key";
  }
  async loginProvider(
    providerId: string,
    _type: AuthType,
    interaction: AuthInteraction,
  ): Promise<void> {
    if (!this.loginScript) throw new Error("no login script set");
    await this.loginScript(interaction);
    this.loggedIn.add(providerId);
  }
  exportProviderCredential(): Promise<unknown> {
    return Promise.resolve(this.exportedCredential);
  }
  async importProviderCredential(
    providerId: string,
    file: unknown,
  ): Promise<void> {
    this.imported.push(file);
    this.loggedIn.add(providerId);
  }
  logoutProvider(providerId: string): Promise<string | undefined> {
    this.logoutCalls.push(providerId);
    this.loggedIn.delete(providerId);
    return Promise.resolve(undefined);
  }
  isUserProvider(): boolean {
    return false;
  }
  catalogStatus: CatalogStatus = {
    source: "snapshot",
    generatedAt: "2026-09-07T05:30:24.982Z",
    lastCheckAt: 0,
  };
  refreshCalls = 0;
  getModelCatalogStatus(): CatalogStatus {
    return { ...this.catalogStatus };
  }
  refreshModelCatalog(): Promise<CatalogStatus> {
    this.refreshCalls += 1;
    this.catalogStatus = {
      source: "live",
      lastCheckAt: Date.now(),
    };
    return Promise.resolve(this.getModelCatalogStatus());
  }
  listUserProviders(): Promise<never[]> {
    return Promise.resolve([]);
  }
  addUserProvider(): Promise<never> {
    return Promise.reject(new Error("not implemented"));
  }
  updateUserProvider(): Promise<never> {
    return Promise.reject(new Error("not implemented"));
  }
  removeUserProvider(): Promise<void> {
    return Promise.resolve();
  }
}

function makeApp(fake: FakeProviderApi) {
  const { app } = providerRoutes(fake);
  app.onError((error, c) => jsonError(c, error));
  return app;
}

/** Start a ChatGPT login with an explicit method (the route refuses to pick
 * one). Extra headers let a test describe where the page is opened. */
function startLogin(
  app: ReturnType<typeof makeApp>,
  method: "browser" | "device_code" = "device_code",
  headers: Record<string, string> = {},
) {
  return app.request("/providers/openai-codex/login", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ method }),
  });
}

async function snapshot(
  app: ReturnType<typeof makeApp>,
  sessionId: string,
): Promise<ProviderLoginSnapshot> {
  const res = await app.request(`/providers/openai-codex/login/${sessionId}`);
  assertEquals(res.status, 200);
  return await res.json();
}

async function pollUntil(
  app: ReturnType<typeof makeApp>,
  sessionId: string,
  status: string,
  timeoutMs = 2000,
): Promise<ProviderLoginSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let snap: ProviderLoginSnapshot;
  do {
    snap = await snapshot(app, sessionId);
    if (snap.status === status) return snap;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  throw new Error(`timed out waiting for login ${status}, got ${snap.status}`);
}

test("/providers exposes authType per provider", async () => {
  const app = makeApp(new FakeProviderApi());
  const res = await app.request("/providers");
  assertEquals(res.status, 200);
  const list = await res.json();
  assertEquals(list, [
    {
      id: "openai-codex",
      name: "openai-codex",
      configured: false,
      authType: "oauth",
      loginMethods: ["browser", "device_code"],
      credentialTransfer: true,
      userDefined: false,
    },
    {
      id: "anthropic",
      name: "anthropic",
      configured: false,
      authType: "api_key",
      userDefined: false,
    },
  ]);
});

test("ambient env auth does not mark a provider as configured", async () => {
  const fake = new FakeProviderApi();
  // ANTHROPIC_API_KEY is set in the environment: the SDK resolves auth,
  // but the user never stored anything in Lumisca.
  fake.envAuth.add("anthropic");
  const app = makeApp(fake);

  const res = await app.request("/providers");
  assertEquals(res.status, 200);
  const list = await res.json();
  assertEquals(
    list.find((p: { id: string }) => p.id === "anthropic"),
    {
      id: "anthropic",
      name: "anthropic",
      configured: false,
      source: "ANTHROPIC_API_KEY",
      authType: "api_key",
      userDefined: false,
    },
  );
  // The per-provider auth endpoint agrees.
  const auth = await (await app.request("/providers/anthropic/auth")).json();
  assertEquals(auth.configured, false);
  assertEquals(auth.source, "ANTHROPIC_API_KEY");
});

test("OAuth login runs a device-code flow and marks the provider configured", async () => {
  const fake = new FakeProviderApi();
  fake.loginScript = (interaction) => {
    assertEquals(interaction.method, "device_code");
    interaction.notify({
      type: "device_code",
      userCode: "ABCD-EFGH",
      verificationUri: "https://auth.openai.com/codex/device",
    });
  };
  const app = makeApp(fake);
  // Prime the auth cache (unconfigured).
  await app.request("/providers");

  const start = await startLogin(app);
  assertEquals(start.status, 200);
  const { sessionId } = await start.json();

  const snap = await pollUntil(app, sessionId, "done");
  assertEquals(snap.events, [
    {
      type: "device_code",
      userCode: "ABCD-EFGH",
      verificationUri: "https://auth.openai.com/codex/device",
    },
  ]);
  assertEquals(snap.prompt, undefined);
  assert(fake.loggedIn.has("openai-codex"));

  // The auth cache was invalidated on completion: the provider now lists
  // as configured and oauth.
  const list = await (await app.request("/providers")).json();
  assertEquals(
    list.find((p: { id: string }) => p.id === "openai-codex").configured,
    true,
  );
});

test("login is refused for non-OAuth providers and unknown ids", async () => {
  const app = makeApp(new FakeProviderApi());
  const nonOAuth = await app.request("/providers/anthropic/login", {
    method: "POST",
  });
  assertEquals(nonOAuth.status, 400);
  const unknown = await app.request("/providers/nope/login", {
    method: "POST",
  });
  assertEquals(unknown.status, 404);
});

test("login needs an explicit method", async () => {
  const app = makeApp(new FakeProviderApi());
  const missing = await app.request("/providers/openai-codex/login", {
    method: "POST",
  });
  assertEquals(missing.status, 400);
  const unknown = await app.request("/providers/openai-codex/login", {
    method: "POST",
    body: JSON.stringify({ method: "password" }),
  });
  assertEquals(unknown.status, 400);
});

test("browser login is refused for a page that is not on this machine", async () => {
  const app = makeApp(new FakeProviderApi());
  const remote = await startLogin(app, "browser", {
    host: "myserver.tailnet.ts.net:8000",
    origin: "http://myserver.tailnet.ts.net:8000",
  });
  assertEquals(remote.status, 400);
  // A loopback host with a remote page is still a remote page.
  const mismatch = await startLogin(app, "browser", {
    origin: "http://myserver.tailnet.ts.net:8000",
  });
  assertEquals(mismatch.status, 400);
});

test("browser login runs when the page is on this machine", async () => {
  const fake = new FakeProviderApi();
  fake.loginScript = (interaction) => {
    assertEquals(interaction.method, "browser");
    interaction.notify({
      type: "auth_url",
      url: "https://auth.openai.com/oauth/authorize?x=1",
    });
  };
  const app = makeApp(fake);
  const start = await startLogin(app, "browser", {
    host: "127.0.0.1:8000",
    origin: "http://127.0.0.1:8000",
  });
  assertEquals(start.status, 200);
  const { sessionId } = await start.json();
  const snap = await pollUntil(app, sessionId, "done");
  assertEquals(snap.events, [
    {
      type: "auth_url",
      url: "https://auth.openai.com/oauth/authorize?x=1",
    },
  ]);
});

test("a forwarded prompt resolves through POST respond", async () => {
  const fake = new FakeProviderApi();
  fake.loginScript = async (interaction) => {
    const picked = await interaction.prompt({
      type: "select",
      message: "Pick one:",
      options: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
    });
    interaction.notify({ type: "progress", message: `chose ${picked}` });
  };
  const app = makeApp(fake);
  const { sessionId } = await (await startLogin(app)).json();

  let snap: ProviderLoginSnapshot;
  const deadline = Date.now() + 2000;
  do {
    snap = await snapshot(app, sessionId);
    if (snap.prompt !== undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  assert(snap.prompt, "expected a forwarded prompt");
  const promptId = snap.prompt.id;

  const respond = await app.request(
    `/providers/openai-codex/login/${sessionId}/respond`,
    {
      method: "POST",
      body: JSON.stringify({ promptId, value: "b" }),
    },
  );
  assertEquals(respond.status, 200);

  const done = await pollUntil(app, sessionId, "done");
  assertEquals(done.events, [{ type: "progress", message: "chose b" }]);
});

test("cancelling a login leaves the provider unconfigured", async () => {
  const fake = new FakeProviderApi();
  fake.loginScript = async (interaction) => {
    await interaction.prompt({ type: "manual_code", message: "paste code" });
  };
  const app = makeApp(fake);
  const { sessionId } = await (await startLogin(app)).json();

  let snap: ProviderLoginSnapshot;
  const deadline = Date.now() + 2000;
  do {
    snap = await snapshot(app, sessionId);
    if (snap.prompt !== undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  assertEquals(snap.prompt?.type, "manual_code");

  const cancel = await app.request(
    `/providers/openai-codex/login/${sessionId}/cancel`,
    { method: "POST" },
  );
  assertEquals(cancel.status, 200);
  await pollUntil(app, sessionId, "cancelled");
  assert(!fake.loggedIn.has("openai-codex"));
});

test("a second login request reuses the running session", async () => {
  const fake = new FakeProviderApi();
  let started = 0;
  fake.loginScript = async (interaction) => {
    started += 1;
    await interaction.prompt({ type: "manual_code", message: "paste code" });
  };
  const app = makeApp(fake);
  const first = await (await startLogin(app)).json();
  const second = await (await startLogin(app)).json();
  assertEquals((second as { sessionId: string }).sessionId, first.sessionId);
  assertEquals(started, 1);
  // Clean up so no dangling session keeps polling.
  await app.request(`/providers/openai-codex/login/${first.sessionId}/cancel`, {
    method: "POST",
  });
});

test("a failing login surfaces as error without configuring the provider", async () => {
  const fake = new FakeProviderApi();
  fake.loginScript = () => {
    throw new Error("token exchange failed");
  };
  const app = makeApp(fake);
  const { sessionId } = await (await startLogin(app)).json();
  const snap = await pollUntil(app, sessionId, "error");
  assertEquals(snap.error, "token exchange failed");
  assert(!fake.loggedIn.has("openai-codex"));
});

test("logout removes the credential and invalidates the auth cache", async () => {
  const fake = new FakeProviderApi();
  fake.loggedIn.add("openai-codex");
  const app = makeApp(fake);
  await app.request("/providers"); // cache: configured = true

  const res = await app.request("/providers/openai-codex/logout", {
    method: "POST",
  });
  assertEquals(res.status, 200);
  assert(fake.logoutCalls.includes("openai-codex"));

  const list = await (await app.request("/providers")).json();
  assertEquals(
    list.find((p: { id: string }) => p.id === "openai-codex").configured,
    false,
  );
});

test("a transferable provider exports its credential file", async () => {
  const fake = new FakeProviderApi();
  const app = makeApp(fake);
  const res = await app.request("/providers/openai-codex/credential");
  assertEquals(res.status, 200);
  assertEquals(
    res.headers.get("content-disposition"),
    'attachment; filename="lumisca-chatgpt-credential.json"',
  );
  assertEquals(res.headers.get("cache-control"), "no-store");
  assertEquals(await res.json(), fake.exportedCredential);
});

test("an exported credential file imports and configures the provider", async () => {
  const fake = new FakeProviderApi();
  const app = makeApp(fake);
  const file = {
    version: 1,
    provider: "openai-codex",
    clientId: "oaiapp_test",
  };
  const res = await app.request("/providers/openai-codex/credential", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(file),
  });
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { ok: true });
  assertEquals(fake.imported, [file]);
  const list = await (await app.request("/providers")).json();
  assertEquals(list[0].configured, true);
});

test("a provider without credential transfer refuses both routes", async () => {
  const fake = new FakeProviderApi();
  fake.oauthTransfer = false;
  const app = makeApp(fake);
  const exported = await app.request("/providers/openai-codex/credential");
  assertEquals(exported.status, 400);
  const imported = await app.request("/providers/openai-codex/credential", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assertEquals(imported.status, 400);
});

test("an import body must be JSON and small", async () => {
  const app = makeApp(new FakeProviderApi());
  const invalid = await app.request("/providers/openai-codex/credential", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "not json",
  });
  assertEquals(invalid.status, 400);
  const tooLarge = await app.request("/providers/openai-codex/credential", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ value: "x".repeat(70 * 1024) }),
  });
  assertEquals(tooLarge.status, 413);
});

test("PUT /providers/:id/models/:modelId/options stores the option map", async () => {
  const fake = new FakeProviderApi();
  const app = makeApp(fake);
  const res = await app.request(
    "/providers/openrouter/models/anthropic%2Fclaude-sonnet-4/options",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ options: { sort: "throughput" } }),
    },
  );
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { ok: true, options: { sort: "throughput" } });
  assertEquals(fake.modelOptionsCalls, [
    {
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4",
      options: { sort: "throughput" },
    },
  ]);

  // A body without the options field passes undefined to the core, which
  // refuses it: the route never turns a missing field into an empty map that
  // would clear the stored options.
  const missing = await app.request("/providers/openrouter/models/m1/options", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assertEquals(missing.status, 200);
  assertEquals(fake.modelOptionsCalls[1]?.options, undefined);
});

test("GET /providers/catalog reports the catalog status", async () => {
  const app = makeApp(new FakeProviderApi());
  const res = await app.request("/providers/catalog");
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.status.source, "snapshot");
  assertEquals(body.status.generatedAt, "2026-09-07T05:30:24.982Z");
  assertEquals(body.providerCount, 2);
});

test("POST /providers/catalog/refresh refreshes and reports", async () => {
  const fake = new FakeProviderApi();
  const app = makeApp(fake);
  const res = await app.request("/providers/catalog/refresh", {
    method: "POST",
  });
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(fake.refreshCalls, 1);
  assertEquals(body.status.source, "live");
  assertEquals(body.providerCount, 2);
});

test("PUT /providers/:id/models/enabled replaces the enabled set", async () => {
  const fake = new FakeProviderApi();
  const app = makeApp(fake);
  const res = await app.request("/providers/openai/models/enabled", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models: ["m1", "m2"] }),
  });
  assertEquals(res.status, 200);
  assertEquals(fake.modelsEnabledCalls, [
    { providerId: "openai", models: ["m1", "m2"] },
  ]);

  const invalid = await app.request("/providers/openai/models/enabled", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models: "m1" }),
  });
  assertEquals(invalid.status, 400);
  assertEquals(fake.modelsEnabledCalls.length, 1);
});

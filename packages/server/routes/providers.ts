import type {
  AuthCheck,
  AuthInteraction,
  AuthType,
  CatalogStatus,
  ModelInfo,
  Provider,
  ProviderAuthType,
  UserProviderInput,
  UserProviderSummary,
} from "@lumisca/core";
import { isLoopbackHost } from "@lumisca/core/shared";
import { type Context, Hono } from "hono";
import { ttlCache } from "../cache.ts";
import { LoginSessions } from "../login.ts";
import { hostnameOf } from "../security.ts";
import {
  AppError,
  missing,
  notFound,
  parseBody,
  requireBody,
  requireBoolean,
  requireNonEmptyString,
  requireString,
} from "./util.ts";

/** Auth checks are cached briefly; invalidated when a key or credential
 * (login/logout) changes. */
const AUTH_CACHE_TTL = 30_000;

/** The slice of the core these routes need (interface segregation). */
export interface ProviderApi {
  listProviders(): readonly Provider[];
  listModelsDetailed(providerId: string): ModelInfo[];
  setModelEnabled(providerId: string, modelId: string, enabled: boolean): void;
  /** Replace the provider's enabled set; every other model becomes disabled. */
  setModelsEnabled(providerId: string, modelIds: string[]): void;
  setModelThinkingLevel(
    providerId: string,
    modelId: string,
    level: string,
  ): string;
  /** Store one model's provider options (see shared/model-options.ts).
   * Validates against the provider's declared options; throws CoreError
   * ("invalid") on a malformed map. */
  setModelOptions(
    providerId: string,
    modelId: string,
    options: unknown,
  ): Record<string, string>;
  /** Resolve a provider's effective auth (env var, stored key, OAuth
   * credential); may involve a network check. `source` distinguishes
   * "stored credential" / "OAuth" from ambient env vars. */
  checkAuth(providerId: string): Promise<AuthCheck | undefined>;
  /** Whether the provider is set up inside Lumisca (stored credential or
   * custom-provider config); ambient env auth of built-in providers does
   * not count. */
  hasConfiguredAuth(providerId: string): Promise<boolean>;
  setProviderApiKey(providerId: string, key: string): Promise<void>;
  getProviderAuthType(providerId: string): ProviderAuthType | undefined;
  /** Run a provider-owned login flow (OAuth) with the given interaction. */
  loginProvider(
    providerId: string,
    type: AuthType,
    interaction: AuthInteraction,
  ): Promise<void>;
  logoutProvider(providerId: string): Promise<string | undefined>;
  /** The protected file another installation imports for this provider. */
  exportProviderCredential(providerId: string): Promise<unknown>;
  /** Store a credential file another installation exported. */
  importProviderCredential(providerId: string, file: unknown): Promise<void>;
  /** Whether the provider was added by the user (OpenAI-compatible custom
   * provider) rather than built in or from env/models.json config. */
  isUserProvider(providerId: string): boolean;
  /** List user-defined OpenAI-compatible providers (no API key returned). */
  listUserProviders(): Promise<UserProviderSummary[]>;
  /** Create a user-defined OpenAI-compatible provider. */
  addUserProvider(input: UserProviderInput): Promise<UserProviderSummary>;
  /** Update a user-defined OpenAI-compatible provider (id from the path). */
  updateUserProvider(
    id: string,
    input: UserProviderInput,
  ): Promise<UserProviderSummary>;
  /** Remove a user-defined OpenAI-compatible provider and its API key. */
  removeUserProvider(id: string): Promise<void>;
  /** Where the active built-in model catalog came from (live fetch, disk
   * cache, or the bundled snapshot). */
  getModelCatalogStatus(): CatalogStatus;
  /** Refresh the built-in model catalog from models.dev. Never throws —
   * the resolved status (including `error`) is always returned. */
  refreshModelCatalog(): Promise<CatalogStatus>;
}

/** Whether the page that asked lives on this machine: both the request's
 * Host and the page's Origin are loopback. The browser sign-in finishes at a
 * callback on the server's own 127.0.0.1, so a page opened elsewhere cannot
 * receive it. That page imports the credential a local installation
 * exported instead. */
function pageIsLocal(c: Context): boolean {
  if (!isLoopbackHost(hostnameOf(c.req.header("host")))) return false;
  const origin = c.req.header("origin");
  if (origin === undefined) return false;
  try {
    const host = new URL(origin).hostname;
    // The bundled UI's Windows origin is not loopback by name, but it runs
    // on this machine just like the macOS/Linux one.
    return isLoopbackHost(host) || host === "tauri.localhost";
  } catch {
    return false;
  }
}

/** The provider routes and the one resource they own: the OAuth login
 * sessions, whose polls hold timers and can still write a credential after
 * the server said it stopped. Returned together so a caller cannot take the
 * app without its teardown (the same rule `ServerApp` states for the whole
 * server). */
export interface ProviderRoutes {
  readonly app: Hono;
  /** Stop every running login flow. Runs once. */
  dispose(): void;
}

export function providerRoutes(core: ProviderApi): ProviderRoutes {
  const app = new Hono();

  const authCache = ttlCache<
    string,
    {
      configured: boolean;
      source?: string;
      authType?: ProviderAuthType;
      account?: string;
    }
  >(AUTH_CACHE_TTL);
  const cachedAuth = async (providerId: string) => {
    const cached = authCache.get(providerId);
    if (cached) return cached;
    const authType = core.getProviderAuthType(providerId);
    // "Configured" means set up inside Lumisca (stored credential /
    // custom-provider config). Ambient env vars the SDK resolves (e.g.
    // ANTHROPIC_API_KEY set for other tools) must not surface as
    // configured — the settings list, badges and pickers all ride on this
    // flag. checkAuth below still resolves ambient auth, so `source`
    // stays informative for providers that resolve that way.
    const configured = await core.hasConfiguredAuth(providerId);
    let check: AuthCheck | undefined;
    try {
      check = await core.checkAuth(providerId);
    } catch {
      // A transient checkAuth failure (network) must not flip a
      // configured provider to "not configured" — the store verdict above
      // stands (and nothing is cached as resolved either).
      return { configured, authType };
    }
    const entry = {
      configured,
      source: check?.source,
      // check.type (e.g. a stored OAuth credential) wins over the static
      // capability so the settings UI picks the right control either way.
      authType: check?.type ?? authType,
      ...(check?.account !== undefined ? { account: check.account } : {}),
    };
    authCache.set(providerId, entry);
    return entry;
  };
  const invalidateAuth = (providerId: string) => authCache.delete(providerId);

  app.get("/providers", async (c) => {
    const providers = await Promise.all(
      core.listProviders().map(async (p) => {
        const check = await cachedAuth(p.id);
        return {
          id: p.id,
          name: p.name,
          ...check,
          ...(p.auth.oauth !== undefined
            ? {
                loginMethods: p.auth.oauth.methods,
                ...(p.auth.oauth.transfer === true
                  ? { credentialTransfer: true }
                  : {}),
              }
            : {}),
          userDefined: core.isUserProvider(p.id),
        };
      }),
    );
    return c.json(providers);
  });

  app.get("/providers/:id/models", (c) => {
    const id = c.req.param("id");
    const provider = core.listProviders().find((p) => p.id === id);
    if (!provider) {
      throw notFound("Provider", id);
    }
    return c.json(core.listModelsDetailed(id));
  });

  // The built-in model catalog (models.dev live sync): static routes before
  // the `:id` routes below so "catalog" never parses as a provider id.
  app.get("/providers/catalog", (c) => {
    const status = core.getModelCatalogStatus();
    return c.json({
      status,
      providerCount: core.listProviders().length,
    });
  });

  app.post("/providers/catalog/refresh", async (c) => {
    const status = await core.refreshModelCatalog();
    return c.json({
      status,
      providerCount: core.listProviders().length,
    });
  });

  // Static segment before `:modelId`: Hono answers the first matching route,
  // and a model id literally named "enabled" must not shadow the bulk set.
  app.put("/providers/:id/models/enabled", async (c) => {
    const body = await parseBody<{ models?: unknown }>(c);
    const models = body?.models;
    if (
      !Array.isArray(models) ||
      !models.every((id): id is string => typeof id === "string")
    ) {
      throw new AppError("models (string[]) is required", 400);
    }
    core.setModelsEnabled(c.req.param("id"), models);
    return c.json({ ok: true });
  });

  app.put("/providers/:id/models/:modelId", async (c) => {
    const body = await parseBody<{ enabled?: unknown }>(c);
    const enabled = requireBoolean(body?.enabled, "enabled (boolean)");
    // Hono already decodes path params once; the client percent-encodes
    // model ids, so decoding again here would corrupt ids containing `+`
    // (or throw on malformed escapes like %zz).
    core.setModelEnabled(c.req.param("id"), c.req.param("modelId"), enabled);
    return c.json({ ok: true });
  });

  app.put("/providers/:id/models/:modelId/thinking-level", async (c) => {
    const body = await parseBody<{ level?: unknown }>(c);
    const level = requireString(body?.level, "level (string)");
    const thinkingLevel = core.setModelThinkingLevel(
      c.req.param("id"),
      c.req.param("modelId"),
      level,
    );
    return c.json({ ok: true, thinkingLevel });
  });

  app.put("/providers/:id/models/:modelId/options", async (c) => {
    const body = await parseBody<{ options?: unknown }>(c);
    const options = core.setModelOptions(
      c.req.param("id"),
      c.req.param("modelId"),
      requireBody(body).options,
    );
    return c.json({ ok: true, options });
  });

  app.get("/providers/:id/auth", async (c) => {
    const id = c.req.param("id");
    const check = await cachedAuth(id);
    return c.json({ providerId: id, ...check });
  });

  app.post("/providers/:id/api-key", async (c) => {
    const body = await parseBody<{ key?: unknown }>(c);
    const key = requireNonEmptyString(body?.key, "key (string)");
    await core.setProviderApiKey(c.req.param("id"), key);
    invalidateAuth(c.req.param("id"));
    return c.json({ ok: true });
  });

  // OAuth login sessions (ChatGPT Plus/Pro and other subscription
  // providers). The flow runs server-side; the client polls the session
  // until it settles and answers any prompt the flow forwards. The sign-in
  // method is the client's: no default is chosen here, because the two
  // methods are not interchangeable. The browser flow needs a page on this
  // machine; a remote installation exports the credential another one
  // imports.
  const loginSessions = new LoginSessions();

  app.post("/providers/:id/login", async (c) => {
    const id = c.req.param("id");
    const provider = core.listProviders().find((p) => p.id === id);
    if (provider === undefined) {
      throw notFound("Provider", id);
    }
    const oauth = provider.auth.oauth;
    if (oauth === undefined) {
      throw new AppError(`${id} does not support OAuth login`, 400);
    }
    const body = await parseBody<{ method?: unknown }>(c);
    const method = body?.method;
    if (method !== "browser" && method !== "device_code") {
      throw new AppError('method must be "browser" or "device_code"', 400);
    }
    if (!oauth.methods.includes(method)) {
      throw new AppError(
        `${id} does not support the ${method} login method`,
        400,
      );
    }
    if (method === "browser" && !pageIsLocal(c)) {
      throw new AppError(
        "browser login needs the page to be opened on the server machine; " +
          "log in on a local Lumisca and import the exported credential here",
        400,
      );
    }
    // Reuse an already-running flow so repeated clicks cannot stack
    // concurrent polls (which OpenAI rate-limits with 429 errors).
    const active = loginSessions.getActive(id);
    if (active) return c.json({ sessionId: active.sessionId });
    const session = loginSessions.create(id, method, (interaction) =>
      core.loginProvider(id, "oauth", interaction),
    );
    return c.json({ sessionId: session.sessionId });
  });

  app.get("/providers/:id/login/:sessionId", (c) => {
    const id = c.req.param("id");
    const session = loginSessions.get(c.req.param("sessionId"));
    if (!session || session.providerId !== id) {
      throw missing("Login session");
    }
    // Once the flow has persisted a credential, drop the stale auth cache
    // so the model picker sees the provider as configured.
    if (session.consumeDone()) invalidateAuth(id);
    return c.json(session.snapshot());
  });

  app.post("/providers/:id/login/:sessionId/respond", async (c) => {
    const id = c.req.param("id");
    const session = loginSessions.get(c.req.param("sessionId"));
    if (!session || session.providerId !== id) {
      throw missing("Login session");
    }
    const body = await parseBody<{ promptId?: unknown; value?: unknown }>(c);
    if (
      !body ||
      typeof body.promptId !== "string" ||
      typeof body.value !== "string"
    ) {
      throw new AppError("promptId and value (strings) are required", 400);
    }
    if (!session.respond(body.promptId, body.value)) {
      throw missing("Prompt");
    }
    return c.json({ ok: true });
  });

  app.post("/providers/:id/login/:sessionId/cancel", (c) => {
    const id = c.req.param("id");
    const session = loginSessions.get(c.req.param("sessionId"));
    if (!session || session.providerId !== id) {
      throw missing("Login session");
    }
    session.cancel();
    return c.json({ ok: true });
  });

  app.post("/providers/:id/logout", async (c) => {
    const id = c.req.param("id");
    const warning = await core.logoutProvider(id);
    invalidateAuth(id);
    return c.json(warning === undefined ? { ok: true } : { ok: true, warning });
  });

  // Credential transfer for a remote installation: the self-hosted VM path
  // of Sign in with ChatGPT. The file carries the tokens; it is only
  // offered by a provider whose OAuth flow implements the transfer hooks.
  app.get("/providers/:id/credential", async (c) => {
    const id = c.req.param("id");
    const provider = core.listProviders().find((p) => p.id === id);
    if (provider === undefined) {
      throw notFound("Provider", id);
    }
    if (provider.auth.oauth?.transfer !== true) {
      throw new AppError(`${id} does not support credential transfer`, 400);
    }
    const file = await core.exportProviderCredential(id);
    return c.json(file, 200, {
      "cache-control": "no-store",
      "content-disposition":
        'attachment; filename="lumisca-chatgpt-credential.json"',
    });
  });

  app.post("/providers/:id/credential", async (c) => {
    const id = c.req.param("id");
    const provider = core.listProviders().find((p) => p.id === id);
    if (provider === undefined) {
      throw notFound("Provider", id);
    }
    if (provider.auth.oauth?.transfer !== true) {
      throw new AppError(`${id} does not support credential transfer`, 400);
    }
    const text = await c.req.text();
    if (text.length > 64 * 1024) {
      throw new AppError("credential file is too large", 413);
    }
    let file: unknown;
    try {
      file = JSON.parse(text);
    } catch {
      throw new AppError("Invalid JSON body", 400);
    }
    await core.importProviderCredential(id, file);
    invalidateAuth(id);
    return c.json({ ok: true });
  });

  // --- user-defined OpenAI-compatible providers ----------------------------

  app.get("/providers/user", async (c) => {
    return c.json(await core.listUserProviders());
  });

  app.post("/providers/user", async (c) => {
    const body = requireBody(
      await parseBody<UserProviderInput>(c),
      "provider config (object)",
    );
    // CoreError ("invalid") → 400, ("not_found") → 404 via the global
    // error handler; id uniqueness is enforced by upsert (the id is the
    // key), so no extra collision check is needed here.
    const created = await core.addUserProvider(body);
    return c.json(created, 201);
  });

  app.put("/providers/user/:id", async (c) => {
    const id = c.req.param("id");
    const body = requireBody(
      await parseBody<UserProviderInput>(c),
      "provider config (object)",
    );
    const updated = await core.updateUserProvider(id, body);
    return c.json(updated);
  });

  app.delete("/providers/user/:id", async (c) => {
    const id = c.req.param("id");
    await core.removeUserProvider(id);
    return c.json({ ok: true });
  });

  let disposed = false;
  return {
    app,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      loginSessions.dispose();
    },
  };
}

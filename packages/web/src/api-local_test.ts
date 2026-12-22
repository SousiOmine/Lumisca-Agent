import { afterAll, test } from "bun:test";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  intercept,
  jsonError,
  type Responder,
  record,
} from "./api-test-utils.ts";

import type { UserProviderInput } from "./types.ts";

/** api-client.ts reads the page token once, when its module is evaluated
 * (`const token = globalThis.__LUMISCA_TOKEN__`), so the global has to be in
 * place before the module graph loads — hence the dynamic imports below. The
 * server embeds the global only when LUMISCA_TOKEN auth is on; the token set
 * here is what the header assertions expect on every request. */
globalThis.__LUMISCA_TOKEN__ = "test-token";
const { api } = await import("./api-local.ts");
const {
  ApiError,
  onServerFailure,
  request,
  setRequestTimeoutMs,
  TimeoutError,
} = await import("./api-client.ts");
/** The failure classification, as a type only (the value is imported above,
 * because it must exist before the module graph loads the token). */
type ApiErrorKind = InstanceType<typeof ApiError>["kind"];

/** One call under test: what it is (for failure messages), the HTTP method
 * and the path (pathname + query) the client must build, the call itself and
 * the exact body it must send (absent = no body at all). */
interface Case {
  name: string;
  method: string;
  path: string;
  call: () => Promise<unknown>;
  body?: string;
}

/** Run every case: the request the client builds is the contract with the
 * server routes, so the paths are pinned verbatim. */
async function assertCases(cases: Case[]): Promise<void> {
  for (const testCase of cases) {
    const sent = await record(testCase.call);
    assertEquals(
      sent.method,
      testCase.method,
      `the method of ${testCase.name}`,
    );
    assertEquals(sent.path, testCase.path, `the URL of ${testCase.name}`);
    assertEquals(sent.body, testCase.body, `the body of ${testCase.name}`);
    // Nothing may bypass the client: request() is what attaches the token.
    assertEquals(
      sent.headers.get("x-lumisca-token"),
      "test-token",
      `the token of ${testCase.name}`,
    );
  }
}

/** The body both create and update send verbatim (api-local.ts stringifies
 * the whole input, secret included — the server moves it to the credential
 * store and never echoes it back). */
const USER_PROVIDER_INPUT: UserProviderInput = {
  id: "local-llm",
  name: "Local LLM",
  baseUrl: "http://127.0.0.1:11434/v1",
  api: "openai-completions",
  models: [{ id: "llama3" }],
  apiKey: "sk-1",
};

const USER_PROVIDER_JSON =
  '{"id":"local-llm","name":"Local LLM",' +
  '"baseUrl":"http://127.0.0.1:11434/v1","api":"openai-completions",' +
  '"models":[{"id":"llama3"}],"apiKey":"sk-1"}';

const WORKSPACE_CASES: Case[] = [
  {
    name: "listWorkspaces",
    method: "GET",
    path: "/api/workspaces",
    call: () => api.listWorkspaces(),
  },
  {
    name: "createWorkspace",
    method: "POST",
    path: "/api/workspaces",
    call: () => api.createWorkspace("Demo", ["/home/u/proj"]),
    body: '{"name":"Demo","folders":["/home/u/proj"]}',
  },
  {
    name: "updateWorkspace",
    method: "PATCH",
    path: "/api/workspaces/ws-1",
    call: () => api.updateWorkspace("ws-1", { name: "Renamed" }),
    body: '{"name":"Renamed"}',
  },
  {
    name: "deleteWorkspace",
    method: "DELETE",
    path: "/api/workspaces/ws-1",
    call: () => api.deleteWorkspace("ws-1"),
  },
  {
    name: "workspaceFiles",
    method: "GET",
    path: "/api/workspaces/ws%201/files?query=a%2Fb%20c",
    call: () => api.workspaceFiles("ws 1", "a/b c"),
  },
  {
    name: "getSkills (chat)",
    method: "GET",
    path: "/api/skills",
    call: () => api.getSkills(),
  },
  {
    name: "getSkills (workspace)",
    method: "GET",
    path: "/api/skills?workspaceId=ws%201",
    call: () => api.getSkills("ws 1"),
  },
  {
    name: "fsPlaces",
    method: "GET",
    path: "/api/fs/places",
    call: () => api.fsPlaces(),
  },
  {
    name: "fsBrowse",
    method: "GET",
    // A Windows path: both the drive colon and the separators are escaped.
    path: "/api/fs/browse?path=C%3A%5CUsers%5Cme",
    call: () => api.fsBrowse("C:\\Users\\me"),
  },
];

const SESSION_CASES: Case[] = [
  {
    name: "getDefaultModel",
    method: "GET",
    path: "/api/sessions/default-model",
    call: () => api.getDefaultModel(),
  },
  {
    name: "createSession",
    method: "POST",
    path: "/api/sessions",
    call: () => api.createSession({ workspaceId: "ws-1", name: "Hi" }),
    body: '{"workspaceId":"ws-1","name":"Hi"}',
  },
  {
    name: "listSessions",
    method: "GET",
    path: "/api/sessions",
    call: () => api.listSessions(),
  },
  {
    name: "getSession",
    method: "GET",
    path: "/api/sessions/s%201",
    call: () => api.getSession("s 1"),
  },
  {
    name: "closeSession",
    method: "POST",
    path: "/api/sessions/s1/close",
    call: () => api.closeSession("s1"),
  },
  {
    name: "getMessages",
    method: "GET",
    path: "/api/sessions/s1/messages",
    call: () => api.getMessages("s1"),
  },
  {
    name: "getTodo",
    method: "GET",
    path: "/api/sessions/s1/todo",
    call: () => api.getTodo("s1"),
  },
  {
    name: "getTasks",
    method: "GET",
    path: "/api/sessions/s1/tasks",
    call: () => api.getTasks("s1"),
  },
  {
    name: "getBackground",
    method: "GET",
    path: "/api/sessions/s1/background",
    call: () => api.getBackground("s1"),
  },
  {
    name: "prompt",
    method: "POST",
    path: "/api/sessions/s1/prompt",
    call: () => api.prompt("s1", "hello"),
    body: '{"text":"hello"}',
  },
  {
    // The composer's payload: data URLs lose their header (the API carries
    // bare base64), a bare base64 payload passes through, and mode metadata
    // rides along so the server builds a ModeMessage.
    name: "prompt with images and mode",
    method: "POST",
    path: "/api/sessions/s1/prompt",
    call: () =>
      api.prompt(
        "s1",
        "look at these",
        [
          { data: "data:image/png;base64,QUJD", mimeType: "image/png" },
          { data: "UkFX", mimeType: "image/jpeg" },
        ],
        {
          modeId: "review",
          optionId: "quick",
          modeLabel: "Review",
          shortText: "Review this",
        },
      ),
    body:
      '{"text":"look at these","images":[{"data":"QUJD",' +
      '"mimeType":"image/png"},{"data":"UkFX","mimeType":"image/jpeg"}],' +
      '"mode":{"modeId":"review","optionId":"quick","modeLabel":"Review",' +
      '"shortText":"Review this"}}',
  },
  {
    name: "abort",
    method: "POST",
    path: "/api/sessions/s1/abort",
    call: () => api.abort("s1"),
  },
  {
    name: "rewind",
    method: "POST",
    path: "/api/sessions/s1/rewind",
    call: () => api.rewind("s1", 1700000000000),
    body: '{"timestamp":1700000000000}',
  },
  {
    // No instructions, no body: the empty-string guard in api-local.ts keeps
    // a blank `/compact` from posting an empty instructions field.
    name: "compact",
    method: "POST",
    path: "/api/sessions/s1/compact",
    call: () => api.compact("s1"),
  },
  {
    name: "compact with instructions",
    method: "POST",
    path: "/api/sessions/s1/compact",
    call: () => api.compact("s1", "focus on tests"),
    body: '{"instructions":"focus on tests"}',
  },
  {
    name: "answer",
    method: "POST",
    path: "/api/sessions/s1/answer",
    call: () => api.answer("s1", "call-1", [{ id: "q1", values: ["yes"] }]),
    body: '{"toolCallId":"call-1","answers":[{"id":"q1","values":["yes"]}]}',
  },
  {
    name: "updateSessionModel",
    method: "POST",
    path: "/api/sessions/s1/model",
    call: () => api.updateSessionModel("s1", "anthropic", "claude-sonnet-4"),
    body: '{"provider":"anthropic","modelId":"claude-sonnet-4"}',
  },
];

const PROVIDER_CASES: Case[] = [
  {
    name: "listProviders",
    method: "GET",
    path: "/api/providers",
    call: () => api.listProviders(),
  },
  {
    name: "listModels",
    method: "GET",
    path: "/api/providers/anthropic/models",
    call: () => api.listModels("anthropic"),
  },
  {
    name: "catalogStatus",
    method: "GET",
    path: "/api/providers/catalog",
    call: () => api.catalogStatus(),
  },
  {
    name: "refreshCatalog",
    method: "POST",
    path: "/api/providers/catalog/refresh",
    call: () => api.refreshCatalog(),
  },
  {
    name: "setModelEnabled",
    method: "PUT",
    path: "/api/providers/anthropic/models/claude-3-5",
    call: () => api.setModelEnabled("anthropic", "claude-3-5", true),
    body: '{"enabled":true}',
  },
  {
    name: "setModelsEnabled",
    method: "PUT",
    path: "/api/providers/anthropic/models/enabled",
    call: () => api.setModelsEnabled("anthropic", ["claude-3-5"]),
    body: '{"models":["claude-3-5"]}',
  },
  {
    // Model ids of OpenAI-compatible providers contain "/" (openrouter's
    // "anthropic/claude-sonnet-4"), so the segment must be escaped to stay
    // one segment.
    name: "setModelThinkingLevel (slash in the model id)",
    method: "PUT",
    path: "/api/providers/anthropic/models/claude%2Fsonnet-4/thinking-level",
    call: () =>
      api.setModelThinkingLevel("anthropic", "claude/sonnet-4", "high"),
    body: '{"level":"high"}',
  },
  {
    name: "setModelOptions (slash in the model id)",
    method: "PUT",
    path: "/api/providers/openrouter/models/anthropic%2Fclaude-sonnet-4/options",
    call: () =>
      api.setModelOptions("openrouter", "anthropic/claude-sonnet-4", {
        sort: "throughput",
      }),
    body: '{"options":{"sort":"throughput"}}',
  },
  {
    name: "providerAuth",
    method: "GET",
    path: "/api/providers/anthropic/auth",
    call: () => api.providerAuth("anthropic"),
  },
  {
    name: "setApiKey",
    method: "POST",
    path: "/api/providers/anthropic/api-key",
    call: () => api.setApiKey("anthropic", "sk-1"),
    body: '{"key":"sk-1"}',
  },
  {
    name: "providerLogin",
    method: "POST",
    path: "/api/providers/anthropic/login",
    call: () => api.providerLogin("anthropic", "device_code"),
    body: '{"method":"device_code"}',
  },
  {
    name: "providerLoginPoll",
    method: "GET",
    path: "/api/providers/anthropic/login/sess-1",
    call: () => api.providerLoginPoll("anthropic", "sess-1"),
  },
  {
    name: "providerLoginRespond",
    method: "POST",
    path: "/api/providers/anthropic/login/sess-1/respond",
    call: () => api.providerLoginRespond("anthropic", "sess-1", "p1", "code"),
    body: '{"promptId":"p1","value":"code"}',
  },
  {
    name: "providerLoginCancel",
    method: "POST",
    path: "/api/providers/anthropic/login/sess-1/cancel",
    call: () => api.providerLoginCancel("anthropic", "sess-1"),
  },
  {
    name: "providerLogout",
    method: "POST",
    path: "/api/providers/anthropic/logout",
    call: () => api.providerLogout("anthropic"),
  },
  {
    name: "listUserProviders",
    method: "GET",
    path: "/api/providers/user",
    call: () => api.listUserProviders(),
  },
  {
    name: "createUserProvider",
    method: "POST",
    path: "/api/providers/user",
    call: () => api.createUserProvider(USER_PROVIDER_INPUT),
    body: USER_PROVIDER_JSON,
  },
  {
    name: "updateUserProvider",
    method: "PUT",
    path: "/api/providers/user/local-llm",
    call: () => api.updateUserProvider("local-llm", USER_PROVIDER_INPUT),
    body: USER_PROVIDER_JSON,
  },
  {
    name: "deleteUserProvider",
    method: "DELETE",
    path: "/api/providers/user/local-llm",
    call: () => api.deleteUserProvider("local-llm"),
  },
];

const SETTINGS_CASES: Case[] = [
  {
    name: "getMcpConfig",
    method: "GET",
    path: "/api/mcp",
    call: () => api.getMcpConfig(),
  },
  {
    // The server reads this route's body as raw text (routes/mcp.ts uses
    // c.req.text()), so the config text must not be wrapped in JSON.
    name: "putMcpConfig (raw text body)",
    method: "PUT",
    path: "/api/mcp",
    call: () => api.putMcpConfig('{"mcpServers":{}}'),
    body: '{"mcpServers":{}}',
  },
  {
    // Same raw-text contract: the probed server is exactly what a PUT of
    // this body would store.
    name: "testMcpServer (raw text body)",
    method: "POST",
    path: "/api/mcp/test",
    call: () => api.testMcpServer('{"mcpServers":{"probe":{"command":"npx"}}}'),
    body: '{"mcpServers":{"probe":{"command":"npx"}}}',
  },
  {
    // The sign-in flow takes the same raw single-server body.
    name: "startMcpAuth (raw text body)",
    method: "POST",
    path: "/api/mcp/auth",
    call: () =>
      api.startMcpAuth('{"mcpServers":{"probe":{"url":"https://x"}}}'),
    body: '{"mcpServers":{"probe":{"url":"https://x"}}}',
  },
  {
    name: "getMcpAuth",
    method: "GET",
    path: "/api/mcp/auth/s-1",
    call: () => api.getMcpAuth("s-1"),
  },
  {
    name: "cancelMcpAuth",
    method: "POST",
    path: "/api/mcp/auth/s-1/cancel",
    call: () => api.cancelMcpAuth("s-1"),
  },
  {
    name: "getSettings",
    method: "GET",
    path: "/api/settings",
    call: () => api.getSettings(),
  },
  {
    name: "setSetting",
    method: "PUT",
    path: "/api/settings/locale",
    call: () => api.setSetting("locale", "ja"),
    body: '{"value":"ja"}',
  },
  {
    name: "getCommandSafety",
    method: "GET",
    path: "/api/settings/command-safety",
    call: () => api.getCommandSafety(),
  },
  {
    name: "deleteCommandApproval",
    method: "DELETE",
    path: "/api/settings/command-safety/approvals",
    call: () => api.deleteCommandApproval("h1"),
    body: '{"hash":"h1"}',
  },
  {
    name: "clearCommandApprovals",
    method: "DELETE",
    path: "/api/settings/command-safety/approvals/all",
    call: () => api.clearCommandApprovals(),
  },
  {
    name: "getPersonalization",
    method: "GET",
    path: "/api/personalize",
    call: () => api.getPersonalization(),
  },
  {
    name: "putPersonalization",
    method: "PUT",
    path: "/api/personalize",
    call: () => api.putPersonalization("# AGENTS.md"),
    body: '{"content":"# AGENTS.md"}',
  },
  {
    name: "getSavedPrompts",
    method: "GET",
    path: "/api/settings/saved-prompts",
    call: () => api.getSavedPrompts(),
  },
  {
    name: "createSavedPrompt",
    method: "POST",
    path: "/api/settings/saved-prompts",
    call: () =>
      api.createSavedPrompt({
        id: "translate",
        label: "Translate",
        prompt: "Translate: ",
      }),
    body: '{"id":"translate","label":"Translate","prompt":"Translate: "}',
  },
  {
    name: "updateSavedPrompt (escaped id)",
    method: "PUT",
    path: "/api/settings/saved-prompts/p%201",
    call: () => api.updateSavedPrompt("p 1", { label: "L" }),
    body: '{"label":"L"}',
  },
  {
    name: "deleteSavedPrompt (escaped id)",
    method: "DELETE",
    path: "/api/settings/saved-prompts/p%201",
    call: () => api.deleteSavedPrompt("p 1"),
  },
];

/** The stella agent routes are named by `{id}` in api-paths.ts, while the
 * routines route beside them is named by `{agentId}`. The two spellings sat
 * in one file and the agent calls were written with the other one, so every
 * one of them threw before sending and the screen pane never learned its
 * machine's state. These are pinned verbatim for that reason. */
const STELLA_CASES: Case[] = [
  {
    name: "getStellaAgentStatus",
    method: "GET",
    path: "/api/stella/agents/a%201/machine",
    call: () => api.getStellaAgentStatus("a 1"),
  },
  {
    name: "wakeStellaAgent",
    method: "POST",
    path: "/api/stella/agents/a%201/wake",
    call: () => api.wakeStellaAgent("a 1"),
  },
  {
    name: "touchStellaAgent",
    method: "POST",
    path: "/api/stella/agents/a%201/touch",
    call: () => api.touchStellaAgent("a 1"),
  },
  {
    name: "updateStellaAgent",
    method: "PATCH",
    path: "/api/stella/agents/a%201",
    call: () => api.updateStellaAgent("a 1", { name: "Renamed" }),
    body: '{"name":"Renamed"}',
  },
  {
    name: "deleteStellaAgent",
    method: "DELETE",
    path: "/api/stella/agents/a%201",
    call: () => api.deleteStellaAgent("a 1"),
  },
  {
    name: "markStellaAgentRead",
    method: "PUT",
    path: "/api/stella/agents/a%201/read",
    call: () => api.markStellaAgentRead("a 1", 1700000000000),
    body: JSON.stringify({ at: 1700000000000 }),
  },
  {
    name: "getStellaAgentIdentity",
    method: "GET",
    path: "/api/stella/agents/a%201/identity",
    call: () => api.getStellaAgentIdentity("a 1"),
  },
  {
    name: "setStellaAgentIdentity",
    method: "PUT",
    path: "/api/stella/agents/a%201/identity",
    call: () => api.setStellaAgentIdentity("a 1", "Who I am."),
    body: JSON.stringify({ identity: "Who I am." }),
  },
];

test("api-local: workspace, skill and filesystem calls", () =>
  assertCases(WORKSPACE_CASES));

test("api-local: session calls", () => assertCases(SESSION_CASES));

test("api-local: stella agent calls", () => assertCases(STELLA_CASES));

test("api-local: provider and model calls", () => assertCases(PROVIDER_CASES));

test("api-local: settings, MCP and personalization", () =>
  assertCases(SETTINGS_CASES));

test("api-local: the page token rides on every request", async () => {
  const sent = await record(() => api.listSessions());
  assertEquals(sent.headers.get("x-lumisca-token"), "test-token");
  assertEquals(sent.headers.get("content-type"), "application/json");
});

test("api-local: an HTTP error becomes an Error carrying the server's message", async () => {
  // Errors are answered as { error: "..." } with a 4xx/5xx status, so the
  // client must surface that text and not a generic status message — the UI
  // shows the string as-is.
  const { error } = await intercept(
    () => api.listWorkspaces(),
    jsonError(500, "Workspace store is locked"),
  );
  assert(error instanceof Error, "the call must fail");
  assertEquals(error.message, "Workspace store is locked");
});

test("api-local: a non-JSON error body falls back to the status", async () => {
  // A proxy or a half-dead server answers HTML; res.json() then fails and
  // the rejection must still name the status instead of a parse error.
  const { error } = await intercept(
    () => api.listWorkspaces(),
    () => new Response("<html>down</html>", { status: 503 }),
  );
  assert(error instanceof Error, "the call must fail");
  assertEquals(error.message, "Request failed: 503");
});

test("api-local: a network failure notifies the health monitor, an HTTP error does not", async () => {
  // The desktop shell registers a listener (hooks/useServerHealth.ts) to
  // classify a dead server; only a fetch-level rejection is an outage, an
  // answered 500 is not.
  const failures: string[] = [];
  const unsubscribe = onServerFailure(() => failures.push("network"));
  try {
    const offline = await intercept(
      () => api.listWorkspaces(),
      () => Promise.reject(new TypeError("Failed to fetch")),
    );
    assert(offline.error instanceof ApiError, "the call must fail");
    assertEquals(offline.error.message, "Failed to fetch");
    assertEquals(
      offline.error.kind,
      "network",
      "a fetch rejection is an outage",
    );
    assertEquals(failures.length, 1, "a fetch rejection is an outage");

    const answered = await intercept(
      () => api.listWorkspaces(),
      jsonError(500, "boom"),
    );
    assertEquals(answered.error?.message, "boom");
    assertEquals(failures.length, 1, "an answered HTTP error is not an outage");
  } finally {
    unsubscribe();
  }
});

test("api-local: a failure is classified by what went wrong", async () => {
  // The reader is told the KIND of failure (i18n.describeError), so the
  // classification has to be right: "retrying will not help" is the wrong
  // thing to say about a dropped connection, and the opposite is wrong for a
  // rejected input. `message` keeps the raw text either way — the error
  // banner copies it.
  const cases: {
    name: string;
    respond: Responder;
    kind: ApiErrorKind;
    status: number | null;
    detail: string | null;
    /** The raw message, when it is the client's or the server's own text. A
     * parse failure keeps the runtime parser's message, which differs
     * between engines, so that case asserts only that it is not empty. */
    message: string | null;
  }[] = [
    {
      name: "a 4xx carries the server's text",
      respond: jsonError(400, "provider not configured"),
      kind: "http-4xx",
      status: 400,
      detail: "provider not configured",
      message: "provider not configured",
    },
    {
      name: "a 5xx carries the server's text",
      respond: jsonError(503, "Workspace store is locked"),
      kind: "http-5xx",
      status: 503,
      detail: "Workspace store is locked",
      message: "Workspace store is locked",
    },
    {
      // A proxy or a half-dead server answers HTML: no detail to show.
      name: "an error body that is not JSON falls back to the status",
      respond: () => new Response("<html>down</html>", { status: 502 }),
      kind: "http-5xx",
      status: 502,
      detail: null,
      message: "Request failed: 502",
    },
    {
      // A 2xx whose body is not JSON: the call produced no value, and the
      // SyntaxError the parser threw is not the reader's problem.
      name: "a 2xx that is not JSON is a parse failure",
      respond: () =>
        new Response("<html>login</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      kind: "parse",
      status: 200,
      detail: null,
      message: null,
    },
  ];
  for (const testCase of cases) {
    const { error } = await intercept(
      () => api.listWorkspaces(),
      testCase.respond,
    );
    assert(error instanceof ApiError, `${testCase.name}: the call must fail`);
    assertEquals(error.kind, testCase.kind, testCase.name);
    assertEquals(error.status, testCase.status, testCase.name);
    assertEquals(error.detail, testCase.detail, testCase.name);
    // The raw message is unchanged: existing callers and the copy button
    // read it, and the localisation happens at the display side.
    if (testCase.message === null) {
      assert(error.message.length > 0, `${testCase.name}: no message`);
    } else {
      assertEquals(error.message, testCase.message, testCase.name);
    }
  }
});

test("api-local: a request that never answers gives up instead of hanging", async () => {
  // A server that accepted the connection and then stopped (a hang, a
  // suspended machine) leaves `fetch` pending forever: no error to show, no
  // retry, and the composer would hold a promise it can never settle. The
  // bound is what turns that into a failure the reader can see.
  const original = globalThis.fetch;
  setRequestTimeoutMs(20);
  globalThis.fetch = (_input, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  try {
    const error = await request("/api/never", {})
      .then(() => undefined)
      .catch((cause: unknown) => cause);
    assertEquals(error instanceof TimeoutError, true, String(error));
    assertEquals((error as InstanceType<typeof ApiError>).kind, "network");
    assertStringIncludes((error as Error).message, "timed out");
  } finally {
    globalThis.fetch = original;
    setRequestTimeoutMs(120_000);
  }
});

test("peerRoutes: the same path is written once for both machines", async () => {
  // The table backs `api` (peer "") and `fed` (a peer id), so the local and
  // proxied spellings of one call cannot drift apart.
  const { api, peerRoutes } = await import("./api-local.ts");
  const seen: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    seen.push(`${init?.method ?? "GET"} ${url}`);
    return Promise.resolve(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as typeof fetch;
  try {
    await api.listModels("p/1");
    await peerRoutes.listModels("peer 1", "p/1");
  } finally {
    globalThis.fetch = original;
  }
  assertEquals(seen[0], "GET /api/providers/p%2F1/models");
  assertEquals(seen[1], "GET /api/fed/peer%201/providers/p%2F1/models");
});

afterAll(() => {
  delete globalThis.__LUMISCA_TOKEN__;
});

import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import type { AcpChild } from "./jsonrpc.ts";
import { catalogFromHandshake, probeAcpHarness } from "./probe.ts";

const encoder = new TextEncoder();

/** A child that answers each JSON-RPC request from a method→result map
 * (or leaves it hanging when the method is missing). */
class ScriptedChild implements AcpChild {
  written: { id: number; method: string; params: unknown }[] = [];
  killed = false;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  private resolveExit!: (code: number) => void;
  constructor(
    private readonly replies: Record<
      string,
      (params: unknown) => unknown | undefined
    >,
  ) {
    this.stdout = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
    });
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }
  readonly stdin = {
    write: (chunk: string): void => {
      for (const line of chunk.split("\n")) {
        if (line.trim() === "") continue;
        const message = JSON.parse(line) as {
          id: number;
          method?: string;
          params?: unknown;
        };
        if (message.method === undefined) continue;
        this.written.push({
          id: message.id,
          method: message.method,
          params: message.params,
        });
        const produce = this.replies[message.method];
        if (produce === undefined) continue;
        const result = produce(message.params);
        if (result === undefined) continue;
        this.controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`,
          ),
        );
      }
    },
    flush: (): void => {},
    end: (): void => {},
  };
  end(): void {
    try {
      this.controller.close();
    } catch {
      // Closed already.
    }
    this.resolveExit(0);
  }
  kill(): void {
    this.killed = true;
    this.end();
  }
}

const HANDSHAKE = {
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: {},
    authMethods: [
      {
        id: "devin-browser",
        name: "Browser sign-in",
        description: "Opens a browser",
      },
    ],
  }),
  "session/new": () => ({
    sessionId: "sess-1",
    modes: {
      currentModeId: "normal",
      availableModes: [
        { id: "normal", name: "Normal" },
        { id: "auto", name: "Auto", description: "Runs without asking" },
      ],
    },
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "auto",
        options: [
          { value: "auto", name: "Auto" },
          {
            value: "speed",
            name: "Speed",
            description: "Fastest",
            _meta: { image: true },
          },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        currentValue: "normal",
        options: [
          { value: "normal", name: "Normal" },
          { value: "auto", name: "Auto" },
        ],
      },
    ],
  }),
};

function spawnOf(child: AcpChild): (command: readonly string[]) => AcpChild {
  return () => child;
}

test("probe runs initialize then session/new and returns the catalog", async () => {
  const child = new ScriptedChild(HANDSHAKE);
  const result = await probeAcpHarness(
    { command: "devin", args: ["acp"], env: {} },
    { spawn: spawnOf(child), cwd: "/tmp/probe-cwd" },
  );
  assertEquals(
    child.written.map((w) => w.method),
    ["initialize", "session/new"],
  );
  const sessionNew = child.written[1]!.params as {
    cwd: string;
    mcpServers: unknown[];
  };
  assertEquals(sessionNew.cwd, "/tmp/probe-cwd");
  assertEquals(sessionNew.mcpServers, []);
  assert(result.ok);
  if (result.ok) {
    assertEquals(
      result.catalog.models.map((m) => m.id),
      ["auto", "speed"],
    );
    assertEquals(result.catalog.models[1]!.image, true);
    assertEquals(
      result.catalog.configOptions.map((o) => o.id),
      ["mode"],
    );
    assertEquals(
      result.catalog.authMethods.map((m) => m.id),
      ["devin-browser"],
    );
    assertEquals(result.catalog.modes?.currentModeId, "normal");
    assertEquals(result.catalog.modes?.availableModes.length, 2);
  }
  assert(child.killed);
});

test("a spawn failure reads as a stored error, not a throw", async () => {
  const result = await probeAcpHarness(
    { command: "missing", args: [], env: {} },
    {
      spawn: () => {
        throw new Error("spawn missing ENOENT");
      },
      cwd: "/tmp/probe-cwd",
    },
  );
  assert(!result.ok);
  if (!result.ok) assert(result.error.includes("ENOENT"));
});

test("a silent agent times out and is killed", async () => {
  const child = new ScriptedChild({});
  const result = await probeAcpHarness(
    { command: "slow", args: [], env: {} },
    { spawn: spawnOf(child), cwd: "/tmp/probe-cwd", timeoutMs: 60 },
  );
  assert(!result.ok);
  if (!result.ok)
    assert(result.error.includes("60") || result.error.length > 0);
  assert(child.killed);
});

test("a child that dies mid-handshake is a probe error", async () => {
  const child = new ScriptedChild({
    initialize: () => ({ protocolVersion: 1 }),
  });
  // stdout already closed: the session/new answer can never arrive.
  child.end();
  const result = await probeAcpHarness(
    { command: "x", args: [], env: {} },
    { spawn: spawnOf(child), cwd: "/tmp/probe-cwd", timeoutMs: 200 },
  );
  assert(!result.ok);
});

// ---- catalogFromHandshake -----------------------------------------------------

test("catalog keeps only the model option's values as models", () => {
  const init = HANDSHAKE.initialize();
  const session = HANDSHAKE["session/new"]();
  const catalog = catalogFromHandshake(init, session);
  assertEquals(
    catalog.models.map((m) => m.id),
    ["auto", "speed"],
  );
  assertEquals(catalog.models[1]!.description, "Fastest");
  assertEquals(
    catalog.configOptions.map((o) => o.id),
    ["mode"],
  );
});

test("grouped option values flatten into one list", () => {
  const catalog = catalogFromHandshake(
    {},
    {
      sessionId: "s",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          options: [
            {
              name: "Anthropic",
              options: [
                { value: "a", name: "A" },
                { value: "b", name: "B" },
              ],
            },
          ],
        },
      ],
    },
  );
  assertEquals(
    catalog.models.map((m) => m.id),
    ["a", "b"],
  );
});

test("the models payload is the fallback when no model option exists", () => {
  const catalog = catalogFromHandshake(
    {},
    {
      sessionId: "s",
      models: {
        availableModels: [
          { modelId: "m1", name: "Model 1" },
          { modelId: "m2", name: "Model 2", description: "Second" },
        ],
      },
    },
  );
  assertEquals(
    catalog.models.map((m) => m.id),
    ["m1", "m2"],
  );
});

test("a session/new without model data yields an empty catalog", () => {
  const catalog = catalogFromHandshake(
    { protocolVersion: 1, authMethods: [] },
    { sessionId: "s" },
  );
  assertEquals(catalog.models, []);
  assertEquals(catalog.configOptions, []);
});

test("a vendor-prefixed image flag still marks the model", () => {
  const catalog = catalogFromHandshake(
    {},
    {
      sessionId: "s",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          options: [
            {
              value: "vis",
              name: "Vision",
              _meta: { "cognition.ai/supportsImages": true },
            },
            {
              value: "plain",
              name: "Plain",
              _meta: { "cognition.ai/supportsImages": false },
            },
          ],
        },
      ],
    },
  );
  assertEquals(catalog.models[0]!.image, true);
  assertEquals(catalog.models[1]!.image, undefined);
});

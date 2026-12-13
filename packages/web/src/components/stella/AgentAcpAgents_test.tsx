import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../../i18n.ts";
import type { AcpAgentView } from "../../types.ts";
import { AcpRow, AgentAcpAgents } from "./AgentAcpAgents.tsx";

function agent(overrides: Partial<AcpAgentView> = {}): AcpAgentView {
  return {
    id: "a1",
    name: "Reviewer",
    command: "npx",
    args: ["-y", "reviewer-acp"],
    envKeys: [],
    permission: "ask",
    timeoutSec: 3600,
    registeredAt: 1,
    auth: "unknown",
    ...overrides,
  };
}

function row(view: AcpAgentView): string {
  initLocale("ja");
  return renderToString(createElement(AcpRow, { agent: view }));
}

test("a verified registration says so", () => {
  assertStringIncludes(row(agent({ auth: "ok" })), "接続確認済み");
});

test("a registration that needs sign-in says so before any failure", () => {
  // Sign-in is the next act the reader can take; a stale handshake failure
  // must not hide it.
  assertStringIncludes(
    row(agent({ auth: "required", lastError: "handshake failed" })),
    "サインインが必要",
  );
});

test("an unchecked registration says it is not verified", () => {
  assertStringIncludes(row(agent({ auth: "unknown" })), "未確認");
});

test("a failed registration says so", () => {
  assertStringIncludes(
    row(agent({ auth: "unknown", lastError: "spawn failed" })),
    "失敗",
  );
});

test("a row shows its command line and permission policy", () => {
  const html = row(agent());
  assertStringIncludes(html, "npx -y reviewer-acp");
  assertStringIncludes(html, "確認して許可");
});

test("a resumable registration carries the capability badge", () => {
  const html = row(
    agent({
      auth: "ok",
      capabilities: { loadSession: false, resume: true },
    }),
  );
  assertStringIncludes(html, "再開対応");
});

test("the panel renders read-only, with no add or remove control", () => {
  // Renders the state before the read lands: the body is mounted by its
  // disclosure, and nothing in it changes the registry.
  initLocale("ja");
  const html = renderToString(createElement(AgentAcpAgents, { agentId: "a1" }));
  assertEquals(html.includes("追加"), false);
  assertEquals(html.includes("削除"), false);
});

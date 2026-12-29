import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../../i18n.ts";
import { ReplyQuote } from "./ReplyQuote.tsx";

test("ReplyQuote: the quote's own words are its accessible name", () => {
  initLocale("ja");
  const html = renderToString(
    createElement(ReplyQuote, {
      replyTo: { role: "assistant", timestamp: 1, text: "回答です" },
      agentName: "Aide",
      onJump: () => {},
    }),
  );
  assertStringIncludes(html, "<button");
  assertStringIncludes(html, "Aide");
  assertStringIncludes(html, "回答です");
  assertEquals(html.includes("aria-label"), false);
});

test("ReplyQuote: without a jump it is drawn as a plain quote", () => {
  initLocale("ja");
  const html = renderToString(
    createElement(ReplyQuote, {
      replyTo: { role: "user", timestamp: 1, text: "" },
      agentName: "Aide",
    }),
  );
  assertEquals(html.includes("<button"), false);
  assertStringIncludes(html, "あなた");
  assertStringIncludes(html, "本文なし");
});

test("ReplyQuote: a nameless agent falls back to the agent word", () => {
  initLocale("ja");
  const html = renderToString(
    createElement(ReplyQuote, {
      replyTo: { role: "assistant", timestamp: 1, text: "回答です" },
      agentName: "",
      onJump: () => {},
    }),
  );
  assertStringIncludes(html, "エージェント");
  assertStringIncludes(html, "回答です");
});

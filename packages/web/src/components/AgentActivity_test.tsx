import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../i18n.ts";
import { AgentActivity } from "./AgentActivity.tsx";

/**
 * The line above a running turn's work log.
 *
 * What is pinned here is the shape the swap relies on: the text sits in its
 * own node, so the incoming line can animate in while the outgoing one is
 * still there. The catalogue's default language is Japanese, which is the
 * text these assertions read.
 */

function draw(props: { running: boolean; thinking?: boolean }): string {
  initLocale("ja");
  return renderToString(
    createElement(AgentActivity, {
      startedAt: Date.now() - 3000,
      endedAt: props.running ? undefined : Date.now(),
      running: props.running,
      thinking: props.thinking ?? false,
      expanded: false,
      expandable: false,
      onToggle: () => {},
    }),
  );
}

test("AgentActivity: the label is a line of its own inside the header", () => {
  // The swap needs a node to animate; a bare text child of the button could
  // not be replaced without replacing the whole header.
  const html = draw({ running: true });
  assertStringIncludes(html, 'class="activity-status"');
  assertStringIncludes(html, 'class="activity-status-text"');
  assertStringIncludes(html, 'data-enter="true"');
  assertStringIncludes(html, "作業中");
  // The first paint has nothing to replace.
  assertEquals(html.includes("data-exit"), false);
});

test("AgentActivity: thinking is said with the shimmer on the whole line", () => {
  // The mask stays on the wrapper: the two text nodes cross separately, and a
  // shimmer on the node that carries the arrival animation would be the same
  // property twice.
  const html = draw({ running: true, thinking: true });
  assertStringIncludes(html, 'class="activity-status agent-activity-thinking"');
  assertStringIncludes(html, "考え中…");
});

test("AgentActivity: a finished turn says so and stops shimmering", () => {
  const html = draw({ running: false });
  assertStringIncludes(html, "作業完了");
  assertEquals(html.includes("agent-activity-thinking"), false);
});

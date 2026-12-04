import { test } from "bun:test";
import { createTranslator } from "@lumisca/core/shared";
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  type DiagramRenderer,
  hydrateMermaid,
  sanitizeMermaidSvg,
} from "./mermaid.ts";

const T = createTranslator("en");

/** A drawn diagram, as mermaid writes one. */
function svg(body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}</svg>`;
}

test("sanitizeMermaidSvg: nothing in the drawing can run", () => {
  const clean = sanitizeMermaidSvg(
    svg(
      "<script>alert(1)</script>" +
        '<rect width="1" height="1" onload="alert(2)" onclick=\'alert(3)\' />' +
        '<a href="javascript:alert(4)"><text>x</text></a>' +
        "<foreignObject><div>raw html</div></foreignObject>",
    ),
  );
  assertEquals(clean.includes("<script"), false);
  assertEquals(clean.includes("onload"), false);
  assertEquals(clean.includes("onclick"), false);
  assertEquals(clean.includes("javascript:"), false);
  assertEquals(clean.includes("<foreignObject"), false);
  // The drawing itself is kept.
  assertStringIncludes(clean, "<rect");
});

test("sanitizeMermaidSvg: styles and geometry stay", () => {
  const clean = sanitizeMermaidSvg(
    svg('<style>#a .node{fill:#fff}</style><rect class="node" width="1" />'),
  );
  assertStringIncludes(clean, "<style>");
  assertStringIncludes(clean, "<rect");
});

interface FakeFigure {
  dataset: Record<string, string>;
  stage: { innerHTML: string };
  querySelector(selector: string): unknown;
}

function figure(source: string): FakeFigure {
  const node = {
    dataset: {} as Record<string, string>,
    stage: { innerHTML: "" },
    querySelector(selector: string) {
      if (selector === ".md-mermaid-stage") return node.stage;
      if (selector === "pre > code") return { textContent: source };
      return null;
    },
  };
  return node;
}

/** Wait for the queue: a drawing settles on the microtask queue, not on the
 * call that asked for it. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("hydrateMermaid: a figure is drawn once and keeps its source", async () => {
  const drawn = figure("flowchart TD\nA-->B");
  const root = { querySelectorAll: () => [drawn] };
  const calls: string[] = [];
  const render: DiagramRenderer = async (source) => {
    calls.push(source);
    return svg('<rect width="1" height="1" />');
  };
  hydrateMermaid(root as unknown as ParentNode, T, { render, theme: "light" });
  await settle();
  assertStringIncludes(drawn.stage.innerHTML, "<rect");
  assertEquals(drawn.dataset.mermaidState, "rendered");
  assertEquals(drawn.dataset.mermaidTheme, "light");
  // A second pass leaves a drawn figure alone.
  hydrateMermaid(root as unknown as ParentNode, T, { render, theme: "light" });
  await settle();
  assertEquals(calls.length, 1);
  // Another theme redraws it.
  hydrateMermaid(root as unknown as ParentNode, T, { render, theme: "dark" });
  await settle();
  assertEquals(calls.length, 2);
  assertEquals(drawn.dataset.mermaidTheme, "dark");
});

test("hydrateMermaid: a source mermaid rejects keeps the code and says why", async () => {
  const failed = figure("flowchart TD\nA-->");
  const root = { querySelectorAll: () => [failed] };
  const render: DiagramRenderer = () =>
    Promise.reject(new Error("Parse error on line 2"));
  hydrateMermaid(root as unknown as ParentNode, T, { render, theme: "light" });
  await settle();
  assertEquals(failed.dataset.mermaidState, "error");
  assertStringIncludes(failed.stage.innerHTML, "Could not draw the diagram");
  assertStringIncludes(failed.stage.innerHTML, "Parse error on line 2");
});

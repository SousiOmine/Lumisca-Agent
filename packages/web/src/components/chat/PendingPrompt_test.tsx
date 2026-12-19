import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../../i18n.ts";
import { PendingPrompt } from "./PendingPrompt.tsx";

function render(props: Parameters<typeof PendingPrompt>[0]): string {
  initLocale("ja");
  return renderToString(createElement(PendingPrompt, props));
}

test("PendingPrompt: draws the words and local pictures at once", () => {
  const html = render({
    text: "これを見て",
    images: [
      {
        data: "data:image/png;base64,AAAA",
        mimeType: "image/png",
        name: "shot.png",
      },
    ],
  });
  assertStringIncludes(html, "これを見て");
  assertStringIncludes(html, 'src="data:image/png;base64,AAAA"');
  assertStringIncludes(html, 'data-pending="true"');
  assertStringIncludes(html, 'aria-busy="true"');
  // No server timestamp yet, so no rewind or copy action is offered.
  assertEquals(html.includes("msg-action-btn"), false);
});

test("PendingPrompt: a mode prompt carries its badge", () => {
  const html = render({ text: "計画を立てて", images: [], modeLabel: "Plan" });
  assertStringIncludes(html, "計画を立てて");
  assertStringIncludes(html, "msg-mode-badge");
  assertStringIncludes(html, "Plan");
});

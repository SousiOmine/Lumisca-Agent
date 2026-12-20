import { test } from "bun:test";
import { assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { ModelSelection } from "./ModelSelection.tsx";

test("model selection shows the title, search and an initially empty choice", () => {
  const html = renderToString(
    createElement(ModelSelection, {
      providerId: "anthropic",
      onBack: () => {},
      onDone: () => {},
    }),
  );
  assertStringIncludes(html, "有効にするモデルを選択");
  assertStringIncludes(html, "モデルを検索");
  assertStringIncludes(html, "0件を有効にする");
  assertStringIncludes(html, "後で選ぶ");
  assertStringIncludes(html, "disabled");
});

import { test } from "bun:test";
import { assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { Select } from "./Select.tsx";

test("Select: the trigger reserves the width of its widest option", () => {
  const html = renderToString(
    createElement(Select<string>, {
      label: "Preference option",
      value: "throughput",
      options: [
        { value: "", label: "指定しない" },
        { value: "price", label: "価格" },
        { value: "throughput", label: "速度" },
      ],
      onChange: () => {},
    }),
  );
  assertStringIncludes(html, 'class="select-value-label">速度<');
  for (const label of ["指定しない", "価格", "速度"]) {
    assertStringIncludes(
      html,
      `aria-hidden="true" class="select-value-probe">${label}<`,
    );
  }
});

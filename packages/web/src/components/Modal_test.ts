/**
 * The shared dialog shell. Its backdrop is the one way out that a dialog does
 * not ask for, so what counts as a click outside matters here.
 *
 * This module runs in a renderer without a DOM, so the handlers cannot be
 * fired; the regression it guards is read from the source instead.
 */
import { test } from "bun:test";
import * as fsSync from "node:fs";
import { assertStringIncludes } from "@std/assert";

const source = fsSync.readFileSync(
  new URL("./Modal.tsx", import.meta.url),
  "utf8",
);

test("Modal: only a press that began on the backdrop dismisses the dialog", () => {
  // Regression: selecting text in a field and letting go over the backdrop
  // closed the dialog mid-selection. The browser dispatches that click on the
  // backdrop, because it is the nearest common ancestor of the press and the
  // release, so the click alone cannot tell it from a click outside. The
  // press is recorded where it landed, and the click consults it first.
  assertStringIncludes(source, "onPointerDown=");
  assertStringIncludes(source, "event.target === event.currentTarget");
  assertStringIncludes(source, "const pressOnBackdrop = useRef(false);");
  assertStringIncludes(source, "if (!pressOnBackdrop.current) return;");
  assertStringIncludes(source, "requestClose();");
});

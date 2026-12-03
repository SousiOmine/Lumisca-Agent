import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import { acpPermissionText, permissionDetailOf } from "./permission.ts";

test("a toolCall title wins over the derived text", () => {
  assertEquals(
    acpPermissionText(
      { title: "Run the build?", kind: "execute", rawInput: { command: "rm" } },
      "en",
    ),
    "Run the build?",
  );
});

test("an execute kind names the command from rawInput", () => {
  assertEquals(
    acpPermissionText(
      { kind: "execute", rawInput: { command: "rm -rf build" } },
      "en",
    ),
    "Permission to run: rm -rf build",
  );
  assertEquals(
    acpPermissionText(
      { kind: "execute", rawInput: { command: "rm -rf build" } },
      "ja",
    ),
    "実行の許可: rm -rf build",
  );
});

test("other kinds map to their own action names", () => {
  const cases: Array<[string, string]> = [
    ["edit", "Permission to edit: /tmp/a.ts"],
    ["delete", "Permission to delete: /tmp/a.ts"],
    ["read", "Permission to read: /tmp/a.ts"],
    ["unknown-kind", "Permission to act: /tmp/a.ts"],
  ];
  for (const [kind, expected] of cases) {
    assertEquals(
      acpPermissionText({ kind, rawInput: { file_path: "/tmp/a.ts" } }, "en"),
      expected,
      kind,
    );
  }
});

test("no detail and no title falls back to the generic ask", () => {
  assertEquals(
    acpPermissionText({ kind: "execute" }, "en"),
    "The agent asks for permission.",
  );
  assertEquals(acpPermissionText({}, "en"), "The agent asks for permission.");
  assertEquals(
    acpPermissionText(undefined, "en"),
    "The agent asks for permission.",
  );
});

test("permissionDetailOf picks the first usable field and flattens it", () => {
  assertEquals(permissionDetailOf({ command: "echo\nhi" }), "echo hi");
  assertEquals(permissionDetailOf({ path: "/tmp/x" }), "/tmp/x");
  assertEquals(permissionDetailOf({ command: "   " }), "");
  assertEquals(permissionDetailOf("nope"), "");
  assertEquals(permissionDetailOf({}), "");
});

test("the detail is capped at 120 chars", () => {
  const detail = permissionDetailOf({ command: `x ${"a".repeat(200)}` });
  assertEquals(detail.length, 121); // 120 + the ellipsis
  assert(detail.endsWith("…"));
});

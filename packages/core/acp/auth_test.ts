import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import {
  authStatusCommandOf,
  checkAcpAuth,
  classifyAuthOutput,
  isAuthFailure,
  signInCommandOf,
} from "./auth.ts";

test("authStatusCommandOf prefers the stored command line", () => {
  assertEquals(
    authStatusCommandOf({ command: "agent", authStatus: ["agent", "whoami"] }),
    ["agent", "whoami"],
  );
});

test("authStatusCommandOf defaults to <command> auth status for devin", () => {
  assertEquals(authStatusCommandOf({ command: "devin", authStatus: [] }), [
    "devin",
    "auth",
    "status",
  ]);
  assertEquals(authStatusCommandOf({ command: "/usr/local/bin/devin" }), [
    "/usr/local/bin/devin",
    "auth",
    "status",
  ]);
  // A non-devin harness with no configured line has nothing to run.
  assertEquals(authStatusCommandOf({ command: "agent" }), undefined);
});

test("signInCommandOf names devin's manual-token flow", () => {
  assertEquals(
    signInCommandOf({ command: "devin" }),
    "devin auth login --force-manual-token-flow",
  );
  assertEquals(signInCommandOf({ command: "agent" }), "agent auth login");
});

test("classifyAuthOutput reads devin's Not logged in as signed-out", () => {
  assertEquals(
    classifyAuthOutput("Not logged in.\n", "", 0).state,
    "signed-out",
  );
  // The wording also counts on stderr or a nonzero exit.
  assertEquals(
    classifyAuthOutput("", "not authenticated", 1).state,
    "signed-out",
  );
});

test("classifyAuthOutput treats other success output as signed-in", () => {
  const check = classifyAuthOutput("user: a@b.c\norgs: x\n", "", 0);
  assertEquals(check.state, "signed-in");
  assertEquals(check.detail, "user: a@b.c");
  // Nothing recognizable and nothing printed is unknown, never guessed.
  assertEquals(classifyAuthOutput("", "", 0).state, "unknown");
  assertEquals(classifyAuthOutput("", "", 1).state, "unknown");
});

test("checkAcpAuth runs the configured command on the host", async () => {
  const auth = await checkAcpAuth({
    command: "bun",
    authStatus: ["bun", "-e", "console.log('Not logged in.')"],
  });
  assertEquals(auth.state, "signed-out");
  assertEquals(auth.detail, "Not logged in.");
  assert(auth.checkedAt > 0);
});

test("checkAcpAuth reports unknown for a command it cannot spawn", async () => {
  const auth = await checkAcpAuth({
    command: "agent",
    authStatus: ["definitely-not-a-real-binary-xyz"],
  });
  assertEquals(auth.state, "unknown");
});

test("isAuthFailure matches auth wording but not look-alikes", () => {
  for (const text of [
    "Error: authentication required",
    "401 Unauthorized",
    "You are not logged in",
    "please run auth login first",
    "sign-in needed",
  ]) {
    assert(isAuthFailure(text), text);
  }
  for (const text of [
    "the author of the file changed",
    "session not found",
    "spawn agent ENOENT",
    "protocol version mismatch",
  ]) {
    assert(!isAuthFailure(text), text);
  }
});

test("authStatusCommandOf recognises devin behind a windows path", () => {
  assertEquals(
    authStatusCommandOf({ command: "C:\\Users\\x\\bin\\devin.exe" }),
    ["C:\\Users\\x\\bin\\devin.exe", "auth", "status"],
  );
  assertEquals(authStatusCommandOf({ command: "C:/Users/x/bin/devin.exe" }), [
    "C:/Users/x/bin/devin.exe",
    "auth",
    "status",
  ]);
  // A unix full path keeps working, and a devin-named shim of another
  // flavour (devin-next) still does not count.
  assertEquals(authStatusCommandOf({ command: "/opt/devin" }), [
    "/opt/devin",
    "auth",
    "status",
  ]);
  assertEquals(authStatusCommandOf({ command: "devin-next" }), undefined);
});

test("signInCommandOf keeps the manual-token flow for a windows devin path", () => {
  assertEquals(
    signInCommandOf({ command: "C:\\Users\\x\\bin\\devin.exe" }),
    "C:\\Users\\x\\bin\\devin.exe auth login --force-manual-token-flow",
  );
});

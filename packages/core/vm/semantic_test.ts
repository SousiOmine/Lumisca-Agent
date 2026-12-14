import { test } from "bun:test";
import { assert, assertEquals } from "@std/assert";
import { CoreError } from "../errors.ts";
import type { Tool } from "../ports/tool.ts";
import type { VmExec, VmExecOptions } from "./container.ts";
import { createVmSemanticTools } from "./semantic.ts";

/**
 * The semantic tools are a slim layer: they build one helper request, run it
 * through the machine's exec seam, and turn the JSON answer into a result
 * sentence. What is worth pinning is exactly that translation — which request
 * reaches the helper, and what the agent reads back — because the helper
 * itself runs in the machine and is tested by using it.
 */

/** An exec seam that answers with a scripted helper response. */
function helper(
  answer: unknown,
  options: { exitCode?: number; stderr?: string } = {},
): { run: VmExec; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: (command: readonly string[], _options: VmExecOptions) => {
      calls.push(command.join(" "));
      return Promise.resolve({
        exitCode: options.exitCode ?? 0,
        stdout: typeof answer === "string" ? answer : JSON.stringify(answer),
        stderr: options.stderr ?? "",
        truncated: false,
        timedOut: false,
      });
    },
  };
}

function toolsFor(
  answer: unknown,
  options: { exitCode?: number; stderr?: string } = {},
) {
  const scripted = helper(answer, options);
  return {
    tools: createVmSemanticTools({ exec: scripted.run }),
    calls: scripted.calls,
  };
}

/** One tool by name: the family's order is not the contract. */
function named(tools: Tool[], name: string): Tool {
  const found = tools.find((tool) => tool.name === name);
  assert(found !== undefined, `missing ${name}`);
  return found;
}

/** The request the helper received, as an object. */
function requestOf(call: string): Record<string, unknown> {
  const quoted = call.slice(call.indexOf("a11y.py") + "a11y.py".length).trim();
  return JSON.parse(quoted) as Record<string, unknown>;
}

/** Run a tool and return the error message it refused with. */
async function refusal(tool: Tool, args: unknown): Promise<CoreError> {
  try {
    await tool.execute("1", args as never, undefined);
  } catch (error) {
    assert(error instanceof CoreError, String(error));
    return error;
  }
  throw new Error("the tool did not refuse");
}

// --- the three tools exist --------------------------------------------------

test("vm semantic: the five tools carry the names the prompt keys on", () => {
  const { tools } = toolsFor({});
  assertEquals(
    tools.map((tool) => tool.name),
    ["vm_windows", "vm_find", "vm_tree", "vm_do", "vm_wait"],
  );
});

// --- vm_find ----------------------------------------------------------------

test("vm_find asks the helper for the filters it was given", async () => {
  const { tools, calls } = toolsFor({
    snapshot: "s12345",
    complete: true,
    matches: [
      {
        ref: "@s12345:e7",
        role: "push button",
        name: "Save",
        text: "",
        states: ["enabled"],
        actions: ["press", "showContextMenu"],
        bounds: { x: 10, y: 20, width: 60, height: 24 },
      },
    ],
  });
  const find = named(tools, "vm_find");
  const result = await find.execute(
    "1",
    { app: "chromium", role: "push button", name: "Save" },
    undefined,
  );
  const request = requestOf(calls[0]!);
  assertEquals(request.command, "find");
  assertEquals(request.app, "chromium");
  assertEquals(request.role, "push button");
  assertEquals(request.name, "Save");
  // Actionable by default: the answer is meant to be acted on.
  assertEquals(request.actionable, true);

  const text = result.content[0];
  assert(text?.type === "text");
  // The ref is the first thing the agent needs, so it leads the line.
  assert(text.text.includes("@s12345:e7 push button"), text.text);
  assert(text.text.includes('"Save"'), text.text);
  // `showContextMenu` is on nearly every web node; reporting it would bury
  // the action that matters.
  assert(text.text.includes("actions: press"), text.text);
  assert(!text.text.includes("showContextMenu"), text.text);
});

test("vm_find reads a window without filters when asked to", async () => {
  const { tools, calls } = toolsFor({ snapshot: "s1", matches: [] });
  const find = named(tools, "vm_find");
  // `actionable: "no"` is how a caller asks for static text as well.
  await refusal(find, { app: "chromium", actionable: "no" });
  const request = requestOf(calls[0]!);
  assertEquals(request.actionable, false);
});

test("vm_find reports the roles a window does have when nothing matches", async () => {
  // A mistyped role and an empty window read the same unless the miss says
  // what IS there.
  const { tools } = toolsFor({
    snapshot: "s1",
    matches: [],
    roles_present: ["push button", "entry", "label"],
  });
  const find = named(tools, "vm_find");
  const error = await refusal(find, {
    app: "chromium",
    role: "textbox",
    name: "Email",
  });
  assertEquals(error.kind, "not_found");
  assert(error.message.includes("textbox"), error.message);
  assert(error.message.includes("Roles present"), error.message);
  assert(error.message.includes("entry"), error.message);
});

test("vm_find marks a truncated walk instead of implying it saw everything", async () => {
  const { tools } = toolsFor({
    snapshot: "s1",
    complete: false,
    matches: [
      {
        ref: "@s1:e2",
        role: "entry",
        name: "Name",
        text: "",
        states: ["enabled"],
        actions: [],
        bounds: null,
      },
    ],
  });
  const find = named(tools, "vm_find");
  const result = await find.execute("1", { app: "chromium" }, undefined);
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("larger than the walk budget"), text.text);
});

test("vm_find spells out a disabled control", async () => {
  const { tools } = toolsFor({
    snapshot: "s1",
    matches: [
      {
        ref: "@s1:e9",
        role: "push button",
        name: "Submit",
        text: "",
        states: ["focused"],
        actions: ["press"],
        bounds: { x: 0, y: 0, width: 10, height: 10 },
      },
    ],
  });
  const find = named(tools, "vm_find");
  const result = await find.execute("1", { app: "chromium" }, undefined);
  const text = result.content[0];
  assert(text?.type === "text");
  // `enabled` absent is how this bus reports a disabled control; a click on a
  // greyed-out button must not look like a tool bug.
  assert(text.text.includes("[disabled, focused]"), text.text);
});

// --- vm_do ------------------------------------------------------------------

test("vm_do sends the action and reports what was read back", async () => {
  const { tools, calls } = toolsFor({
    ok: true,
    delivery: "delivered_verified",
    after: { name: "Saved", text: "", states: ["enabled"] },
  });
  const action = named(tools, "vm_do");
  const result = await action.execute(
    "1",
    { ref: "@s1:e4", action: "click" },
    undefined,
  );
  const request = requestOf(calls[0]!);
  assertEquals(request.command, "do");
  assertEquals(request.ref, "@s1:e4");
  assertEquals(request.action, "click");

  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("delivered_verified"), text.text);
  assert(!text.text.includes("may act twice"), text.text);
});

test("vm_do warns before an unverified action is repeated", async () => {
  // `delivered_unverified` means the app accepted the action but nothing
  // readable changed. Repeating a click is how a form submits twice.
  const { tools } = toolsFor({
    ok: true,
    delivery: "delivered_unverified",
    after: {},
  });
  const action = named(tools, "vm_do");
  const result = await action.execute(
    "1",
    { ref: "@s1:e4", action: "click" },
    undefined,
  );
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("delivered_unverified"), text.text);
  assert(text.text.includes("may act twice"), text.text);
});

test("vm_do passes set_value, select and key through", async () => {
  const { tools, calls } = toolsFor({
    ok: true,
    delivery: "delivered_verified",
  });
  const action = named(tools, "vm_do");
  await action.execute(
    "1",
    { ref: "@s1:e1", action: "set_value", value: "a@example.com" },
    undefined,
  );
  await action.execute(
    "1",
    { ref: "@s1:e2", action: "select", value: "Blue" },
    undefined,
  );
  await action.execute(
    "1",
    { ref: "@s1:e3", action: "key", key: "ctrl+a" },
    undefined,
  );
  const requests = calls.map(requestOf);
  assertEquals(requests[0]!.value, "a@example.com");
  assertEquals(requests[1]!.value, "Blue");
  assertEquals(requests[2]!.key, "ctrl+a");
});

test("vm_do refuses a missing argument before calling the machine", async () => {
  const { tools, calls } = toolsFor({ ok: true });
  const action = named(tools, "vm_do");
  const value = await refusal(action, { ref: "@s1:e1", action: "set_value" });
  assert(value.message.includes("text to write"), value.message);
  const select = await refusal(action, { ref: "@s1:e1", action: "select" });
  assert(select.message.includes("option's name"), select.message);
  const key = await refusal(action, { ref: "@s1:e1", action: "key" });
  assert(key.message.includes("key name"), key.message);
  const scroll = await refusal(action, { ref: "@s1:e1", action: "scroll" });
  assert(scroll.message.includes("vertical or horizontal"), scroll.message);
  const unknown = await refusal(action, { ref: "@s1:e1", action: "teleport" });
  assert(unknown.message.includes("one of"), unknown.message);
  // None of those reached the machine.
  assertEquals(calls.length, 0);
});

test("vm_do says when a check found the box already set", async () => {
  const { tools } = toolsFor({
    ok: true,
    unchanged: true,
    states: ["checked"],
  });
  const action = named(tools, "vm_do");
  const result = await action.execute(
    "1",
    { ref: "@s1:e6", action: "check" },
    undefined,
  );
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("already"), text.text);
});

// --- vm_wait ----------------------------------------------------------------

test("vm_wait passes a plain delay through", async () => {
  const { tools, calls } = toolsFor({ ok: true, waited_ms: 500 });
  const wait = named(tools, "vm_wait");
  const result = await wait.execute("1", { ms: 500 }, undefined);
  const request = requestOf(calls[0]!);
  assertEquals(request.ms, 500);
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("500"), text.text);
});

test("vm_wait turns the filters into a condition", async () => {
  const { tools, calls } = toolsFor({
    ok: true,
    present: true,
    waited_ms: 120,
  });
  const wait = named(tools, "vm_wait");
  const result = await wait.execute(
    "1",
    { app: "chromium", text: "Thank you", timeout_ms: 3000 },
    undefined,
  );
  const request = requestOf(calls[0]!);
  assertEquals(request.app, "chromium");
  assertEquals(request.text, "Thank you");
  assertEquals(request.timeout_ms, 3000);
  // `gone` defaults to waiting for presence.
  assertEquals(request.gone, undefined);
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("present"), text.text);
});

test("vm_wait supports waiting for something to disappear", async () => {
  const { tools, calls } = toolsFor({
    ok: true,
    present: false,
    waited_ms: 40,
  });
  const wait = named(tools, "vm_wait");
  await wait.execute(
    "1",
    { app: "chromium", role: "push button", name: "Cancel", gone: "yes" },
    undefined,
  );
  assertEquals(requestOf(calls[0]!).gone, true);
});

test("vm_wait refuses an app with no condition and a condition with no app", async () => {
  const { tools, calls } = toolsFor({ ok: true });
  const wait = named(tools, "vm_wait");
  const noCondition = await refusal(wait, { app: "chromium" });
  assert(noCondition.message.includes("role, name, text"), noCondition.message);
  const noApp = await refusal(wait, { name: "Save" });
  assert(noApp.message.includes("ms"), noApp.message);
  assertEquals(calls.length, 0);
});

// --- the helper's own failures ----------------------------------------------

test("a helper error reaches the agent as the sentence it wrote", async () => {
  // The helper's messages name what happened inside the machine ("the element
  // is gone"), which is what the agent bases its next move on.
  const { tools } = toolsFor({
    error: "the element @s1:e4 is gone: the window changed. Run find again.",
  });
  const action = named(tools, "vm_do");
  const error = await refusal(action, { ref: "@s1:e4", action: "click" });
  assertEquals(error.kind, "invalid");
  assert(error.message.includes("the element @s1:e4 is gone"), error.message);
});

test("a helper that never ran is reported as the machine's problem", async () => {
  // Empty stdout means the helper did not get as far as writing its own
  // answer: a missing interpreter or package, not a missing element.
  const { tools } = toolsFor("", {
    exitCode: 1,
    stderr: "python3: can't open file '/usr/local/lib/lumisca/a11y.py'",
  });
  const find = named(tools, "vm_find");
  const error = await refusal(find, { app: "chromium" });
  assertEquals(error.kind, "unavailable");
  assert(error.message.includes("helper could not run"), error.message);
  assert(error.message.includes("a11y.py"), error.message);
});

test("a helper that answers non-JSON is reported, not parsed loosely", async () => {
  const { tools } = toolsFor("Traceback (most recent call last): ...");
  const find = named(tools, "vm_find");
  const error = await refusal(find, { app: "chromium" });
  assertEquals(error.kind, "unavailable");
  assert(error.message.includes("not"), error.message);
});

// --- windows and tree -------------------------------------------------------

test("vm_windows lists the windows and the ids the other tools take", async () => {
  const { tools, calls } = toolsFor({
    app: "chromium",
    count: 2,
    windows: [
      {
        id: "w1",
        name: "Inbox",
        role: "frame",
        bounds: { x: 0, y: 0, width: 1280, height: 770 },
        states: ["enabled"],
        active: true,
      },
      {
        id: "w2",
        name: "Save As",
        role: "dialog",
        bounds: { x: 340, y: 220, width: 600, height: 400 },
        states: ["enabled"],
        active: false,
      },
    ],
  });
  const windows = named(tools, "vm_windows");
  const result = await windows.execute("1", { app: "chromium" }, undefined);
  assertEquals(requestOf(calls[0]!).command, "windows");
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes('w1 frame "Inbox"'), text.text);
  assert(text.text.includes("[active]"), text.text);
  assert(text.text.includes('w2 dialog "Save As"'), text.text);
  assert(text.text.includes("Pass an id"), text.text);
});

test("vm_find scopes to one window and says where a match came from", async () => {
  const { tools, calls } = toolsFor({
    snapshot: "s1",
    window: { id: "w2", name: "Save As" },
    complete: true,
    matches: [
      {
        ref: "@s1:e3",
        role: "push button",
        name: "Save",
        text: "",
        states: ["enabled"],
        actions: ["press"],
        bounds: { x: 1, y: 2, width: 3, height: 4 },
        window: "w2",
        window_name: "Save As",
      },
    ],
  });
  const find = named(tools, "vm_find");
  const result = await find.execute(
    "1",
    { app: "chromium", window: "w2", name: "Save" },
    undefined,
  );
  assertEquals(requestOf(calls[0]!).window, "w2");
  const text = result.content[0];
  assert(text?.type === "text");
  // The header names the scope, and the match names its window.
  assert(text.text.includes('window w2 "Save As"'), text.text);
  assert(text.text.includes('in w2 "Save As"'), text.text);
});

test("vm_tree marks added and changed rows, and keeps removed ones", async () => {
  const { tools, calls } = toolsFor({
    app: "chromium",
    snapshot: "s2",
    window: { id: "w1", name: "Inbox" },
    complete: true,
    truncated: false,
    count: 2,
    added: 1,
    changed: 1,
    removed: 1,
    since: "@s1",
    since_status: "ok",
    no_change: false,
    rows: [
      {
        index: 0,
        depth: 0,
        role: "frame",
        name: "Inbox",
        text: "",
        states: ["enabled"],
        ref: null,
        change: "added",
      },
      {
        index: 1,
        depth: 1,
        role: "push button",
        name: "Save",
        text: "",
        states: ["enabled"],
        ref: "@s2:e1",
        change: "changed",
      },
    ],
    removed_rows: [
      { depth: 1, role: "label", name: "Unsaved", text: "", states: [] },
    ],
  });
  const tree = named(tools, "vm_tree");
  const result = await tree.execute(
    "1",
    { app: "chromium", window: "w1", since: "@s1" },
    undefined,
  );
  const request = requestOf(calls[0]!);
  assertEquals(request.command, "tree");
  assertEquals(request.window, "w1");
  assertEquals(request.since, "@s1");
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("Changes since @s1"), text.text);
  assert(text.text.includes("+ [0] frame"), text.text);
  assert(text.text.includes("~   [1] push button"), text.text);
  assert(text.text.includes("@s2:e1"), text.text);
  assert(text.text.includes('- label "Unsaved"'), text.text);
});

test("vm_tree says when nothing changed instead of repeating the tree", async () => {
  const { tools } = toolsFor({
    app: "chromium",
    snapshot: "s2",
    complete: true,
    truncated: false,
    count: 0,
    added: 0,
    changed: 0,
    removed: 0,
    since: "@s1",
    since_status: "ok",
    no_change: true,
    rows: [],
    removed_rows: [],
  });
  const tree = named(tools, "vm_tree");
  const result = await tree.execute(
    "1",
    { app: "chromium", since: "@s1" },
    undefined,
  );
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("No change since @s1"), text.text);
});

// --- richer waits -----------------------------------------------------------

test("vm_wait passes value and state conditions through", async () => {
  const { tools, calls } = toolsFor({
    ok: true,
    present: true,
    count: 2,
    waited_ms: 120,
  });
  const wait = named(tools, "vm_wait");
  const result = await wait.execute(
    "1",
    {
      app: "chromium",
      window: "w1",
      value_contains: "Thank",
      enabled: "yes",
      checked: "yes",
      selected: "no",
      count: 2,
      timeout_ms: 3000,
    },
    undefined,
  );
  const request = requestOf(calls[0]!);
  assertEquals(request.window, "w1");
  assertEquals(request.value_contains, "Thank");
  assertEquals(request.enabled, true);
  assertEquals(request.checked, true);
  assertEquals(request.selected, false);
  assertEquals(request.count, 2);
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("2 matches"), text.text);
});

test("vm_wait answers a timeout instead of failing the call", async () => {
  const { tools } = toolsFor({
    ok: false,
    timed_out: true,
    count: 3,
    waited_ms: 5000,
    roles_present: ["push button", "entry"],
  });
  const wait = named(tools, "vm_wait");
  const result = await wait.execute(
    "1",
    { app: "chromium", name: "Never", timeout_ms: 5000 },
    undefined,
  );
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("Timed out"), text.text);
  assert(text.text.includes("3 matches"), text.text);
  assert(text.text.includes("Roles present"), text.text);
});

test("vm_wait with timeout_ms 0 checks once without waiting", async () => {
  const { tools, calls } = toolsFor({
    ok: false,
    timed_out: true,
    count: 0,
    waited_ms: 0,
  });
  const wait = named(tools, "vm_wait");
  const result = await wait.execute(
    "1",
    { app: "chromium", name: "Save", timeout_ms: 0 },
    undefined,
  );
  assertEquals(requestOf(calls[0]!).timeout_ms, 0);
  const text = result.content[0];
  assert(text?.type === "text");
  assert(text.text.includes("Timed out"), text.text);
});

test("vm_wait refuses gone together with count", async () => {
  const { tools, calls } = toolsFor({ ok: true });
  const wait = named(tools, "vm_wait");
  const error = await refusal(wait, {
    app: "chromium",
    name: "Save",
    gone: "yes",
    count: 2,
  });
  assert(error.message.includes("gone and count"), error.message);
  assertEquals(calls.length, 0);
});

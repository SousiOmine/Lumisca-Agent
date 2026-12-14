/**
 * The stella machine's semantic tools: `vm_windows`, `vm_find`, `vm_tree`,
 * `vm_do` and `vm_wait`.
 *
 * The screen tools (`vm_screenshot` / `vm_act`) work in pixels: the model
 * reads a position off an image and hands it back. That is the only way to
 * drive something with no widget model — a canvas, a game, a custom-drawn
 * surface — and it is a poor way to press a button: the click lands on
 * whatever occupies that pixel, which may not be the control the picture was
 * read from, and the result says only "clicked at (x, y)".
 *
 * These tools address the machine's widgets by what they ARE. An
 * element found by role and name is the element acted on, or the action
 * fails; a result carries the state that was read back, so "the click did
 * nothing" is visible rather than assumed. None of it moves the pointer: the
 * toolkit's own action is what runs, so the user watching the screen through
 * VNC does not see their cursor jump.
 *
 * THE TREE IS READ INSIDE THE MACHINE. Everything here is one `podman exec`
 * of a Python helper (`vm/container/a11y.py`) that walks AT-SPI and
 * prints one JSON object; this layer parses that and turns it into a tool
 * result. The helper is where the platform knowledge lives (roles, actions,
 * the keyboard fallback for a web field), because the tree is only reachable
 * from inside.
 *
 * REFS ARE SNAPSHOTS. `vm_find` and `vm_tree` answer refs like `@s12345:e7`;
 * `vm_do` acts on one and the helper refuses a ref whose element no longer
 * matches the role and name it was found under. That is the contract the
 * agent is told: read, act, and read again when the window changed.
 *
 * A TREE CAN BE DIFFED. `vm_tree` writes the rows it returned, and a later
 * read with `since` compares against them and answers only the added, changed
 * and removed rows. Re-reading a window that barely moved costs a few lines
 * instead of the whole tree.
 */
import { CoreError } from "../errors.ts";
import {
  integer,
  object,
  optional,
  string,
  type Tool,
  type ToolResult,
} from "../ports/tool.ts";
import { requireOneOf } from "../ports/validate.ts";
import {
  TOOL_VM_DO,
  TOOL_VM_FIND,
  TOOL_VM_TREE,
  TOOL_VM_WAIT,
  TOOL_VM_WINDOWS,
} from "../shared/mod.ts";
import type { VmExec } from "./container.ts";
import { VM_A11Y_HELPER } from "./contract.ts";

/** One helper call is a `podman exec` into a machine that is already running;
 * a walk of a large window is the slow case. */
const HELPER_TIMEOUT_MS = 60_000;
/** The helper's answer is a JSON tree of one window; this bounds a runaway
 * (a walk of an enormous table) without cutting a real one. */
const HELPER_OUTPUT_LIMIT = 4 * 1024 * 1024;
/** Waits are bounded so a condition that never holds cannot hold the run. */
const MAX_WAIT_MS = 30_000;

const findSchema = object({
  app: string(
    "The application to read, by the name it has on the accessibility bus: " +
      'usually the program name ("chromium", "zenity", "nautilus"). The ' +
      "result lists the running names when nothing matches.",
  ),
  window: optional(
    string(
      "Only this window: an id from vm_windows (w1) or part of its title. " +
        "Omit to search every window of the application.",
    ),
  ),
  role: optional(
    string(
      'The element kind, e.g. "push button", "entry", "check box", ' +
        '"combo box", "menu item", "page tab", "link", "table cell", ' +
        '"label". Omit to match any kind.',
    ),
  ),
  name: optional(
    string(
      "Text the element's name contains (case-insensitive). This is what the " +
        "control says: a button's label, a field's label.",
    ),
  ),
  text: optional(
    string(
      "Text the element's name OR its text content contains. Use it to find a " +
        "row or a cell by what it shows.",
    ),
  ),
  limit: optional(
    integer("How many matches to return (default 20, max 60)", {
      min: 1,
      max: 60,
    }),
  ),
  actionable: optional(
    string(
      'Whether to list only elements that can be acted on (default "yes"). ' +
        '"no" also reports static text and containers, e.g. to read a page.',
    ),
  ),
});

const windowsSchema = object({
  app: string(
    "The application whose windows to list, by the name it has on the " +
      'accessibility bus ("chromium", "zenity", "nautilus").',
  ),
});

const treeSchema = object({
  app: string(
    "The application to read, by the name it has on the accessibility bus.",
  ),
  window: optional(
    string(
      "Only this window: an id from vm_windows (w1) or part of its title. " +
        "Omit to read every window of the application.",
    ),
  ),
  max_depth: optional(
    integer("How deep to descend from the window or application", {
      min: 1,
      max: 40,
    }),
  ),
  limit: optional(
    integer("How many rows to return (default 200, max 500)", {
      min: 1,
      max: 500,
    }),
  ),
  since: optional(
    string(
      "A snapshot id or ref from an earlier vm_tree. Returns only rows that " +
        "were added, changed or removed since that read.",
    ),
  ),
});

const doSchema = object({
  ref: string(
    "The ref find returned for the element (e.g. @s12345:e3). A ref is valid " +
      "while that snapshot is the latest one: if the window changed, find " +
      "again.",
  ),
  action: string(
    'The action: "click" | "set_value" | "check" | "uncheck" | "select" | ' +
      '"focus" | "key" | "scroll".',
  ),
  value: optional(
    string("set_value: the text to write. select: the option's visible name."),
  ),
  key: optional(
    string(
      "key: the key or combination by X11 name, e.g. `Return`, `Escape`, " +
        "`Tab`, `ctrl+a`, `ctrl+v`.",
    ),
  ),
  vertical: optional(
    integer("scroll: notches to scroll, positive for down (default 0)"),
  ),
  horizontal: optional(
    integer("scroll: notches to scroll, positive for right (default 0)"),
  ),
});

const waitSchema = object({
  ms: optional(
    integer(
      "Plain delay in milliseconds (max 30000). Omit to wait for a condition.",
      { min: 0, max: MAX_WAIT_MS },
    ),
  ),
  app: optional(string("The application to watch (a condition needs it).")),
  role: optional(string("Condition: the element kind to wait for.")),
  name: optional(string("Condition: text the element's name contains.")),
  text: optional(string("Condition: text in the element's name or content.")),
  window: optional(
    string(
      "Condition: only look inside this window, by id or title. Omit to " +
        "look in every window of the application.",
    ),
  ),
  value_contains: optional(
    string(
      "Condition: the element's name or text contains this value. Use it to " +
        "wait for a field to hold what was typed.",
    ),
  ),
  enabled: optional(
    string('Condition: the element is enabled ("yes") or disabled ("no").'),
  ),
  checked: optional(
    string('Condition: the element is checked ("yes") or not ("no").'),
  ),
  selected: optional(
    string('Condition: the element is selected ("yes") or not ("no").'),
  ),
  count: optional(
    integer(
      "Condition: wait until at least this many elements match (default 1)",
      { min: 1, max: 1000 },
    ),
  ),
  gone: optional(
    string(
      'Condition: wait for the element to DISAPPEAR instead (default "no"). ' +
        "Use it after an action that closes a dialog.",
    ),
  ),
  timeout_ms: optional(
    integer(
      "How long to wait for the condition (default 5000, max 30000). " +
        "0 checks once without waiting.",
      {
        min: 0,
        max: MAX_WAIT_MS,
      },
    ),
  ),
});

export interface SemanticToolsOptions {
  /** The machine's exec seam: every call crosses into the container. */
  exec: VmExec;
}

/** Build the semantic tool family. */
export function createVmSemanticTools(options: SemanticToolsOptions): Tool[] {
  return [
    createWindowsTool(options),
    createFindTool(options),
    createTreeTool(options),
    createDoTool(options),
    createWaitTool(options),
  ];
}

/** One helper call: the request as JSON, the answer parsed. */
async function callHelper(
  exec: VmExec,
  request: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  const result = await exec(
    ["python3", VM_A11Y_HELPER, JSON.stringify(request)],
    {
      timeoutMs: HELPER_TIMEOUT_MS,
      maxOutput: HELPER_OUTPUT_LIMIT,
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (result.timedOut) {
    throw new CoreError(
      "The machine did not answer in time: the screen may be wedged, or the " +
        "window is enormous. Take a vm_screenshot to see what it is doing.",
      "unavailable",
    );
  }
  if (result.exitCode !== 0 && result.stdout.trim() === "") {
    // The helper answers its own failures as JSON on stdout, so an empty
    // stdout means it never got that far — a missing interpreter, a missing
    // package, a machine that is not the contract's.
    throw new CoreError(
      "The machine's accessibility helper could not run: " +
        (result.stderr.trim() || `exit code ${result.exitCode}`),
      "unavailable",
    );
  }
  let answer: unknown;
  try {
    answer = JSON.parse(result.stdout);
  } catch {
    throw new CoreError(
      "The machine's accessibility helper answered something that is not " +
        "JSON: " +
        result.stdout.slice(0, 400),
      "unavailable",
    );
  }
  if (typeof answer !== "object" || answer === null) {
    throw new CoreError(
      "The machine's accessibility helper answered no object",
      "unavailable",
    );
  }
  const record = answer as Record<string, unknown>;
  if (typeof record.error === "string") {
    // The helper's sentence names what went wrong in the machine's terms
    // ("the element is gone", "no running application matches ..."), which is
    // exactly what the agent needs to decide its next move.
    throw new CoreError(record.error, "invalid");
  }
  return record;
}

/** The names/roles line the tools report when the caller asked for something
 * that is not there: telling a mistyped role from an empty window is the
 * difference between "look again" and "that control is not there". */
function describeRoles(answer: Record<string, unknown>): string {
  const roles = answer.roles_present;
  if (!Array.isArray(roles) || roles.length === 0) return "";
  return `\nRoles present in that window: ${roles.join(", ")}.`;
}

function createWindowsTool({
  exec,
}: SemanticToolsOptions): Tool<typeof windowsSchema> {
  return {
    name: TOOL_VM_WINDOWS,
    label: "VM Windows",
    description:
      "List the windows of an application in the machine: an id, the title, " +
      "the kind, the screen rectangle and whether it is active. Use an id " +
      "or part of a title with vm_find, vm_tree or vm_wait to stay inside " +
      "one window. Without this, a match from a modal dialog and one from " +
      "the main window look alike.",
    parameters: windowsSchema,
    execute: async (_id, params, signal): Promise<ToolResult> => {
      const answer = await callHelper(
        exec,
        { command: "windows", app: params.app },
        signal,
      );
      const windows = Array.isArray(answer.windows) ? answer.windows : [];
      const lines: string[] = [
        windows.length === 0
          ? `No top-level windows are open in "${params.app}".`
          : `${windows.length} window(s) in "${params.app}":`,
      ];
      for (const window of windows) {
        lines.push(formatWindow(window as Record<string, unknown>));
      }
      if (windows.length > 0) {
        lines.push(
          "Pass an id or part of a title as `window` to vm_find, vm_tree or " +
            "vm_wait to read just that window.",
        );
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { app: params.app, windows },
      };
    },
  };
}

/** One window line: id, kind and title first, then the facts a caller needs
 * to tell two windows apart. */
function formatWindow(window: Record<string, unknown>): string {
  const id = typeof window.id === "string" ? window.id : "?";
  const role = typeof window.role === "string" ? window.role : "window";
  const name =
    typeof window.name === "string" && window.name !== ""
      ? `"${window.name}"`
      : "(untitled)";
  const parts = [`- ${id} ${role} ${name}`];
  const bounds = window.bounds as Record<string, unknown> | null | undefined;
  if (
    bounds !== null &&
    bounds !== undefined &&
    typeof bounds.x === "number" &&
    typeof bounds.y === "number" &&
    typeof bounds.width === "number" &&
    typeof bounds.height === "number"
  ) {
    parts.push(
      `at (${bounds.x}, ${bounds.y}) ${bounds.width}x${bounds.height}`,
    );
  }
  if (window.active === true) parts.push("[active]");
  return parts.join(" ");
}

function createFindTool({
  exec,
}: SemanticToolsOptions): Tool<typeof findSchema> {
  return {
    name: TOOL_VM_FIND,
    label: "VM Find",
    description:
      "Find elements of an application in the machine by role, name or text, " +
      "and get a ref to act on with vm_do. This is how a GUI is read here: " +
      "the result names each control (role, name, value, states) instead of " +
      "showing a picture, so it is cheaper and more precise than " +
      "vm_screenshot. Refused on elements that are the same in name and " +
      "role: the page or window has changed, so find again. Pass window " +
      "to search one window; every match names the window it came from.\n" +
      'Example: app "chromium", role "push button", name "Sign in". ' +
      "A miss lists the roles that window does have.",
    parameters: findSchema,
    execute: async (_id, params, signal): Promise<ToolResult> => {
      const request: Record<string, unknown> = {
        command: "find",
        app: params.app,
        actionable: params.actionable !== "no",
      };
      if (params.role !== undefined) request.role = params.role;
      if (params.name !== undefined) request.name = params.name;
      if (params.text !== undefined) request.text = params.text;
      if (params.window !== undefined) request.window = params.window;
      if (params.limit !== undefined) request.limit = params.limit;
      const answer = await callHelper(exec, request, signal);

      const matches = Array.isArray(answer.matches) ? answer.matches : [];
      if (matches.length === 0) {
        throw new CoreError(
          `No element in "${params.app}" matches` +
            `${params.role === undefined ? "" : ` role "${params.role}"`}` +
            `${params.name === undefined ? "" : ` name "${params.name}"`}` +
            `${params.text === undefined ? "" : ` text "${params.text}"`}.` +
            describeRoles(answer),
          "not_found",
        );
      }

      const lines: string[] = [];
      const window = answer.window as Record<string, unknown> | undefined;
      const where =
        window === undefined
          ? ""
          : ` window ${String(window.id)} "${String(window.name ?? "")}"`;
      lines.push(
        `${matches.length} match(es) in "${params.app}"${where}` +
          (answer.complete === false
            ? " (the window was larger than the walk budget: some elements " +
              "were not read)"
            : "") +
          ":",
      );
      for (const match of matches) {
        lines.push(formatMatch(match as Record<string, unknown>));
      }
      lines.push(
        "Act on one with vm_do(ref, action). A ref is valid only against the " +
          "snapshot it came from: after the window changes, find again.",
      );
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          app: params.app,
          snapshot: answer.snapshot,
          count: matches.length,
          matches,
        },
      };
    },
  };
}

/** One match, as the agent reads it: the ref first (it is what it needs), then
 * what the element is and what can be done to it. */
function formatMatch(match: Record<string, unknown>): string {
  const parts = [`- ${match.ref} ${match.role}`];
  if (typeof match.name === "string" && match.name !== "") {
    parts.push(`"${match.name}"`);
  }
  if (
    typeof match.text === "string" &&
    match.text !== "" &&
    match.text !== match.name
  ) {
    parts.push(`text: ${match.text}`);
  }
  const states = Array.isArray(match.states) ? match.states : [];
  // `enabled` absent is how a disabled control reads on this bus; spelling it
  // out stops a click on a greyed-out button from looking like a tool bug.
  const flags: string[] = [];
  if (!states.includes("enabled")) flags.push("disabled");
  for (const state of states) {
    if (state === "checked" || state === "focused") flags.push(state);
  }
  if (flags.length > 0) parts.push(`[${flags.join(", ")}]`);
  const bounds = match.bounds as Record<string, unknown> | null | undefined;
  if (bounds !== null && bounds !== undefined) {
    parts.push(
      `at (${bounds.x}, ${bounds.y}) ${bounds.width}x${bounds.height}`,
    );
  }
  if (typeof match.window === "string" && match.window !== "") {
    const name =
      typeof match.window_name === "string" && match.window_name !== ""
        ? ` "${match.window_name}"`
        : "";
    parts.push(`in ${match.window}${name}`);
  }
  const actions = Array.isArray(match.actions) ? match.actions : [];
  const usable = actions.filter((action) => action !== "showContextMenu");
  if (usable.length > 0) parts.push(`actions: ${usable.join(", ")}`);
  return parts.join(" ");
}

function createTreeTool({
  exec,
}: SemanticToolsOptions): Tool<typeof treeSchema> {
  return {
    name: TOOL_VM_TREE,
    label: "VM Tree",
    description:
      "Read the accessibility tree of an application or one window as " +
      "compact rows, with a ref on every control. Use it to see the " +
      "structure when you do not know a control's name, or to re-read a " +
      "window after an action. Pass since with an earlier snapshot to get " +
      "only the added, changed and removed rows. Text only: take a " +
      "vm_screenshot when the question is about pixels.",
    parameters: treeSchema,
    execute: async (_id, params, signal): Promise<ToolResult> => {
      const request: Record<string, unknown> = {
        command: "tree",
        app: params.app,
      };
      if (params.window !== undefined) request.window = params.window;
      if (params.max_depth !== undefined) request.max_depth = params.max_depth;
      if (params.limit !== undefined) request.limit = params.limit;
      if (params.since !== undefined) request.since = params.since;
      const answer = await callHelper(exec, request, signal);

      const rows = Array.isArray(answer.rows) ? answer.rows : [];
      const removed = Array.isArray(answer.removed_rows)
        ? answer.removed_rows
        : [];
      const window = answer.window as Record<string, unknown> | undefined;
      const where =
        window === undefined
          ? ""
          : ` window ${String(window.id)} "${String(window.name ?? "")}"`;
      const since =
        typeof answer.since === "string" && answer.since !== ""
          ? answer.since
          : undefined;
      const sinceStatus =
        typeof answer.since_status === "string"
          ? answer.since_status
          : undefined;
      const lines: string[] = [];
      if (since !== undefined && sinceStatus === "ok") {
        if (answer.no_change === true) {
          lines.push(`No change since ${since} in "${params.app}"${where}.`);
        } else {
          lines.push(
            `Changes since ${since} in "${params.app}"${where}: ` +
              `${numberOf(answer.added)} added, ` +
              `${numberOf(answer.changed)} changed, ` +
              `${numberOf(answer.removed)} removed.`,
          );
        }
      } else {
        const facts: string[] = [];
        const count =
          typeof answer.count === "number" ? answer.count : rows.length;
        facts.push(`${count} row(s)`);
        if (answer.truncated === true) {
          facts.push(
            "truncated at the row limit; raise limit or narrow with window",
          );
        }
        if (answer.complete === false) {
          facts.push(
            "the walk hit its time budget, so some elements were not read",
          );
        }
        lines.push(
          `Tree of "${params.app}"${where}, snapshot ${String(answer.snapshot)}: ` +
            facts.join("; ") +
            ".",
        );
        if (since !== undefined) {
          lines.push(
            `Could not diff against ${since}: ${diffReason(sinceStatus)}. ` +
              "Full tree:",
          );
        }
      }
      for (const row of rows) {
        lines.push(
          formatTreeRow(row as Record<string, unknown>, window === undefined),
        );
      }
      for (const row of removed) {
        lines.push(formatRemovedRow(row as Record<string, unknown>));
      }
      if (rows.length === 0 && removed.length === 0) {
        lines.push("(no rows)");
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          app: params.app,
          window,
          snapshot: answer.snapshot,
          count: answer.count,
          added: answer.added,
          changed: answer.changed,
          removed: answer.removed,
          since,
          sinceStatus,
          complete: answer.complete,
          truncated: answer.truncated,
        },
      };
    },
  };
}

function numberOf(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

/** Why a since read fell back to the full tree, in words the agent can use. */
function diffReason(status: string | undefined): string {
  switch (status) {
    case "snapshot_gone":
      return "the earlier snapshot is gone";
    case "not_a_tree":
      return "the earlier snapshot was a vm_find result, not a vm_tree";
    case "other_app":
      return "it belongs to another application";
    case "other_window":
      return "it belongs to another window";
    case "other_scope":
      return "it was read with a different depth or limit";
    default:
      return "it could not be matched";
  }
}

/** One tree row, indented by depth, with the same facts a find line carries. */
function formatTreeRow(
  row: Record<string, unknown>,
  showWindow: boolean,
): string {
  const depth = Math.max(0, numberOf(row.depth));
  const index = numberOf(row.index);
  const role = typeof row.role === "string" ? row.role : "";
  const name = typeof row.name === "string" ? row.name : "";
  const marker =
    row.change === "added" ? "+ " : row.change === "changed" ? "~ " : "";
  const parts = [`${marker}${"  ".repeat(depth)}[${index}] ${role}`];
  if (name !== "") parts.push(`"${name}"`);
  const text = typeof row.text === "string" ? row.text : "";
  if (text !== "" && text !== name) {
    const label =
      role === "entry" || role === "password text" ? "value" : "text";
    parts.push(`${label}="${text}"`);
  }
  if (showWindow && typeof row.window === "string" && row.window !== "") {
    parts.push(`in ${row.window}`);
  }
  const flags = stateFlags(row.states);
  if (flags.length > 0) parts.push(`[${flags.join(", ")}]`);
  if (typeof row.ref === "string" && row.ref !== "") parts.push(row.ref);
  return parts.join(" ");
}

/** A removed row has no current ref: it is evidence of what changed, not a
 * target. Its old index is kept so the diff reads as a diff. */
function formatRemovedRow(row: Record<string, unknown>): string {
  const depth = Math.max(0, numberOf(row.depth));
  const role = typeof row.role === "string" ? row.role : "";
  const name = typeof row.name === "string" ? row.name : "";
  const parts = [`${"  ".repeat(depth)}- ${role}`];
  if (name !== "") parts.push(`"${name}"`);
  const text = typeof row.text === "string" ? row.text : "";
  if (text !== "" && text !== name) parts.push(`text="${text}"`);
  return parts.join(" ");
}

function stateFlags(value: unknown): string[] {
  const states = Array.isArray(value)
    ? value.filter((s) => typeof s === "string")
    : [];
  const flags: string[] = [];
  if (!states.includes("enabled")) flags.push("disabled");
  for (const state of [
    "checked",
    "selected",
    "focused",
    "expanded",
    "editable",
  ]) {
    if (states.includes(state)) flags.push(state);
  }
  return flags;
}

function createDoTool({ exec }: SemanticToolsOptions): Tool<typeof doSchema> {
  return {
    name: TOOL_VM_DO,
    label: "VM Do",
    description:
      "Perform one action on an element vm_find returned: click, set_value, " +
      "check, uncheck, select, focus, key or scroll. The action goes through " +
      "the application's own accessibility interface, so it does not move the " +
      "pointer and cannot land on a neighbouring element — and the result " +
      "reads the element back, reporting delivered_verified (the state " +
      "changed) or delivered_unverified (the app accepted it but nothing " +
      "readable changed: check with vm_find before repeating, a second click " +
      "may act twice).\n" +
      "set_value writes a text field; key sends keys to whatever has the " +
      "focus (use focus first).",
    parameters: doSchema,
    execute: async (_id, params, signal): Promise<ToolResult> => {
      const action = params.action.trim();
      requireOneOf("action", action, [
        "click",
        "set_value",
        "check",
        "uncheck",
        "select",
        "focus",
        "key",
        "scroll",
      ] as const);
      const request: Record<string, unknown> = {
        command: "do",
        ref: params.ref,
        action,
      };
      if (action === "set_value") {
        if (params.value === undefined) {
          throw new CoreError(
            "set_value needs the text to write (value)",
            "invalid",
          );
        }
        request.value = params.value;
      }
      if (action === "select") {
        if (params.value === undefined) {
          throw new CoreError(
            "select needs the option's name (value)",
            "invalid",
          );
        }
        request.value = params.value;
      }
      if (action === "key") {
        if (params.key === undefined || params.key.trim() === "") {
          throw new CoreError(
            "key needs a key name (e.g. `Return`, `ctrl+a`)",
            "invalid",
          );
        }
        request.key = params.key;
      }
      if (action === "scroll") {
        const vertical = params.vertical ?? 0;
        const horizontal = params.horizontal ?? 0;
        if (vertical === 0 && horizontal === 0) {
          throw new CoreError(
            "scroll needs a vertical or horizontal amount",
            "invalid",
          );
        }
        request.vertical = vertical;
        request.horizontal = horizontal;
      }
      const answer = await callHelper(exec, request, signal);
      if (answer.unchanged === true) {
        return {
          content: [
            {
              type: "text",
              text: `The element was already in that state; nothing was done.`,
            },
          ],
          details: { action, unchanged: true, states: answer.states },
        };
      }
      return {
        content: [{ type: "text", text: formatDoAnswer(action, answer) }],
        details: { action, ...answer },
      };
    },
  };
}

/** The sentence a `vm_do` result carries: what happened, and whether the app
 * showed it. */
function formatDoAnswer(
  action: string,
  answer: Record<string, unknown>,
): string {
  const delivery = String(answer.delivery ?? "delivered_unverified");
  const after = answer.after as Record<string, unknown> | undefined;
  const lines = [`${action}: ${delivery}`];
  if (after !== undefined) {
    if (typeof after.name === "string" && after.name !== "") {
      lines.push(`- name: ${after.name}`);
    }
    if (typeof after.text === "string" && after.text !== "") {
      lines.push(`- value: ${after.text}`);
    }
    const states = Array.isArray(after.states) ? after.states : [];
    if (states.length > 0) lines.push(`- states: ${states.join(", ")}`);
  }
  if (delivery !== "delivered_verified") {
    lines.push(
      "- the application accepted the action but nothing readable changed. " +
        "Look before repeating it: a second click may act twice.",
    );
  }
  return lines.join("\n");
}

function createWaitTool({
  exec,
}: SemanticToolsOptions): Tool<typeof waitSchema> {
  return {
    name: TOOL_VM_WAIT,
    label: "VM Wait",
    description:
      "Wait before looking again. Either a plain delay (ms) or a condition " +
      "on the accessibility tree: an element with this role/name/text " +
      'appearing (or disappearing, with gone "yes"). A condition can also ' +
      "require value_contains, enabled, checked or selected, and count waits " +
      "for at least that many matches. A timeout is an answer with " +
      "timed_out true, not a failed call. Use it after anything " +
      "asynchronous — a page loading, a dialog opening, a build finishing — " +
      "so the next vm_find reads a settled screen.",
    parameters: waitSchema,
    execute: async (_id, params, signal): Promise<ToolResult> => {
      const hasPredicate =
        params.role !== undefined ||
        params.name !== undefined ||
        params.text !== undefined ||
        params.value_contains !== undefined ||
        params.enabled !== undefined ||
        params.checked !== undefined ||
        params.selected !== undefined;
      const condition = params.app !== undefined && hasPredicate;
      const request: Record<string, unknown> = { command: "wait" };
      if (params.ms !== undefined && !condition) {
        request.ms = params.ms;
      } else {
        if (params.app === undefined) {
          throw new CoreError(
            "wait needs either ms (a plain delay) or app with a condition",
            "invalid",
          );
        }
        if (!hasPredicate) {
          throw new CoreError(
            "a wait condition needs at least one of role, name, text, " +
              "value_contains, enabled, checked or selected",
            "invalid",
          );
        }
        request.app = params.app;
        if (params.role !== undefined) request.role = params.role;
        if (params.name !== undefined) request.name = params.name;
        if (params.text !== undefined) request.text = params.text;
        if (params.window !== undefined) request.window = params.window;
        if (params.value_contains !== undefined) {
          request.value_contains = params.value_contains;
        }
        const enabled = yesNo("enabled", params.enabled);
        if (enabled !== undefined) request.enabled = enabled;
        const checked = yesNo("checked", params.checked);
        if (checked !== undefined) request.checked = checked;
        const selected = yesNo("selected", params.selected);
        if (selected !== undefined) request.selected = selected;
        const gone = yesNo("gone", params.gone);
        if (gone === true) request.gone = true;
        if (gone === true && params.count !== undefined) {
          throw new CoreError(
            "gone and count cannot be combined: gone already means zero",
            "invalid",
          );
        }
        if (params.count !== undefined) request.count = params.count;
        if (params.timeout_ms !== undefined) {
          request.timeout_ms = params.timeout_ms;
        }
      }
      const answer = await callHelper(exec, request, signal);
      if (
        answer.waited_ms !== undefined &&
        answer.present === undefined &&
        answer.timed_out !== true
      ) {
        return {
          content: [{ type: "text", text: `Waited ${answer.waited_ms} ms.` }],
          details: { waited_ms: answer.waited_ms },
        };
      }
      const count = numberOf(answer.count);
      if (answer.timed_out === true) {
        return {
          content: [
            {
              type: "text",
              text:
                `Timed out after ${answer.waited_ms} ms: the condition did ` +
                `not hold (${count} ${matchWord(count)} in the last read).` +
                describeRoles(answer),
            },
          ],
          details: { timed_out: true, count, waited_ms: answer.waited_ms },
        };
      }
      const present = answer.present === true;
      return {
        content: [
          {
            type: "text",
            text: present
              ? `The element is present (${count} ${matchWord(count)}, ` +
                `waited ${answer.waited_ms} ms).`
              : `The element is gone (waited ${answer.waited_ms} ms).`,
          },
        ],
        details: { present, count, waited_ms: answer.waited_ms },
      };
    },
  };
}

function yesNo(name: string, value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === "yes") return true;
  if (value === "no") return false;
  throw new CoreError(`${name} must be "yes" or "no"`, "invalid");
}

function matchWord(count: number): string {
  return count === 1 ? "match" : "matches";
}

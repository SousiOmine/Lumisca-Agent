import {
  VM_CHROMIUM_FLAGS_FILE,
  VM_GPU_INFO_SCRIPT,
} from "../../vm/contract.ts";
import type { SkillDef } from "../discover.ts";

/**
 * The built-in "desktop-apps" skill: the bundled guide to driving the
 * machine's GUI by what its widgets ARE (`vm_windows` / `vm_find` / `vm_tree`
 * / `vm_do` / `vm_wait`) rather than by where they happen to be drawn.
 *
 * The tools are preloaded, so this skill is not what makes them usable
 * — it is what makes them the default. Without it an agent that has just
 * taken a screenshot will read coordinates off it for everything, because a
 * picture is the most obvious thing to reach for; the whole point of the
 * semantic path is that it is tried first.
 *
 * Always available in a stella session (the tools are), so it is not gated on
 * a runtime capability the way the computer-use skill is.
 *
 * It is also where the machine's graphics limits are written down. A machine
 * has no GPU unless the host passed one through, so an application that needs
 * a 3D context shows a blank window — a failure that reads as "the app is
 * broken" and costs a round of guessing unless the guide says which renderers
 * exist and which command prints them.
 */

/** The SKILL.md body. English, like the tool descriptions it quotes. */
const SKILL_MD = `# Working with desktop applications in the machine

The machine has a screen, and the fastest way to use a GUI is usually NOT to
look at it. Every application publishes its widgets through the operating
system's accessibility layer, and five preloaded tools read and act on that:

- **vm_windows** — list an application's windows, with the id and title the
  other tools take as \`window\`
- **vm_find** — locate an element by role, name or text; returns a ref
- **vm_tree** — read a bounded tree, or only what changed since an earlier
  read
- **vm_do** — act on a ref (click, set_value, check, uncheck, select, focus,
  key, scroll)
- **vm_wait** — wait for a tree condition (or a plain delay)

Because the action goes through the application's own interface, it does not
move the pointer and cannot land on a neighbouring control. The result is
read back, so "the click did nothing" is visible instead of assumed.

## Which tool for which job

| Goal | Use |
| --- | --- |
| Find out which window a control is in | vm_windows |
| Press a button, fill a field, tick a box | vm_find, then vm_do |
| Explore an unknown window, or re-read it after an action | vm_tree; add since to get only changes |
| Read a table, a list, or what a form says | vm_find with actionable "no" |
| See the layout, or something with no widgets | vm_screenshot |
| Read a small label or a dense control | vm_screenshot with region |
| Drag across an image, drive a canvas, press somewhere by eye | vm_act |
| Wait for a page, a dialog, a value or a state | vm_wait with a condition |

Prefer the semantic path. Take a screenshot when the question is about
appearance or when there is no element to name; do not mix the two on the
same target (a coordinate click and a semantic click do the same thing, and
one of them is aimed at a rectangle).

## Acting in one step

\`vm_act\` takes an array of actions and runs them in order. A click, Tab,
text and Return for one form can travel in one call. A failed action stops the batch, and the result names the
action that failed.

Unless \`observe: false\`, the result includes a screenshot after the last
action. It covers the same region as the last \`vm_screenshot\`, or the whole
screen when there was none. Read that image instead of taking a second
\`vm_screenshot\` for the same view. Set \`observe: false\` only when the next
step does not depend on what the screen shows; the next coordinate action
then needs a fresh screenshot.

A region screenshot is 1:1 with the screen. Read its origin and any scale
from the result before passing a coordinate to \`vm_act\`; the crop's origin
is part of the conversion.

## Windows

\`vm_windows {app: "chromium"}\` lists what the application has open, for
example \`w1 "Inbox" frame at (0, 0) 1280x770 [active]\` and
\`w2 "Save As" dialog at (340, 220) 600x400\`. Pass an id or part of a title
as \`window\` to vm_find, vm_tree or vm_wait to read just that one. A modal
dialog and the window behind it can both have a button named "OK"; the
window is what tells them apart.

vm_find names the window each match came from. Read that before acting on a
name that appears twice.

## The loop

1. **vm_find** with what you know: \`{app: "chromium", role: "push button",
   name: "Save"}\`
2. **vm_do** with the ref it returned: \`{ref: "@s12345:e8", action: "click"}\`
3. Read the result. \`delivered_verified\` means the element's state changed.
   \`delivered_unverified\` means the application accepted the action but
   nothing readable changed — look with vm_find before repeating it, because a
   second click may act twice.
4. **vm_find** or **vm_tree** again when you are done with that part of the
   window: a ref is valid only against the snapshot it came from. If you
already read the window with vm_tree, pass its snapshot as \`since\` and read
only what changed.

## Roles and names

A role is the kind of control. These cover most applications:

\`push button\`, \`toggle button\`, \`check box\`, \`radio button\`,
\`combo box\`, \`entry\` (a text field), \`menu item\`, \`page tab\`, \`link\`,
\`slider\`, \`table cell\`, \`list item\`, \`tree item\`, plus \`label\` and
\`heading\` for text.

A name is what the control says. Use \`name\` when you know the label, \`text\`
to match content anywhere in an element (a table row by a cell's value).

A find that matches nothing lists the roles that window DOES have. Read it
before searching again: the usual cause is a wrong role word, not an empty
window — a browser's text field is \`entry\`, not \`textbox\`.

## Filling a form

\`\`\`
vm_find  {app: "chromium", role: "entry", name: "Email"}
vm_do    {ref: "@s…:e4", action: "set_value", value: "a@example.com"}
vm_find  {app: "chromium", role: "push button", name: "Submit"}
vm_do    {ref: "@s…:e9", action: "click"}
vm_wait  {app: "chromium", text: "Thank you", timeout_ms: 5000}
\`\`\`

- \`set_value\` writes a GTK field directly and types into a web field: it
  focuses the field, selects what is there and replaces it. An element that
  is not a text field is refused rather than typed into — the segments of a
  date input, a read-only box — because the characters land in whichever
  segment has the caret. When the field holds something other than the value
  afterwards, the answer names what it holds. If it answers that the field
  cannot take the focus, click it first with \`vm_do action "focus"\`.
- \`select\` takes the option's visible name. A miss lists the options offered.
- \`check\` and \`uncheck\` are idempotent; the result says \`unchanged\` when
  it was already in that state.

## Keys

\`vm_do action "key"\` sends keys to whatever has the focus, by X11 name:
\`Return\`, \`Escape\`, \`Tab\`, \`ctrl+a\`, \`ctrl+v\`, \`alt+Tab\`, \`super\`.
Focus the target first (\`vm_do action "focus"\`, or \`click\`) — otherwise
the keys go to whatever window is in front.

## Reading a window without a screenshot

\`\`\`
vm_tree {app: "chromium", window: "w1", max_depth: 12, limit: 200}
\`\`\`

vm_tree returns the structure as indented rows, with a ref on every control.
Use it when you do not know a control's name yet; use vm_find when you do.

After an action, ask for only what changed:

\`\`\`
vm_tree {app: "chromium", window: "w1", since: "@s12345"}
\`\`\`

That answers \`+ ~ -\` rows: added, changed and removed. A window that barely
moved costs a few lines instead of the whole tree. The snapshot lives in the
machine for a while; if it is gone, the tool says so and returns the full
tree.

For text and containers rather than controls, \`vm_find\` with
\`actionable: "no"\` lists static text as well, which answers "what does this
page say" for a fraction of the cost of an image. For a table, search by
\`role: "table cell"\`.

## The panel at the bottom

The bottom 30 px of the 1280x800 screen is a panel — the menu button, the
task buttons and the clock belong to the person at the screen, not to you.
An application's window ends above it, so a coordinate in that strip is the
panel, not the app: do not aim \`vm_act\` at it, and do not read a window's
edge there as part of the app.

## A machine without a GPU

The machine normally has no graphics device: no \`/dev/dri/renderD*\` was
passed to it, and every renderer in it is a software one. That is the
ordinary state, not a fault, and nothing you do adds a GPU — the host hands
one over only when it has one.

The browser is already set up for it. \`${VM_CHROMIUM_FLAGS_FILE}\` holds
the flags that make WebGL and WebGPU work under SwiftShader, and Debian's
\`chromium\` launcher applies them to every browser started here, including
one you start yourself from bash. A page that needs a 3D context opens
without anything extra.

An application that draws nothing is the case to watch for. A window that
stays white or black while the application itself works — its menus respond,
its export finishes — is usually asking for a GPU context it cannot get.
Before spending turns on it:

1. Run \`${VM_GPU_INFO_SCRIPT}\`. It prints the render nodes, the GL and
   Vulkan renderers that answered, and the flags a browser here receives.
2. An application that bundles its own browser, an AppImage or Electron
   build, does not read that file. Start it with the flags on its command
   line, \`--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader\`,
   and stop if it rejects unknown options.
3. If the window is still blank, look for a web build of the same
   application and open it in the machine's browser — that is the rendering
   path this machine can serve. Say in the reply that the desktop build
   cannot draw here, instead of handing the user a blank window.

## When it does not work

- **"no running application matches"** — the result names what IS running.
  Use that name. (A terminal such as xterm does not publish itself at all;
  drive those with the shell instead of the GUI.)
- **An empty web area** — the page has not finished rendering, or it is a
  browser that was started without accessibility. \`vm_wait\` for a text on the
  page first; if it never appears, look with \`vm_screenshot\` to see what the
  window actually shows.
- **"the element is gone" / "no longer matches"** — the window changed under
  the ref. Run vm_find again; that is the contract, not a failure.
- **Two identical elements** — the tree cannot tell them apart. Use
  \`vm_screenshot\` and \`vm_act\` with coordinates for that one control.
- **A disabled control** shows \`[disabled]\` in the find result. Do not click
  it: an action on a disabled element does nothing, and the app normally says
  why somewhere on the screen.
- **The action answers \`delivered_unverified\`** — read again before
  repeating. The app may have opened a dialog, started a download, or ignored
  the action.
- **vm_wait answers \`timed_out\`** — that is a result, not a tool failure.
  It carries the last match count; re-read with vm_tree or vm_find, or widen
  the predicate, instead of repeating the same wait. Set \`timeout_ms: 0\` to
  check once without waiting.

## Rules

- Ask the user before anything destructive or hard to undo: deleting or
  moving files, sending messages or mail, purchases, installing software,
  closing unsaved work.
- Never type credentials, tokens or passwords. If a step needs one, hand the
  screen to the user with \`vm_ask_user\`.
- The result of an action is evidence of what the app reported, not of what
  the user will see. When the outcome matters, confirm it (a new row, a
  changed label, a closed dialog) before saying it worked.
`;

/** Build the built-in desktop-apps skill definition. */
export function desktopAppsSkill(): SkillDef {
  return {
    name: "desktop-apps",
    description:
      "Use this skill whenever a graphical application on the machine must " +
      "be operated by its widgets — pressing a button, filling a field, " +
      "choosing a menu item, or waiting for a dialog. It finds a control by " +
      "role and name (vm_find), reads the tree or a change since the last " +
      "read (vm_tree), acts on it (vm_do) and waits for the result " +
      "(vm_wait), which is cheaper and more precise than reading coordinates " +
      "off a screenshot; it also names the window tools (vm_windows) and says " +
      "when the pixel path (vm_screenshot / vm_act) is the right one.",
    source: "builtin",
    read: (relativePath) => {
      if (relativePath !== undefined) {
        // One file per built-in skill for now: no follow-up files exist.
        return Promise.reject(
          new Error(`No such file in skill "desktop-apps": ${relativePath}`),
        );
      }
      return Promise.resolve(SKILL_MD);
    },
  };
}

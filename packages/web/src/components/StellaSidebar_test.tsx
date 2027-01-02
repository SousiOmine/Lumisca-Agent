/**
 * The agent list: each row's second line (what the conversation last said),
 * the create form's optional fields, and the row's menu — the only place an
 * agent can be edited or deleted from. The menu has no button now: the row
 * itself carries it, on a right click or a held finger.
 */
import { test } from "bun:test";
import * as fsSync from "node:fs";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../i18n.ts";
import type { StellaAgentSummary } from "../types.ts";
import { identityEditingOffered, StellaSidebar } from "./StellaSidebar.tsx";

/** One row; `preview` says what its conversation last said (`null`: nothing
 * yet). */
function agent(
  id: string,
  preview: StellaAgentSummary["preview"] = null,
): StellaAgentSummary {
  return {
    id,
    name: id === "a1" ? "Aide" : id,
    icon: "",
    model: null,
    disabledAt: null,
    createdAt: 0,
    updatedAt: 0,
    preview,
    unread: 0,
  };
}

/** A conversation that was spoken in at `at` (2026-09-15 12:00 local). */
const AT = new Date(2026, 8, 15, 12, 0, 0).getTime();

/** Render the list. `loading` is the optional prop the App passes while the
 * first read of the agents is in flight. */
function render(
  agents: StellaAgentSummary[] = [
    agent("a1", {
      kind: "text",
      text: "3件の不具合を直しました。",
      at: AT,
    }),
  ],
  loading = false,
): string {
  initLocale("ja");
  return renderToString(
    <StellaSidebar
      agents={agents}
      activeId="a1"
      onSelect={() => {}}
      onChanged={() => {}}
      onAgentChanged={() => {}}
      onNewAgent={() => {}}
      onSetEnabled={() => Promise.resolve()}
      onSetPrimary={() => Promise.resolve()}
      loading={loading}
    />,
  );
}

test("StellaSidebar: a row's second line is what was said last", () => {
  const html = render();
  assertStringIncludes(html, "3件の不具合を直しました。");
  // The name is still there, and the message is the row's faint second line
  // rather than a paragraph of its own.
  assertStringIncludes(html, "stella-agent-label");
  assertStringIncludes(html, "stella-agent-meta");
});

test("StellaSidebar: a message with no words is described", () => {
  // "3 files" is a caption, not something the user wrote: it comes from the
  // catalogue, so it reads in the app's language.
  assertStringIncludes(
    render([agent("a1", { kind: "files", count: 3, at: AT })]),
    "ファイル3件",
  );
  assertStringIncludes(
    render([agent("a1", { kind: "card", at: AT })]),
    "カード",
  );
});

test("StellaSidebar: unread replies sit at the row's right edge", () => {
  const html = render([{ ...agent("a1"), unread: 3 }]);
  assertStringIncludes(html, "stella-agent-unread");
  assertStringIncludes(html, "未読3件");
  assert(html.includes(">3</span>"), html);
  assert(
    html.indexOf("stella-agent-unread") > html.indexOf("stella-agent-text"),
  );
  // A read row carries no badge, and a large count is capped the way a
  // message app shows it while its label keeps the real number.
  assertEquals(render([agent("a1")]).includes("stella-agent-unread"), false);
  assertStringIncludes(render([{ ...agent("a1"), unread: 120 }]), "99+");
  assertStringIncludes(render([{ ...agent("a1"), unread: 120 }]), "未読120件");
});

test("StellaSidebar: a fresh agent is one line", () => {
  // Nothing has been said, so there is no second line and no time to show:
  // a row that invented "まだメッセージはありません" would be a line of text
  // that says nothing.
  const html = render([agent("a1")]);
  assertStringIncludes(html, "Aide");
  assertEquals(html.includes("stella-agent-meta"), false);
  assertEquals(html.includes("stella-agent-time"), false);
});

test("StellaSidebar: the time is the message's, not the last visit", () => {
  // The regression this pins: the row used to date the agent by when its
  // conversation was OPENED, so a list ordered by recency of speech showed
  // times about the reader.
  const html = render([agent("a1", { kind: "text", text: "はい", at: AT })]);
  const time = html.match(/<time[^>]*>([^<]*)<\/time>/);
  assert(time !== null, "the row has no time");
  // 12:00 on 2026-09-15 is not "just now" whatever the test's clock says, so
  // the value can only have come from the preview's own timestamp.
  assert(/9月|2026|時間前|日前/.test(time[1]!), time[1]);
  assertStringIncludes(time[0], new Date(AT).toISOString());
});

test("StellaSidebar: no row is marked as working", () => {
  // The list used to put a pulsing dot on the active row while its
  // conversation ran. The conversation itself shows the work, and the list
  // only ever marked the row that was already open, so the dot said nothing
  // the reader did not already know.
  const html = render();
  assertEquals(html.includes("stella-agent-dot"), false);
  assertEquals(html.includes("作業中"), false);
});

test("StellaSidebar: the face is what identifies a row", () => {
  // 32px matches the row's two lines and leaves room for the preview, while
  // staying large enough for the initial to read as a face.
  const html = render();
  assertStringIncludes(html, "width:32px;height:32px");
});

test("StellaSidebar: the list has a section heading and a create button", () => {
  const html = render();
  assertStringIncludes(html, "stella-sidebar-header");
  assertStringIncludes(html, "stella-sidebar-title");
  assertStringIncludes(html, ">エージェント</h2>");
  assertStringIncludes(html, 'title="新しいエージェント"');
});

test("StellaSidebar: the identity editor is offered only by its switch", () => {
  // The menu is drawn only after a row is right-clicked, so the rendered list
  // cannot show the item; the gate is what decides whether it exists at all.
  assertEquals(identityEditingOffered(undefined), false);
  assertEquals(identityEditingOffered(""), false);
  assertEquals(identityEditingOffered("1"), true);
});

test("StellaSidebar: the row itself is what opens its menu", () => {
  const html = render();
  // Regression: every row carried a ⋮ beside the name, drawn on hover and
  // always on touch. It competed with the name for attention, and the row's
  // two verbs (edit, delete) are the browser's context-menu verbs already.
  assertEquals(html.includes("stella-agent-menu"), false);
  assertEquals(html.includes("のメニュー"), false);
  // The row still carries no destructive control of its own: deleting is
  // behind the menu, which is closed here and so not in the markup at all.
  assertEquals(html.includes(">削除<"), false);

  const source = fsSync.readFileSync(
    new URL("./StellaSidebar.tsx", import.meta.url),
    "utf8",
  );
  // A mouse's right click opens it...
  assertStringIncludes(source, "onContextMenu=");
  // ...and a phone, which has no right click, holds the row instead. A press
  // shorter than the wait is still a tap, so it opens the conversation as it
  // always did.
  assertStringIncludes(source, "onPointerDown=");
  assertStringIncludes(source, "LONG_PRESS_MS");
  assertStringIncludes(source, 'event.pointerType === "mouse"');
  // The click a lifting finger still sends ends that press: without this it
  // would open the conversation under the menu the press just opened.
  assertStringIncludes(source, "onClickCapture=");
  // A keyboard has neither gesture; its menu key and Shift+F10 open the same
  // menu on the row.
  assertStringIncludes(source, 'event.key === "ContextMenu"');
  assertStringIncludes(source, 'event.key === "F10"');
});

test("StellaSidebar: disabled agents sit under their own fold", () => {
  const off = { ...agent("a2"), name: "Aide off", disabledAt: AT };
  const html = render([agent("a1"), off]);
  // The fold names what it holds, with the count beside the label, and it is
  // closed until the reader opens it.
  assertStringIncludes(html, "無効化されたエージェント");
  assertStringIncludes(html, "stella-agent-group");
  assertStringIncludes(html, 'data-open="false"');
  // The row is drawn, dimmed: switching an agent off does not hide the way
  // back into its history.
  assert(/class="stella-agent[^"]* disabled"/.test(html), html);
  // The two rows are not in the same list: the enabled one is a child of the
  // nav, the disabled one of the fold's body.
  const active = html.indexOf("Aide");
  const fold = html.indexOf("stella-agent-group");
  const offRow = html.indexOf("Aide off");
  assert(active < fold && fold < offRow, html);
});

test("StellaSidebar: the empty list is not shown while it is being read", () => {
  // An empty list and a list still on its way look the same on screen, and
  // the empty state is wrong for half of them: the wait is said instead
  // until the read settles.
  const waiting = render([], true);
  assertStringIncludes(waiting, "読み込み中");
  assertEquals(waiting.includes("エージェントがいません"), false);
  // The wait is drawn as the three rows the list is about to have: an avatar
  // circle and two bars each, not a sentence over a blank column.
  assertEquals(
    (waiting.match(/class="stella-agent-skeleton"/g) ?? []).length,
    3,
  );
  assertEquals(
    (waiting.match(/stella-agent-skeleton-avatar/g) ?? []).length,
    3,
  );
  assertEquals((waiting.match(/stella-agent-skeleton-bar/g) ?? []).length, 6);

  // Settled with nothing: the empty state is now the truth.
  const empty = render([], false);
  assertStringIncludes(empty, "エージェントがいません");
  assertEquals(empty.includes("読み込み中"), false);

  // A list with rows is drawn as rows whether a read is in flight or not: a
  // refresh must never replace real content with the wait.
  assertStringIncludes(render(undefined, true), "Aide");
});

test("StellaSidebar: the create dialog asks for the job, and names it later", async () => {
  // The dialog itself is behind a click; the copy lives in the catalogue, and
  // it is the promise the form makes. The ONE required answer is what the
  // agent should do; how it works is asked by the agent itself, in the
  // conversation (see stella/onboarding.ts).
  const { translate } = await import("@lumisca/core/shared");
  assertEquals(translate("ja", "chat.stella.agents.role"), "役割");
  // A name can be decided later, and the field says so.
  assertStringIncludes(translate("ja", "chat.stella.agents.nameHint"), "自動");
  // The examples are sentences the user can edit in the same field — not
  // labels hiding a prompt. Each names a job on its own.
  for (const key of [
    "chat.stella.agents.preset.secretaryText",
    "chat.stella.agents.preset.bookkeepingText",
    "chat.stella.agents.preset.researchText",
    "chat.stella.agents.preset.travelText",
  ] as const) {
    assert(translate("ja", key).length > 20, key);
  }
});

test("StellaSidebar: the row menu is placed from the left edge", () => {
  // Regression: the menu was anchored to the viewport's RIGHT edge, so a
  // right click near the left edge (the sidebar IS the left edge) pushed the
  // menu off the screen. It is drawn from the point it was opened at, and
  // that point is measured against the left edge.
  const source = fsSync.readFileSync(
    new URL("./StellaSidebar.tsx", import.meta.url),
    "utf8",
  );
  // The anchor stores a left offset, not a right one.
  assertStringIncludes(source, "x: number;");
  assertEquals(
    /right: globalThis\.innerWidth - /.test(source),
    false,
    "the menu must not be anchored to the right edge",
  );
  // It is clamped to the window after it renders: a constant would be wrong,
  // because the menu sizes itself to its items and to the language.
  assertStringIncludes(source, "getBoundingClientRect();");
  assertStringIncludes(source, "globalThis.innerWidth - rect.width");
  assertStringIncludes(source, "globalThis.innerHeight - rect.height");
  // And it is drawn from that measurement, hidden until it lands (shownPos
  // is `pos` while open, and the last measurement held for the exit).
  assertStringIncludes(source, "left: shownPos?.x ?? shownMenu.x");
  assertStringIncludes(source, 'shownPos === null ? "hidden" : "visible"');
});

test("StellaSidebar: a created agent is in the list before it is opened", () => {
  // Regression: 作成 closed the dialog and left the screen on the list. The
  // selection was made first, and the App sends an address naming an agent
  // its list cannot find back to the list — a new agent is exactly that
  // until the list is re-read, and a re-read cannot land before the
  // selection does. The create's answer carries the row, so it reaches the
  // list first.
  //
  // The dialog is the App's (the title bar opens the same one at phone
  // widths), so the two steps are in two files: the dialog hands over only
  // the row the server answered, and the App puts it into the list before it
  // moves the address.
  const dialog = fsSync.readFileSync(
    new URL("./stella/AgentCreateDialog.tsx", import.meta.url),
    "utf8",
  );
  assertStringIncludes(dialog, "onCreated(agent)");
  const app = fsSync.readFileSync(
    new URL("../App.tsx", import.meta.url),
    "utf8",
  );
  const start = app.indexOf("agentCreate={");
  const body = app.slice(start, app.indexOf("agentEdit={", start));
  const row = body.indexOf("stella.applyAgent(agent)");
  const selection = body.indexOf("goToStellaAgent(agent.id)");
  assert(row >= 0, "the create's answer must reach the list");
  assert(selection > row, "the row must be in the list before it is named");
  // A re-read is not what puts it there: that would be a second answer to a
  // question already answered, and it arrives too late.
  assertEquals(body.includes("reloadAgents"), false);
});

test("StellaSidebar: the main agent's row carries the main label", () => {
  const html = render([{ ...agent("a1"), isPrimary: true }, agent("a2")]);
  assertStringIncludes(html, "stella-agent-primary");
  assertStringIncludes(html, "メイン");
});

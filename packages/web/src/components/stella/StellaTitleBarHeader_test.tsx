import { test } from "bun:test";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../../i18n.ts";
import type { StellaAgentSummary } from "../../types.ts";
import { StellaTitleBarHeader } from "./StellaTitleBarHeader.tsx";

/** One agent, named so the header has something to show. */
const agent: StellaAgentSummary = {
  id: "a1",
  name: "Aide",
  icon: "",
  model: null,
  disabledAt: null,
  createdAt: 0,
  updatedAt: 0,
  preview: null,
  unread: 0,
};

function render(
  overrides: {
    agent?: StellaAgentSummary | null;
    onBack?: () => void;
    onToggleSidebar?: () => void;
    sidebarCollapsed?: boolean;
    onEditAgent?: () => void;
    onToggleScreen?: () => void;
    screenOpen?: boolean;
    searchQuery?: string;
    onSearchQueryChange?: (query: string) => void;
    searchBarOpen?: boolean;
    onSearchBarClose?: () => void;
  } = {},
): string {
  initLocale("ja");
  return renderToString(
    createElement(StellaTitleBarHeader, {
      agent: overrides.agent === undefined ? agent : overrides.agent,
      onEditAgent: overrides.onEditAgent ?? (() => {}),
      ...(overrides.onBack === undefined ? {} : { onBack: overrides.onBack }),
      ...(overrides.onToggleSidebar === undefined
        ? {}
        : { onToggleSidebar: overrides.onToggleSidebar }),
      ...(overrides.sidebarCollapsed === undefined
        ? {}
        : { sidebarCollapsed: overrides.sidebarCollapsed }),
      ...(overrides.onToggleScreen === undefined
        ? {}
        : { onToggleScreen: overrides.onToggleScreen }),
      screenOpen: overrides.screenOpen ?? false,
      ...(overrides.onSearchQueryChange === undefined
        ? {}
        : { onSearchQueryChange: overrides.onSearchQueryChange }),
      searchQuery: overrides.searchQuery ?? "",
      ...(overrides.searchBarOpen === undefined
        ? {}
        : { searchBarOpen: overrides.searchBarOpen }),
      ...(overrides.onSearchBarClose === undefined
        ? {}
        : { onSearchBarClose: overrides.onSearchBarClose }),
    }),
  );
}

/** The toggle's opening tag, or "" when it is not drawn. The attributes come
 * out in render order (not source order), so the tag is located by the class
 * it carries. */
function toggleTag(html: string): string {
  const at = html.indexOf("stella-screen-toggle");
  if (at < 0) return "";
  const start = html.lastIndexOf("<button", at);
  return html.slice(start, html.indexOf(">", at) + 1);
}

test("StellaTitleBarHeader: the open agent is the title", () => {
  const html = render();
  // The face and the name are the two things a message app puts at the top
  // of a conversation, and both are the agent's.
  assertStringIncludes(html, "stella-titlebar");
  assertStringIncludes(html, "stella-titlebar-avatar");
  assertStringIncludes(html, ">Aide</h1>");
  // The app's own name is not beside it: this strip names the conversation,
  // and the mode's name in the corner would name a setting, not the window.
  assertEquals(html.includes("Lumisca Agent"), false);
});

test("StellaTitleBarHeader: with nothing picked the strip names nothing", () => {
  // The phone's list screen and the first run both have no open agent. The
  // app's own name stood here, and a window already framed as Lumisca Agent
  // was naming itself twice; the strip is a drag surface and the controls'
  // row then, not a caption. There is no face to edit, either.
  const html = render({ agent: null });
  assertEquals(html.includes("stella-titlebar-name"), false);
  assertEquals(html.includes("Lumisca Agent"), false);
  assertEquals(html.includes("stella-titlebar-avatar"), false);
  assertEquals(html.includes("stella-back"), false);
});

test("StellaTitleBarHeader: the info toggle is drawn while a conversation is open", () => {
  const onToggle = () => {};
  const running = render({ onToggleScreen: onToggle });
  const tag = toggleTag(running);
  assert(tag !== "", "the toggle is missing while a conversation is open");
  // Closed reads as "not pressed" and as the arrow that pulls the panel out;
  // the label says what the next click does.
  assertStringIncludes(tag, 'aria-pressed="false"');
  assertStringIncludes(tag, 'title="情報を表示"');
  assert(!tag.includes(" on "), `closed must not carry .on: ${tag}`);
  assertStringIncludes(running, 'tabler-icon-layout-sidebar-right-expand"');

  // Open: pressed, the arrow that pushes the panel shut, and the label names
  // the other way. The pair differs by the arrow rather than by the window:
  // both name the panel, and the direction tells which way the next click
  // moves it.
  const open = render({ onToggleScreen: onToggle, screenOpen: true });
  const openTag = toggleTag(open);
  assertStringIncludes(openTag, 'aria-pressed="true"');
  assertStringIncludes(openTag, 'title="情報を隠す"');
  assertStringIncludes(open, 'tabler-icon-layout-sidebar-right-collapse"');
});

test("StellaTitleBarHeader: the toggle exists while a conversation is open", () => {
  // The panel now holds what the conversation can reach (a lent folder) as
  // well as the screen, so a starting machine is no reason to withhold it.
  assertStringIncludes(
    toggleTag(render({ onToggleScreen: () => {} })),
    "stella-screen-toggle",
  );
  // A caller that offers no toggle at all (no conversation, or a hand-over
  // owns the pane) gets no button.
  assertEquals(toggleTag(render()), "");
});

test("StellaTitleBarHeader: the machine's state is not drawn here", () => {
  // A reason is a sentence ("podman is not available: ..."), and this strip
  // is one line holding a name. The strip says who the conversation is with;
  // why the machine is down belongs to StellaView, which has the room.
  const html = render();
  assertEquals(html.includes("stella-note"), false);
  assertEquals(html.includes('role="alert"'), false);
});

test("StellaTitleBarHeader: the back button appears only when the caller gives one", () => {
  // A phone has one screen at a time, so the way back to the list is a
  // control on the conversation. A wide window has the list beside it, and
  // a back button there would point at something already visible — which is
  // why its absence is decided by the caller, not by CSS.
  assertEquals(render().includes("stella-back"), false);
  const narrow = render({ onBack: () => {} });
  assertStringIncludes(narrow, "stella-back");
  assertStringIncludes(narrow, "エージェント一覧に戻る");
});

test("StellaTitleBarHeader: the sidebar toggle mirrors the desktop sidebar state", () => {
  assertEquals(render().includes("stella-sidebar-toggle"), false);
  const expanded = render({
    onToggleSidebar: () => {},
    sidebarCollapsed: false,
  });
  assertStringIncludes(expanded, "stella-sidebar-toggle on");
  assertStringIncludes(expanded, 'aria-pressed="true"');
  assertStringIncludes(expanded, 'title="サイドバーを隠す"');
  assertStringIncludes(expanded, 'tabler-icon-layout-sidebar-left-collapse"');

  const collapsed = render({
    onToggleSidebar: () => {},
    sidebarCollapsed: true,
  });
  assertStringIncludes(collapsed, 'aria-pressed="false"');
  assertStringIncludes(collapsed, 'title="サイドバーを表示"');
  assertStringIncludes(collapsed, 'tabler-icon-layout-sidebar-left-expand"');
});

test("StellaTitleBarHeader: the search field is centred and is a real input", () => {
  assertEquals(render().includes("stella-search-box"), false);
  const html = render({ onSearchQueryChange: () => {} });
  // A Fluent-style search field with the visible placeholder, the shortcut
  // hint, and the accessible name. It is the input itself, not a button that
  // opens a second one.
  assertStringIncludes(html, "stella-search-box");
  assertStringIncludes(html, 'class="stella-search-input"');
  assertStringIncludes(html, 'type="search"');
  assertStringIncludes(html, 'placeholder="検索"');
  assertStringIncludes(html, 'aria-label="会話を検索"');
  assertStringIncludes(html, "Ctrl K");
  assertEquals(html.includes("stella-search-toggle"), false);
  // It sits between the two flexible ends, so the left group and the right
  // toggle stay on their edges around it.
  const start = html.indexOf("stella-titlebar-start");
  const search = html.indexOf("stella-search-box");
  const end = html.indexOf("stella-titlebar-end");
  assert(start >= 0 && search > start && end > search, html);

  const withQuery = render({
    onSearchQueryChange: () => {},
    searchQuery: "hello",
  });
  assertStringIncludes(withQuery, 'value="hello"');
  assertStringIncludes(withQuery, "stella-search-clear");
  assertEquals(withQuery.includes("Ctrl K"), false);
});

test("StellaTitleBarHeader: the phone search bar takes the whole title bar", () => {
  // At phone width the field is hidden and the app menu opens it. While it
  // is open the header marks itself and draws its own way out.
  const html = render({
    onSearchQueryChange: () => {},
    searchBarOpen: true,
    onSearchBarClose: () => {},
  });
  assertStringIncludes(html, 'class="stella-titlebar searching"');
  assertStringIncludes(html, "stella-search-back");
  assertStringIncludes(html, 'aria-label="検索を閉じる"');
  const closed = render({ onSearchQueryChange: () => {} });
  assertStringIncludes(closed, 'class="stella-titlebar"');
  assertEquals(closed.includes("stella-search-back"), false);
});

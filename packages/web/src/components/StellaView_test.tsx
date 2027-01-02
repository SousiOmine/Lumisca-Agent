import { test } from "bun:test";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../i18n.ts";
import {
  emptyStellaState,
  type StellaConversationState,
} from "../stella-state.ts";
import type {
  FolderShare,
  StellaAgentSummary,
  StellaStatus,
} from "../types.ts";
import { StellaView } from "./StellaView.tsx";

/** One agent, so the header (and the screen toggle it holds) is drawn. The
 * other props are the App's job, not the subject. */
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

function status(overrides: Partial<StellaStatus> = {}): StellaStatus {
  return {
    availability: { available: true },
    starting: false,
    reason: "",
    ...overrides,
  };
}

function render(
  overrides: {
    status?: StellaStatus;
    conversation?: Partial<StellaConversationState> | null;
    loading?: boolean;
    /** The reader's choice for the screen pane (see StellaViewProps). */
    screenOpen?: boolean;
    searchQuery?: string;
  } = {},
): string {
  initLocale("ja");
  return renderToString(
    createElement(StellaView, {
      agent,
      conversation:
        overrides.conversation === null
          ? null
          : { ...emptyStellaState("Aide"), ...overrides.conversation },
      sessionId: "s1",
      conversationError: null,
      status: overrides.status ?? status(),
      screenOpen: overrides.screenOpen ?? false,
      onScreenOpenChange: () => {},
      searchQuery: overrides.searchQuery ?? "",
      input: "",
      onInputChange: () => {},
      loading: overrides.loading ?? false,
      images: [],
      onImagesChange: () => {},
      files: [],
      onFilesChange: () => {},
      onPrompt: () => Promise.resolve(),
      onAbort: () => {},
      onEnableAgent: () => Promise.resolve(),
      onRewind: () => Promise.resolve(),
      onUploadFile: () => ({ done: Promise.resolve(""), cancel: () => {} }),
      onLoadOlder: () => false,
      onLoadOlderUntil: () => Promise.resolve(false),
      loadingOlder: false,
      onFinishHandover: () => Promise.resolve(),
      onAnswer: () => Promise.resolve(),
      onProvideEnv: () => Promise.resolve(),
      onDeclineEnv: () => Promise.resolve(),
      onLendShare: () => Promise.resolve(),
      onDeclineShare: () => Promise.resolve(),
      onOpenSettings: () => {},
    }),
  );
}

test("StellaView: the pane is the conversation's information", () => {
  // Nothing of the pane is drawn before the reader asks for it: no column,
  // and with it no VNC connection (StellaPane connects on mount).
  assertEquals(render().includes("stella-pane"), false);
  // The choice is the caller's, so opening it has to be enough to draw it.
  const opened = render({ screenOpen: true });
  assertStringIncludes(opened, "stella-pane");
  // The panel also carries the open agent's settings. The routine list is
  // read only when the reader opens the item, so a closed panel adds the
  // heading and the row, not a request or a list.
  assertStringIncludes(opened, ">設定<");
  assertStringIncludes(opened, ">ルーチン<");
  assertEquals(opened.includes("routine-panel"), false);
  // Watching is not driving: the clipboard controls belong to the hand-over
  // (the server refuses a write outside it, and the buttons would be dead).
  assertEquals(opened.includes("stella-handover-clipboard"), false);
  // The panel holds more than the picture (a lent folder, and how to take it
  // back), so a machine that is not running is not a reason to withhold it:
  // the body says the screen is not there yet, and the rest still reads.
  assertStringIncludes(
    render({
      screenOpen: true,
      status: status(),
    }),
    "stella-pane",
  );
});

test("StellaView: the search panel has no input of its own", () => {
  // The title bar's field is the only search input. The panel under the title
  // bar only carries status and hits; a second field here left the title-bar
  // box looking like a dummy control.
  assertEquals(render().includes("stella-search-panel"), false);
  const html = render({ searchQuery: "hello" });
  assertStringIncludes(html, "stella-search-panel");
  assertStringIncludes(html, "stella-search-status");
  assertEquals(html.includes("stella-search-input"), false);
  assertEquals(html.includes("stella-search-bar"), false);
  assertEquals(html.includes("stella-search-close"), false);
});

test("StellaView: the panel is named without a title row", () => {
  // The sections inside the panel (the screen, the lent folders and the
  // agent's settings) name themselves, so a heading over them said it twice
  // and took a row for it. The region keeps its name for assistive
  // technology.
  const html = render({ screenOpen: true });
  assertStringIncludes(html, 'aria-label="情報"');
  assertEquals(html.includes(">情報<"), false);
});

test("StellaView: a lent folder is named in the panel, with its way back", () => {
  // `screenOpen` is the title bar toggle's state; a static render does not
  // run effects.
  const html = render({
    screenOpen: true,
    conversation: {
      shares: [
        {
          id: "g1",
          name: "proj",
          path: "/Users/me/proj",
          host: { platform: "macos", name: "mac", shell: "zsh" },
          write: false,
          expiresAt: Date.now() + 30 * 60_000,
        },
      ],
    },
  });
  assertStringIncludes(html, "stella-pane");
  assertStringIncludes(html, "/lend/proj");
  assertStringIncludes(html, "読み取りのみ");
  assertStringIncludes(html, "切断");
});

test("StellaView: a hand-over draws the pane whatever the caller chose", () => {
  const html = render({
    conversation: {
      handover: {
        toolCallId: "t1",
        reason: "ログインが必要です",
        instructions: "パスワードを入力してください",
        expiresAt: Date.now() + 15 * 60_000,
      },
    },
  });
  // The run is blocked on this pane, so it is drawn regardless of the user's
  // choice, and there is nothing to close it into.
  assertStringIncludes(html, "stella-pane");
  // The bar says when the wait ends by itself: a user who returns after the
  // deadline finds the run already moving and needs to have been told (#36).
  assertStringIncludes(html, "stella-handover-deadline");
  // The screen is the user's, and so is its clipboard: the two words are
  // drawn with the hand-over.
  assertStringIncludes(html, "stella-handover-clipboard");
});

test("StellaView: the env request is a card in the conversation", () => {
  // The run is blocked on this request, but it is drawn as a card at the live
  // edge of the transcript rather than as a sheet over the window: reading
  // the conversation, or writing a sentence of one's own, must stay possible
  // while the value is fetched from somewhere else.
  const expiresAt = Date.now() + 15 * 60_000;
  const html = render({
    conversation: {
      envRequest: {
        toolCallId: "t1",
        name: "OPENAI_API_KEY",
        exists: false,
        expiresAt,
      },
    },
  });
  assertStringIncludes(html, "env-request-card");
  assertStringIncludes(html, "stella-column");
  assertStringIncludes(html, "OPENAI_API_KEY");
  // Nothing covers the conversation: no backdrop, no dialog role.
  assertEquals(html.includes("modal-backdrop"), false);
  assertEquals(html.includes('role="dialog"'), false);
  // A password field: the value is not meant to be read off the screen, and
  // the browser must not offer to remember it.
  assertStringIncludes(html, 'type="password"');
  assertStringIncludes(html, 'autocomplete="off"');
  // A first entry says nothing about replacing; an existing one does.
  assertEquals(html.includes("env-request-existing"), false);
  assertStringIncludes(
    render({
      conversation: {
        envRequest: {
          toolCallId: "t1",
          name: "GITHUB_TOKEN",
          exists: true,
          expiresAt,
        },
      },
    }),
    "env-request-existing",
  );
});

test("StellaView: the folder request is a card too, and a browser says it cannot pick", () => {
  // The same edge as the env card: the agent asks, the run waits, and the
  // reader answers in the conversation. This test runs as a plain browser (no
  // bridge origin), so the card has to say that a folder cannot be chosen
  // here instead of offering a button that cannot work — the desktop variant
  // is ShareRequestCard_test.tsx.
  const html = render({
    conversation: {
      running: true,
      shareRequest: {
        kind: "lend",
        toolCallId: "t1",
        reason: "read the CSV exports in my Downloads folder",
        expiresAt: Date.now() + 15 * 60_000,
      },
    },
  });
  assertStringIncludes(html, "フォルダーの共有");
  assertStringIncludes(html, "read the CSV exports in my Downloads folder");
  assertStringIncludes(html, "この画面からはフォルダーを選べません");
  assertStringIncludes(html, "共有しない");
  // The run is blocked on the card, so the typing dots are not drawn: two
  // opposite signals in one column would read as a stuck run.
  assertEquals(html.includes("stella-running"), false, html);
});

test("StellaView: a folder disconnect is the page's errand, not a card", () => {
  // Nothing is put in front of the user: the page forwards the request to the
  // desktop shell, so the conversation shows the run still working (the dots)
  // and no question.
  const html = render({
    conversation: {
      running: true,
      shareRequest: {
        kind: "disconnect",
        toolCallId: "t9",
        id: "g1",
        name: "proj",
        expiresAt: Date.now() + 30_000,
      },
    },
  });
  assertEquals(html.includes("フォルダーの共有"), false, html);
  assertStringIncludes(html, "stella-running");
});

test("StellaView: a failed send leaves the conversation on screen", () => {
  // The hook puts a prompt/abort failure on the conversation, not on the
  // "could not open it" error: replacing the transcript with an error screen
  // because one send failed throws away the history the user retries from.
  const html = render({
    conversation: {
      entries: [
        {
          role: "user",
          text: "README を直して",
          segments: [{ type: "text", text: "README を直して" }],
          attachments: [],
          files: [],
          timestamp: 1,
        },
      ],
      error: "サーバー側でエラーが起きました",
    },
  });
  // The conversation is still drawn, and the failure sits inside it.
  assertStringIncludes(html, "README を直して");
  assertStringIncludes(html, "stella-column");
  assertStringIncludes(html, "サーバー側でエラーが起きました");
  assertEquals(html.includes("会話を開けませんでした"), false);
});

test("StellaView: opening a conversation shows the wait, not an empty pane", () => {
  // Opening means starting the machine, so the pane has a placeholder while
  // it is in flight. An empty transcript reads as "the tap did nothing".
  const waiting = render({ conversation: null, loading: true });
  assertStringIncludes(waiting, "stella-loading");
  assertStringIncludes(waiting, "読み込んでいます");
  // Once nothing is in flight the spot carries no sentence: the composer
  // stays disabled until the conversation exists.
  const idle = render({ conversation: null, loading: false });
  assertEquals(idle.includes("stella-loading"), false);
  assertEquals(idle.includes("依頼を入力してください"), false);
});

/** A folder lent from the user's own computer (core/domain/share.ts). The
 * paths are display strings: nothing on the client turns them into a path. */
const lent: FolderShare = {
  id: "g1",
  name: "proj",
  path: "/Users/me/proj",
  host: { platform: "macos", name: "Mac", shell: "zsh" },
  write: true,
  expiresAt: 0,
};

test("StellaView: a lent folder colours the composer and counts itself", () => {
  // A loan is a fact about what the next message can reach, and it leaves no
  // other trace on screen: the tools reach /lend/<name> without saying so.
  // Without the line and the frame, a user has no way to see from the
  // conversation that the agent is working on a folder of their computer.
  const html = render({ conversation: { shares: [lent] } });
  assertStringIncludes(html, "share-notice");
  assertStringIncludes(html, "1個のフォルダーを共有中");
  // The frame answers the same fact (composer.css, the lent folders block).
  assertStringIncludes(html, "input-composer sharing");
  // The folder's own path is on the line as its tooltip, so the count can be
  // checked against what the user picked.
  assertStringIncludes(html, "/Users/me/proj");
});

test("StellaView: the line counts the loans it was given", () => {
  // The whole list travels on every change (see stella-state), so the count
  // is the length of what arrived — no client-side tally to drift.
  const html = render({
    conversation: {
      shares: [
        lent,
        { ...lent, id: "g2", name: "docs", path: "/Users/me/docs" },
      ],
    },
  });
  assertStringIncludes(html, "2個のフォルダーを共有中");
  assertStringIncludes(html, "/Users/me/docs");
});

test("StellaView: no lent folder leaves the composer alone", () => {
  // The usual conversation: no loans, so nothing about them is drawn and the
  // capsule keeps its neutral frame.
  const html = render();
  assertEquals(html.includes("share-notice"), false);
  assertEquals(html.includes("input-composer sharing"), false);
});

test("StellaView: the send button sits in the field's row", () => {
  // stella has no model line, so a row under the field would hold nothing
  // but the send and stop buttons. They join the field's own row instead:
  // the capsule is one line tall until the message grows, and the second
  // row is gone rather than left empty.
  const html = render();
  assertStringIncludes(html, "input-composer compact");
  assertStringIncludes(html, "input-actions");
  assertEquals(html.includes("input-row"), false);
});

test("StellaView: a disabled conversation has no composer", () => {
  // A disabled agent keeps its history readable and nothing else: the field
  // is gone rather than disabled (an input that accepts text and a button
  // that refuses it promises something the screen cannot keep), and the way
  // back is the one action left.
  const html = render({ conversation: { disabled: true } });
  assertStringIncludes(html, "このエージェントは無効化されています");
  assertStringIncludes(html, "有効化");
  assertEquals(html.includes("input-composer"), false);
  // No screen either: its desktop was given back when the agent was switched
  // off, and the toggle would start the one that release exists for.
  assertEquals(html.includes("stella-pane"), false);
});

test("StellaView: a pending question is drawn in the conversation", () => {
  const html = render({
    conversation: {
      questions: [
        {
          toolCallId: "acp:acp-1:1",
          questions: [
            {
              id: "permission",
              header: "devin",
              question: "コマンドを実行: ls",
              options: [{ label: "許可" }],
            },
          ],
        },
      ],
    },
  });
  assertStringIncludes(html, "question-card");
  assertStringIncludes(html, "コマンドを実行: ls");
});

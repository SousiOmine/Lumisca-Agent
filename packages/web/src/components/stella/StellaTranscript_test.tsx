import { test } from "bun:test";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../../i18n.ts";
import {
  emptyStellaState,
  type StellaConversationState,
} from "../../stella-state.ts";
import type { PendingPrompt } from "../../types.ts";
import { StellaTranscript } from "./StellaTranscript.tsx";

/** Render a conversation. What arrives here is already the conversation —
 * the server's projection never sends the model's rows — so the assertions
 * are about what a conversation looks like, not about filtering. */
function render(
  state: Partial<StellaConversationState>,
  pending?: PendingPrompt,
  extra: Record<string, unknown> = {},
): string {
  initLocale("ja");
  return renderToString(
    createElement(StellaTranscript, {
      conversation: { ...emptyStellaState("Aide"), ...state },
      ...(pending === undefined ? {} : { pending }),
      visualBase: "/api/sessions/s/visual/",
      attachBase: "/api/sessions/s/attachment/",
      uploadBase: "/api/stella/conversations/a1/upload",
      onRewind: () => {},
      onSend: () => {},
      onAnswer: () => Promise.resolve(),
      onProvideEnv: () => Promise.resolve(),
      onDeclineEnv: () => Promise.resolve(),
      onPickShare: () => Promise.resolve(),
      onDeclineShare: () => Promise.resolve(),
      onLoadOlder: () => false,
      loadingOlder: false,
      ...extra,
    }),
  );
}

test("StellaTranscript: the words come out in order", () => {
  const html = render({
    entries: [
      {
        role: "user",
        text: "README を直して",
        segments: [{ type: "text", text: "README を直して" }],
        attachments: [],
        files: [],
        timestamp: 1,
      },
      {
        role: "assistant",
        text: "直しました。",
        segments: [{ type: "text", text: "直しました。" }],
        attachments: [],
        files: [],
        timestamp: 2,
      },
      {
        role: "user",
        text: "ありがとう",
        segments: [{ type: "text", text: "ありがとう" }],
        attachments: [],
        files: [],
        timestamp: 3,
      },
    ],
  });

  const first = html.indexOf("README を直して");
  const second = html.indexOf("直しました。");
  const third = html.indexOf("ありがとう");
  assertStringIncludes(html, "msg-user-wrap");
  assertEquals(first !== -1 && second > first && third > second, true, html);
});

test("StellaTranscript: a card renders with its JSON", () => {
  const json =
    '{"version":1,"state":{},"root":"screen","elements":{"screen":{"type":"Screen","children":["t"]},"t":{"type":"Text","props":{"text":"進めますか。"}}}}';
  const html = render({
    entries: [
      {
        role: "assistant",
        text: "確認します。",
        segments: [
          { type: "text", text: "確認します。" },
          {
            type: "app",
            json,
          },
        ],
        attachments: [],
        files: [],
        timestamp: 1,
      },
    ],
  });

  assertStringIncludes(html, "app-card");
  assertStringIncludes(html, "確認");
  assertStringIncludes(html, "進めますか。");
});

test("StellaTranscript: a message never streams", () => {
  // The agent's own text is its working notes and never arrives here, so a
  // run shows the typing dots alone until it SENDS something. There is no
  // cursor and no half-written bubble to draw.
  const html = render({ running: true });
  assertStringIncludes(html, "stella-running");
  assertEquals(html.includes("cursor"), false, html);
});

test("StellaTranscript: a run with nothing to show yet is typing dots", () => {
  const html = render({ running: true });
  // The wait is drawn where the reply will go: three dots and a quiet
  // high-level phase label.
  assertStringIncludes(html, "stella-running");
  assertStringIncludes(html, "stella-typing-dot");
  assertStringIncludes(html, "stella-activity-label");
  assertStringIncludes(html, "作業中");
  assertEquals(html.includes("stella-msg-avatar"), false, html);
  const browsing = render({ running: true, activity: "browsing" });
  assertStringIncludes(browsing, "画面を確認中");
});

test("StellaTranscript: a blocked run asks in a card, not in dots", () => {
  const html = render({
    running: true,
    envRequest: {
      toolCallId: "t1",
      name: "OPENAI_API_KEY",
      exists: false,
      expiresAt: Date.now() + 15 * 60_000,
    },
  });
  // The request sits where the reply would: in the message column, so the
  // answer is given in the conversation it belongs to.
  assertStringIncludes(html, "env-request-card");
  assertStringIncludes(html, "OPENAI_API_KEY");
  assertEquals(html.includes("stella-msg-avatar"), false, html);
  // The dots say the agent is composing. It is blocked on the user instead,
  // and the card says so: both at once would read as a stuck run.
  assertEquals(html.includes("stella-typing"), false);
});

test("StellaTranscript: the last failure is shown, not swallowed", () => {
  const html = render({ error: "provider not configured" });
  assertStringIncludes(html, "provider not configured");
  assertStringIncludes(html, 'role="alert"');
});

test("StellaTranscript: nothing of the model's machinery can appear", () => {
  // The projection is the server's job (see stella-stream_test); this is the
  // structural check: the component has no way to draw a tool row, a work
  // log or a context row even if one were passed.
  const html = render({
    entries: [
      {
        role: "assistant",
        text: "答えです。",
        segments: [{ type: "text", text: "答えです。" }],
        attachments: [],
        files: [],
        timestamp: 1,
      },
    ],
  });
  for (const forbidden of [
    "tool-timeline",
    "agent-work-log",
    "agent-activity",
    "notification-timeline",
  ]) {
    assertEquals(html.includes(forbidden), false, forbidden);
  }
});

test("StellaTranscript: a conversation reads as messages, not rows", () => {
  const html = render(
    {
      entries: [
        {
          role: "user",
          text: "直して",
          segments: [{ type: "text", text: "直して" }],
          attachments: [],
          files: [],
          timestamp: Date.now(),
        },
        {
          role: "assistant",
          text: "直しました。",
          segments: [{ type: "text", text: "直しました。" }],
          attachments: [],
          files: [],
          timestamp: Date.now() + 1,
        },
      ],
    },
    undefined,
    { agentName: "Aide", agentId: "a1" },
  );
  // The reader's own message keeps the shared bubble element, and the
  // agent's answer is flat on the sheet with its avatar and name line.
  assertStringIncludes(html, "msg-user-wrap");
  assertStringIncludes(html, "stella-msg");
  assertStringIncludes(html, "stella-msg-bubble");
  assertStringIncludes(html, "stella-msg-avatar");
  // Each message carries the time it was said.
  assertStringIncludes(html, "msg-time");
  // The reader's own message: the time is the RIGHTMOST thing there, so the
  // clock does not move when the actions appear on hover.
  const userMeta = html.slice(
    html.indexOf('class="msg-meta"'),
    html.indexOf('class="msg-meta start"'),
  );
  const order = [
    ...userMeta.matchAll(/class="(msg-action-btn|msg-time)"/g),
  ].map((match) => match[1]);
  assertEquals(order.at(-1), "msg-time", order.join(","));
  // The agent's name and clock share the line above its body, in that
  // order; the meta row under the body holds the actions.
  const who = html.slice(
    html.indexOf('class="stella-msg-who"'),
    html.indexOf('class="stella-msg-bubble"'),
  );
  assertStringIncludes(who, "stella-msg-name");
  assert(who.indexOf("Aide") < who.indexOf("msg-time"), who);
  const agentMeta = html.slice(html.indexOf('class="msg-meta start"'));
  // Drawn at rest: this bubble is no `.msg-user-wrap`, so a control waiting
  // for the hover was drawn nowhere at all (see styles_test.ts).
  assertStringIncludes(agentMeta, "msg-action-btn rest");
});

test("StellaTranscript: consecutive agent messages are separate bubbles", () => {
  const now = Date.now();
  const html = render(
    {
      entries: [
        {
          role: "user",
          text: "一つ目",
          segments: [{ type: "text", text: "一つ目" }],
          attachments: [],
          files: [],
          timestamp: now,
        },
        {
          role: "assistant",
          text: "返事一",
          segments: [{ type: "text", text: "返事一" }],
          attachments: [],
          files: [],
          timestamp: now + 1,
        },
        {
          role: "assistant",
          text: "返事二",
          segments: [{ type: "text", text: "返事二" }],
          attachments: [],
          files: [],
          timestamp: now + 2,
        },
      ],
    },
    undefined,
    { agentName: "Aide", agentId: "a1" },
  );
  // Two replies in a row are two messages, and the second is a
  // continuation: the gap closes and the avatar and name are not repeated.
  assertEquals(
    (html.match(/class="stella-msg stella-msg-agent continued"/g) ?? []).length,
    1,
  );
  assertEquals((html.match(/class="stella-msg-bubble"/g) ?? []).length, 2);
  assertEquals((html.match(/stella-msg-avatar/g) ?? []).length, 1);
  assertEquals((html.match(/class="stella-msg-name"/g) ?? []).length, 1);
});

test("StellaTranscript: another agent's message is labelled and outlined", () => {
  const html = render(
    {
      entries: [
        {
          role: "assistant",
          text: "調べた結果です。",
          segments: [{ type: "text", text: "調べた結果です。" }],
          attachments: [],
          files: [],
          timestamp: 1,
          fromAgent: { id: "a2", name: "調べ役" },
        },
      ],
    },
    undefined,
    { agentName: "Aide", agentId: "a1" },
  );
  // The sender is labelled above the body, and the body is marked so the
  // outlined card distinguishes another agent's words from this agent's own.
  assertStringIncludes(html, 'data-from-agent="true"');
  assertStringIncludes(html, "stella-msg-from");
  assertStringIncludes(html, "調べ役");
  // The avatar belongs to the sender, not to the open agent.
  assertStringIncludes(html, "stella-msg-avatar");
  assertEquals(html.includes('class="stella-msg-name"'), false, html);
});

test("StellaTranscript: a new day opens a separator", () => {
  const today = new Date(2026, 8, 15, 12, 0).getTime();
  const yesterday = new Date(2026, 8, 14, 12, 0).getTime();
  const html = render({
    entries: [
      {
        role: "user",
        text: "昨日の話",
        segments: [{ type: "text", text: "昨日の話" }],
        attachments: [],
        files: [],
        timestamp: yesterday,
      },
      {
        role: "user",
        text: "今日の話",
        segments: [{ type: "text", text: "今日の話" }],
        attachments: [],
        files: [],
        timestamp: today,
      },
    ],
  });
  const separators = html.match(/class="stella-day"/g) ?? [];
  assertEquals(separators.length, 2, "one separator per day");
  assertStringIncludes(html, "昨日");
  assertStringIncludes(html, "今日");
});

test("StellaTranscript: the agent's time starts at its words' edge", () => {
  // The agent's message box is as wide as its content, so a right-aligned
  // time moved with every message's length. The `start` modifier pins it to
  // the left edge, where the words begin; the user's own time stays at the
  // right, under their capsule.
  const html = render({
    entries: [
      {
        role: "user",
        text: "短い",
        segments: [{ type: "text", text: "短い" }],
        attachments: [],
        files: [],
        timestamp: 1,
      },
      {
        role: "assistant",
        text: "長い返事。".repeat(40),
        segments: [{ type: "text", text: "長い返事。".repeat(40) }],
        attachments: [],
        files: [],
        timestamp: 2,
      },
    ],
  });
  assertStringIncludes(html, 'class="msg-meta start"');
  assertStringIncludes(html, 'class="msg-meta"');
});

test("StellaTranscript: a prompt's pictures are drawn outside the bubble", () => {
  const html = render({
    entries: [
      {
        role: "user",
        text: "",
        segments: [],
        attachments: [],
        files: [
          {
            name: "image-1.png",
            path: "/home/agent/agents/a1/uploads/1-ab/01-image-1.png",
            size: 5,
            ref: "uploads/1-ab/01-image-1.png",
            image: true,
          },
        ],
        timestamp: 1,
      },
    ],
  });
  // An image-only prompt draws no capsule at all: the picture is the
  // message. It is read back from the machine rather than carried in the
  // entry, so the tile's src is the upload route's preview.
  assertStringIncludes(html, "msg-attachments");
  assertStringIncludes(html, "msg-attachment-images");
  assertEquals(html.includes('class="msg user"'), false);
  assertStringIncludes(html, "/upload?ref=uploads%2F1-ab%2F01-image-1.png");
});

test("StellaTranscript: a prompt's files are cards under the text", () => {
  const html = render({
    entries: [
      {
        role: "user",
        text: "ログを見て",
        segments: [{ type: "text", text: "ログを見て" }],
        attachments: [],
        files: [
          {
            name: "build.log",
            path: "/home/agent/agents/a1/uploads/1-ab/01-build.log",
            size: 2048,
            ref: "uploads/1-ab/01-build.log",
            image: false,
          },
        ],
        timestamp: 1,
      },
    ],
  });
  // The words stay in the capsule and the file is a card after it.
  assertStringIncludes(html, 'class="msg user"');
  assertStringIncludes(html, "msg-attachment-files");
  assertStringIncludes(html, "build.log");
  assertStringIncludes(html, "2 KB");
  assertStringIncludes(html, 'download="build.log"');
  assertStringIncludes(html, "preview=0");
  assertEquals(
    html.indexOf("ログを見て") < html.indexOf("msg-attachments"),
    true,
    html,
  );
});

test("StellaTranscript: a conversation with nothing said yet says so", () => {
  // A fresh agent's pane used to be blank, which reads as a view that failed
  // to load rather than as "nothing has been said yet".
  const html = render({});
  assertStringIncludes(html, "まだメッセージがありません");
  assertStringIncludes(html, 'role="status"');
  // A run in progress has the typing dots to say it is alive; the empty line
  // would contradict them.
  const running = render({ running: true });
  assertEquals(running.includes("まだメッセージがありません"), false);
});

test("StellaTranscript: an answer's code scrolls inside the message", () => {
  // The body must carry the shared `.msg-body` as well as stella's own class:
  // chat.css holds the message body's language there — including
  // `.msg-body pre { overflow-x: auto }`, which is what keeps a long line
  // inside its code block. Without the class the <pre> had no scroller of its
  // own: one long line stretched the column, and the whole transcript could
  // be dragged sideways, which is a broken layout rather than a wide answer.
  // (The reader's own bubble already carried the class.)
  const html = render({
    entries: [
      {
        role: "assistant",
        text: "```ts\nconst veryLongIdentifierName = 1;\n```",
        segments: [
          {
            type: "text",
            text: "```ts\nconst veryLongIdentifierName = 1;\n```",
          },
        ],
        attachments: [],
        files: [],
        timestamp: Date.now(),
      },
    ],
  });
  assertStringIncludes(html, 'class="stella-msg-body msg-body markdown"');
});

test("StellaTranscript: a pending question is drawn where the run waits", () => {
  // An ACP agent's permission request is the only ask a stella session can
  // produce. The card must be in the transcript: the notification alone does
  // not let the user answer, and the run stays blocked until they do.
  const html = render({
    running: true,
    questions: [
      {
        toolCallId: "acp:acp-1:1",
        questions: [
          {
            id: "permission",
            header: "devin",
            question: "コマンドを実行: ls -la",
            options: [{ label: "許可" }, { label: "拒否" }],
          },
        ],
      },
    ],
  });

  assertStringIncludes(html, "question-card");
  assertStringIncludes(html, "devin");
  assertStringIncludes(html, "コマンドを実行: ls -la");
  assertStringIncludes(html, "許可");
  // A blocked run is not composing: the card replaces the typing dots.
  assertEquals(html.includes("stella-running"), false, html);
});

test("StellaTranscript: a bash approval request is drawn as an approval card", () => {
  const html = render({
    running: true,
    questions: [
      {
        toolCallId: "bash-approval:1",
        questions: [
          {
            id: "bash-approval",
            question: "rm -rf tmp",
            options: [{ label: "Allow" }, { label: "Deny" }],
            approval: {
              command: "rm -rf tmp",
              cwd: "/work",
              because: "ask rm *",
            },
          },
        ],
      },
    ],
  });

  assertStringIncludes(html, "bash-approval-card");
  assertStringIncludes(html, "rm -rf tmp");
  assertStringIncludes(html, "ask rm *");
  assertStringIncludes(html, "実行する");
  assertStringIncludes(html, "実行しない");
  assertEquals(html.includes("question-free-input"), false);
});

test("StellaTranscript: a pending file-only prompt is drawn, not the empty note", () => {
  const html = render(
    { entries: [] },
    {
      id: "p1",
      text: "",
      images: [],
      files: [
        {
          id: "f1",
          name: "report.txt",
          size: 12,
          file: new File([], "report.txt"),
          status: "done",
          uploaded: 12,
        },
      ],
      attachments: 1,
      knownKeys: new Set(),
      since: 0,
    },
  );
  assertStringIncludes(html, "report.txt");
  assertStringIncludes(html, "data-pending");
  // The empty-conversation note must not sit beside the prompt.
  assertEquals(html.includes("stella-loading"), false, html);
});

test("StellaTranscript: a reply shows the quoted target above the words", () => {
  const html = render(
    {
      entries: [
        {
          role: "user",
          text: "来週でお願いします。",
          segments: [{ type: "text", text: "来週でお願いします。" }],
          attachments: [],
          files: [],
          replyTo: {
            role: "assistant",
            timestamp: 1,
            text: "納期は来週金曜日を予定しています。",
          },
          timestamp: 2,
        },
      ],
    },
    undefined,
    { agentName: "Aide", onReply: () => {} },
  );
  assertStringIncludes(html, "msg-reply-quote");
  assertStringIncludes(html, "Aide");
  assertStringIncludes(html, "納期は来週金曜日を予定しています。");
  assertStringIncludes(html, "来週でお願いします。");
  assertStringIncludes(html, 'aria-label="返信"');
});

import { test } from "bun:test";
import { formatAttachmentSize } from "@lumisca/core/shared";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../../i18n.ts";
import { PendingPrompt } from "./PendingPrompt.tsx";

function render(props: Parameters<typeof PendingPrompt>[0]): string {
  initLocale("ja");
  return renderToString(createElement(PendingPrompt, props));
}

test("PendingPrompt: draws the words and local pictures at once", () => {
  const html = render({
    text: "これを見て",
    images: [
      {
        data: "data:image/png;base64,AAAA",
        mimeType: "image/png",
        name: "shot.png",
      },
    ],
  });
  assertStringIncludes(html, "これを見て");
  assertStringIncludes(html, 'src="data:image/png;base64,AAAA"');
  assertStringIncludes(html, 'data-pending="true"');
  assertStringIncludes(html, 'aria-busy="true"');
  // The action row holds the height the confirmed row's controls will take;
  // the placeholders are hidden spans, never buttons the reader can press.
  assertStringIncludes(html, "msg-user-actions");
  assertStringIncludes(html, 'class="msg-action-btn"');
  assertEquals(html.includes('class="msg-action-btn" aria-label'), false);
});

test("PendingPrompt: a mode prompt carries its badge", () => {
  const html = render({ text: "計画を立てて", images: [], modeLabel: "Plan" });
  assertStringIncludes(html, "計画を立てて");
  assertStringIncludes(html, "msg-mode-badge");
  assertStringIncludes(html, "Plan");
});

test("PendingPrompt: stella files are drawn with their name and size", () => {
  const html = render({
    text: "",
    images: [],
    files: [
      {
        id: "f1",
        name: "notes.txt",
        size: 1536,
        file: new File([], "notes.txt"),
        status: "done",
        uploaded: 1536,
      },
    ],
    variant: "stella",
  });
  assertStringIncludes(html, "notes.txt");
  assertStringIncludes(html, formatAttachmentSize(1536));
  assertStringIncludes(html, "msg-attachment-file");
  // The time row the confirmed entry has is held too, including the reply
  // button's slot the confirmed user row always carries.
  assertStringIncludes(html, "msg-meta");
  assertStringIncludes(html, "msg-time");
  const meta = html.slice(html.indexOf('class="msg-meta"'));
  assertEquals((meta.match(/class="msg-action-btn"/g) ?? []).length, 1);
});

test("PendingPrompt: a stella prompt with a picture and a file draws both", () => {
  const html = render({
    text: "二つとも見て",
    images: [
      {
        data: "data:image/png;base64,AAAA",
        mimeType: "image/png",
        name: "shot.png",
      },
    ],
    files: [
      {
        id: "f2",
        name: "log.txt",
        size: 10,
        file: new File([], "log.txt"),
        status: "done",
        uploaded: 10,
      },
    ],
    variant: "stella",
  });
  assertStringIncludes(html, 'src="data:image/png;base64,AAAA"');
  assertStringIncludes(html, "log.txt");
});

test("PendingPrompt: a reply target is drawn above the words", () => {
  const html = render({
    text: "来週でお願いします",
    images: [],
    variant: "stella",
    agentName: "Aide",
    replyTo: {
      role: "assistant",
      timestamp: 1,
      text: "納期は来週金曜日です。",
    },
  });
  assertStringIncludes(html, "msg-reply-quote");
  assertStringIncludes(html, "Aide");
  assertStringIncludes(html, "納期は来週金曜日です。");
  assertStringIncludes(html, "来週でお願いします");
});

test("PendingPrompt: a reply target with no words says so", () => {
  const html = render({
    text: "これについて",
    images: [],
    variant: "stella",
    replyTo: { role: "user", timestamp: 2, text: "" },
  });
  assertStringIncludes(html, "あなた");
  assertStringIncludes(html, "本文なし");
});

import { test } from "bun:test";
import { fauxToolCall } from "@lumisca/core";
import { assert, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import type {
  AgentMessage,
  PendingPrompt as PendingPromptData,
  ToolCallBlock,
} from "../types.ts";
import { Transcript } from "./Transcript.tsx";

/** A transcript with no loaded history, so what these tests read is exactly
 * the live edge it draws. */
function render(
  parts: {
    streamingText?: string;
    liveTools?: ToolCallBlock[];
    runningTools?: Map<string, string>;
    messages?: AgentMessage[];
    pending?: PendingPromptData;
  } = {},
): string {
  return renderToString(
    createElement(Transcript, {
      messages: parts.messages ?? [],
      ...(parts.pending === undefined ? {} : { pending: parts.pending }),
      onLoadOlder: () => false,
      hasOlder: false,
      loadingOlder: false,
      streamingText: parts.streamingText ?? "",
      liveTools: parts.liveTools ?? [],
      runningTools: parts.runningTools ?? new Map(),
      running: true,
      visualBase: "/api/sessions/s/visual/",
      attachBase: "/api/sessions/s/attachment/",
      onRewind: () => Promise.resolve(),
      onCardSend: () => {},
    }),
  );
}

test("Transcript: a call that is executing is drawn before its message", () => {
  // The assistant message carrying the call arrives only when the step ends
  // (the SDK runs the step's tools inside the stream), so the row has to
  // come from the live calls: without it the work appears after it is done.
  const html = render({
    streamingText: "running the command",
    liveTools: [fauxToolCall("bash", { command: "sleep 10" }, "t1")],
    runningTools: new Map([["t1", "bash"]]),
  });

  assertStringIncludes(html, "tool-line-name");
  assertStringIncludes(html, "sleep 10");
  // Executing: the spinner, not the caret — the step's text is already
  // written, and the tool is what is still going.
  assertStringIncludes(html, "spin");
  assert(!html.includes('class="cursor"'));
  // Under the text it belongs to, like the row of a finished message.
  assert(html.indexOf("running the command") < html.indexOf("tool-line"));
});

test("Transcript: a live row that already returned is not spinning", () => {
  // Between tool_end and the message there is a row with no running entry:
  // it keeps its place (removing it would blink) and stops the spinner.
  const html = render({
    liveTools: [fauxToolCall("read", { path: "a.ts" }, "t2")],
  });

  assertStringIncludes(html, "tool-line-name");
  assertStringIncludes(html, "a.ts");
  assert(!html.includes("spin"));
});

test("Transcript: a card being written is drawn, not printed", () => {
  // The tail is read the same way a finished message is: the fence is never
  // shown as text, and the card draws from its first block.
  const html = render({
    streamingText:
      '確認します。\n\n```ui\n{"version":1,"state":{},"root":"screen","elements":{"screen":{"type":"Screen","children":["t"]},"t":{"type":"Text","props":{"text":"進めますか。"}}}}',
  });

  assertStringIncludes(html, "app-card");
  assertStringIncludes(html, "確認します。");
  assert(!html.includes("```ui"));
});

test("Transcript: the caret still marks text that is arriving", () => {
  const html = render({ streamingText: "half a sent" });

  assertStringIncludes(html, 'class="cursor"');
  assert(!html.includes("tool-line"));
});

test("Transcript: a prompt sent during a run is drawn in the work log", () => {
  // The server steers it into the running turn, so the pending row has to
  // sit where that message will land instead of at the transcript's tail.
  const html = render({
    messages: [{ role: "user", content: "最初の依頼", timestamp: 1 }],
    pending: {
      id: "p1",
      text: "ついでに確認",
      images: [],
      attachments: 0,
      knownKeys: new Set(),
      since: 1,
    },
  });
  const log = html.indexOf("agent-work-log");
  const pending = html.indexOf('data-pending="true"');
  assert(log !== -1 && pending > log, html);
});

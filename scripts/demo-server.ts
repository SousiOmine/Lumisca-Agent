import { forTestingCore } from "@lumisca/core";
/**
 * Manual demo server: a Lumisca server whose agent runs on the faux
 * provider, so the web UI can be exercised (markdown rendering, tool
 * calls, XSS escaping) without an API key, network access, or a real
 * model.
 *
 * Run from the repository root (the optional argument overrides the port,
 * so the demo can run alongside a real server on 8000):
 *   bun run scripts/demo-server.ts [port]
 *
 * Then open the printed URL, pick the "E2E Demo" workspace, and open the
 * "e2e-session" session. Prompts mentioning "bash", "read" or "send_chat"
 * exercise the matching tool; "mermaid" answers with a diagram; anything
 * else answers with markdown.
 */

import { basename } from "node:path";
import {
  type AssistantMessage,
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  LumiscaCore,
  type StreamRequest,
} from "../packages/core/mod.ts";
import { OS } from "../packages/core/platform.ts";
import { exit } from "../packages/core/process.ts";
import {
  TOOL_BASH,
  TOOL_CALL,
  TOOL_READ,
  TOOL_SEND_CHAT,
  TOOL_VM_ASK_USER,
} from "../packages/core/shared/mod.ts";
import { createVmHost } from "../packages/core/vm/container.ts";
import { startServer } from "../packages/server/app.ts";
import { DEFAULT_PORT } from "../packages/server/default-port.ts";
import { repoRoot } from "./lib.ts";

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`port must be an integer in 1..65535 (got "${raw}")`);
  }
  return port;
}

const PORT = parsePort(process.argv.slice(2)[0]);
/** Tool arguments are workspace-relative: the sandbox addresses a folder
 * by its directory name (`<folder>/<path>`), and `bash` takes the folder
 * as its required `cwd`. */
const folder = basename(repoRoot);
/** The demo's directory listing (the shell differs per OS). */
const LIST_COMMAND = OS === "windows" ? "dir" : "ls -la";

/** One line no viewport holds: the demo replies to a prompt mentioning
 * "wrap" with this, so the code block's wrap control has something to
 * wrap. */
const DEMO_LONG_LINE =
  '{"version":"2026.12.4","bundle":"index-9f3c2a1b4d5e6f70.js","integrity":"sha384-2a1f9c0e7b4d8f6a3c5e2b9d0f7a4c1e8b6d3f0a9c7e4b2d5f8a1c6e3b0d7f4a2c9e5b8d1f6a3c0e7b4d2f9a5c8e1b6d3f0a7c4e9b2d5f8a1c3e6b0d7f4a2c9e5b8d1f6a","entry":"/api/sessions/3f2b8c7e51d44a9f8e7c2b0d9a6f4c11/visual/index-9f3c2a1b4d5e6f70.js"}';

/** The app card the demo's `send_chat` answer writes into its text. */
const DEMO_UI = JSON.stringify({
  version: 1,
  title: "リリース確認",
  state: { done: false },
  root: "screen",
  elements: {
    screen: {
      type: "Screen",
      children: ["text", "table", "flow", "actions", "done", "status"],
    },
    text: { type: "Text", props: { text: "この内容で進めますか。" } },
    table: {
      type: "Table",
      props: {
        columns: ["項目", "値"],
        rows: [["版", "0.9.4"]],
      },
    },
    flow: {
      type: "Flow",
      props: {
        nodes: [
          { id: "a", label: "開始", shape: "round" },
          { id: "b", label: "確認", shape: "box" },
        ],
        edges: [{ from: "a", to: "b", label: "はい" }],
      },
    },
    actions: {
      type: "Row",
      props: { gap: "s" },
      children: ["go", "stop"],
    },
    go: {
      type: "Button",
      props: { label: "進める", variant: "primary" },
      on: { press: { action: "sendMessage", text: "進める" } },
    },
    stop: {
      type: "Button",
      props: { label: "止める" },
      on: { press: { action: "sendMessage", text: "止める" } },
    },
    done: {
      type: "Checkbox",
      props: {
        label: "完了",
        checked: { $bindState: "/done" },
      },
    },
    status: {
      type: "Text",
      props: { text: { $template: "状態: ${/done}" } },
    },
  },
});

/** Answer one LLM call from the transcript so far: a tool result ends the
 * run with a summary, a prompt mentioning a tool name calls it, and
 * anything else returns markdown for the UI. */
function respond(context: StreamRequest): AssistantMessage {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") {
    const result = contentText(last.content);
    return fauxAssistantMessage(
      `ツールの実行結果を確認しました: ${result.slice(
        0,
        80,
      )}\n\nタスクは完了です。`,
    );
  }
  const text = contentText(last?.content ?? "");
  if (text.includes(TOOL_BASH)) {
    return fauxAssistantMessage([
      fauxText("ディレクトリを確認します。"),
      fauxToolCall(TOOL_BASH, {
        cwd: folder,
        command: LIST_COMMAND,
        timeout: 30,
      }),
    ]);
  }
  // The routine tools are discoverable (tool_search → tool_call), so the
  // demo reaches them the way a model does: through the dispatcher.
  if (text.includes("routine_create")) {
    return fauxAssistantMessage([
      fauxText("ルーチンを作ります。"),
      fauxToolCall(TOOL_CALL, {
        name: "routine_create",
        args: {
          name: "朝の確認",
          prompt: "今日の予定を確認して要約してください",
          schedule: { kind: "daily", time: "08:30" },
        },
      }),
    ]);
  }
  if (text.includes(TOOL_VM_ASK_USER)) {
    return fauxAssistantMessage([
      fauxText("画面をお願いします。"),
      fauxToolCall(TOOL_VM_ASK_USER, {
        reason: "ログインフォームにパスワードが必要です",
        instructions: "パスワードを入力してから「完了」を押してください",
      }),
    ]);
  }
  if (text.includes(TOOL_SEND_CHAT)) {
    return fauxAssistantMessage([
      fauxText("UIで確認します。"),
      fauxToolCall(TOOL_SEND_CHAT, {
        text: `この内容で進めますか。\n\n\`\`\`ui\n${DEMO_UI}\n\`\`\``,
      }),
    ]);
  }
  if (text.includes("mermaid")) {
    return fauxAssistantMessage(
      "## 処理の流れ\n\n" +
        "```mermaid\n" +
        'flowchart TD\n  A["checkpoint を読む"] --> B["層をレベルに分割"]\n' +
        '  B --> C["既存の重みを対応付ける"]\n' +
        '  C --> D{"精度が保てるか"}\n' +
        '  D -->|"はい"| E["学習率を下げる"]\n' +
        '  D -->|"いいえ"| F["構成を見直す"]\n' +
        "```\n\n" +
        "図のあとの文です。",
    );
  }
  if (text.includes("wrap")) {
    return fauxAssistantMessage(
      "## 折り返しの確認\n\n" +
        "```json\n" +
        DEMO_LONG_LINE +
        "\n```\n\n" +
        "折り返さない場合は横に流れます。",
    );
  }
  if (text.includes(TOOL_READ)) {
    return fauxAssistantMessage([
      fauxText("README.md を読みます。"),
      fauxToolCall(TOOL_READ, { path: `${folder}/README.md` }),
    ]);
  }
  return fauxAssistantMessage(
    "## デモ応答\n\nこれはマークダウンのテストです:\n\n" +
      "質量とエネルギーの関係は $E = mc^2$ です。\n\n" +
      "$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$\n\n" +
      "```ts\nconst x = 1;\n```\n\n" +
      "- 項目A\n- 項目B\n\n" +
      "[Lumisca](https://github.com/SousiOmine/Lumisca-Agent) と " +
      "<script>alert(1)</script> のテスト。",
  );
}

const faux = fauxProvider();
const core = forTestingCore([faux.provider]);
// The stella machine is attached so the mode's UI can be exercised too; it
// is NOT started here (building the image takes minutes). Without a running
// machine, stella mode reports itself unavailable and the selection screen
// says so — which is itself worth seeing in the demo.
core.services.stellaMachines.setStellaVm(
  createVmHost({
    containerDir: new URL("../packages/core/vm/container/", import.meta.url)
      .pathname,
  }),
);

// The faux provider serves exactly one queued response per LLM call, while
// this demo answers prompts indefinitely. Re-arm the responder at the two
// points where the loop is about to call the model — a run starting and a
// tool finishing — so every call (including the one after a tool result)
// finds a response.
const arm = () => faux.setResponses([respond]);
core.subscribe((event) => {
  if (event.type === "agent_start" || event.type === "tool_end") arm();
});
arm();

// A key for the faux provider, so a stella conversation can be created too
// (creating any session resolves a default model, which requires one).
await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
// A starter agent, so the stella screen has someone to talk to in the demo.
await core.services.stellaAgents.createStellaAgent({
  name: "Aide",
  role: "A general helper for this machine.",
});

const ws = await core.services.workspaces.create("E2E Demo", [repoRoot]);
core.services.sessions.createSession({
  workspaceId: ws.id,
  name: "e2e-session",
  modelProvider: faux.provider.id,
  modelId: faux.getModel().id,
});

const server = startServer(core, PORT, { repoRoot });
console.log(`E2E demo server on http://127.0.0.1:${PORT}`);
console.log("workspace: E2E Demo / session: e2e-session");
process.on("SIGINT", () => {
  console.log("\nShutting down...");
  server.shutdown();
  // Await the teardown so background commands and MCP child processes
  // are dead before the process exits.
  void core.close().then(() => exit(0));
});

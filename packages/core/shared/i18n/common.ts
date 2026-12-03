import type { LocalizedText } from "./types.ts";

/**
 * App-wide messages: generic actions shared by several surfaces, plus the
 * text the CORE generates into the transcript (compaction checkpoints,
 * notices, desktop notifications). Surfaces with their own vocabulary live
 * in `chrome.ts`, `settings.ts`, `chat.ts` and `panels.ts`.
 */
export const common = {
  // --- generic actions ------------------------------------------------------
  "common.close": { ja: "閉じる", en: "Close" },
  "common.imagePreview": { ja: "画像の拡大表示", en: "Enlarged picture" },
  "common.back": { ja: "戻る", en: "Back" },
  "common.cancel": { ja: "キャンセル", en: "Cancel" },
  "common.save": { ja: "保存", en: "Save" },
  /** Busy state of any form that persists on its own (a debounced field, a
   * dialog's save button). One wording for every such form: two surfaces
   * that save the same way must not read differently. */
  "common.saving": { ja: "保存中…", en: "Saving…" },
  /** Success line a form shows after it persisted. */
  "common.saved": { ja: "保存しました", en: "Saved" },
  /** Failure line a form shows; `{error}` is the server's own message. */
  "common.saveFailed": {
    ja: "保存できませんでした: {error}",
    en: "Could not save: {error}",
  },
  /** The heading/button that opens "add one more item" in a list whose items
   * are servers, providers or connections — the same act, so the same text. */
  "common.addServer": { ja: "サーバーを追加", en: "Add server" },
  /** The button that adds one entry to a list of anything else (a saved
   * prompt, a custom provider). */
  "common.add": { ja: "追加", en: "Add" },
  "common.delete": { ja: "削除", en: "Delete" },
  "common.edit": { ja: "編集", en: "Edit" },
  /** The button that opens an existing entry for editing. */
  "common.update": { ja: "更新", en: "Update" },
  "common.reload": { ja: "更新", en: "Refresh" },
  "common.loading": { ja: "読み込み中…", en: "Loading…" },
  "common.expandPanel": { ja: "パネルを展開", en: "Expand panel" },
  "common.settings": { ja: "設定", en: "Settings" },
  "common.justNow": { ja: "たった今", en: "just now" },
  /** Separators between the days of a conversation: the two days a reader
   * thinks in by name, and a date for anything older. */
  "common.daySeparator.today": { ja: "今日", en: "Today" },
  "common.daySeparator.yesterday": { ja: "昨日", en: "Yesterday" },
  /** Status word on a failed tool call or notification line. */
  "common.error": { ja: "エラー", en: "Error" },
  /** The page could not reach its own server (App's top-level error). */
  "common.serverUnreachable": {
    ja: "サーバーに接続できません: {error}",
    en: "Cannot reach the server: {error}",
  },
  /** A failed request, said by what failed: the raw message the server or
   * the network produced is not in the reader's language, and "Failed to
   * fetch" does not tell them whether to retry or to fix the input. The
   * server's own text travels along as `{detail}`. */
  "common.error.network": {
    ja: "サーバーに接続できません。自動で再試行します。",
    en: "Cannot reach the server. Retrying.",
  },
  "common.error.badRequest": {
    ja: "入力が受け付けられませんでした",
    en: "The request was rejected",
  },
  "common.error.server": {
    ja: "サーバー側でエラーが起きました",
    en: "The server failed to handle the request",
  },
  "common.error.parse": {
    ja: "サーバーの応答を解釈できませんでした",
    en: "The server's reply could not be read",
  },
  /** Appended to the line above when the server explained itself. */
  "common.error.detail": { ja: "詳細: {detail}", en: "Details: {detail}" },

  /** Web search failures the settings screen shows. `{message}` is the
   * provider's own explanation, so it may be in any language. */
  "common.websearch.auth": {
    ja: "APIキーが受け付けられませんでした: {message}",
    en: "The API key was rejected: {message}",
  },
  "common.websearch.rateLimit": {
    ja: "レート制限に達しました: {message}",
    en: "Rate limited: {message}",
  },
  "common.websearch.quota": {
    ja: "利用枠が不足しています: {message}",
    en: "No remaining quota: {message}",
  },
  "common.websearch.invalid": {
    ja: "リクエストが受け付けられませんでした: {message}",
    en: "The request was rejected: {message}",
  },
  "common.websearch.unsupported": {
    ja: "このプロバイダーでは扱えません: {message}",
    en: "This provider cannot handle the request: {message}",
  },
  "common.websearch.unavailable": {
    ja: "接続できませんでした: {message}",
    en: "Could not connect: {message}",
  },
  /** A crash while drawing the page (the client's error boundary). Without
   * it an exception unmounts the whole tree and leaves a blank window. */
  "common.crash.title": {
    ja: "画面を表示できませんでした",
    en: "This screen could not be shown",
  },
  "common.crash.hint": {
    ja: "再読み込みすると元に戻ることがあります。",
    en: "Reloading usually brings it back.",
  },
  "common.crash.reload": { ja: "再読み込み", en: "Reload" },
  /** Confirmation before deleting a workspace (the shared delete flow in
   * hooks/useWorkspaces.ts). */
  "common.workspaceDeleteConfirm": {
    ja: "ワークスペース「{name}」を削除してもよろしいですか？",
    en: 'Delete the workspace "{name}"?',
  },

  // --- token-required page (server/render.ts) -------------------------------
  /** The page a browser without a valid token lands on (401). Served
   * before the app loads, so it renders in the language the server resolved
   * for that request. */
  "common.tokenRequired.title": {
    ja: "トークンが必要です",
    en: "A token is required",
  },
  "common.tokenRequired.why": {
    ja: "トークンが必要です。保存されたトークンが見つからないか、一致しません。",
    en: "A token is required. The browser has no stored token, or the stored one does not match.",
  },
  "common.tokenRequired.how": {
    ja: "次の形式のURLを一度だけ開いてください。2回目以降はトークン無しのURLで開けます。",
    en: "Open a URL of the form below once. After that, the URL without the token works.",
  },
  "common.tokenRequired.example": {
    ja: "http://<ホスト>:<ポート>/?token=<トークン>",
    en: "http://<host>:<port>/?token=<token>",
  },
  "common.tokenRequired.note": {
    ja: "トークンの値はサーバーの設定を確認してください。ブラウザでCookieが無効になっている場合にもこの画面が表示されます。",
    en: "Check your server configuration for the token value. This screen also appears when the browser rejects cookies.",
  },
  /** The way back in when the app runs without an address bar: an installed
   * PWA has no URL field, so a browser that lost its cookie cannot present
   * the token as `?token=` any other way. Submitting the form is that visit. */
  "common.tokenRequired.formLabel": {
    ja: "トークンを入力",
    en: "Enter the token",
  },
  "common.tokenRequired.submit": {
    ja: "このブラウザに保存",
    en: "Save it in this browser",
  },

  // --- web app manifest (server/manifest.ts) --------------------------------
  /** The manifest's `description`, which the browser's install dialog shows
   * under the app's name. */
  "common.pwa.description": {
    ja: "自分のマシンで動くコーディングエージェント",
    en: "A coding agent that runs on your own machine",
  },

  // --- MCP OAuth callback page (server/render.ts) ---------------------------
  /** The page the browser lands on after the authorization server redirects
   * it back (see server/routes/mcp.ts). Served without the app, so it
   * renders in the language the server resolved for that request. */
  "common.mcpAuth.title": { ja: "MCPの認証", en: "MCP sign-in" },
  "common.mcpAuth.done": {
    ja: "認証が完了しました。このタブを閉じてLumiscaに戻ってください。",
    en: "Signed in. Close this tab and return to Lumisca.",
  },
  "common.mcpAuth.failed": {
    ja: "認証に失敗しました: {error}",
    en: "Sign-in failed: {error}",
  },
  "common.mcpAuth.missing": {
    ja: "この認証リクエストは見つかりませんでした。期限切れか、すでに完了しています。Lumiscaに戻り、もう一度お試しください。",
    en: "This sign-in request was not found. It expired or already finished. Return to Lumisca and try again.",
  },

  // --- core-generated transcript text --------------------------------------
  /** Provisional name of a session, before the title generator names it
   * (see shared/misc.ts formatSessionName). */
  "common.sessionName": { ja: "セッション{date}", en: "Session {date}" },
  /** Head line of a compaction checkpoint (see ai/context-compaction.ts).
   * It is stored with the message, so a checkpoint keeps the language it was
   * generated in. */
  "checkpoint.title": {
    ja: "履歴{count}件を約{tokens}トークンに要約しました。",
    en: "Summarized {count} messages into about {tokens} tokens.",
  },
  /** Why a run ended without doing anything: the model answered with
   * neither text nor a tool call, and the vacant-response retries ran
   * out (see ai/retry-policy.ts). Without this the turn just stopped,
   * which reads as the agent ignoring the prompt. */
  "session.vacantResponse": {
    ja: "モデルの応答が空でした。{count}回再試行しましたが回復しませんでした。もう一度送信してください。",
    en:
      "The model's response was empty. Retried automatically {count} times " +
      "without recovering. Send the message again to continue.",
  },
  /** Why a run ended on a rate-limit/error budget that had been retried. */
  "session.retryExhausted": {
    ja: "自動再試行の上限{count}回に達したため停止しました: {message}",
    en: "Stopped after {count} automatic retries: {message}",
  },
  /** Why a reply never appeared: its app card did not parse, every rewrite
   * failed the same way, and the failed replies were discarded. */
  "session.appCardFailed": {
    ja: "UIの生成に失敗しました: {problem}",
    en: "Could not generate the UI: {problem}",
  },
  /** Why a run on an `acp:` model ended without the ACP transport (a pool
   * built without ACP wiring, e.g. a test): the provider's stub stream
   * answers every request with this. */
  "common.acpHarnessNotRunnable": {
    ja: "このエージェントはまだ実行できません",
    en: "This agent cannot run yet",
  },
  /** Why a run on an `acp:` model failed before it started: the session's
   * model points at a harness the settings no longer list (it was deleted
   * after the model was picked). */
  "common.acpHarnessMissing": {
    ja: "このACPエージェントは登録されていません。設定のプロバイダーで追加し直してください。",
    en: "This ACP agent is not registered. Add it again in Settings → providers.",
  },
  /** Why an `acp:` run on an agent-placed harness failed: the session's
   * machine cannot run processes (stopped or detached). */
  "common.acpMachineMissing": {
    ja: "このエージェントの実行環境が利用できません",
    en: "The environment this agent runs in is not available",
  },
  /** The session error for an `acp:` turn the agent refused because it is
   * not signed in: names the harness and the CLI line that signs it in. */
  "common.acpSignInRequired": {
    ja: "{name}へのサインインが必要です。{command}を実行してください。",
    en: "{name} needs a sign-in. Run: {command}",
  },
  // Permission cards: one line naming what the agent wants to do with the
  // thing in {detail} (a command or a path). Used by acp/permission.ts for
  // toolCalls that arrive without a title (devin sends none).
  "common.acpPermExecute": {
    ja: "実行の許可: {detail}",
    en: "Permission to run: {detail}",
  },
  "common.acpPermEdit": {
    ja: "編集の許可: {detail}",
    en: "Permission to edit: {detail}",
  },
  "common.acpPermDelete": {
    ja: "削除の許可: {detail}",
    en: "Permission to delete: {detail}",
  },
  "common.acpPermRead": {
    ja: "読み取りの許可: {detail}",
    en: "Permission to read: {detail}",
  },
  "common.acpPermMove": {
    ja: "移動の許可: {detail}",
    en: "Permission to move: {detail}",
  },
  "common.acpPermSearch": {
    ja: "検索の許可: {detail}",
    en: "Permission to search: {detail}",
  },
  "common.acpPermFetch": {
    ja: "取得の許可: {detail}",
    en: "Permission to fetch: {detail}",
  },
  "common.acpPermOther": {
    ja: "操作の許可: {detail}",
    en: "Permission to act: {detail}",
  },
  /** The permission card's question when the request says nothing else. */
  "common.acpPermAsk": {
    ja: "エージェントが操作の許可を求めています。",
    en: "The agent asks for permission.",
  },

  // --- desktop notifications (web/src/notify.ts) ----------------------------
  /** Name used for a session without a title in a notification. */
  "notify.sessionName": { ja: "セッション", en: "Session" },
  "notify.agentFinished": {
    ja: "「{name}」の処理が完了しました",
    en: '"{name}" has finished',
  },
  "notify.question": {
    ja: "「{name}」から質問があります{detail}",
    en: '"{name}" has a question{detail}',
  },
  "notify.questionDetail": { ja: "：{gist}", en: ": {gist}" },
  /** A run blocked at the screen (`vm_ask_user`): only the user can release
   * it, so this notification is the one that says the app needs them now. */
  "notify.handover": {
    ja: "「{name}」が画面の操作を待っています{detail}",
    en: '"{name}" is waiting for you at the screen{detail}',
  },
  "notify.handoverDetail": { ja: "：{gist}", en: ": {gist}" },
  /** A run blocked on the `vm_env` dialog: like a hand-over, only the user
   * can release it, so it is notified with the same urgency. */
  "notify.env": {
    ja: "「{name}」が環境変数{variable}の入力を待っています",
    en: '"{name}" is waiting for a value of {variable}',
  },
  /** A run blocked on the `share_request` card: the agent wants a folder
   * from this computer, and only the user can lend one. */
  "notify.share": {
    ja: "「{name}」がフォルダーの共有を求めています{detail}",
    en: '"{name}" asks you to share a folder{detail}',
  },
  "notify.shareDetail": { ja: "：{gist}", en: ": {gist}" },
  // --- PWA notifications (server/push.ts) -----------------------------------
  // The installed app's notifications put the name in the TITLE, where a
  // phone shows it in bold, and the message in the BODY. So the wording here
  // names no one: the same sentence under a title would say it twice.
  /** A run that ended without saying anything the notification can show (a
   * silent turn, or a message that carried only a card or files). */
  "notify.push.finished": { ja: "処理が完了しました", en: "Finished" },
  "notify.push.question": {
    ja: "質問があります{detail}",
    en: "Has a question{detail}",
  },
  "notify.push.handover": {
    ja: "画面の操作を待っています{detail}",
    en: "Is waiting for you at the screen{detail}",
  },
  /** The `vm_env` dialog: the body names the variable, the title is the
   * agent (as for every push). */
  "notify.push.env": {
    ja: "{variable}の入力を待っています",
    en: "Is waiting for a value of {variable}",
  },
  "notify.push.share": {
    ja: "フォルダーの共有を求めています{detail}",
    en: "Asks you to share a folder{detail}",
  },
  "notify.push.error": {
    ja: "エラーが発生しました",
    en: "Stopped with an error",
  },
  /** Reasoning-effort level names (the composer's control beside the model,
   * the agent edit dialog and the model-preference rows). The ids stay the
   * wire values (core/shared/providers.ts), only the labels are translated. */
  "common.thinking.off": { ja: "オフ", en: "Off" },
  "common.thinking.minimal": { ja: "最小", en: "Minimal" },
  "common.thinking.low": { ja: "低", en: "Low" },
  "common.thinking.medium": { ja: "中", en: "Medium" },
  "common.thinking.high": { ja: "高", en: "High" },
  "common.thinking.xhigh": { ja: "最高", en: "Extra high" },
  "common.thinking.max": { ja: "最大", en: "Max" },
} satisfies Record<string, LocalizedText>;

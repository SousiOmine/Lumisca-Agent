import type { LocalizedText } from "./types.ts";

/**
 * Messages of the app chrome: the title bar and tab bar, the app menu, the
 * banners (update, server down) and the pickers that are opened from them
 * (model, workspace, folder, peer).
 *
 * Keys are `chrome.<surface>.<element>`; the shared actions (close, back,
 * …) live in `common.ts`.
 */
export const chrome = {
  // --- title bar -----------------------------------------------------------
  "chrome.titleBar.minimize": { ja: "最小化", en: "Minimize" },
  "chrome.titleBar.maximize": { ja: "最大化", en: "Maximize" },
  "chrome.titleBar.restore": {
    ja: "元のサイズに戻す",
    en: "Restore",
  },

  // --- connection picker (which server this window shows) ------------------
  "chrome.connections.local": {
    ja: "ローカルサーバー",
    en: "Local server",
  },
  "chrome.connections.current": {
    ja: "接続先: {name}",
    en: "Connected to: {name}",
  },
  "chrome.connections.empty": {
    ja: "登録された接続先はありません",
    en: "No server is registered",
  },
  "chrome.connections.manage": {
    ja: "接続先を管理",
    en: "Manage servers",
  },

  // --- tab bar -------------------------------------------------------------
  "chrome.tabBar.label": { ja: "セッションタブ", en: "Session tabs" },
  "chrome.tabBar.newSession": {
    ja: "新しいセッション",
    en: "New session",
  },
  "chrome.tabBar.processing": { ja: "処理中", en: "Processing" },
  "chrome.tabBar.closeTab": { ja: "タブを閉じる", en: "Close tab" },
  "chrome.tabBar.closeTabNamed": {
    ja: "「{name}」を閉じる",
    en: 'Close "{name}"',
  },
  "chrome.tabBar.openNewTab": {
    ja: "新しいタブを開く",
    en: "Open new tab",
  },
  "chrome.tabBar.closeOtherTabs": {
    ja: "他のタブを閉じる",
    en: "Close other tabs",
  },
  "chrome.tabBar.closeAllRight": {
    ja: "右側のタブをすべて閉じる",
    en: "Close all tabs to the right",
  },
  "chrome.tabBar.closeAllLeft": {
    ja: "左側のタブをすべて閉じる",
    en: "Close all tabs to the left",
  },
  "chrome.tabBar.closeAllOthers": {
    ja: "他のタブをすべて閉じる",
    en: "Close all other tabs",
  },

  // --- close confirmation (running tab) ------------------------------------
  "chrome.tabClose.title": {
    ja: "実行中のタブを閉じますか？",
    en: "Close a running tab?",
  },
  "chrome.tabClose.body": {
    ja: "「{name}」は実行中です。閉じると実行は中止され、バックグラウンドコマンドとサブエージェントも停止します。",
    en: '"{name}" is running. Closing it stops the run, along with its background commands and sub-agents.',
  },
  "chrome.tabClose.bodyMany": {
    ja: "対象のタブのうち{count}件が実行中です。閉じるとそれらの実行は中止され、バックグラウンドコマンドとサブエージェントも停止します。",
    en: "The close includes {count} running tabs. Closing stops their runs, their background commands and their sub-agents.",
  },
  "chrome.tabClose.keepRunningNote": {
    ja: "閉じても実行は続きます",
    en: "They keep running after the tab closes",
  },
  "chrome.tabClose.stop": { ja: "中止して閉じる", en: "Stop and close" },
  "chrome.tabClose.keepRunning": {
    ja: "実行を続けて閉じる",
    en: "Close and keep running",
  },

  // --- app menu ------------------------------------------------------------
  "chrome.appMenu.title": {
    ja: "アプリケーションメニュー",
    en: "Application menu",
  },
  "chrome.appMenu.newTab": { ja: "新しいタブ", en: "New tab" },
  "chrome.appMenu.newWindow": {
    ja: "新しいウィンドウ",
    en: "New window",
  },
  /** Names the mode the entry leads to, not the act of choosing: the menu
   * switches in one press, so there is no later screen for the reader to
   * learn which mode they are going to. {mode} is one of the mode names in
   * chat.modeSelect.*.title. */
  "chrome.appMenu.switchTo": {
    ja: "{mode}に切り替え",
    en: "Switch to {mode}",
  },
  "chrome.appMenu.history": {
    ja: "セッション履歴",
    en: "Session history",
  },
  "chrome.appMenu.quit": { ja: "終了", en: "Quit" },

  // --- update banner -------------------------------------------------------
  "chrome.update.downloaded": {
    ja: "Lumisca v{version}をダウンロードしました。",
    en: "Lumisca v{version} has been downloaded.",
  },
  "chrome.update.ready": {
    ja: "新しいバージョンv{version}にアップデートできます。",
    en: "An update to v{version} is available.",
  },
  "chrome.update.restartNote": {
    ja: "再起動すると適用されます。実行中のセッションは停止します。",
    en: "Restart to apply. Running sessions will be stopped.",
  },
  "chrome.update.systemdNote": {
    ja: "サービスの再起動後に新しいバージョンが適用されます。",
    en: "The service will start with the new version after restarting.",
  },
  "chrome.update.nextStart": {
    ja: "次回の起動時に適用されます。",
    en: "Will apply on the next launch.",
  },
  "chrome.update.installRestart": {
    ja: "インストールするとアプリが再起動します。",
    en: "Installing will restart the app.",
  },
  "chrome.update.restartNow": { ja: "再起動", en: "Restart" },
  "chrome.update.installing": {
    ja: "v{version}をインストールしています…",
    en: "Installing v{version}…",
  },
  "chrome.update.installingButton": {
    ja: "インストール中…",
    en: "Installing…",
  },
  "chrome.update.installNow": {
    ja: "インストール",
    en: "Install",
  },
  "chrome.update.dismiss": { ja: "閉じる", en: "Dismiss" },

  // --- stale client banner -------------------------------------------------
  // The server serves a newer client than this page loaded. An installed app
  // (no address bar, no reload of its own) otherwise keeps the old bundle.
  "chrome.build.stale": {
    ja: "新しいバージョンのクライアントを適用するために、ページを再読み込みしてください。",
    en: "Reload the page to apply the new version of the client.",
  },
  "chrome.build.reload": { ja: "再読み込み", en: "Reload" },

  // --- server down banner --------------------------------------------------
  "chrome.serverDown.crashed": {
    ja: "ローカルサーバーが終了しました。終了コード: {code}",
    en: "The local server exited. Exit code: {code}",
  },
  "chrome.serverDown.crashedNoCode": {
    ja: "ローカルサーバーが終了しました",
    en: "The local server exited",
  },
  "chrome.serverDown.hung": {
    ja: "ローカルサーバーから応答がありません。応答が停止している可能性があります。",
    en: "The local server is not responding. It may have hung.",
  },
  "chrome.serverDown.unreachable": {
    ja: "ローカルサーバーに接続できません",
    en: "The local server is unreachable",
  },
  "chrome.serverDown.note": {
    ja: "作業データは保持されています。サーバーを再起動すると作業を再開できます。",
    en: "Your work data is preserved. Restart the server to resume.",
  },
  "chrome.serverDown.restartFailed": {
    ja: "再起動に失敗しました: {error}",
    en: "Restart failed: {error}",
  },
  "chrome.serverDown.noLog": {
    ja: "サーバーログはありません",
    en: "No server log available",
  },
  "chrome.serverDown.restarting": {
    ja: "再起動中…",
    en: "Restarting…",
  },
  "chrome.serverDown.restart": {
    ja: "サーバーを再起動",
    en: "Restart server",
  },
  "chrome.serverDown.showLog": { ja: "ログを表示", en: "Show log" },
  "chrome.serverDown.hideLog": { ja: "ログを非表示", en: "Hide log" },
  "chrome.serverDown.copyLogTitle": {
    ja: "サーバーログをクリップボードにコピー",
    en: "Copy server log to clipboard",
  },
  "chrome.serverDown.copyLog": {
    ja: "ログをクリップボードにコピー",
    en: "Copy log to clipboard",
  },
  /** Announced after the copy: the button only swaps its icon, which says
   * nothing to a screen reader. */
  "chrome.serverDown.copied": { ja: "コピーしました", en: "Copied" },

  // --- model picker --------------------------------------------------------
  "chrome.modelPicker.providersError": {
    ja: "プロバイダー一覧を取得できませんでした。サーバーに接続できません。",
    en: "Could not fetch the provider list. The server is unreachable.",
  },
  "chrome.modelPicker.modelsError": {
    ja: "モデル一覧を取得できませんでした",
    en: "Could not fetch the model list",
  },
  "chrome.modelPicker.noProviders": {
    ja: "利用可能なプロバイダーが未設定です。設定画面でAPIキーを登録してください。",
    en: "No providers are configured. Register your API keys in the settings.",
  },
  "chrome.modelPicker.settingsLink": {
    ja: "設定画面",
    en: "Settings",
  },
  "chrome.modelPicker.search": {
    ja: "モデルを検索…",
    en: "Search models…",
  },
  "chrome.modelPicker.noImageModels": {
    ja: "画像認識に対応したモデルがありません",
    en: "No models support image input",
  },
  "chrome.modelPicker.noEnabledModels": {
    ja: "利用可能なモデルがありません。設定画面でモデルを有効化してください。",
    en: "No models available. Enable models in the settings.",
  },
  "chrome.modelPicker.noMatch": {
    ja: "条件に一致するモデルがありません",
    en: "No models match the criteria",
  },
  "chrome.modelPicker.asrLoadError": {
    ja: "音声入力の設定を読み込めませんでした",
    en: "Could not load the voice-input settings",
  },
  "chrome.modelPicker.noAsrModels": {
    ja: "音声入力に使えるモデルがありません",
    en: "No speech-to-text models are available",
  },
  "chrome.modelPicker.thinkingStrength": {
    ja: "推論強度（思考レベル）",
    en: "Thinking strength",
  },
  // The section above the providers' own: the models this device picked
  // last, so a model switched to often is one row away.
  "chrome.modelPicker.recent": {
    ja: "最近使ったモデル",
    en: "Recent models",
  },

  // --- workspace picker ----------------------------------------------------
  "chrome.workspacePicker.select": {
    ja: "ワークスペースの選択",
    en: "Select workspace",
  },
  "chrome.workspacePicker.none": {
    ja: "ワークスペースが登録されていません",
    en: "No workspaces registered",
  },
  "chrome.workspacePicker.chatOnly": {
    ja: "ワークスペースなしのチャット",
    en: "Plain chat without a workspace",
  },
  "chrome.workspacePicker.folderCount": {
    ja: "{count}件のフォルダー",
    en: "{count} folders",
  },
  "chrome.workspacePicker.editNamed": {
    ja: "「{name}」を編集",
    en: 'Edit "{name}"',
  },
  "chrome.workspacePicker.deleteNamed": {
    ja: "「{name}」を削除",
    en: 'Delete "{name}"',
  },
  "chrome.workspacePicker.create": {
    ja: "ワークスペースの新規作成",
    en: "Create workspace",
  },

  // --- workspace modal -----------------------------------------------------
  "chrome.workspaceModal.editTitle": {
    ja: "ワークスペースの編集",
    en: "Edit workspace",
  },
  "chrome.workspaceModal.createTitle": {
    ja: "ワークスペースの新規作成",
    en: "Create workspace",
  },
  "chrome.workspaceModal.nameLabel": {
    ja: "ワークスペース名",
    en: "Workspace name",
  },
  "chrome.workspaceModal.namePlaceholder": {
    ja: "例: プロジェクトA",
    en: "e.g. Project A",
  },
  "chrome.workspaceModal.foldersLabel": {
    ja: "対象フォルダー",
    en: "Target folders",
  },
  "chrome.workspaceModal.picking": { ja: "選択中…", en: "Selecting…" },
  "chrome.workspaceModal.selectFolder": {
    ja: "フォルダーを選択",
    en: "Select folder",
  },
  "chrome.workspaceModal.description": {
    ja: "複数のフォルダーをまとめて、ワークスペースを作ります。AIは選んだフォルダーの中だけで読み書きとコマンド実行を行います。",
    en: "Group folders into a workspace. The AI reads, writes and runs commands only inside the chosen folders.",
  },
  "chrome.workspaceModal.removeFolder": {
    ja: "削除",
    en: "Remove",
  },
  "chrome.workspaceModal.create": { ja: "作成", en: "Create" },

  // --- folder browser ------------------------------------------------------
  "chrome.folderBrowser.title": {
    ja: "フォルダーの選択",
    en: "Select a folder",
  },
  "chrome.folderBrowser.selectPrompt": {
    ja: "参照先フォルダーを選択してください",
    en: "Select a folder to browse",
  },
  "chrome.folderBrowser.placesLabel": { ja: "場所", en: "Places" },
  "chrome.folderBrowser.place.home": { ja: "ホーム", en: "Home" },
  "chrome.folderBrowser.place.desktop": { ja: "デスクトップ", en: "Desktop" },
  "chrome.folderBrowser.place.documents": {
    ja: "ドキュメント",
    en: "Documents",
  },
  "chrome.folderBrowser.place.downloads": {
    ja: "ダウンロード",
    en: "Downloads",
  },
  "chrome.folderBrowser.noPlaces": {
    ja: "参照可能な場所が見つかりません",
    en: "No places to browse",
  },
  "chrome.folderBrowser.chooseStart": {
    ja: "左の一覧からフォルダーを選択してください",
    en: "Choose a folder from the places on the left",
  },
  "chrome.folderBrowser.emptyFolder": {
    ja: "このフォルダーには項目がありません",
    en: "This folder is empty",
  },
  "chrome.folderBrowser.hiddenOnly": {
    ja: "隠し項目のみが存在します",
    en: "Only hidden items are here",
  },
  "chrome.folderBrowser.goUp": { ja: "上の階層へ", en: "Go up" },
  "chrome.folderBrowser.showHidden": {
    ja: "隠し項目を表示",
    en: "Show hidden items",
  },
  "chrome.folderBrowser.hideHidden": {
    ja: "隠し項目を非表示",
    en: "Hide hidden items",
  },
  "chrome.folderBrowser.selectThis": {
    ja: "このフォルダーを選択",
    en: "Select this folder",
  },
  "chrome.folderBrowser.selectNamed": {
    ja: "「{name}」を選択",
    en: 'Select "{name}"',
  },
  "chrome.folderBrowser.fileNotSelectable": {
    ja: "ファイルは選択できません",
    en: "Files cannot be selected",
  },
} satisfies Record<string, LocalizedText>;

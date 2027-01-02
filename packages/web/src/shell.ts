import { withTimeout } from "@lumisca/core/shared";
import { request } from "./api-client.ts";
import type { ShellAction } from "./shell-actions.ts";

/** Bridge to the desktop shell. The settings UI is served by the
 * (possibly remote) server, so it cannot call Tauri commands; instead it
 * calls the shell's loopback listener (`/shell/<action>`, see
 * packages/desktop/src-tauri/src/bridge_server.rs).
 *
 * The origin is injected by the shell as `window.__LUMISCA_BRIDGE__` — an
 * initialization script, so every navigation of the window carries it
 * (the splash, the local server, a remote one). It is deliberately not a
 * custom URI scheme (`lumisca://`): WebView2 (Windows) re-homes such a
 * scheme to http, but WKWebView (macOS) refuses to fetch one from an
 * http(s) page, so the bridge never answered there and the title bar — the
 * connection picker and the window controls — never rendered. In a plain
 * browser nothing sets the global, and shellAvailable() reports false.
 */

export interface ShellState {
  mode: "local" | "remote";
  url: string | null;
  /** What the shell is doing: "starting" (local server booting),
   * "connecting", "ready", "error" or "remote-unreachable". The splash
   * reads it; the title bar only needs the fields below. */
  status?: string;
  /** Why the startup failed, when it did. */
  error?: string | null;
  /** Whether a remote server is remembered (the splash offers a retry). */
  saved?: boolean;
  /** The connection row the window is showing (`null`: the local server).
   * The row lives in the shell's own settings, and the page looks it up in
   * the same list the settings screen edits, so the title bar follows a
   * rename without the shell keeping a second copy of the name. */
  connectionId: string | null;
  /** Whether the main window is maximized (custom title bar icon). */
  maximized: boolean;
}

/** The OS hosting the desktop window. */
export type ShellPlatform = "macos" | "windows" | "linux";

declare global {
  /** Embedded by the server when LUMISCA_TOKEN auth is enabled (also
   * declared in api.ts; repeated here so this module type-checks
   * standalone — global augmentations merge). */
  var __LUMISCA_TOKEN__: string | undefined;
  /** The desktop shell's bridge origin (`http://127.0.0.1:<port>/shell`),
   * injected as the main window's initialization script. Absent in a plain
   * browser and in the browser lab. */
  var __LUMISCA_BRIDGE__: string | undefined;
  /** The OS the shell runs on, injected by the same initialization script as
   * the bridge origin. The page cannot answer this itself: it may be served
   * by a remote machine, so its own environment says nothing about the
   * window it is displayed in. Absent in a plain browser. */
  var __LUMISCA_PLATFORM__: ShellPlatform | undefined;
  /** The label of the app window this page is displayed in ("main" or
   * "main-N"), injected by the same initialization script. Window actions
   * carry it so they reach the window that asked. Absent in a plain
   * browser. */
  var __LUMISCA_WINDOW__: string | undefined;
  /** Whether DWM composes the native Windows 11 Mica backdrop behind this
   * window, injected with the platform. The page clears its opaque canvas
   * only when true, so browsers and Windows 10 keep the CSS fallback. */
  var __LUMISCA_MICA__: boolean | undefined;
  /** Tauri's IPC, injected into every page of the desktop window. It is the
   * fallback road to the same shell actions when the loopback bridge cannot
   * be fetched (see `shellCall`). Absent in a plain browser. */
  var __TAURI_INTERNALS__:
    | {
        invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
      }
    | undefined;
}

/** The OS hosting the desktop window, or undefined in a plain browser. */
export function shellPlatform(): ShellPlatform | undefined {
  return globalThis.__LUMISCA_PLATFORM__;
}

/** Where the shell's bridge is, read at use time. The globals are set by the
 * shell before the page's bundle runs, but reading them here keeps a test
 * that installs them after another test's import from depending on file
 * order. */
function bridgeOrigin(): string | undefined {
  return globalThis.__LUMISCA_BRIDGE__;
}

/** Tauri's IPC `invoke`, or undefined in a plain browser. */
function ipcInvoke():
  | (<T>(command: string, args?: Record<string, unknown>) => Promise<T>)
  | undefined {
  return globalThis.__TAURI_INTERNALS__?.invoke;
}

/** Whether this page runs in the desktop shell's window (the shell injected
 * a bridge origin or Tauri's IPC). False in a plain browser and in the
 * browser lab; the value is fixed at page load. */
export function inDesktopShell(): boolean {
  return bridgeOrigin() !== undefined || ipcInvoke() !== undefined;
}

/** Run one action over Tauri's IPC (`bridge::shell_action`). This is the
 * same action handler the loopback bridge calls, with the same key gate; the
 * only difference is the road to the shell. */
async function invokeShell<T>(
  action: string,
  params: Record<string, string>,
): Promise<T> {
  const key = globalThis.__LUMISCA_TOKEN__;
  const invoke = ipcInvoke();
  const args = key === undefined ? params : { ...params, key };
  try {
    return await invoke!<T>("shell_action", { action, params: args });
  } catch (error) {
    // A Tauri command rejects with the string it returned as `Err`; wrap it
    // so callers see the same Error shape as a failed bridge request.
    throw new Error(
      typeof error === "string"
        ? error
        : error instanceof Error
          ? error.message
          : String(error),
    );
  }
}

/** Open a URL with the OS browser.
 *
 * The desktop window has no tabs: a page it opened itself would leave the
 * reader no way back, and WebKitGTK drops a script's `window.open` that does
 * not follow a user gesture. The MCP sign-in only learns its authorization
 * URL after the server answers, so in the desktop shell the URL goes to the
 * bridge (`open-url`), which starts the OS handler itself. A page in a plain
 * browser opens its own tab as before.
 */
export async function openExternal(url: string): Promise<void> {
  if (inDesktopShell()) {
    await shellCall("open-url", { url });
    return;
  }
  globalThis.open(url, "_blank", "noopener");
}

function withWindowParam(
  params: Record<string, string>,
): Record<string, string> {
  const label = globalThis.__LUMISCA_WINDOW__;
  if (label === undefined || label === "" || "window" in params) return params;
  return { ...params, window: label };
}

export async function shellCall<T>(
  action: ShellAction,
  params: Record<string, string> = {},
): Promise<T> {
  const bridge = bridgeOrigin();
  const invoke = ipcInvoke();
  const payload = withWindowParam(params);
  if (bridge === undefined) {
    // Desktop shell without a bridge origin (unexpected, but IPC still
    // knows the way); a plain browser has neither, so callers (the title
    // bar, the update controls) read the rejection as "desktop-only".
    if (invoke !== undefined) return invokeShell<T>(action, payload);
    throw new Error("the desktop shell is not available");
  }
  const query = new URLSearchParams(payload);
  const key = globalThis.__LUMISCA_TOKEN__;
  if (key) query.set("key", key);
  let res: Response;
  try {
    res = await fetch(`${bridge}/${action}?${query}`);
  } catch (error) {
    // WebKit refuses an HTTPS page's fetch to the loopback bridge as mixed
    // content, even though 127.0.0.1 is loopback. A remote server is
    // normally reached over HTTPS, so that is the normal case there, not an
    // error. Tauri's IPC is not a network request and carries the same
    // action to the same handler, so fall back to it. Only a transport
    // failure takes this path: an HTTP error below is the action's own
    // answer and must not be replayed.
    if (invoke === undefined) throw error;
    return invokeShell<T>(action, payload);
  }
  const body = (await res.json().catch(() => null)) as {
    error?: string;
  } | null;
  if (!res.ok) {
    throw new Error(body?.error ?? `Request failed: ${res.status}`);
  }
  return body as T;
}

/** Whether the desktop shell's bridge is reachable (false in browsers).
 * Bounded by a timeout so a slow answer does not stall the UI. */
export function shellAvailable(): Promise<boolean> {
  if (bridgeOrigin() === undefined && ipcInvoke() === undefined) {
    return Promise.resolve(false);
  }
  return withTimeout(
    shellCall<ShellState>("state").then(
      () => true,
      () => false,
    ),
    2500,
    false,
  );
}

/** Whether the OS folder picker can be used: the shell bridge must answer
 * AND display the local server (only then are picked paths on the machine
 * owning the workspaces; against a remote server they would be wrong). */
export function nativeFolderPickerAvailable(): Promise<boolean> {
  if (bridgeOrigin() === undefined && ipcInvoke() === undefined) {
    return Promise.resolve(false);
  }
  return withTimeout(
    shellCall<ShellState>("state").then(
      (s) => s.mode === "local",
      () => false,
    ),
    2500,
    false,
  );
}

/** Open the OS folder picker through the shell bridge. Returns the picked
 * path, or null when the user cancelled. */
export async function pickFolder(): Promise<string | null> {
  const res = await shellCall<{ path: string | null }>("pick-folder");
  return res.path;
}

/** What the shell did with a file it was asked to save. */
export interface SaveFileResult {
  /** "gone": the server answered 404 (the machine no longer has the file).
   * "failed": the request or the write failed. "cancelled": the reader
   * closed the dialog. */
  status: "saved" | "cancelled" | "gone" | "failed";
  /** Where it was written, for "saved". */
  path?: string;
  /** The shell's own explanation of a failure, for the console. */
  detail?: string;
}

/** Whether this page is the desktop shell's main window, the only one that
 * can save a file where the user picks. The browser lab is a Tauri webview
 * too, so it has IPC, but it is not the window the bridge belongs to and its
 * calls would fail the key gate. */
export function saveFileSupported(): boolean {
  return bridgeOrigin() !== undefined;
}

/** Save one of the displayed server's files where the user picks. The URL
 * must be on that server; the shell refuses anything else. `secret` writes
 * the file owner-only on Unix (the credential export). */
export async function saveFile(
  url: string,
  name: string,
  options: { secret?: boolean } = {},
): Promise<SaveFileResult> {
  const params: Record<string, string> = { url, name };
  if (options.secret === true) params.secret = "1";
  return await shellCall<SaveFileResult>("save-file", params);
}

/** Save bytes the page already holds where the user picks. `data` is
 * standard base64 without the data-URL header: a picture in a message lives
 * only as a data URL, and the desktop window has no browser download flow. */
export async function saveBytes(
  data: string,
  name: string,
): Promise<SaveFileResult> {
  // The payload is a whole picture: go through IPC when it exists instead
  // of a query string, which a WebView caps well below a large image.
  if (ipcInvoke() !== undefined) {
    return await invokeShell<SaveFileResult>(
      "save-bytes",
      withWindowParam({ data, name }),
    );
  }
  return await shellCall<SaveFileResult>("save-bytes", { data, name });
}

/** Auto-update state of the app the page belongs to. Two producers share
 * this shape: the desktop shell bridge (`update/status`) and the standalone
 * server's own updater (`/api/update/status`). The fields only one of them
 * can fill are optional, and `hooks/useUpdateStatus.ts` reports which one
 * answered. */
export interface UpdateStatus {
  autoUpdate: boolean;
  checking: boolean;
  available: boolean;
  /** The newest version a check has found. */
  latestVersion: string | null;
  downloading: boolean;
  /** 0..1 while the total size is known; null until then. */
  progress: number | null;
  downloaded: number | null;
  total: number | null;
  /** Standalone updater only: the staged package is being put in place. The
   * install takes seconds and nothing else in the status moves meanwhile, so
   * the UI shows it as "installing…" with the action unavailable. */
  installing?: boolean;
  ready: boolean;
  error: { code: string; detail: string } | string | null;
  /** What the running process reports. After an update the files on disk are
   * newer: that is `appliedVersion` + `restartPending`. */
  currentVersion: string;
  /** Standalone updater only: whether this install can update itself. */
  supported?: boolean;
  /** Standalone updater only: why not, when `supported` is false. */
  unsupportedReason?: string | null;
  /** Standalone updater only: the files on disk already hold a different
   * version, and the running process keeps the old one until it restarts. */
  restartPending?: boolean;
  /** Standalone updater only: the version on disk. */
  appliedVersion?: string | null;
  /** Standalone updater only: who restarts into it (see
   * packages/server/update/service.ts `#performRestart`). "none" leaves the
   * restart to the operator, so the banner must not offer one. */
  restartMode?: "self" | "none" | "supervisor";
  /** Standalone updater only: whether to restart once the update applies. */
  autoRestart?: boolean;
  /** Standalone updater only: the process exits after this response. */
  restarting?: boolean;
}

/** Quit the desktop application. No-op (rejected) in a plain browser. */
export function quit(): Promise<void> {
  return shellCall("quit").then(() => {});
}

/** Window controls for the custom title bar (the desktop window is
 * undecorated, see tauri.conf.json). No-ops (rejected) in a plain
 * browser. */
export const windowApi = {
  minimize: () => shellCall("window/minimize"),
  toggleMaximize: () => shellCall("window/toggle-maximize"),
  close: () => shellCall("window/close"),
  /** Bring the main window to the front (restore when minimized, then
   * focus). Used after a background-notification toast when the OS does
   * not activate the app on its own. */
  focus: () => shellCall("window/focus"),
  /** Start moving the window (the page has no Tauri IPC, so the native
   * `data-tauri-drag-region` path is unavailable; the bridge starts the
   * OS drag instead). */
  startDrag: () => shellCall("window/start-drag"),
  /** Match the native Windows Mica backdrop to the colour scheme the page
   * paints. */
  setTheme: (scheme: "light" | "dark") => shellCall("window/theme", { scheme }),
};

/** Open another app window on the same server, at `route` (default: the
 * screen this window is showing). Desktop shell only. */
export function openNewWindow(
  route: string = location.pathname,
): Promise<void> {
  return shellCall("window/new", { route }).then(() => {});
}

/** Main-window visibility reported by the shell bridge (`window/state`).
 * The agent-event notifier uses it to tell "the user can see us" apart
 * from "we exist but are hidden" (minimized, behind another app, on
 * another virtual desktop). */
export interface WindowState {
  focused: boolean;
  minimized: boolean;
  visible: boolean;
  maximized: boolean;
}

/** Query the main window's visibility. Rejects outside the desktop
 * shell (callers fall back to `document.hidden` there). */
export const windowStateApi = {
  getState: () => shellCall<WindowState>("window/state"),
};

/** Agent-event notifications shown while the window is hidden. Every call
 * carries the fresh display text; the shell truncates and shows it as an
 * OS notification (plus a taskbar flash), and never fails the caller —
 * a denied notification path only logs in the shell. `urgent` (the
 * ask-tool question) keeps the toast on screen longer on Windows.
 * Rejects outside the desktop shell (callers treat that as
 * "desktop-only, skip"). */
export const notifyApi = {
  notify: (title: string, body: string, urgent: boolean, route?: string) =>
    shellCall<{ ok: boolean }>("notify", {
      title,
      body,
      urgent: String(urgent),
      ...(route === undefined ? {} : { route }),
    }),
};

/** Auto-update actions. Every call returns the fresh status so the UI can
 * update immediately without waiting for the next poll. */
export const updateApi = {
  status: () => shellCall<UpdateStatus>("update/status"),
  setAuto: (enabled: boolean) =>
    shellCall<UpdateStatus>("update/set-auto", { enabled: String(enabled) }),
  check: () => shellCall<UpdateStatus>("update/check"),
  download: () => shellCall<UpdateStatus>("update/download"),
  install: () => shellCall<UpdateStatus>("update/install"),
};

/**
 * Auto-update actions of the standalone server hosting this page
 * (`/api/update/*`, see packages/server/routes/update.ts). Used when the
 * page runs outside the desktop shell: the server then owns its own files,
 * while in the desktop the shell's updater owns the app (and the server is
 * just one of its resources). Both answer the same status shape, so the UI
 * keeps a single implementation.
 *
 * The method is part of that contract, so every call names it: `status` is
 * the only GET (a read), all actions are POST (the server registers them
 * that way — an action mutates the installation, and a mutation must not
 * ride on a GET). Inferring the method from the presence of a body, as this
 * module first did, sent the four body-less actions (`check`, `download`,
 * `install`, `restart`) as GETs, which the server answers with 404: every
 * update button of a browser-hosted page was dead, silently.
 */
export const serverUpdateApi = {
  status: () => serverUpdate<UpdateStatus>("status", "GET"),
  setAuto: (enabled: boolean) =>
    serverUpdate<UpdateStatus>("set-auto", "POST", { enabled }),
  setAutoRestart: (enabled: boolean) =>
    serverUpdate<UpdateStatus>("set-auto-restart", "POST", { enabled }),
  check: () => serverUpdate<UpdateStatus>("check", "POST"),
  download: () => serverUpdate<UpdateStatus>("download", "POST"),
  install: () => serverUpdate<UpdateStatus>("install", "POST"),
  restart: () => serverUpdate<UpdateStatus>("restart", "POST"),
};

function serverUpdate<T>(
  action: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<T> {
  return request<T>(`/api/update/${action}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Local server liveness reported by the shell bridge (`server/status`).
 * The page cannot tell "server crashed" apart from "server hung" on its
 * own — both just stop answering — so the shell (which owns the child
 * handle and captures its output) classifies it. `logTail` is the recent
 * server output for copy-paste diagnosis (included while running too, so
 * a hang can be diagnosed the same way as a crash). */
export type ServerLiveness = "running" | "exited" | "none";

export interface LocalServerStatus {
  /** Which server the page is talking to (`local` | `remote`). While a
   * remote server is displayed, the desktop shell's local child process is
   * not behind this page at all — even if it is still running — so the
   * connection-lost banner must not blame it. */
  mode: "local" | "remote";
  liveness: ServerLiveness;
  port: number | null;
  /** Process exit code when the child already exited (null = signaled). */
  exitCode: number | null;
  logTail: string;
}

/** Local server diagnostics through the shell bridge. `status` classifies
 * the child (running / exited / none) with its captured output; `restart`
 * kills the dead child, starts a fresh server and navigates to it (the
 * connection-lost banner's "再起動" button). Plain browsers (no shell)
 * reject both calls. */
export const serverApi = {
  status: () => shellCall<LocalServerStatus>("server/status"),
  restart: () => shellCall<{ ok: boolean; url: string }>("server/restart"),
};

/**
 * The shell's state, read once and shared.
 *
 * Five places asked the bridge for it independently — the title bar, the
 * connection picker, the settings list, and the two availability helpers
 * above — each with its own local copy and its own `.catch`. The trigger
 * shows the displayed server's name while the popover is closed, so it must
 * answer on mount; the other readers want the same answer and paid a second
 * round trip for it.
 *
 * A plain loader rather than a store: `ShellState` only changes when the
 * window navigates (a connection switch reloads the page), so the value a
 * mount reads is good for that mount's life.
 */
export interface ShellStateSource {
  /** Read the state, sharing one bridge call per page load. */
  read(): Promise<ShellState>;
  /** Forget the cached answer (a test's harness, or after `connect-local`). */
  reset(): void;
}

export const shellState: ShellStateSource = (() => {
  let pending: Promise<ShellState> | null = null;
  return {
    read(): Promise<ShellState> {
      pending ??= shellCall<ShellState>("state").catch((error) => {
        // A failed read must not be cached: the bridge may not be listening
        // yet on the very first mount of a cold window.
        pending = null;
        throw error;
      });
      return pending;
    },
    reset(): void {
      pending = null;
    },
  };
})();

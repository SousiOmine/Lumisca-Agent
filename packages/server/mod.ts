import * as fsSync from "node:fs";
import { dirname, join } from "node:path";
import {
  createComputerHost,
  createVmHost,
  HttpBrowserBackend,
  type LumiscaCore,
  openCore,
  refreshCatalogInBackground,
  resolveSettingsPath,
  vacuumOnStartup,
} from "@lumisca/core";
import { commandArgs, IS_STANDALONE } from "@lumisca/core/platform";
import { exit } from "@lumisca/core/process";
import {
  COMPUTER_USE_SESSION_TOKEN_KEY,
  errorMessage,
} from "@lumisca/core/shared";
import { type LumiscaServer, startServer } from "./app.ts";
import { DEFAULT_PORT } from "./default-port.ts";
import { stellaContainerDir } from "./paths.ts";
import { validateHostConfig } from "./security.ts";
import { createShutdown } from "./shutdown.ts";
import {
  consumeServerStartupEnvironment,
  DEFAULT_HOST,
  DESKTOP_ENV_KEY,
  defaultAssetsFile,
  describeListenError,
  isAddressInUseError,
  isDesktopManaged,
  PORT_WAIT_ENV_KEY,
  parsePortWaitMs,
  parseServerPort,
  parseUpdateRestartMode,
  resolveAllowedHosts,
  resolveDbPath,
  resolveRepoRoot,
  UPDATE_MANIFEST_ENV_KEY,
  UPDATE_RESTART_ENV_KEY,
  updateSupport,
} from "./startup.ts";
import { runServiceCommand } from "./systemd/mod.ts";
import { UpdateService } from "./update/service.ts";
import { SERVER_VERSION } from "./version.ts";

/** Retry cadence while waiting for an occupied port (the updater's
 * successor). */
const PORT_RETRY_INTERVAL_MS = 250;

// A fire-and-forget promise that rejects without a handler would otherwise
// terminate the whole server process on Bun's default policy, leaving the
// desktop WebView frozen on a dead page with no explanation.
// Log loudly and keep serving instead: the failure itself still surfaces as
// a session_error on its own session, and the desktop shell captures this
// output for copy-paste (see packages/desktop server.rs).
globalThis.addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  const reason = (event as PromiseRejectionEvent).reason;
  console.error(
    `Lumisca: unhandled promise rejection: ${
      reason instanceof Error
        ? (reason.stack ?? reason.message)
        : String(reason)
    }`,
  );
});

// `--version` answers the updater's self-check (packages/server/update/
// install.ts runs the staged binary with it before replacing anything) and
// any "which build is this?" support question. Handled before the
// environment is consumed so it reads nothing and starts nothing.
if (commandArgs().includes("--version")) {
  console.log(SERVER_VERSION);
  exit(0);
}

/** The launcher's own command surface (the server's first argument). */
const LAUNCHER_USAGE = [
  "使い方:",
  "  lumisca-server                      サーバーを起動します",
  "  lumisca-server service <サブコマンド>  systemd ユーザーユニットを管理します",
  "  lumisca-server share                この PC のフォルダをサーバーに接続します（デスクトップアプリが起動します）",
  "",
  "詳細: lumisca-server service --help",
].join("\n");

// The launcher's own commands, handled before the environment is consumed:
// `service` installs and inspects the systemd user unit (systemd/mod.ts).
// Every other argument is a usage error — silently starting a server for a
// mistyped flag or an option meant for a subcommand would be a running
// service nobody asked for. The desktop shell spawns this binary with no
// arguments, so the strict surface costs it nothing.
const launcherCommand = commandArgs()[0];
if (launcherCommand === "--help" || launcherCommand === "-h") {
  console.log(LAUNCHER_USAGE);
  exit(0);
}
if (
  launcherCommand !== undefined &&
  launcherCommand !== "service" &&
  launcherCommand !== "share"
) {
  console.error(`lumisca-server: 不明な引数です: ${commandArgs().join(" ")}\n`);
  console.error(LAUNCHER_USAGE);
  exit(2);
}

if (launcherCommand === "share") {
  // The lending side of the desktop app (see share-host.ts): a headless
  // process that serves the folders the shell lends over one WebSocket. It
  // reads no startup environment and opens no database — it is not this
  // installation's server, it is the agent's hands on this computer.
  try {
    const { runShareHost } = await import("./share-host.ts");
    exit(await runShareHost());
  } catch (error) {
    console.error(`lumisca-server share: ${errorMessage(error)}`);
    exit(1);
  }
}

if (launcherCommand === "service") {
  // The exit code is the only report a script sees, and the global
  // unhandled-rejection handler above is deliberately forgiving (it exists so
  // a long-running server keeps serving). A launcher command must not inherit
  // that: an unexpected rejection here exits 1 instead of quietly reporting
  // success (the smoke test caught exactly that shape when the machine could
  // not be resolved).
  try {
    exit(await runServiceCommand(commandArgs().slice(1)));
  } catch (error) {
    console.error(`lumisca-server service: ${errorMessage(error)}`);
    exit(1);
  }
}

/** Start the server (the launcher's only command). */
export async function main(): Promise<void> {
  // Launcher-only configuration must be consumed before LumiscaCore creates
  // tools. Every command spawned afterwards inherits the cleaned environment,
  // not this server instance's port, database, token, or browser endpoint.
  // The service command reads the same values (systemd/mod.ts), so it is
  // consumed here and only here.
  const startupEnv = consumeServerStartupEnvironment();

  /**
   * Desktop mode: the shell hands the browser-lab RPC endpoint and its
   * per-run token to the server child through the environment. Attach the
   * backend when both are present — the agent then gets the browser tools.
   * A half-set pair is a shell bug: report it loudly and run WITHOUT
   * browser tools, never with a guessed endpoint. Plain server mode has no
   * environment → no browser surface at all.
   */
  function attachBrowserBackend(core: LumiscaCore): void {
    const url = startupEnv.LUMISCA_BROWSER_IPC_URL;
    const token = startupEnv.LUMISCA_BROWSER_TOKEN;
    if (url === undefined && token === undefined) return;
    if (url === undefined || token === undefined) {
      console.error(
        "Lumisca: LUMISCA_BROWSER_IPC_URL と LUMISCA_BROWSER_TOKEN は" +
          "ペアで設定してください (ブラウザを無効化して続行します)",
      );
      return;
    }
    core.capabilities.setBrowserBackend(new HttpBrowserBackend({ url, token }));
  }

  /**
   * Computer use: the agent may drive the machine this server runs on. The
   * host is attached once at startup — its availability is a property of the
   * machine, not of a client — and the settings toggle decides whether
   * sessions may use it, so enabling later needs no restart. A machine
   * without a host (another platform, no display, no desktop portal) stores
   * the reason, which the settings dialog shows when someone tries to enable
   * it.
   *
   * On Linux this asks the desktop's portal over D-Bus, hence the await. The
   * screen-sharing permission the portal hands out is kept in the settings
   * table: re-asking the user on every server start would be worse than
   * storing machine state, and the token is worthless to anyone who cannot
   * already reach this machine's session bus.
   */
  /**
   * stella mode: attach the virtual machine.
   *
   * The machine is not probed here (that would spawn `podman --version` on
   * every start, even for users who never touch stella): the availability check
   * asks on demand, and the mode switch refuses without it. What this decides
   * is only WHERE the container files are, which differs between a repository
   * checkout and a packaged install (see paths.ts).
   */
  function attachStellaVm(core: LumiscaCore): void {
    const containerDir = stellaContainerDir(
      repoRoot,
      process.execPath,
      (path) => {
        try {
          return fsSync.statSync(path).isDirectory();
        } catch {
          return false;
        }
      },
    );
    core.services.stellaMachines.setStellaVm(createVmHost({ containerDir }));
    console.log(`stella mode: コンテナ定義 ${containerDir}`);
  }

  async function attachComputerHost(core: LumiscaCore): Promise<void> {
    const probe = () =>
      createComputerHost({
        store: {
          load: () => core.settings.get(COMPUTER_USE_SESSION_TOKEN_KEY),
          save: (token) =>
            core.settings.set(COMPUTER_USE_SESSION_TOKEN_KEY, token),
        },
      });
    // The probe stays available to the core so the settings toggle can ask
    // the machine again: this server may have started before the desktop
    // session did (see recheckComputerHost in core.ts).
    core.capabilities.setComputerHostProbe(probe);
    const result = await probe();
    core.capabilities.setComputerHost(result);
    if (result.available) {
      console.log(
        `Computer use: available (${result.host.describe()})` +
          (core.capabilities.isComputerUseEnabled()
            ? ""
            : " — disabled in settings"),
      );
    } else {
      console.log(`Computer use: 利用不可 (${result.reason})`);
    }
  }

  // Optional auth token (the desktop shell sets one): /api, /ws and — unless
  // a local dev server — the page then require it, so only clients that
  // know the token can drive the agent.
  const token = startupEnv.LUMISCA_TOKEN || undefined;

  // Bind address (LUMISCA_HOST). The default is loopback-only; remote
  // hosting (LAN / Tailscale) sets 0.0.0.0, a specific IP, or "::".
  const host = startupEnv.LUMISCA_HOST ?? DEFAULT_HOST;

  // Refuse to expose the agent (bash tool included) to the network without
  // authentication.
  const configError = validateHostConfig(host, token);
  if (configError) {
    console.error(`Lumisca: ${configError}`);
    exit(1);
  }

  let port: number;
  try {
    port = parseServerPort(startupEnv.LUMISCA_PORT, DEFAULT_PORT);
  } catch (error) {
    console.error(errorMessage(error));
    exit(1);
  }
  // Only the updater's successor sets this: it starts before its predecessor
  // has released the port (and Windows keeps TIME_WAIT sockets on it), so it
  // retries the bind instead of failing a healthy machine.
  const portWaitMs = parsePortWaitMs(startupEnv[PORT_WAIT_ENV_KEY]);
  const dbPath = resolveDbPath(startupEnv);
  const settingsPath = resolveSettingsPath();
  const repoRoot = resolveRepoRoot(startupEnv);
  const allowedHosts = resolveAllowedHosts(startupEnv);
  // Explicit LUMISCA_ASSETS_FILE (the desktop shell passes the resource path)
  // wins; otherwise a packaged release uses the manifest staged next to its
  // own binary (scripts/build-server.ts), so it runs without configuration.
  // (`||` so a blank value counts as unset, like every other startup value.)
  const assetsFile =
    startupEnv.LUMISCA_ASSETS_FILE || defaultAssetsFile(process.execPath);

  let core: LumiscaCore;
  // A previous run may have left a request to rewrite the database file (see
  // core/db/vacuum.ts). It runs HERE, before any request is served: the copy
  // is synchronous and takes minutes on a large file, which a running server
  // cannot afford. A failure is never fatal — start on what we have.
  await vacuumOnStartup(dbPath);
  try {
    core = openCore(dbPath, settingsPath, undefined, {
      secretKey: startupEnv.LUMISCA_SECRET_KEY,
    });
  } catch (error) {
    console.error(
      `Lumisca: 起動できませんでした (db ${dbPath}, settings ${settingsPath}): ${errorMessage(
        error,
      )}`,
    );
    exit(1);
  }
  attachBrowserBackend(core);
  await attachComputerHost(core);
  attachStellaVm(core);
  // The model catalog starts as the bundled snapshot; refresh it in the
  // background so new models.dev entries appear without blocking startup
  // (or failing it when offline — the snapshot simply stays active).
  refreshCatalogInBackground(core.services.models);

  // The updater of this installation. `server` is filled in below (the
  // restart path needs to release the listener before its successor starts,
  // and the listener does not exist yet).
  let server: LumiscaServer | undefined;
  const support = updateSupport({
    desktopManaged: isDesktopManaged(startupEnv[DESKTOP_ENV_KEY]),
    standalone: IS_STANDALONE,
  });
  // No updater object when this installation cannot update itself: without it
  // the `/api/update/*` routes are not registered at all (see app.ts), so a
  // development server answers 404 and the UI shows no update controls —
  // instead of reporting an updater whose whole purpose is disabled here.
  const update = support.enabled
    ? new UpdateService({
        environment: {
          installDir: dirname(process.execPath),
          execPath: process.execPath,
        },
        settings: {
          getSetting: (key) => core.settings.get(key),
          setSetting: (key, value) => core.settings.set(key, value),
        },
        // The successor must start exactly like this process did, so the launch
        // configuration captured at startup is replayed for it.
        startupEnv,
        cwd: process.cwd(),
        manifestUrl: startupEnv[UPDATE_MANIFEST_ENV_KEY] || undefined,
        restartMode: parseUpdateRestartMode(startupEnv[UPDATE_RESTART_ENV_KEY]),
        shutdown: async () => {
          if (server !== undefined) {
            // Stop accepting first (the successor binds the same port), then let
            // the core close its children and its database before the successor
            // opens the same database file. shutdown releases the app's
            // resources as well as the listener.
            server.shutdown();
          }
          await core.close();
        },
      })
    : undefined;

  // A taken port (usually a leftover `bun run dev:server`) must fail with
  // guidance, not an `AddrInUse` stack trace. The DB is closed before exit
  // so no lock files linger for the next attempt.
  let listenError: unknown;
  let attempts = 0;
  const listenDeadline = Date.now() + portWaitMs;
  for (;;) {
    attempts++;
    try {
      server = startServer(core, port, {
        repoRoot,
        assetsFile,
        uploadDir: join(dirname(dbPath), ".lumisca-uploads"),
        token,
        hostname: host,
        allowedHosts,
        update,
        devReload: process.env.LUMISCA_DEV_RELOAD === "1",
      });
      break;
    } catch (error) {
      listenError = error;
      if (!isAddressInUseError(error) || Date.now() >= listenDeadline) {
        break;
      }
      // The previous instance is still on the way out; wait for it instead of
      // starting on another port (the page's URL must stay stable).
      await new Promise((resolve) =>
        setTimeout(resolve, PORT_RETRY_INTERVAL_MS),
      );
    }
  }
  if (server === undefined) {
    console.error(
      (portWaitMs > 0 ? `(${attempts} 回試行) ` : "") +
        describeListenError(host, port, listenError),
    );
    await core.close();
    exit(1);
  }

  console.log(`Lumisca server listening on http://${host}:${port}`);
  console.log(`Database: ${dbPath}`);
  console.log(`Settings: ${settingsPath}`);
  console.log(
    `Frontend assets: ${assetsFile ?? `${repoRoot} (repository sources)`}`,
  );
  if (update !== undefined) {
    console.log(
      `Auto-update: v${SERVER_VERSION} (${update.manifestUrl})` +
        (update.status().restartMode === "none"
          ? " — restart left to the operator (LUMISCA_UPDATE_RESTART=none)"
          : ""),
    );
  } else {
    console.log(`Auto-update: disabled — ${support.reason}`);
  }
  if (token) console.log("Token authentication enabled");
  if (allowedHosts.length > 0) {
    console.log(`Allowed hosts: ${allowedHosts.join(", ")}`);
  }

  // Periodic update check (absent when this installation cannot update
  // itself), plus the cleanup of leftovers from a previous update.
  update?.start();

  // The routine scheduler: reads the stored routines and starts their runs.
  // Started after the listener so a routine that fires right away has a
  // conversation layer to run in (the core is already open), and before the
  // shutdown hooks below, which close it through core.close().
  core.routines.start();

  // The daily memory pass: merges duplicates and lets unused memories fade.
  core.memories.start();

  // The stop contract of a supervised server (shutdown.ts): SIGTERM is
  // systemd's ordinary stop request and exits 0, SIGINT reports 130, the drain
  // is bounded, and a second signal skips the rest of it.
  const shutdown = createShutdown({
    dispose: async () => {
      console.log("\nShutting down...");
      update?.dispose();
      server.shutdown();
      await core.close();
    },
    exit: (code) => exit(code),
    onSignal: (signal) => console.log(`${signal} を受信しました`),
    onError: (message) => console.error(`Lumisca: ${message}`),
  });
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) await main();

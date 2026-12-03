/**
 * How every module here asks `podman` something, and how a failed call is
 * turned into one sentence.
 *
 * The argv is the contract with the runtime: the status probe, the image
 * build, the lifecycle, the contract check and the exec seams the backends use
 * all go through these helpers, so the exec shape cannot drift between them.
 */

import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { firstLine } from "../lines.ts";
import { type EnvironmentReader, processEnvironment } from "../process.ts";
import type { VmCommandResult } from "./command.ts";
import { VM_WORKDIR } from "./contract.ts";

/** The environment variable that points at a podman binary directly — a
 * developer's override, and the only way a test states a fake runtime. */
const PODMAN_ENV = "LUMISCA_PODMAN";

/** The host facts a podman resolution is made from, injectable so a test
 * states the platform and what exists instead of reading this machine. */
export interface PodmanLocatorDeps {
  env: EnvironmentReader;
  exists: (path: string) => boolean;
  platform: NodeJS.Platform | string;
}

/** Where a packaged podman lives when PATH does not name it — the desktop
 * app starts from Finder/Explorer with a minimal PATH, so Homebrew and the
 * installers' fixed locations are asked about explicitly. */
function platformCandidates(deps: PodmanLocatorDeps): string[] {
  if (deps.platform === "darwin") {
    const home = deps.env.get("HOME");
    return [
      "/opt/homebrew/bin/podman",
      "/usr/local/bin/podman",
      "/opt/local/bin/podman",
      ...(home === undefined || home === ""
        ? []
        : [posix.join(home, ".local/bin/podman")]),
    ];
  }
  if (deps.platform === "win32") {
    const programFiles = deps.env.get("ProgramFiles") ?? "C:\\Program Files";
    const localAppData = deps.env.get("LOCALAPPDATA");
    return [
      win32.join(programFiles, "RedHat\\Podman\\podman.exe"),
      ...(localAppData === undefined || localAppData === ""
        ? []
        : [win32.join(localAppData, "Programs\\Podman\\podman.exe")]),
      "C:\\Program Files\\RedHat\\Podman\\podman.exe",
    ];
  }
  return [];
}

/** The first existing candidate, in resolution order: the override, then
 * PATH, then the platform's install locations. Undefined when nothing is
 * found — the caller's "podman" fallback keeps the missing-binary verdict. */
function findPodman(deps: PodmanLocatorDeps): string | undefined {
  const override = deps.env.get(PODMAN_ENV);
  if (override !== undefined && override !== "" && deps.exists(override)) {
    return override;
  }
  const name = deps.platform === "win32" ? "podman.exe" : "podman";
  const separator = deps.platform === "win32" ? ";" : ":";
  const join = deps.platform === "win32" ? win32.join : posix.join;
  for (const dir of (deps.env.get("PATH") ?? "").split(separator)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    if (deps.exists(candidate)) return candidate;
  }
  for (const candidate of platformCandidates(deps)) {
    if (deps.exists(candidate)) return candidate;
  }
  return undefined;
}

/** The podman executable, resolved once per process. A FOUND path is
 * memoized — it cannot change while the process runs — while a miss is
 * retried on the next call, so installing podman takes effect without a
 * restart (the same rule the host status probe keeps). */
export function createPodmanLocator(deps: PodmanLocatorDeps): () => string {
  let resolved: string | undefined;
  return () => {
    if (resolved !== undefined) return resolved;
    const found = findPodman(deps);
    if (found === undefined) return "podman";
    resolved = found;
    return found;
  };
}

/** The process's own locator: the environment and filesystem as they are. */
const locatePodman = createPodmanLocator({
  env: processEnvironment,
  exists: existsSync,
  platform: process.platform,
});

/** The podman command prefix every call shares. */
export function podman(args: readonly string[]): string[] {
  return [locatePodman(), ...args];
}

/** The sentence a failed command contributes: its stderr, else its stdout,
 * else the exit code. */
export function detail(result: VmCommandResult): string {
  const text = result.stderr.trim() || result.stdout.trim();
  return text === "" ? `exit code ${result.exitCode}` : firstLine(text);
}

/** What one `podman exec` call carries, whatever shape its output comes back
 * in: the working folder, whether the program reads stdin, and the
 * per-call environment. */
export interface ExecArgvOptions {
  /** The folder the command starts in (defaults to VM_WORKDIR). */
  workdir?: string;
  /** Whether the program's stdin stays open (`--interactive`). Required by
   * anything that writes to the program, and only by that. */
  interactive?: boolean;
  /** Environment variables for this call only (`--env`). */
  env?: Record<string, string>;
}

/**
 * The `podman exec` argv for a command inside one machine.
 *
 * The single place the exec argument shape is written: the text and byte
 * seams, the interactive channel the scripting tool keeps open, the desktop
 * helper, the contract probe and the screen probe all call this, so no
 * caller can invent a flag order or forget the workdir.
 */
export function execArgv(
  name: string,
  command: readonly string[],
  options: ExecArgvOptions = {},
): string[] {
  return podman([
    "exec",
    ...(options.interactive === true ? ["--interactive"] : []),
    ...Object.entries(options.env ?? {}).flatMap(([name, value]) => [
      "--env",
      `${name}=${value}`,
    ]),
    "--workdir",
    options.workdir ?? VM_WORKDIR,
    name,
    ...command,
  ]);
}

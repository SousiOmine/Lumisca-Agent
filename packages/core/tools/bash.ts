import {
  type CommandRunner,
  MAX_RAW_COMMAND_OUTPUT,
} from "../ports/command-backend.ts";
import type { FileBackend } from "../ports/file-backend.ts";
import {
  integer,
  object,
  optional,
  string,
  stringMap,
  type Tool,
} from "../ports/tool.ts";
import type { BashApprovalGate } from "../safety/bash-approval.ts";
import type { CommandSafety } from "../safety/command-safety.ts";
import { isSharePath } from "../share/grant.ts";
import { TOOL_BASH } from "../shared/mod.ts";
import { defaultCwdArguments, WORKDIR_DESCRIPTION } from "./arguments.ts";
import { applyBashApproval } from "./bash-approval.ts";
import { formatDuration } from "./duration.ts";
import { requireResolved } from "./resolve.ts";
import { safetyBlockResult } from "./safety.ts";
import {
  MAX_TOOL_OUTPUT,
  OutputSpiller,
  spilledNote,
  truncate,
  truncatedNote,
} from "./truncate.ts";

/** Default and maximum wall-clock time one command may take. A model that
 * asks for a longer one is refused rather than silently clamped, and a
 * negative or zero value cannot slip through to the runner (a negative
 * timeout used to fire the kill immediately). */
export const DEFAULT_BASH_TIMEOUT_SEC = 120;
export const MAX_BASH_TIMEOUT_SEC = 3600;

/** A `/lend` path in a command: at the start of a token, after an opening
 * quote or an assignment, and not the tail of another path (`/mnt/lend`) or
 * of a URL (`https://example.com/lend`). */
const LEND_PATH_TOKEN =
  /(?:^|[\s"'\x60=([{<,;|&])\/lend(?:\/|(?=$|[\s"'\x60)\]}>),;|&]))/m;

const bashSchema = object({
  cwd: string(WORKDIR_DESCRIPTION),
  command: string("The shell command to execute"),
  timeout: optional(
    integer("Timeout in seconds (default 120)", {
      min: 1,
      max: MAX_BASH_TIMEOUT_SEC,
    }),
  ),
  env: optional(stringMap("Environment variables to pass to the command")),
});

/**
 * A note for a command that names the lent-folder namespace from a shell
 * that cannot reach it.
 *
 * `/lend` is a path of the file and command backends, not of the machine
 * that runs an ordinary command (see share/mounted-files.ts and
 * share/mounted-runner.ts): only a command whose cwd is inside a lent folder
 * is sent to the computer that lent it. Without this note the model reads
 * the shell's "No such file or directory" as a withdrawn loan — one did, and
 * told the user the folder had been disconnected while the desktop app still
 * lent it — so the result corrects the reading.
 */
export function lentPathNote(
  roots: readonly string[],
  cwd: string,
  command: string,
): string | undefined {
  if (!LEND_PATH_TOKEN.test(command)) return undefined;
  const lent = roots.filter((root) => isSharePath(root));
  if (lent.some((root) => cwd === root || cwd.startsWith(`${root}/`))) {
    return undefined;
  }
  if (lent.length === 0) {
    return (
      "[lend path not in this shell] No folder is lent to this session: " +
      "/lend exists only as the file tools' name for a folder lent from the " +
      "user's computer, so a command here cannot open it."
    );
  }
  return (
    "[lend path not in this shell] /lend is the file tools' name for a " +
    "folder lent from the user's computer, not a directory in this shell. " +
    "A command reaches a lent folder only when its cwd is inside it: rerun " +
    `with cwd ${lent.join(" or ")}. To read it without a command, use the ` +
    "file tools with the /lend path; share_download copies bytes here. " +
    `Lent now: ${lent.join(", ")}.`
  );
}

export interface BashToolOptions {
  /** File backend used to resolve the `cwd` argument (and to tell whether a
   * spilled output file is reachable through the file tools). */
  files: FileBackend;
  /** Where commands run: this machine, or the stella VM. */
  runner: CommandRunner;
  /** The working directory used when the caller omits `cwd`. Only a session
   * with a single place to work (the stella machine's per-agent folder) sets
   * this; a coding workspace has no such default, so its `cwd` argument
   * stays required. */
  defaultCwd?: string;
  /** Extra env vars to expose to every command this tool runs. A value the
   * model passes per call (`env`) wins over it; both win over the shell's
   * own environment (see tools/host/shell.ts). */
  env?: Record<string, string>;
  /** Command safety check (the fast model judges the command before it
   * runs; a blocked command returns the reason as the tool result).
   * Omitted → the command runs unchecked. */
  safety?: CommandSafety;
  /** The bash approval rules gate (allow / ask / deny): a denied command
   * returns its refusal, an asked one waits for the user's yes. Omitted →
   * the rules do not apply. */
  approval?: BashApprovalGate;
  /** Where a truncated stream spills its complete output. Defaults to a
   * directory under the file backend's first root, so the spill is readable
   * where the command ran; tests point it at a per-test directory. */
  spillDir?: string;
}

/** How to read a spilled file back. The `read` tool resolves paths through
 * the file backend, so only a spill inside its roots is reachable that way;
 * anything else is only reachable through the shell that ran. */
async function spillRecovery(
  files: FileBackend,
  path: string,
): Promise<string> {
  if ((await files.resolve(path)).ok) {
    return "use read with offset/limit, or grep this path in bash";
  }
  return "outside the workspace: read it with bash (sed -n '1,200p')";
}

/**
 * Execute a shell command. Where it runs is the caller's choice: this
 * machine (HostCommandRunner: PowerShell on Windows, /bin/sh elsewhere) or
 * the stella VM (VmCommandRunner: `bash -lc` inside the container). The
 * working directory is a required argument, resolved against the file
 * backend; the command itself is not sandboxed beyond that.
 *
 * A stream longer than MAX_TOOL_OUTPUT keeps its last 64KiB inline and
 * spills the complete text through the same file backend (see
 * {@link OutputSpiller}), which the truncation note points at — so the model
 * can read the part that was cut instead of re-running the command.
 *
 * The wait policy (exit, never pipe EOF) lives in the runner; this tool
 * only decides what the model reads.
 */
export function createBashTool(
  options: BashToolOptions,
): Tool<typeof bashSchema> {
  const { files, runner } = options;
  const spiller = new OutputSpiller(files, options.spillDir);
  const prepare = defaultCwdArguments(options.defaultCwd);

  /** Note for a cut stream: spill the full text and point at it, or fall
   * back to the plain note when the spill could not be written (the result
   * must survive a failed spill). */
  const cutNote = async (kind: string, full: string): Promise<string> => {
    const path = await spiller.save(kind, full);
    if (path === undefined) return truncatedNote(kind, MAX_TOOL_OUTPUT);
    return spilledNote(kind, path, await spillRecovery(files, path));
  };

  return {
    name: TOOL_BASH,
    label: "Bash",
    description:
      "Run a shell command in the workspace. A command that outlives " +
      "`timeout` is killed. The result ends with `[exit code: N]` and " +
      "`[duration: X]`. Output over 65536 bytes per stream keeps its tail " +
      "and names a file holding the rest — read that file rather than " +
      "re-running the command.",
    parameters: bashSchema,
    // A session with one working folder does not make the model repeat it on
    // every call (see defaultCwd). Injecting it here, before validation,
    // keeps the schema — and every caller that passes `cwd` — unchanged.
    ...(prepare === undefined ? {} : { prepareArguments: prepare }),
    execute: async (_id, params, signal) => {
      // Resolve the working directory before the safety check so the check
      // judges the exact context the command would run in.
      const cwd = await requireResolved(files, params.cwd);
      const blocked = await safetyBlockResult(
        options.safety,
        "bash",
        params.command,
        cwd,
      );
      if (blocked !== undefined) return blocked;
      const approval = await applyBashApproval(
        options.approval,
        params.command,
        cwd,
        signal,
      );
      if (!approval.allowed) {
        return {
          content: [{ type: "text", text: approval.text }],
          details: { blocked: true, reason: approval.because ?? "" },
        };
      }
      const timeoutSec = params.timeout ?? DEFAULT_BASH_TIMEOUT_SEC;

      const result = await runner.run(params.command, {
        cwd,
        timeoutSec,
        ...(signal !== undefined ? { signal } : {}),
        ...(options.env !== undefined ? { baseEnv: options.env } : {}),
        ...(params.env !== undefined ? { env: params.env } : {}),
        // The runner retains well past the tool's own cap: the tool keeps
        // the tail inline AND spills the complete text, so a stream cut only
        // by the runner would lose the head the spill exists to preserve.
        maxOutputChars: MAX_RAW_COMMAND_OUTPUT,
      });

      const { text: outTrimmed, truncated: outTruncated } = truncate(
        result.stdout,
        MAX_TOOL_OUTPUT,
      );
      const { text: errTrimmed, truncated: errTruncated } = truncate(
        result.stderr,
        MAX_TOOL_OUTPUT,
      );
      let body = outTrimmed;
      // The runner caps its own retained output; a stream it had to cut is
      // reported with the same note, using what it kept.
      if (result.stdoutTruncated) {
        body += await cutNote("stdout", result.stdout);
      }
      if (errTrimmed.length > 0) {
        body += body.length > 0 ? "\n\n[stderr]\n" : "";
        body += errTrimmed;
        if (result.stderrTruncated) {
          body += await cutNote("stderr", result.stderr);
        }
      }
      if (outTruncated && !result.stdoutTruncated) {
        body += await cutNote("stdout", result.stdout);
      }
      if (errTruncated && !result.stderrTruncated) {
        body += await cutNote("stderr", result.stderr);
      }
      if (result.orphanedOutput) {
        body +=
          "\n[command left a process holding its output streams; later " +
          "output is not reported]";
      }
      const lendNote = lentPathNote(files.roots, cwd, params.command);
      if (lendNote !== undefined) {
        body += body.length > 0 ? `\n\n${lendNote}` : lendNote;
      }
      body += `\n[exit code: ${result.exitCode ?? "?"}]`;
      body += `\n[duration: ${formatDuration(result.durationMs)}]`;
      return {
        content: [{ type: "text", text: body }],
        details: {
          exitCode: result.exitCode,
          cwd,
          durationMs: result.durationMs,
        },
      };
    },
    dispose: () => {
      void spiller.clear();
    },
  };
}

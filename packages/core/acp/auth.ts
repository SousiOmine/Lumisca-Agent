/**
 * The sign-in state of an ACP harness.
 *
 * `initialize` `authMethods` only say an agent CAN need sign-in, not that
 * it currently has it — so the state comes from a separate command line
 * run on the server host (`devin auth status` for devin, a configured
 * `authStatus` otherwise), refreshed together with the model probe. The
 * result is a best-effort tri-state: a harness whose CLI we cannot read
 * is "unknown", never guessed at.
 */

import { errorMessage } from "../errors.ts";
import { runProcess } from "../process.ts";
import {
  type AcpAuthCheck,
  type AcpAuthState,
  isDevinAcpCommand,
} from "../shared/acp.ts";
import type { AcpHarnessRecord } from "./store.ts";

/** Longest the status command may take; it is a local CLI call. */
export const ACP_AUTH_TIMEOUT_MS = 10_000;

/** What the record asks for, or the devin default — `<command> auth
 * status` (the harness's args belong to the ACP mode, not to it). */
export function authStatusCommandOf(
  record: Pick<AcpHarnessRecord, "command" | "authStatus">,
): string[] | undefined {
  if (record.authStatus !== undefined && record.authStatus.length > 0) {
    return record.authStatus;
  }
  if (isDevinAcpCommand(record.command)) {
    return [record.command, "auth", "status"];
  }
  return undefined;
}

/** What the run error tells the user to type when the agent wants a
 * sign-in. devin's manual-token flow is the only one that works inside a
 * container (the browser flow cannot); for anything else the CLI's own
 * `auth login` is the best guess. */
export function signInCommandOf(
  record: Pick<AcpHarnessRecord, "command">,
): string {
  return isDevinAcpCommand(record.command)
    ? `${record.command} auth login --force-manual-token-flow`
    : `${record.command} auth login`;
}

/** Output that means "no credentials". Kept narrow on purpose: anything
 * unrecognised must stay "unknown" rather than locking the user out of a
 * working harness. */
const SIGNED_OUT_PATTERN =
  /not logged in|not authenticated|not signed in|unauthorized|no credentials/i;

/** Read the status command's outcome. `detail` is the first non-empty
 * line of stdout (or stderr when stdout is empty). */
export function classifyAuthOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
): Pick<AcpAuthCheck, "state" | "detail"> {
  const detail = firstLineOf(stdout) ?? firstLineOf(stderr) ?? "";
  if (SIGNED_OUT_PATTERN.test(stdout) || SIGNED_OUT_PATTERN.test(stderr)) {
    return { state: "signed-out", detail };
  }
  const state: AcpAuthState =
    exitCode === 0 && detail !== "" ? "signed-in" : "unknown";
  return { state, detail };
}

function firstLineOf(text: string): string | undefined {
  const line = text
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry !== "");
  return line === undefined ? undefined : line.slice(0, 200);
}

/** Run the status command on the server host and classify what it says.
 * A command that cannot be spawned or run is "unknown", never thrown —
 * the harness page just shows that nothing could be checked. */
export async function checkAcpAuth(
  record: Pick<AcpHarnessRecord, "command" | "authStatus">,
  options: { timeoutMs?: number } = {},
): Promise<AcpAuthCheck> {
  const checkedAt = Date.now();
  const command = authStatusCommandOf(record);
  if (command === undefined) {
    return { state: "unknown", detail: "", checkedAt };
  }
  try {
    // The signal kills the child on timeout, so a hung CLI cannot leak.
    const output = await runProcess(command, {
      signal: AbortSignal.timeout(options.timeoutMs ?? ACP_AUTH_TIMEOUT_MS),
    });
    const stdout = new TextDecoder().decode(output.stdout);
    const stderr = new TextDecoder().decode(output.stderr);
    return { ...classifyAuthOutput(stdout, stderr, output.code), checkedAt };
  } catch (error) {
    return { state: "unknown", detail: errorMessage(error), checkedAt };
  }
}

/** Whether a failure text says the agent is not signed in — the only
 * error the run path translates into a sign-in hint. Narrow on purpose:
 * matching bare "auth" would catch "author"/"authorisation" and every
 * protocol error that happens to mention the word. */
const AUTH_FAILURE_PATTERN =
  /\b401\b|unauthorized|authenticat|not logged in|not signed in|log[- ]?in|sign[- ]?in/i;

export function isAuthFailure(text: string): boolean {
  return AUTH_FAILURE_PATTERN.test(text);
}

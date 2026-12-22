import type {
  BashApprovalGate,
  BashApprovalRequest,
  BashApprovalRules,
} from "../safety/bash-approval.ts";
import type { AskQuestion } from "../shared/mod.ts";
import type { AskHub } from "./ask.ts";

/** The id of the approval question. One per request, in a message of its
 * own; the card renders by `approval`, not by the id. */
export const BASH_APPROVAL_QUESTION_ID = "bash-approval";

/** The question that asks a person whether a command may run. It carries
 * the approval block the UI renders as an approve / decline card; the
 * answers are the stable values "allow" and "deny", never the shown label. */
export function bashApprovalQuestion(
  request: BashApprovalRequest,
): AskQuestion {
  return {
    id: BASH_APPROVAL_QUESTION_ID,
    question: request.command,
    options: [{ label: "Allow" }, { label: "Deny" }],
    approval: {
      command: request.command,
      cwd: request.cwd,
      because: request.because,
    },
  };
}

/** Ask the user about one command through the session's ask hub: the card
 * appears where a question does, and the run stays parked until they pick
 * allow or deny (or the run is torn down, which rejects the ask). */
export async function askBashApproval(
  ask: AskHub,
  request: BashApprovalRequest,
): Promise<boolean> {
  if (request.signal?.aborted) return false;
  const id = `bash-approval:${crypto.randomUUID()}`;
  const onAbort = () => ask.cancel(id);
  request.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const pending = ask.ask(id, [bashApprovalQuestion(request)]);
    if (request.signal?.aborted) ask.cancel(id);
    const answers = await pending;
    return answers[0]?.values.includes("allow") === true;
  } finally {
    request.signal?.removeEventListener("abort", onAbort);
  }
}

/** The gate the session's bash tools consult: the configured rules, with
 * the session's ask hub as the asker when one is given. Undefined when no
 * rules source exists (a pool built by hand without one). */
export function sessionBashApprovalGate(
  rules: BashApprovalRules | undefined,
  ask?: AskHub,
): BashApprovalGate | undefined {
  if (rules === undefined) return undefined;
  return {
    decide: (command) => rules.decide(command),
    ...(ask === undefined
      ? {}
      : {
          ask: (request: BashApprovalRequest) => askBashApproval(ask, request),
        }),
  };
}

/** What the gate lets a tool do: run the command, or return this blocked
 * result instead. */
export type BashGateOutcome =
  { allowed: true } | { allowed: false; text: string; because?: string };

/** Decide one command through `gate`. Deny and decline become the blocked
 * result the tool hands the model; an ask from a caller without an asker (a
 * sub-agent) is refused with a sentence saying where to run it instead. */
export async function applyBashApproval(
  gate: BashApprovalGate | undefined,
  command: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<BashGateOutcome> {
  if (gate === undefined) return { allowed: true };
  const decision = gate.decide(command);
  if (decision === undefined || decision.verdict === "allow") {
    return { allowed: true };
  }
  if (decision.verdict === "deny") {
    return {
      allowed: false,
      because: decision.because,
      text:
        "[blocked by bash rules]\n" +
        `The bash rules refuse this command (${decision.because}).`,
    };
  }
  if (gate.ask === undefined) {
    return {
      allowed: false,
      because: decision.because,
      text:
        "[blocked by bash rules]\n" +
        `The bash rules ask a person before this command (${decision.because}), ` +
        "and a sub-agent cannot put that question to the user. Run it from " +
        "the main agent instead.",
    };
  }
  const allowed = await gate.ask({
    command,
    cwd,
    because: decision.because,
    ...(signal === undefined ? {} : { signal }),
  });
  if (allowed) return { allowed: true };
  return {
    allowed: false,
    because: decision.because,
    text:
      "[blocked by bash rules]\n" +
      `The user declined to run this command (${decision.because}).`,
  };
}

import type { BashDecision, BashRules } from "../shared/bash-rules.ts";
import {
  BASH_APPROVAL_RULES_KEY,
  decideBashCommand,
  parseBashRules,
} from "../shared/mod.ts";

/** One command asking for a person's yes or no. */
export interface BashApprovalRequest {
  command: string;
  cwd: string;
  /** The rule that made the command ask (for example `ask git push *`). */
  because: string;
  /** The caller's abort signal: a withdrawn request stops waiting. */
  signal?: AbortSignal;
}

/** The gate a bash or async_bash tool consults before running a command.
 * The rules decide allow / ask / deny; an ask is put to the user through
 * `ask`, which a main agent has and a sub-agent does not (see
 * tools/bash-approval.ts). */
export interface BashApprovalGate {
  /** The verdict for `command`, or undefined when no rules are configured
   * (the gate is off). */
  decide(command: string): BashDecision | undefined;
  /** Ask the user; resolves true only for an explicit yes. Absent on a
   * caller that cannot ask: an ask verdict is then refused. */
  ask?: (request: BashApprovalRequest) => Promise<boolean>;
}

/** Reads the bash approval rules from the settings store. The rules text is
 * parsed on every call, so a settings change applies to the next command
 * without rebuilding any session. */
export class BashApprovalRules {
  constructor(
    private readonly getSetting: (key: string) => string | undefined,
  ) {}

  /** The parsed rules, or undefined when the gate is off (unset or blank). */
  active(): BashRules | undefined {
    const text = this.getSetting(BASH_APPROVAL_RULES_KEY);
    if (text === undefined || text.trim() === "") return undefined;
    return parseBashRules(text);
  }

  /** The verdict for one command, or undefined when the gate is off. */
  decide(command: string): BashDecision | undefined {
    const rules = this.active();
    return rules === undefined ? undefined : decideBashCommand(rules, command);
  }
}

/** The gate over `rules` with no asker: a sub-agent cannot put a question
 * to the user, so an ask verdict is refused instead of parking the tool. */
export function rulesOnlyGate(
  rules: BashApprovalRules | undefined,
): BashApprovalGate | undefined {
  if (rules === undefined) return undefined;
  return { decide: (command) => rules.decide(command) };
}

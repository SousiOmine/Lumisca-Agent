/** Bash approval rules: which shell commands the agent may run at once,
 * which wait for a person, and which it may not run. Pure and
 * browser-safe: the tool consults the same rules the settings page edits,
 * and the page reports the lines it cannot read with the same parser. */

/** What a rule (or an unmatched command) allows: run, ask a person, or
 * refuse. */
export type BashVerdict = "allow" | "ask" | "deny";

/** One parsed rule: its verdict, its pattern as written and its matcher. */
export interface BashRule {
  verdict: BashVerdict;
  pattern: string;
  matches: RegExp;
}

/** The lines of a rules text the parser could not read. */
export interface BashRuleProblem {
  /** One-based line number in the text. */
  line: number;
  text: string;
}

/** A parsed rules text: its rules in order, the verdict for a command no
 * pattern matches, and the lines it could not read. */
export interface BashRules {
  rules: BashRule[];
  otherwise: BashVerdict;
  problems: BashRuleProblem[];
}

/** The verdict for one command, and the rule (or the fallback) that gave
 * it. */
export interface BashDecision {
  verdict: BashVerdict;
  because: string;
}

/** The longest rules text the setting accepts. */
export const BASH_RULES_MAX_CHARS = 20_000;

/** The rules a new rules text starts with: read-only commands allowed, the
 * rest asked. */
export const DEFAULT_BASH_RULES = `# One rule per line: allow, ask or deny a pattern; * matches anything.
# The strictest rule that matches wins: deny, then ask, then allow.
allow ls *
allow cat *
allow pwd
allow git status *
allow git diff *
allow git log *
allow rg *
ask git push *
deny rm -rf /*
otherwise ask
`;

const VERDICTS: readonly BashVerdict[] = ["allow", "ask", "deny"];

function isVerdict(word: string): word is BashVerdict {
  return (VERDICTS as readonly string[]).includes(word);
}

function rank(verdict: BashVerdict): number {
  return VERDICTS.indexOf(verdict);
}

/** Parses a rules text. A line that is not a rule is listed in `problems`
 * and skipped: one typo does not discard the rules around it. */
export function parseBashRules(text: string): BashRules {
  const rules: BashRule[] = [];
  const problems: BashRuleProblem[] = [];
  let otherwise: BashVerdict = "ask";
  const lines = text.split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [word = "", ...rest] = line.split(/\s+/);
    const pattern = rest.join(" ");
    if (word === "otherwise" && isVerdict(pattern)) {
      otherwise = pattern;
    } else if (isVerdict(word) && pattern !== "") {
      rules.push({ verdict: word, pattern, matches: bashRuleMatcher(pattern) });
    } else {
      problems.push({ line: index + 1, text: raw });
    }
  }
  return { rules, otherwise, problems };
}

/** The verdict for `command` under `rules`: the strictest simple command's,
 * with deny winning over ask and ask over allow inside one command. A
 * command the split cannot see into (command substitution, process
 * substitution) is at least asked about. */
export function decideBashCommand(
  rules: BashRules,
  command: string,
): BashDecision {
  const opaque = /\$\(|`|<\(|>\(/.test(command);
  let strictest: BashDecision | undefined = opaque
    ? {
        verdict: rules.otherwise === "deny" ? "deny" : "ask",
        because: "a command it can't see into ($(…), `…`)",
      }
    : undefined;
  for (const simple of bashSimpleCommands(command)) {
    const decision = decideSimple(rules, simple);
    if (
      strictest === undefined ||
      rank(decision.verdict) > rank(strictest.verdict)
    ) {
      strictest = decision;
    }
  }
  return (
    strictest ?? {
      verdict: rules.otherwise,
      because: `otherwise ${rules.otherwise}`,
    }
  );
}

/** One simple command's verdict: deny patterns first, then ask, then allow,
 * then `otherwise`. */
function decideSimple(rules: BashRules, command: string): BashDecision {
  for (const verdict of ["deny", "ask", "allow"] as const) {
    const rule = rules.rules.find(
      (each) => each.verdict === verdict && each.matches.test(command),
    );
    if (rule !== undefined) {
      return { verdict, because: `${rule.verdict} ${rule.pattern}` };
    }
  }
  return { verdict: rules.otherwise, because: `otherwise ${rules.otherwise}` };
}

/** A command line's simple commands, whitespace collapsed, leading
 * assignments and grouping skipped. The split ignores quotes: a quoted
 * separator splits too, which can only make a verdict stricter. */
export function bashSimpleCommands(command: string): string[] {
  return command
    .split(/&&|\|\||[;&|\n]/)
    .map((part) =>
      part
        .replace(/^[\s({!]+/, "")
        .replace(/[\s)}]+$/, "")
        .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "")
        .replace(/\s+/g, " "),
    )
    .filter((part) => part !== "");
}

/** A pattern's matcher over a whole simple command: words compared with
 * whitespace collapsed, `*` matches any text, and a pattern ending in
 * ` *` also matches the command without arguments. */
function bashRuleMatcher(pattern: string): RegExp {
  const words = pattern.replace(/\s+/g, " ").trim();
  const open = words.endsWith(" *");
  const body = (open ? words.slice(0, -2) : words)
    .split("*")
    .map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${open ? "(?: .*)?" : ""}$`, "s");
}

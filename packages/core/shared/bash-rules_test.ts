import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  bashSimpleCommands,
  DEFAULT_BASH_RULES,
  decideBashCommand,
  parseBashRules,
} from "./bash-rules.ts";

test("parseBashRules: rules, otherwise, comments and blank lines", () => {
  const parsed = parseBashRules(
    `# comment
allow ls *
ask git push *
deny rm -rf /*
otherwise deny
`,
  );
  assertEquals(parsed.problems, []);
  assertEquals(parsed.otherwise, "deny");
  assertEquals(
    parsed.rules.map((rule) => [rule.verdict, rule.pattern]),
    [
      ["allow", "ls *"],
      ["ask", "git push *"],
      ["deny", "rm -rf /*"],
    ],
  );
});

test("parseBashRules: unreadable lines are listed and skipped", () => {
  const parsed = parseBashRules(
    "allow ls *\nallow\nnow ls *\notherwise maybe\n",
  );
  assertEquals(
    parsed.problems.map((problem) => problem.line),
    [2, 3, 4],
  );
  assertEquals(parsed.rules.length, 1);
  assertEquals(parsed.otherwise, "ask");
});

test("parseBashRules: the default text has no problems", () => {
  assertEquals(parseBashRules(DEFAULT_BASH_RULES).problems, []);
});

test("decideBashCommand: the default text allows reads and asks the rest", () => {
  const rules = parseBashRules(DEFAULT_BASH_RULES);
  assertEquals(decideBashCommand(rules, "ls -la").verdict, "allow");
  assertEquals(
    decideBashCommand(rules, "git log --oneline -5").verdict,
    "allow",
  );
  assertEquals(
    decideBashCommand(rules, "git push origin master").verdict,
    "ask",
  );
  assertEquals(decideBashCommand(rules, "bun test").verdict, "ask");
  assertEquals(decideBashCommand(rules, "rm -rf /").verdict, "deny");
});

test("decideBashCommand: a pattern ending in ' *' also matches without arguments", () => {
  const rules = parseBashRules("allow git diff *\notherwise ask\n");
  assertEquals(decideBashCommand(rules, "git diff").verdict, "allow");
  assertEquals(decideBashCommand(rules, "git diff a.txt").verdict, "allow");
  assertEquals(decideBashCommand(rules, "git diffx").verdict, "ask");
});

test("decideBashCommand: * matches any text and whitespace is collapsed", () => {
  const rules = parseBashRules("allow echo *\notherwise deny\n");
  assertEquals(
    decideBashCommand(rules, "echo   hello   world").verdict,
    "allow",
  );
  assertEquals(decideBashCommand(rules, "echo").verdict, "allow");
  assertEquals(decideBashCommand(rules, "echox").verdict, "deny");
});

test("decideBashCommand: the strictest verdict wins over the line", () => {
  const rules = parseBashRules(
    "allow git *\nask git push *\ndeny git push --force *\notherwise ask\n",
  );
  assertEquals(decideBashCommand(rules, "git status").verdict, "allow");
  assertEquals(decideBashCommand(rules, "git push origin").verdict, "ask");
  assertEquals(
    decideBashCommand(rules, "git push --force origin").verdict,
    "deny",
  );
  assertEquals(
    decideBashCommand(rules, "git push origin").because,
    "ask git push *",
  );
});

test("decideBashCommand: every simple command is checked", () => {
  const rules = parseBashRules("allow ls *\ndeny rm *\notherwise ask\n");
  assertEquals(decideBashCommand(rules, "ls && rm -rf x").verdict, "deny");
  assertEquals(decideBashCommand(rules, "ls; ls").verdict, "allow");
  assertEquals(decideBashCommand(rules, "ls | cat").verdict, "ask");
  assertEquals(decideBashCommand(rules, "ls\nrm x").verdict, "deny");
});

test("decideBashCommand: a command it cannot see into is at least asked", () => {
  const denying = parseBashRules("allow echo *\notherwise deny\n");
  assertEquals(decideBashCommand(denying, "echo $(rm -rf x)").verdict, "deny");
  const asking = parseBashRules("allow echo *\notherwise ask\n");
  assertEquals(decideBashCommand(asking, "echo $(rm -rf x)").verdict, "ask");
  assertEquals(decideBashCommand(asking, "echo `ls`").verdict, "ask");
  assertEquals(decideBashCommand(asking, "ls $(pwd)").verdict, "ask");
});

test("decideBashCommand: leading assignments and grouping are skipped", () => {
  const rules = parseBashRules("allow git status *\notherwise deny\n");
  assertEquals(
    decideBashCommand(rules, "FOO=1 BAR=2 git status").verdict,
    "allow",
  );
  assertEquals(decideBashCommand(rules, "( git status )").verdict, "allow");
  assertEquals(decideBashCommand(rules, "! git status").verdict, "allow");
});

test("bashSimpleCommands: splits on the shell separators", () => {
  assertEquals(bashSimpleCommands("a && b || c; d | e & f\ng"), [
    "a",
    "b",
    "c",
    "d",
    "e",
    "f",
    "g",
  ]);
});

/**
 * Manual probe for ACP harnesses: does a real agent command answer the
 * handshake, and does one prompt turn stream back through the whole core
 * wiring (host process, turn runner, ask hub)?
 *
 * The automated e2e (packages/core/acp/acp_e2e_test.ts) drives a fake
 * agent, so it cannot answer the questions only a real agent raises: how
 * long a cold start actually takes, what the catalog really carries, what
 * update shapes stream down, and whether the permission flow survives a
 * genuine `session/request_permission`. A probe run prints all of it.
 *
 * Phases:
 *   1. handshake — spawn, initialize + session/new, print the catalog;
 *   2. sign-in — the harness's auth status command, when one applies;
 *   3. turn (--prompt) — a real session on an in-memory core: the prompt
 *      streams to completion, questions print as they arrive.
 *
 * A prompt makes the agent do real work — on a metered agent (devin) that
 * spends real quota, so keep prompts trivial. Permission questions are
 * refused unless --allow is passed, because the operator cannot watch a
 * question card in a script.
 *
 * Run from the repository root:
 *   bun run scripts/probe-acp.ts
 *   bun run scripts/probe-acp.ts --command C:/path/to/devin.exe
 *   bun run scripts/probe-acp.ts --command gemini --arg --experimental-acp
 *   bun run scripts/probe-acp.ts --prompt "Reply with exactly: ok" [--model <id>] [--allow]
 */

import { forTestingCore } from "@lumisca/core";
import { checkAcpAuth } from "../packages/core/acp/auth.ts";
import { probeAcpHarness } from "../packages/core/acp/probe.ts";
import type { ClientEvent } from "../packages/core/mod.ts";
import { exit } from "../packages/core/process.ts";

interface Options {
  command: string;
  args: string[];
  prompt?: string;
  model?: string;
  allow: boolean;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    command: "devin",
    args: ["acp"],
    allow: false,
  };
  let argsSeen = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const next = () => {
      index += 1;
      if (index >= argv.length) {
        console.error(`${arg} needs a value`);
        exit(2);
      }
      return argv[index]!;
    };
    if (arg === "--command") {
      options.command = next();
    } else if (arg === "--arg") {
      if (!argsSeen) {
        options.args = [];
        argsSeen = true;
      }
      options.args.push(next());
    } else if (arg === "--prompt") {
      options.prompt = next();
    } else if (arg === "--model") {
      options.model = next();
    } else if (arg === "--allow") {
      options.allow = true;
    } else {
      console.error(`unknown argument: ${arg}`);
      exit(2);
    }
  }
  return options;
}

const started = Date.now();
function stamp(): string {
  return `${((Date.now() - started) / 1000).toFixed(1)}s`;
}

const options = parseArgs(process.argv.slice(2));
console.log(`command: ${options.command} ${options.args.join(" ")}`);

// ---- phase 1: the handshake probe -----------------------------------------

const probed = await probeAcpHarness({
  command: options.command,
  args: options.args,
  env: {},
});
if (!probed.ok) {
  console.log(`[${stamp()}] handshake FAILED: ${probed.error}`);
  exit(1);
}
const catalog = probed.catalog;
console.log(`[${stamp()}] handshake ok:`);
console.log(
  `  models (${catalog.models.length}):`,
  catalog.models
    .map((model) => `${model.id}${model.image === true ? " [image]" : ""}`)
    .join(", "),
);
for (const option of catalog.configOptions) {
  console.log(
    `  option ${option.id} (${option.category ?? "uncategorized"}):`,
    option.values.map((value) => value.value).join(", "),
    option.currentValue !== undefined
      ? `— current: ${option.currentValue}`
      : "",
  );
}
if (catalog.modes !== undefined) {
  console.log(
    `  modes:`,
    catalog.modes.availableModes.map((mode) => mode.value).join(", "),
  );
}
console.log(
  `  authMethods (${catalog.authMethods.length}):`,
  catalog.authMethods.map((method) => method.id).join(", ") || "none",
);

// ---- phase 2: the sign-in status ------------------------------------------

const auth = await checkAcpAuth({ command: options.command });
console.log(`[${stamp()}] auth check: ${auth.state} — ${auth.detail}`);

// ---- phase 3: one real turn through the core ------------------------------

if (options.prompt === undefined) {
  console.log("no --prompt given: handshake phases done");
  exit(0);
}

const modelId = options.model ?? catalog.models[0]?.id;
if (modelId === undefined) {
  console.log("the catalog carries no models: cannot run a turn");
  exit(1);
}

const core = forTestingCore();
try {
  const harness = core.services.acp.create({
    name: "probe",
    command: options.command,
    args: options.args,
    env: {},
    placement: "server",
  });
  const view = await core.services.acp.probe(harness.id);
  if (view.status !== "connected") {
    console.log(`harness probe failed: ${view.error ?? "unknown"}`);
    exit(1);
  }
  console.log(`[${stamp()}] harness ${harness.id} connected, running a turn`);

  const events: ClientEvent[] = [];
  const unsubscribe = core.subscribe((event) => {
    events.push(event);
    if (event.type === "question") {
      console.log(
        `[${stamp()}] PERMISSION QUESTION:`,
        JSON.stringify(event).slice(0, 600),
      );
    }
  });
  try {
    const session = await core.services.sessions.createSession({
      modelProvider: `acp:${harness.id}`,
      modelId,
    });
    core.services.sessions.startPrompt(session.id, options.prompt);

    // Answer questions as they arrive: the first option with --allow, the
    // refusal-shaped one (or the last) without.
    const answered = new Set<string>();
    const watchdog = setInterval(() => {
      for (const event of events) {
        if (event.type !== "question") continue;
        const question = event as {
          toolCallId: string;
          questions: Array<{ id: string; options: Array<{ label: string }> }>;
        };
        if (answered.has(question.toolCallId)) continue;
        answered.add(question.toolCallId);
        const first = question.questions[0];
        if (first === undefined) continue;
        const labels = first.options.map((option) => option.label);
        const pick = options.allow
          ? labels[0]
          : (labels.find((label) => /refuse|reject|deny|no/i.test(label)) ??
            labels[labels.length - 1]);
        if (pick === undefined) continue;
        console.log(
          `[${stamp()}] answering "${pick}" (of: ${labels.join(", ")})`,
        );
        core.services.sessions.answerQuestion(session.id, question.toolCallId, [
          { id: first.id, values: [pick] },
        ]);
      }
    }, 200);

    const agent = core.services.sessions.getAgent(session.id);
    const finished = agent?.waitForIdle();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("turn timed out after 120 s")),
        120_000,
      );
    });
    await Promise.race([finished, timeout]).catch((error: unknown) => {
      console.log(`[${stamp()}] turn error: ${String(error)}`);
    });
    if (timer !== undefined) clearTimeout(timer);
    clearInterval(watchdog);

    const messages = agent?.messages ?? [];
    const reply = messages.findLast((message) => message.role === "assistant");
    const text = Array.isArray(reply?.content)
      ? (reply.content as Array<{ type: string; text?: string }>)
          .filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join("")
      : "";
    console.log(`[${stamp()}] turn finished. assistant text:`);
    console.log(text === "" ? "(empty)" : text.slice(0, 2000));
    const kinds = new Map<string, number>();
    for (const event of events) {
      kinds.set(event.type, (kinds.get(event.type) ?? 0) + 1);
    }
    console.log(
      "event counts:",
      [...kinds.entries()].map(([type, n]) => `${type}:${n}`).join(" "),
    );
  } finally {
    unsubscribe();
  }
} finally {
  await core.close();
}

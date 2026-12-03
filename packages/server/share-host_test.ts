import { test } from "bun:test";
import * as fsSync from "node:fs";
import { realpathSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir as osTmpdir } from "node:os";
import { join, join as pathJoin } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@lumisca/core";
import { TOOL_READ } from "@lumisca/core/shared";
import { promptSession, removeDirRetry } from "@lumisca/core/test-utils";
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  createShareHost,
  type LocalGrant,
  Mount,
  runCall,
} from "./share-host.ts";
import { setup } from "./test-utils.ts";

const SESSION = "sess-lend";

/** A temp folder, resolved so macOS's /var symlink does not make the sandbox's
 * realpath differ from the path the test wrote. */
function folder(): string {
  return realpathSync.native(
    fsSync.mkdtempSync(pathJoin(osTmpdir(), "lumisca-lend-")),
  );
}

function grant(path: string, overrides: Partial<LocalGrant> = {}): LocalGrant {
  return {
    id: "g1",
    sessionId: SESSION,
    path,
    write: true,
    ...overrides,
  };
}

async function until(check: () => boolean, what: string): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 3000) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("the lending process serves a folder over the socket", async () => {
  const { core, server, base } = setup();
  const root = folder();
  const lender = createShareHost({ retryMs: 10 });
  try {
    await fsp.writeFile(join(root, "a.txt"), "hello from the lent folder\n");
    await fsp.mkdir(join(root, "src"));
    await fsp.writeFile(join(root, "src", "b.ts"), "one\ntwo\n");

    lender.command(JSON.stringify({ type: "hello", url: base, token: "" }));
    lender.command(JSON.stringify({ type: "grants", grants: [grant(root)] }));
    await until(
      () => core.shares.grantsFor(SESSION).length === 1,
      "the loan to reach the server",
    );
    // The name the model will use comes from the folder, not the grant id.
    assertEquals(
      core.shares.sharesFor(SESSION)[0]?.name,
      root
        .split(/[\\/]+/)
        .pop()
        ?.toLowerCase()
        .replace(/[^a-z0-9]+/g, "-"),
    );

    const read = await core.shares.call("g1", "readText", {
      path: ["a.txt"],
      maxBytes: 1024,
    });
    assertEquals(read.text, "hello from the lent folder\n");
    assertEquals(read.size, 27);

    const stat = await core.shares.call("g1", "stat", { path: ["missing"] });
    assertEquals(stat, null);
    const list = await core.shares.call("g1", "listDir", { path: [] });
    assert(list.some((entry) => entry.name === "src" && entry.isDirectory));
    const ranges = await core.shares.call("g1", "readRanges", {
      path: ["src", "b.ts"],
      ranges: [{ from: 2, to: 2 }],
    });
    assertEquals(ranges.lines, ["two"]);

    await core.shares.call("g1", "writeText", {
      path: ["written.txt"],
      text: "from the agent\n",
      private: false,
    });
    assertEquals(
      await fsp.readFile(join(root, "written.txt"), "utf8"),
      "from the agent\n",
    );

    const exec = await core.shares.call("g1", "exec", {
      path: [],
      command: "echo lent-shell",
      timeoutSec: 20,
      maxOutputChars: 4096,
    });
    assertEquals(exec.exitCode, 0);
    assert(exec.stdout.includes("lent-shell"), exec.stdout);
  } finally {
    lender.close();
    server.shutdown();
    await core.close();
    await removeDirRetry(root);
  }
});

test("a read-only loan refuses to write, in the process that holds the disk", async () => {
  const { core, server, base } = setup();
  const root = folder();
  const lender = createShareHost({ retryMs: 10 });
  try {
    await fsp.writeFile(join(root, "a.txt"), "x\n");
    lender.command(JSON.stringify({ type: "hello", url: base, token: "" }));
    lender.command(
      JSON.stringify({
        type: "grants",
        grants: [grant(root, { write: false })],
      }),
    );
    await until(
      () => core.shares.grantsFor(SESSION).length === 1,
      "the loan to reach the server",
    );
    await assertRejects(
      () =>
        core.shares.call("g1", "writeText", {
          path: ["a.txt"],
          text: "changed",
          private: false,
        }),
      Error,
      "read-only",
    );
    assertEquals(await fsp.readFile(join(root, "a.txt"), "utf8"), "x\n");
    // Commands are always allowed: read-only governs the file tools, not the
    // shell (see domain/share.ts).
    const exec = await core.shares.call("g1", "exec", {
      path: [],
      command: "echo ok",
      timeoutSec: 5,
      maxOutputChars: 100,
    });
    assertEquals(exec.exitCode, 0);
    assert(exec.stdout.includes("ok"), exec.stdout);
  } finally {
    lender.close();
    server.shutdown();
    await core.close();
    await removeDirRetry(root);
  }
});

test("a call cannot climb out of the lent folder", async () => {
  const root = folder();
  const outside = `${root}-outside`;
  await fsp.mkdir(outside, { recursive: true });
  try {
    const mount = new Mount(grant(root));
    await assertRejects(
      () => mount.absolute(["..", "secret.txt"]),
      Error,
      "outside",
    );
    await assertRejects(
      () => runCall(mount, { op: "readText", path: ["..", "x"], maxBytes: 10 }),
      Error,
      "outside",
    );
  } finally {
    await removeDirRetry(root);
    await removeDirRetry(outside);
  }
});

test("a whole-file read larger than one frame is refused with a next step", async () => {
  const root = folder();
  try {
    await fsp.writeFile(join(root, "big.txt"), "0123456789");
    const mount = new Mount(grant(root));
    await assertRejects(
      () => runCall(mount, { op: "readText", path: ["big.txt"], maxBytes: 4 }),
      Error,
      "line range",
    );
  } finally {
    await removeDirRetry(root);
  }
});

test("a withdrawn loan stops answering", async () => {
  const { core, server, base } = setup();
  const root = folder();
  const lender = createShareHost({ retryMs: 10 });
  try {
    lender.command(JSON.stringify({ type: "hello", url: base, token: "" }));
    lender.command(JSON.stringify({ type: "grants", grants: [grant(root)] }));
    await until(
      () => core.shares.grantsFor(SESSION).length === 1,
      "the loan to reach the server",
    );
    lender.command(JSON.stringify({ type: "grants", grants: [] }));
    await until(
      () => core.shares.grantsFor(SESSION).length === 0,
      "the withdrawal",
    );
    // The server refuses before a frame is even sent.
    await assertRejects(
      () => core.shares.call("g1", "stat", { path: [] }),
      Error,
      "no longer lent",
    );
  } finally {
    lender.close();
    server.shutdown();
    await core.close();
    await removeDirRetry(root);
  }
});

test("a loan ends after 30 idle minutes, and an access restarts the clock", async () => {
  const { core, server, base } = setup();
  const root = folder();
  // The production deadline is half an hour; the rule is the same one at any
  // length, so the test shrinks it instead of waiting.
  const expired: string[][] = [];
  const lender = createShareHost({
    retryMs: 10,
    idleMs: 600,
    onExpired: (ids) => expired.push([...ids]),
  });
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  try {
    lender.command(JSON.stringify({ type: "hello", url: base, token: "" }));
    lender.command(JSON.stringify({ type: "grants", grants: [grant(root)] }));
    await until(
      () => core.shares.grantsFor(SESSION).length === 1,
      "the loan to reach the server",
    );

    // An access part-way through the loan pushes the deadline out: the loan
    // is still there 600ms after it was lent.
    await sleep(300);
    await core.shares.call("g1", "stat", { path: [] });
    await sleep(300);
    assertEquals(core.shares.grantsFor(SESSION).length, 1);

    // …and gone 600ms after that access, with no withdrawal from the shell.
    // The lender drops it from its own list, not only from the server's
    // filtered view — the UI reads the list it announced.
    await until(
      () =>
        core.shares.grantsFor(SESSION).length === 0 &&
        core.shares.connections()[0]!.grants.length === 0,
      "the idle loan to expire",
    );
    await assertRejects(
      () => core.shares.call("g1", "stat", { path: [] }),
      Error,
      "no longer lent",
    );
    // The shell is told, so its next announcement does not lend it again.
    assertEquals(expired, [["g1"]]);
  } finally {
    lender.close();
    server.shutdown();
    await core.close();
    await removeDirRetry(root);
  }
});

test("the shell can turn the idle clock off while a loan is lent", async () => {
  const { core, server, base } = setup();
  const root = folder();
  const expired: string[][] = [];
  const lender = createShareHost({
    retryMs: 10,
    idleMs: 600,
    onExpired: (ids) => expired.push([...ids]),
  });
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  try {
    lender.command(JSON.stringify({ type: "hello", url: base, token: "" }));
    lender.command(JSON.stringify({ type: "grants", grants: [grant(root)] }));
    await until(
      () => core.shares.grantsFor(SESSION).length === 1,
      "the loan to reach the server",
    );

    // Settings → アプリ chose なし while this folder was lent. The next
    // announcement carries it, and the loan outlives the old deadline.
    lender.command(
      JSON.stringify({
        type: "grants",
        grants: [grant(root)],
        idleMs: null,
      }),
    );
    await until(
      () => core.shares.sharesFor(SESSION)[0]?.expiresAt === null,
      "the deadline to leave the grant",
    );
    await sleep(900);
    assertEquals(core.shares.grantsFor(SESSION).length, 1);
    assertEquals(expired, []);
    // The folder still answers: "no deadline" is not "read only".
    const stat = await core.shares.call("g1", "stat", { path: [] });
    assertEquals(stat?.isFile, false);
  } finally {
    lender.close();
    server.shutdown();
    await core.close();
    await removeDirRetry(root);
  }
});

test("a line the process cannot read is ignored", () => {
  const lender = createShareHost({ retryMs: 10 });
  try {
    lender.command("not json");
    lender.command(JSON.stringify({ type: "hello" }));
    lender.command(JSON.stringify({ type: "grants", grants: [{ id: 1 }] }));
  } finally {
    lender.close();
  }
});

test("an agent's read reaches the folder through the whole chain", async () => {
  const { core, server, base, faux } = setup();
  const workspace = folder();
  const lent = folder();
  const lender = createShareHost({ retryMs: 10 });
  try {
    await fsp.writeFile(join(lent, "notes.md"), "lent notes\n");
    const ws = await core.services.workspaces.create("ws", [workspace]);
    const session = await core.services.sessions.createSession({
      workspaceId: ws.id,
      modelProvider: faux.provider.id,
      modelId: faux.getModel().id,
    });
    lender.command(JSON.stringify({ type: "hello", url: base, token: "" }));
    lender.command(
      JSON.stringify({
        type: "grants",
        grants: [grant(lent, { id: "g1", sessionId: session.id })],
      }),
    );
    await until(
      () => core.shares.grantsFor(session.id).length === 1,
      "the loan to reach the server",
    );
    const name = core.shares.sharesFor(session.id)[0]!.name;

    // The model is told about the loan before it decides anything: the
    // publication is the only place the paths are named.
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Reading it."),
        fauxToolCall(TOOL_READ, { path: `/lend/${name}/notes.md` }),
      ]),
      fauxAssistantMessage("Done."),
    ]);
    await promptSession(core, session.id, "read the notes the user lent");

    const messages = core.services.sessions.getAgent(session.id)!.messages;
    const published = messages.find(
      (message) => message.role === "context" && message.provider === "shares",
    );
    assert(published !== undefined, "no lent-folders context was published");
    if (published.role === "context") {
      assert(published.body.includes(`/lend/${name}`), published.body);
      assert(published.body.includes("read-write"), published.body);
      assert(published.body.includes("commands run there"), published.body);
    }
    // …and the read itself went to the user's computer: the tool result is
    // the file's own text, not a refusal.
    const result = messages.find((message) => message.role === "toolResult");
    assert(result !== undefined, "the read produced no tool result");
    assert(
      JSON.stringify(result).includes("lent notes"),
      JSON.stringify(result),
    );

    // Withdrawing the loan tells the conversation, before the next run.
    lender.command(JSON.stringify({ type: "grants", grants: [] }));
    await until(
      () => core.shares.grantsFor(session.id).length === 0,
      "the withdrawal",
    );
    faux.setResponses([fauxAssistantMessage("Understood.")]);
    await promptSession(core, session.id, "and now?");
    const ended = core.services.sessions
      .getAgent(session.id)!
      .messages.filter(
        (message) =>
          message.role === "context" && message.provider === "shares",
      )
      .at(-1);
    assert(ended !== undefined);
    if (ended.role === "context") {
      assert(ended.body.includes("no longer available"), ended.body);
    }
  } finally {
    lender.close();
    server.shutdown();
    await core.close();
    await removeDirRetry(workspace);
    await removeDirRetry(lent);
  }
});

// ---- the shell's side of the stdin/stdout contract --------------------------

/**
 * The lending child's line protocol is written down twice: here, in the
 * `LenderCommand`/`LocalGrant` types the child parses, and in the desktop
 * shell's `share.rs`, which serializes the same lines. Nothing else compares
 * the two, and a drift is invisible until a lending silently never arrives —
 * the way the browser protocol is pinned (see core/browser/types_test.ts),
 * these tests read the Rust mirror as text and compare.
 */
const SHARE_RS_URL = new URL(
  "../desktop/src-tauri/src/share.rs",
  import.meta.url,
);

function rustSource(): string {
  return fsSync.readFileSync(SHARE_RS_URL, "utf8");
}

test("the shell's GrantLine carries LocalGrant's fields", () => {
  const rust = rustSource();
  const struct = rust.match(/struct GrantLine<'a> \{([\s\S]*?)\n\}/);
  assert(struct !== null, "share.rs declares no GrantLine struct");
  // serde's camelCase rename turns `session_id` into `sessionId`; the line
  // is the child's contract, so the comparison happens after the rename.
  const fields = [...struct[1]!.matchAll(/(\w+):/g)].map((match) =>
    match[1]!.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
  );
  for (const expected of ["id", "sessionId", "path", "write", "group"]) {
    assert(
      fields.includes(expected),
      `GrantLine is missing LocalGrant's ${expected} (has: ${fields})`,
    );
  }
});

test("the shell and the child spell the line types the same", () => {
  const rust = rustSource();
  // The shell writes hello and grants and reads expired; the child parses
  // the first two and writes the third. A drift in any of the three is a
  // lending channel that never connects.
  for (const frameType of ['"hello"', '"grants"', '"expired"']) {
    assert(
      rust.includes(frameType),
      `share.rs does not mention the ${frameType} line`,
    );
  }
  // The idle deadline travels with the grants line, camelCased in serde's
  // output as the child parses it.
  assert(rust.includes('"idleMs"'), "share.rs sends no idleMs");
});

import { test } from "bun:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, assertEquals } from "@std/assert";
import { stellaAvailability } from "./availability.ts";
import type { VmCommandResult, VmCommandRunner } from "./command.ts";
import { createVmHost } from "./container.ts";
import { createHostStatusProbe } from "./host-status.ts";
import { createPodmanLocator, type PodmanLocatorDeps } from "./podman.ts";

// --- executable resolution -------------------------------------------------

function locator(env: Record<string, string>, platform: string) {
  const existing = new Set<string>();
  const deps: PodmanLocatorDeps = {
    env: { get: (key) => env[key] },
    exists: (path) => existing.has(path),
    platform,
  };
  return { locate: createPodmanLocator(deps), existing };
}

test("LUMISCA_PODMAN wins over PATH and the platform candidates", () => {
  const { locate, existing } = locator(
    {
      LUMISCA_PODMAN: "/opt/fake/podman",
      PATH: "/usr/bin:/bin",
    },
    "linux",
  );
  existing.add("/opt/fake/podman");
  existing.add("/usr/bin/podman");
  assertEquals(locate(), "/opt/fake/podman");
});

test("an override that does not exist falls through to PATH", () => {
  const { locate, existing } = locator(
    { LUMISCA_PODMAN: "/missing/podman", PATH: "/usr/bin" },
    "linux",
  );
  existing.add("/usr/bin/podman");
  assertEquals(locate(), "/usr/bin/podman");
});

test("PATH is searched before the platform candidates", () => {
  const { locate, existing } = locator({ PATH: "/x:/y" }, "darwin");
  existing.add("/y/podman");
  existing.add("/opt/homebrew/bin/podman");
  assertEquals(locate(), "/y/podman");
});

test("darwin candidates cover Homebrew, MacPorts and the user install", () => {
  const { locate, existing } = locator({ HOME: "/home/u" }, "darwin");
  existing.add("/opt/local/bin/podman");
  assertEquals(locate(), "/opt/local/bin/podman");
  existing.add("/opt/homebrew/bin/podman");
  // A fresh resolution (a found answer is memoized for the process).
  const again = locator({ HOME: "/home/u" }, "darwin");
  again.existing.add("/opt/homebrew/bin/podman");
  again.existing.add("/opt/local/bin/podman");
  assertEquals(again.locate(), "/opt/homebrew/bin/podman");
  const user = locator({ HOME: "/home/u" }, "darwin");
  user.existing.add("/home/u/.local/bin/podman");
  assertEquals(user.locate(), "/home/u/.local/bin/podman");
});

test("win32 candidates cover Program Files and the per-user install", () => {
  const system = locator({ ProgramFiles: "C:\\Program Files" }, "win32");
  system.existing.add("C:\\Program Files\\RedHat\\Podman\\podman.exe");
  assertEquals(
    system.locate(),
    "C:\\Program Files\\RedHat\\Podman\\podman.exe",
  );
  const user = locator(
    { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
    "win32",
  );
  user.existing.add(
    "C:\\Users\\u\\AppData\\Local\\Programs\\Podman\\podman.exe",
  );
  assertEquals(
    user.locate(),
    "C:\\Users\\u\\AppData\\Local\\Programs\\Podman\\podman.exe",
  );
});

test("win32 PATH is split on semicolons and asks for podman.exe", () => {
  const { locate, existing } = locator(
    { PATH: "C:\\Windows;D:\\tools" },
    "win32",
  );
  existing.add("D:\\tools\\podman.exe");
  assertEquals(locate(), "D:\\tools\\podman.exe");
});

test("a miss returns podman and is retried next call", () => {
  const { locate, existing } = locator({ PATH: "/usr/bin" }, "linux");
  assertEquals(locate(), "podman");
  // podman appears later (installed): the miss was not cached.
  existing.add("/usr/bin/podman");
  assertEquals(locate(), "/usr/bin/podman");
  // A hit IS cached: removing it does not change the answer.
  existing.delete("/usr/bin/podman");
  assertEquals(locate(), "/usr/bin/podman");
});

// --- the podman machine's verdict (macOS/Windows) ---------------------------

function ok(stdout = ""): VmCommandResult {
  return { exitCode: 0, stdout, stderr: "", truncated: false, timedOut: false };
}

function fail(stderr: string, exitCode = 1): VmCommandResult {
  return { exitCode, stdout: "", stderr, truncated: false, timedOut: false };
}

/** A runner that answers by joined argv; `once` answers are consumed. */
function script(
  answers: Array<{ match: RegExp; result: VmCommandResult; once?: boolean }>,
): { run: VmCommandRunner; calls: string[] } {
  const calls: string[] = [];
  const remaining = [...answers];
  const run: VmCommandRunner = (command) => {
    const joined = command.join(" ");
    calls.push(joined);
    const index = remaining.findIndex((answer) => answer.match.test(joined));
    if (index === -1) return Promise.resolve(ok());
    const answer = remaining[index]!;
    if (answer.once === true) remaining.splice(index, 1);
    return Promise.resolve(answer.result);
  };
  return { run, calls };
}

function probe(
  run: VmCommandRunner,
  platform: string,
): ReturnType<typeof createHostStatusProbe> {
  return createHostStatusProbe({
    run,
    isImageStale: () => Promise.resolve(false),
    platform,
  });
}

const VERSION_OK = { match: /--version/, result: ok("podman version 5.2") };

test("darwin: no machine at all is machine_missing", async () => {
  const { run, calls } = script([
    VERSION_OK,
    { match: /machine list/, result: ok("[]") },
  ]);
  const status = await probe(run, "darwin").read();
  assertEquals(status.state, "machine_missing");
  // The container probe is never attempted on a machine that is not there.
  assert(!calls.some((c) => c.includes(" run ")));
});

test("darwin: a missing podman reports machine_missing, not podman_missing", async () => {
  const { run } = script([
    { match: /--version/, result: fail("podman: command not found", 127) },
  ]);
  assertEquals((await probe(run, "darwin").read()).state, "machine_missing");
});

test("linux: a missing podman stays podman_missing, and no machine call runs", async () => {
  const { run, calls } = script([
    { match: /--version/, result: fail("podman: command not found", 127) },
  ]);
  assertEquals((await probe(run, "linux").read()).state, "podman_missing");
  assert(!calls.some((c) => c.includes("machine")));
});

test("darwin: a stopped machine is machine_stopped", async () => {
  const { run } = script([
    VERSION_OK,
    {
      match: /machine list/,
      result: ok(
        JSON.stringify([{ Name: "podman-machine-default", State: "stopped" }]),
      ),
    },
  ]);
  assertEquals((await probe(run, "darwin").read()).state, "machine_stopped");
});

test("win32: a Running:false entry (no State field) is machine_stopped", async () => {
  const { run } = script([
    VERSION_OK,
    {
      match: /machine list/,
      result: ok(
        JSON.stringify([
          { Name: "podman-machine-default", Running: false, Default: true },
        ]),
      ),
    },
  ]);
  assertEquals((await probe(run, "win32").read()).state, "machine_stopped");
});

test("darwin: a running machine under 4 GiB is machine_low_memory", async () => {
  const { run } = script([
    VERSION_OK,
    {
      match: /machine list/,
      result: ok(JSON.stringify([{ State: "running", Default: true }])),
    },
    {
      match: /machine inspect/,
      result: ok(JSON.stringify([{ Resources: { Memory: 2 * 1024 ** 3 } }])),
    },
  ]);
  assertEquals((await probe(run, "darwin").read()).state, "machine_low_memory");
});

test("darwin: a readable machine lets the read continue", async () => {
  const { run, calls } = script([
    VERSION_OK,
    {
      match: /machine list/,
      result: ok(JSON.stringify([{ State: "Running" }])),
    },
    {
      match: /machine inspect/,
      result: ok(JSON.stringify([{ Resources: { Memory: 8 * 1024 ** 3 } }])),
    },
    // The runtime probe then answers what kind of unusable this is.
    { match: /run --rm/, result: fail("cannot connect to podman socket") },
  ]);
  const status = await probe(run, "darwin").read();
  assertEquals(status.state, "podman_unusable");
  assert(calls.some((c) => c.includes(" run ")));
});

test("darwin: an unjudgeable list or memory never declares a verdict", async () => {
  for (const [list, inspect] of [
    ["not json", ""],
    [JSON.stringify([{ State: "running" }]), "not json"],
    [JSON.stringify([{ State: "running" }]), JSON.stringify([{}])],
  ]) {
    const { run } = script([
      VERSION_OK,
      { match: /machine list/, result: ok(list) },
      { match: /machine inspect/, result: ok(inspect) },
      { match: /run --rm/, result: fail("broken") },
    ]);
    // Everything falls through to the runtime probe's own answer.
    assertEquals((await probe(run, "darwin").read()).state, "podman_unusable");
  }
});

test("darwin: a bare object answer (one machine) is accepted", async () => {
  const { run } = script([
    VERSION_OK,
    {
      match: /machine list/,
      result: ok(JSON.stringify({ State: "stopped", Default: true })),
    },
  ]);
  assertEquals((await probe(run, "darwin").read()).state, "machine_stopped");
});

test("darwin: the non-default machine is picked only when none is default", async () => {
  const { run } = script([
    VERSION_OK,
    {
      match: /machine list/,
      result: ok(
        JSON.stringify([
          { Name: "b", State: "stopped" },
          { Name: "a", State: "running", Default: true },
        ]),
      ),
    },
    {
      match: /machine inspect/,
      result: ok(JSON.stringify([{ Memory: 8 * 1024 ** 3 }])),
    },
    { match: /image exists/, result: fail("no image") },
  ]);
  // The default (running) machine is judged — not the stopped one first.
  assertEquals((await probe(run, "darwin").read()).state, "image_missing");
});

test("linux: a running podman never sees a machine command", async () => {
  const { run, calls } = script([
    VERSION_OK,
    { match: /image exists/, result: fail("no image") },
  ]);
  assertEquals((await probe(run, "linux").read()).state, "image_missing");
  assert(!calls.some((c) => c.includes("machine")));
});

// --- starting the podman machine --------------------------------------------

async function containerDir(): Promise<string> {
  const root = await fsp.mkdtemp(join(tmpdir(), "lumisca-vm-"));
  await fsp.writeFile(join(root, "Containerfile"), "FROM scratch\n");
  return root;
}

test("startMachine runs podman machine start and invalidates the verdict", async () => {
  const { run, calls } = script([
    VERSION_OK,
    {
      match: /machine list/,
      result: ok(JSON.stringify([{ State: "stopped" }])),
      once: true,
    },
    {
      match: /machine list/,
      result: ok(JSON.stringify([{ State: "running" }])),
    },
    {
      match: /machine inspect/,
      result: ok(JSON.stringify([{ Resources: { Memory: 8 * 1024 ** 3 } }])),
    },
    { match: /run --rm/, result: fail("still broken") },
  ]);
  const host = createVmHost({
    containerDir: await containerDir(),
    run,
    platform: "darwin",
  });
  assertEquals((await host.status()).state, "machine_stopped");
  await host.startMachine();
  assert(calls.some((c) => c.endsWith("machine start")));
  // The cached verdict was dropped: the next read asks the machine again
  // and this time falls through to the runtime probe's failure.
  assertEquals((await host.status()).state, "podman_unusable");
});

test("startMachine throws podman's first line on failure", async () => {
  const { run } = script([
    { match: /machine start/, result: fail("VM already running or starting") },
  ]);
  const host = createVmHost({
    containerDir: await containerDir(),
    run,
    platform: "darwin",
  });
  let message = "";
  try {
    await host.startMachine();
  } catch (error) {
    message = (error as Error).message;
  }
  assertEquals(message, "VM already running or starting");
});

test("the machine verdicts map to availability codes", () => {
  for (const state of [
    "machine_missing",
    "machine_stopped",
    "machine_low_memory",
  ] as const) {
    assertEquals(stellaAvailability({ state, reason: "" }), {
      available: false,
      code: state,
      detail: "",
    });
  }
});

test("startMachine is a no-op on linux", async () => {
  const { run, calls } = script([]);
  const host = createVmHost({
    containerDir: await containerDir(),
    run,
    platform: "linux",
  });
  await host.startMachine();
  assertEquals(calls, []);
});

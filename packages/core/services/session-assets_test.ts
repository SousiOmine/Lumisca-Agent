import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import type { VmExec, VmExecBytes } from "../vm/container.ts";
import {
  MAX_PROMPT_IMAGE_BYTES,
  MAX_PROMPT_MEDIA_BYTES,
} from "../vm/uploads.ts";
import { SessionAssets } from "./session-assets.ts";

/** A machine holding the given files, answering the commands the reads and
 * the picture writes run, and remembering the largest maxOutput it was given,
 * so the test sees which read-back cap the extension chose. */
function fakeMachine(files: Map<string, Uint8Array>) {
  let maxOutput: number | undefined;
  const ok = () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    truncated: false,
  });
  const exec: VmExec = async (command, options) => {
    if (command[0] === "mkdir") return ok();
    if (command[0] === "sh" && command[2] === 'cat > "$1"') {
      const path = String(command[4]);
      const stdin = options.stdin;
      if (stdin instanceof Uint8Array) {
        files.set(path, new Uint8Array(stdin));
      } else {
        const chunks: Uint8Array[] = [];
        if (stdin !== undefined) {
          for await (const chunk of stdin) chunks.push(chunk);
        }
        const bytes = new Uint8Array(
          chunks.reduce((total, chunk) => total + chunk.length, 0),
        );
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        files.set(path, bytes);
      }
      return ok();
    }
    if (command[0] === "sh" && command[2] === 'test -f "$1"') {
      const path = String(command[4]);
      return { ...ok(), exitCode: files.has(path) ? 0 : 1 };
    }
    if (command[0] === "sh" && command[2] === 'test "$(wc -c < "$1")" = "$2"') {
      const path = String(command[4]);
      return {
        ...ok(),
        exitCode: files.get(path)?.length === Number(command[5]) ? 0 : 1,
      };
    }
    throw new Error(`unexpected command: ${command.join(" ")}`);
  };
  const execBytes: VmExecBytes = (command, options) => {
    if (command[0] === "cat") {
      const path = command[2] ?? "";
      const bytes = files.get(path);
      maxOutput = options.maxOutput;
      return Promise.resolve({
        exitCode: bytes === undefined ? 1 : 0,
        stdout: bytes ?? new Uint8Array(),
        stderr: "",
        timedOut: false,
        truncated: false,
      });
    }
    throw new Error(`unexpected command: ${command.join(" ")}`);
  };
  const assets = new SessionAssets({
    sessions: {
      get: (id: string) =>
        id === "s1" ? { stella: true, personaId: "a1" } : undefined,
    },
    stella: {
      exec: () => exec,
      execBytes: () => execBytes,
    },
  } as unknown as ConstructorParameters<typeof SessionAssets>[0]);
  return {
    assets,
    /** The cap the last read was asked for. */
    maxOutput: () => maxOutput,
  };
}

test("session assets: a prompt media file reads back under the media cap and type", async () => {
  const machine = fakeMachine(
    new Map([
      [
        "/home/agent/agents/a1/uploads/1-aaaaaaaa/01-song.mp3",
        new Uint8Array([1, 2, 3]),
      ],
      [
        "/home/agent/agents/a1/uploads/1-aaaaaaaa/02-clip.mp4",
        new Uint8Array([4, 5, 6]),
      ],
    ]),
  );
  const audio = await machine.assets.resolvePromptUpload(
    "a1",
    "uploads/1-aaaaaaaa/01-song.mp3",
  );
  assertEquals(audio?.mimeType, "audio/mpeg");
  assertEquals(machine.maxOutput(), MAX_PROMPT_MEDIA_BYTES);
  const video = await machine.assets.resolvePromptUpload(
    "a1",
    "uploads/1-aaaaaaaa/02-clip.mp4",
  );
  assertEquals(video?.mimeType, "video/mp4");
  assertEquals(machine.maxOutput(), MAX_PROMPT_MEDIA_BYTES);
});

test("session assets: a prompt picture keeps the image cap and type", async () => {
  const machine = fakeMachine(
    new Map([
      [
        "/home/agent/agents/a1/uploads/1-aaaaaaaa/01-shot.png",
        new Uint8Array([137, 80, 78, 71]),
      ],
    ]),
  );
  const read = await machine.assets.resolvePromptUpload(
    "a1",
    "uploads/1-aaaaaaaa/01-shot.png",
  );
  assertEquals(read?.mimeType, "image/png");
  assertEquals(machine.maxOutput(), MAX_PROMPT_IMAGE_BYTES);
});

test("session assets: any other prompt file stays a download under the image cap", async () => {
  const machine = fakeMachine(
    new Map([
      [
        "/home/agent/agents/a1/uploads/1-aaaaaaaa/01-notes.txt",
        new Uint8Array([104, 105]),
      ],
    ]),
  );
  const read = await machine.assets.resolvePromptUpload(
    "a1",
    "uploads/1-aaaaaaaa/01-notes.txt",
  );
  assertEquals(read?.mimeType, "application/octet-stream");
  assertEquals(machine.maxOutput(), MAX_PROMPT_IMAGE_BYTES);
});

test("session assets: a file the machine no longer has is undefined", async () => {
  const machine = fakeMachine(new Map());
  assertEquals(
    await machine.assets.resolvePromptUpload(
      "a1",
      "uploads/1-aaaaaaaa/01-gone.mp3",
    ),
    undefined,
  );
});

test("session assets: a read of a picture waits until its pending write lands", async () => {
  const machine = fakeMachine(new Map());
  const plan = machine.assets.planPromptImages("s1", [
    { name: "shot.png", bytes: new Uint8Array([137, 80, 78, 71]) },
  ]);
  const read = machine.assets.resolvePromptUpload("a1", plan.refs[0]!.ref);
  // Nothing is in the machine yet, and a read that went ahead would call the
  // picture gone: it waits for the write instead.
  const early = await Promise.race([
    read,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 20)),
  ]);
  assertEquals(early, null);
  await plan.write();
  const picture = await read;
  assertEquals(picture?.mimeType, "image/png");
  assertEquals([...(picture?.bytes ?? [])], [137, 80, 78, 71]);
});

test("session assets: an abandoned picture stops the wait and reads as gone", async () => {
  const machine = fakeMachine(new Map());
  const plan = machine.assets.planPromptImages("s1", [
    { name: "shot.png", bytes: new Uint8Array([1]) },
  ]);
  // The preparation failed before the write ran.
  plan.abandon?.();
  assertEquals(
    await machine.assets.resolvePromptUpload("a1", plan.refs[0]!.ref),
    undefined,
  );
});

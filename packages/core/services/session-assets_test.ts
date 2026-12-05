import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import type { VmExec, VmExecBytes } from "../vm/container.ts";
import {
  MAX_PROMPT_IMAGE_BYTES,
  MAX_PROMPT_MEDIA_BYTES,
} from "../vm/uploads.ts";
import { SessionAssets } from "./session-assets.ts";

/** A machine holding the given files, answering `test -f` and `cat` — the
 * two commands readUpload runs — and remembering the largest maxOutput it
 * was given, so the test sees which read-back cap the extension chose. */
function fakeMachine(files: Map<string, Uint8Array>) {
  let maxOutput: number | undefined;
  const exec: VmExec = (command) => {
    if (command[0] === "sh" && command[2] === 'test -f "$1"') {
      const path = String(command[4]);
      return Promise.resolve({
        exitCode: files.has(path) ? 0 : 1,
        stdout: "",
        stderr: "",
        timedOut: false,
        truncated: false,
      });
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

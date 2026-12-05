import { test } from "bun:test";
import * as fsp from "node:fs/promises";
import { tmpdir as osTmpdir } from "node:os";
import { join, join as pathJoin } from "node:path";
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { ToolResult } from "../ports/tool.ts";
import { SessionAttachmentStore } from "../session/attachments.ts";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_MEDIA_BYTES,
  MAX_ATTACHMENTS_TOTAL_BYTES,
} from "../shared/mod.ts";
import { Sandbox } from "../workspace/sandbox.ts";
import { createChatAttachTool } from "./attach.ts";
import { HostFileBackend } from "./host/files.ts";

/** A tool over a temp workspace: `root` is the folder paths resolve in. */
async function fixture(
  files: Record<string, string | Uint8Array> = {},
): Promise<{
  root: string;
  tool: ReturnType<typeof createChatAttachTool>;
  store: SessionAttachmentStore;
  storeRoot: string;
  write: (path: string, data: string) => Promise<void>;
  cleanup: () => Promise<void>;
}> {
  const root = await fsp.mkdtemp(pathJoin(osTmpdir(), "lumisca-attach-"));
  const storeRoot = await fsp.mkdtemp(
    pathJoin(osTmpdir(), "lumisca-attach-store-"),
  );
  const backend = new HostFileBackend(new Sandbox([root]));
  const store = new SessionAttachmentStore(storeRoot);
  for (const [path, data] of Object.entries(files)) {
    if (typeof data === "string") {
      await fsp.writeFile(join(root, path), data);
    } else {
      await fsp.writeFile(join(root, path), data);
    }
  }
  return {
    root,
    tool: createChatAttachTool({ files: backend, store, sessionId: "s1" }),
    store,
    storeRoot,
    write: (path, data) =>
      fsp.writeFile(path.startsWith(root) ? path : join(root, path), data),
    cleanup: async () => {
      await fsp.rm(root, { recursive: true });
      await fsp.rm(storeRoot, { recursive: true });
    },
  };
}

function details(result: ToolResult): {
  attachments: Array<{
    name: string;
    displayName: string;
    size: number;
    inline: boolean;
    media?: string;
  }>;
} {
  return result.details as {
    attachments: Array<{
      name: string;
      displayName: string;
      size: number;
      inline: boolean;
      media?: string;
    }>;
  };
}

test("chat_attach: an image is inline, other files are downloads", async () => {
  const test = await fixture({
    "chart.png": new Uint8Array([1, 2, 3, 4]),
    "report.md": "# notes\n",
  });
  try {
    const result = await test.tool.execute(
      "t",
      {
        paths: [join(test.root, "chart.png"), join(test.root, "report.md")],
      },
      undefined,
    );
    const attachments = details(result).attachments;
    assertEquals(attachments.length, 2);
    // The extension decides how the card and the route treat the file.
    assertEquals(attachments[0]!.name.endsWith(".png"), true);
    assertEquals(attachments[0]!.inline, true);
    assertEquals(attachments[0]!.displayName, "chart.png");
    assertEquals(attachments[0]!.size, 4);
    assertEquals(attachments[1]!.name.endsWith(".md"), true);
    assertEquals(attachments[1]!.inline, false);
    // The bytes were copied: the original is no longer needed.
    const stored = await test.store.resolve("s1", attachments[0]!.name);
    assert(stored !== undefined);
    assertEquals(stored.mimeType, "image/png");
  } finally {
    await test.cleanup();
  }
});

test("chat_attach: the download keeps the file's own name", async () => {
  const test = await fixture();
  try {
    await test.write("summary of the run.txt", "done\n");
    const result = await test.tool.execute(
      "t",
      { paths: [join(test.root, "summary of the run.txt")] },
      undefined,
    );
    const attachment = details(result).attachments[0]!;
    assertEquals(attachment.displayName, "summary of the run.txt");
    const stored = await test.store.resolve("s1", attachment.name);
    assert(stored !== undefined);
    assertEquals(stored.downloadName, "summary of the run.txt");
    assertEquals(stored.mimeType, "text/plain; charset=utf-8");
  } finally {
    await test.cleanup();
  }
});

test("chat_attach: SVG is a download, never an inline document", async () => {
  const test = await fixture();
  try {
    await test.write("diagram.svg", "<svg/>");
    const result = await test.tool.execute(
      "t",
      { paths: [join(test.root, "diagram.svg")] },
      undefined,
    );
    const attachment = details(result).attachments[0]!;
    // An inline SVG could carry script; as a download it is just a file.
    assertEquals(attachment.inline, false);
    const stored = await test.store.resolve("s1", attachment.name);
    assertEquals(stored?.mimeType, "application/octet-stream");
  } finally {
    await test.cleanup();
  }
});

/** A sparse file of `size` bytes: the size stat reports is real, the disk
 * write is not. */
async function sparse(path: string, size: number): Promise<void> {
  await fsp.writeFile(path, "");
  await fsp.truncate(path, size);
}

test("chat_attach: media gets the larger cap, other files keep theirs", async () => {
  const test = await fixture();
  try {
    await sparse(join(test.root, "song.mp3"), MAX_ATTACHMENT_BYTES + 1);
    const result = await test.tool.execute(
      "t",
      { paths: [join(test.root, "song.mp3")] },
      undefined,
    );
    const attachment = details(result).attachments[0]!;
    assertEquals(attachment.media, "audio");
    assertEquals(attachment.inline, true);
    // The same size on a non-media name is refused.
    await sparse(join(test.root, "big.txt"), MAX_ATTACHMENT_BYTES + 1);
    await assertRejects(
      () =>
        test.tool.execute(
          "t",
          { paths: [join(test.root, "big.txt")] },
          undefined,
        ),
      Error,
      "larger than 4 MiB",
    );
    // And media past its own cap is refused too, not truncated.
    await sparse(join(test.root, "long.mp3"), MAX_ATTACHMENT_MEDIA_BYTES + 1);
    await assertRejects(
      () =>
        test.tool.execute(
          "t",
          { paths: [join(test.root, "long.mp3")] },
          undefined,
        ),
      Error,
      "larger than 32 MiB",
    );
  } finally {
    await test.cleanup();
  }
});

test("chat_attach: the per-call total still bounds one call", async () => {
  const test = await fixture();
  try {
    // Two media files that each fit but together overflow the total.
    const half = Math.floor(MAX_ATTACHMENTS_TOTAL_BYTES / 2) + 1;
    await sparse(join(test.root, "a.mp3"), half);
    await sparse(join(test.root, "b.mp3"), half);
    await assertRejects(
      () =>
        test.tool.execute(
          "t",
          {
            paths: [join(test.root, "a.mp3"), join(test.root, "b.mp3")],
          },
          undefined,
        ),
      Error,
      "total more than 48 MiB",
    );
  } finally {
    await test.cleanup();
  }
});

test("chat_attach: a missing file or a directory fails", async () => {
  const test = await fixture({ "here.txt": "x" });
  try {
    await assertRejects(
      () =>
        test.tool.execute(
          "t",
          { paths: [join(test.root, "missing.txt")] },
          undefined,
        ),
      Error,
      "does not exist",
    );
    await fsp.mkdir(join(test.root, "folder"));
    await assertRejects(
      () =>
        test.tool.execute(
          "t",
          { paths: [join(test.root, "folder")] },
          undefined,
        ),
      Error,
      "Is a directory",
    );
  } finally {
    await test.cleanup();
  }
});

test("chat_attach: too many files in one call is refused", async () => {
  const test = await fixture();
  try {
    const paths = Array.from({ length: 11 }, (_, i) =>
      join(test.root, `f${i}.txt`),
    );
    for (const path of paths) await test.write(path, "x");
    await assertRejects(
      () => test.tool.execute("t", { paths }, undefined),
      Error,
      "up to 10 files",
    );
  } finally {
    await test.cleanup();
  }
});

test("chat_attach: a call must name at least one file", async () => {
  const test = await fixture();
  try {
    await assertRejects(
      () => test.tool.execute("t", { paths: [] }, undefined),
      Error,
      "Attach at least one file",
    );
  } finally {
    await test.cleanup();
  }
});

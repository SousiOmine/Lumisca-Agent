import { test } from "bun:test";
import * as fsp from "node:fs/promises";
import { tmpdir as osTmpdir } from "node:os";
import { join, join as pathJoin } from "node:path";
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_MEDIA_BYTES,
} from "../shared/mod.ts";
import { SessionAttachmentStore } from "./attachments.ts";

/** Run `fn` against a store on a temp directory, and remove it afterwards. */
async function withStore(
  fn: (store: SessionAttachmentStore, root: string) => Promise<void>,
): Promise<void> {
  const root = await fsp.mkdtemp(pathJoin(osTmpdir(), "lumisca-attachments-"));
  try {
    await fn(new SessionAttachmentStore(root), root);
  } finally {
    await fsp.rm(root, { recursive: true });
  }
}

test("put stores the bytes under a name of its own", async () => {
  await withStore(async (store) => {
    const first = await store.put("s1", new Uint8Array([1, 2, 3]), "a.png");
    const second = await store.put("s1", new Uint8Array([4]), "b.png");
    // A fresh name per attachment: a message that names one keeps showing
    // what it showed.
    assert(first.name !== second.name);
    assertEquals(first.name.endsWith(".png"), true);
    assertEquals(first.size, 3);
    assertEquals(first.inline, true);
    assertEquals(first.displayName, "a.png");
  });
});

test("put keeps the extension the download needs", async () => {
  await withStore(async (store) => {
    // A file without an extension still gets one, so the route can name a
    // content type.
    const bare = await store.put("s1", new Uint8Array([1]), "Makefile");
    assertEquals(bare.name.endsWith(".bin"), true);
    assertEquals(bare.inline, false);
    assertEquals(bare.displayName, "Makefile");
  });
});

test("put refuses bytes over the limit", async () => {
  await withStore(async (store) => {
    await assertRejects(
      () =>
        store.put("s1", new Uint8Array(MAX_ATTACHMENT_BYTES + 1), "huge.bin"),
      Error,
      "too large",
    );
  });
});

test("put gives media its own, larger limit", async () => {
  await withStore(async (store) => {
    // Between the two caps: media fits, a plain file does not.
    const ref = await store.put(
      "s1",
      new Uint8Array(MAX_ATTACHMENT_BYTES + 1),
      "song.mp3",
    );
    assertEquals(ref.media, "audio");
    assertEquals(ref.inline, true);
    await assertRejects(
      () =>
        store.put("s1", new Uint8Array(MAX_ATTACHMENT_BYTES + 1), "big.txt"),
      Error,
      "too large",
    );
    // Past the media cap even a playable file is refused, not truncated.
    await assertRejects(
      () =>
        store.put(
          "s1",
          new Uint8Array(MAX_ATTACHMENT_MEDIA_BYTES + 1),
          "long.mp3",
        ),
      Error,
      "too large",
    );
  });
});

test("put marks a video as media shown in place", async () => {
  await withStore(async (store) => {
    const ref = await store.put("s1", new Uint8Array([1]), "clip.mov");
    assertEquals(ref.media, "video");
    assertEquals(ref.inline, true);
    const resolved = await store.resolve("s1", ref.name);
    assertEquals(resolved?.mimeType, "video/quicktime");
  });
});

test("resolve refuses anything that is not a name the store made", async () => {
  await withStore(async (store) => {
    const ref = await store.put("s1", new Uint8Array([1]), "a.png");
    assert((await store.resolve("s1", ref.name)) !== undefined);
    for (const name of [
      "../" + ref.name,
      "/etc/passwd",
      ref.name.toUpperCase(),
      "nope.png",
      "",
    ]) {
      assertEquals(await store.resolve("s1", name), undefined, name);
    }
  });
});

test("resolve does not cross sessions", async () => {
  await withStore(async (store) => {
    const ref = await store.put("s1", new Uint8Array([1]), "a.png");
    assert((await store.resolve("s2", ref.name)) === undefined);
  });
});

test("resolve reports the name the user knows and the content type", async () => {
  await withStore(async (store) => {
    const ref = await store.put("s1", new Uint8Array([1]), "report.pdf");
    const resolved = await store.resolve("s1", ref.name);
    assert(resolved !== undefined);
    // The stored name is random; the download carries the original.
    assertEquals(resolved.downloadName, "report.pdf");
    assertEquals(resolved.mimeType, "application/pdf");
  });
});

test("a session holds an unbounded number of attachments", async () => {
  await withStore(async (store) => {
    // A conversation that lives for years hands over files the whole time;
    // a cap would end it with a refusal the user cannot act on.
    for (let i = 0; i < 250; i++) {
      await store.put("s1", new Uint8Array([i % 256]), `f${i}.txt`);
    }
    const first = await store.put("s1", new Uint8Array([0]), "last.txt");
    assert((await store.resolve("s1", first.name)) !== undefined);
  });
});

test("nothing is created until a session attaches", async () => {
  await withStore(async (store, root) => {
    // The store is lazy: a session that never sends a file leaves nothing.
    assertEquals(await store.resolve("s1", "000000000000.png"), undefined);
    let count = 0;
    for (const _entry of await fsp.readdir(root, { withFileTypes: true })) {
      count++;
    }
    assertEquals(count, 0);
  });
});

test("deleteSession drops one session's files only", async () => {
  await withStore(async (store, root) => {
    const kept = await store.put("s1", new Uint8Array([1]), "a.png");
    const gone = await store.put("s2", new Uint8Array([2]), "b.png");
    await store.deleteSession("s2");
    assert((await store.resolve("s1", kept.name)) !== undefined);
    assertEquals(await store.resolve("s2", gone.name), undefined);
    // The other session's directory is intact.
    let keptFiles = 0;
    for (const entry of await fsp.readdir(join(root, "s1"), {
      withFileTypes: true,
    })) {
      if (entry.isFile()) keptFiles++;
    }
    assertEquals(keptFiles > 0, true);
  });
});

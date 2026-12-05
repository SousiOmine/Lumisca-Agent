import { test } from "bun:test";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import {
  ATTACHMENTS_DIR_NAME,
  LumiscaCore as Core,
  fauxProvider,
  type LumiscaCore,
  openCore,
} from "@lumisca/core";
import {
  MINI_PNG,
  makeRealTempDir,
  removeDirRetry,
} from "@lumisca/core/test-utils";
import { assert, assertEquals } from "@std/assert";
import { createApp } from "../app.ts";

/** Host header the fixture requests carry: the app's Host guard refuses a
 * request without one (a real client always sends one). */
const HOST = "127.0.0.1:8000";
const BASE = `http://${HOST}`;

/** Names of the fixture: store-shaped (12 hex characters and an extension). */
const PNG_NAME = "9f3c2a1b4d5e.png";
const TXT_NAME = "0f1e2d3c4b5a.txt";

interface RouteFixture {
  core: LumiscaCore;
  sessionId: string;
  storeDir: string;
  get(path: string, headers?: Record<string, string>): Promise<Response>;
}

/** A file-backed core (so its attachment store sits in a known directory)
 * with one workspace, one session, and two files already stored. */
async function withApp(
  fn: (fixture: RouteFixture) => Promise<void>,
): Promise<void> {
  const dir = await makeRealTempDir("lumisca-attachments-route-");
  const workspaceDir = join(dir, "repo");
  await fsp.mkdir(workspaceDir, { recursive: true });
  const core = openCore(join(dir, "lumisca.db"), join(dir, "settings.jsonc"));
  try {
    const faux = fauxProvider();
    core.models.models.setProvider(faux.provider);
    const workspace = await core.services.workspaces.create("ws", [
      workspaceDir,
    ]);
    // Explicit model: the default-model resolution would refuse `faux`.
    const session = await core.services.sessions.createSession({
      workspaceId: workspace.id,
      modelProvider: faux.provider.id,
      modelId: faux.getModel().id,
    });
    // Written directly rather than through the tool: this file is about what
    // the route serves, and the tool has its own test.
    const storeDir = join(dir, ATTACHMENTS_DIR_NAME, session.id);
    await fsp.mkdir(storeDir, { recursive: true });
    await fsp.writeFile(join(storeDir, PNG_NAME), MINI_PNG);
    await fsp.writeFile(join(storeDir, TXT_NAME), "the run summary\n");
    await fsp.writeFile(
      join(storeDir, `${TXT_NAME}.json`),
      JSON.stringify({ displayName: "summary of the run.txt" }),
    );
    const { app } = createApp(core, { repoRoot: process.cwd() });
    const get = async (path: string, headers: Record<string, string> = {}) =>
      await app.request(`${BASE}${path}`, {
        headers: { host: HOST, ...headers },
      });
    await fn({ core, sessionId: session.id, storeDir, get });
  } finally {
    await core.close();
    await removeDirRetry(dir);
  }
}

test("an attached image is served inline", async () => {
  await withApp(async ({ get, sessionId }) => {
    const res = await get(`/api/sessions/${sessionId}/attachment/${PNG_NAME}`);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "image/png");
    assertEquals((await res.arrayBuffer()).byteLength, MINI_PNG.byteLength);
    assertEquals(res.headers.get("x-content-type-options"), "nosniff");
    // A browser may show it in place, under the name it was sent as.
    assertEquals(
      res.headers.get("content-disposition"),
      `inline; filename*=UTF-8''${encodeURIComponent(PNG_NAME)}`,
    );
    assertEquals(
      res.headers.get("cache-control"),
      "private, max-age=31536000, immutable",
    );
    // A stored file advertises ranges: a media element reads this before it
    // asks for a slice.
    assertEquals(res.headers.get("accept-ranges"), "bytes");
  });
});

test("any other attachment is a download under the sender's name", async () => {
  await withApp(async ({ get, sessionId }) => {
    const res = await get(`/api/sessions/${sessionId}/attachment/${TXT_NAME}`);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "text/plain; charset=utf-8");
    // The store's name is random; the download carries the original, which
    // is what the user recognises in their downloads folder.
    assertEquals(
      res.headers.get("content-disposition"),
      `attachment; filename*=UTF-8''${encodeURIComponent(
        "summary of the run.txt",
      )}`,
    );
    assertEquals(await res.text(), "the run summary\n");
  });
});

test("an SVG attachment is a download, never an inline document", async () => {
  await withApp(async ({ get, sessionId, storeDir }) => {
    const name = "1a2b3c4d5e6f.svg";
    await fsp.writeFile(join(storeDir, name), "<svg/>");
    const res = await get(`/api/sessions/${sessionId}/attachment/${name}`);
    assertEquals(res.status, 200);
    // Inline SVG could carry script; as a download it is just a file.
    assertEquals(
      res.headers.get("content-disposition")?.startsWith("attachment"),
      true,
    );
    // And the content type is the neutral one, not the script-capable one.
    assertEquals(res.headers.get("content-type"), "application/octet-stream");
  });
});

test("a media attachment answers a byte range with a 206", async () => {
  await withApp(async ({ get, sessionId, storeDir }) => {
    const name = "1a2b3c4d5e6f.mp4";
    // Sixteen bytes whose positions are readable: byte i is its own index
    // in hex-ish text, so a slice is checked by its content.
    const bytes = "0123456789abcdef";
    await fsp.writeFile(join(storeDir, name), bytes);
    const url = `/api/sessions/${sessionId}/attachment/${name}`;

    const head = await get(url, { range: "bytes=0-9" });
    assertEquals(head.status, 206);
    assertEquals(head.headers.get("content-range"), "bytes 0-9/16");
    assertEquals(head.headers.get("content-length"), "10");
    assertEquals(head.headers.get("content-type"), "video/mp4");
    assertEquals(head.headers.get("accept-ranges"), "bytes");
    assertEquals(
      head.headers.get("cache-control"),
      "private, max-age=31536000, immutable",
    );
    // Media plays in place, so the slice is marked inline like the whole
    // file.
    assertEquals(
      head.headers.get("content-disposition")?.startsWith("inline"),
      true,
    );
    assertEquals(await head.text(), "0123456789");

    const suffix = await get(url, { range: "bytes=-6" });
    assertEquals(suffix.status, 206);
    assertEquals(suffix.headers.get("content-range"), "bytes 10-15/16");
    assertEquals(await suffix.text(), "abcdef");

    const open = await get(url, { range: "bytes=8-" });
    assertEquals(open.status, 206);
    assertEquals(open.headers.get("content-range"), "bytes 8-15/16");
    assertEquals(await open.text(), "89abcdef");
  });
});

test("a range past the end answers 416; a malformed one, the whole file", async () => {
  await withApp(async ({ get, sessionId, storeDir }) => {
    const name = "1a2b3c4d5e6f.mp4";
    await fsp.writeFile(join(storeDir, name), "0123456789abcdef");
    const url = `/api/sessions/${sessionId}/attachment/${name}`;

    const past = await get(url, { range: "bytes=100-" });
    assertEquals(past.status, 416);
    assertEquals(past.headers.get("content-range"), "bytes */16");
    assertEquals(await past.text(), "");

    // A header that does not parse is ignored: the whole file comes back,
    // exactly as if it had not been sent.
    for (const bad of [
      "bytes=abc",
      "bytes=0-4,6-8",
      "items=0-4",
      "bytes=5-3",
    ]) {
      const res = await get(url, { range: bad });
      assertEquals(res.status, 200, bad);
      assertEquals(await res.text(), "0123456789abcdef", bad);
    }
  });
});

test("the route serves only names the session's store made", async () => {
  await withApp(async ({ get, sessionId, storeDir }) => {
    // A file the store never named — even one in the session's own
    // directory — is not reachable.
    await fsp.writeFile(join(storeDir, "notes.txt"), "secret");
    for (const name of [
      "notes.txt",
      "9f3c2a1b4d5e.pdf",
      "..%2f..%2fnotes.txt",
      "%2Fetc%2Fpasswd",
    ]) {
      const res = await get(`/api/sessions/${sessionId}/attachment/${name}`);
      assertEquals(res.status, 404, `${name} must not be served`);
    }

    const noSession = await get(`/api/sessions/nope/attachment/${PNG_NAME}`);
    assertEquals(noSession.status, 404);
    const unknown = await get(
      `/api/sessions/${sessionId}/attachment/000000000000.png`,
    );
    assertEquals(unknown.status, 404);
    const body = (await unknown.json()) as { error?: unknown };
    assert(typeof body.error === "string", "the API answers JSON errors");
  });
});

/**
 * One stored asset as an HTTP response: the asset routes (`visuals`,
 * `attachments`, a stella icon, a file a prompt brought into the machine)
 * each wrote the same headers, body and preview branch by hand, and two of
 * them used a bare `new Response`, which drops headers middleware set with
 * `c.header()` (the auth cookie, for one).
 *
 * `c.newResponse` is the form that keeps them.
 */
import * as fsp from "node:fs/promises";
import { basename } from "node:path";
import { isPreviewable, renderPreview } from "@lumisca/core/media/preview";
import {
  ensurePreview,
  previewPathOf,
} from "@lumisca/core/media/preview-cache";
import type { Context } from "hono";
import { assetHeaders } from "./asset-headers.ts";

export interface AssetResponse {
  bytes: ArrayBuffer;
  mimeType: string;
  /** The name the browser saves the file under; omitted for images shown
   * inline under their URL. */
  downloadName?: string;
  /** Whether this URL answers Range requests (a stored file does). */
  acceptRanges?: boolean;
}

export function assetResponse(c: Context, asset: AssetResponse): Response {
  const headers = assetHeaders({
    mimeType: asset.mimeType,
    ...(asset.downloadName === undefined
      ? {}
      : { downloadName: asset.downloadName }),
    ...(asset.acceptRanges === true ? { acceptRanges: true } : {}),
  });
  return c.newResponse(asset.bytes, 200, headers);
}

/** A file an asset route answers with: where it is, and what the response
 * says it is. */
export interface AssetFile {
  path: string;
  mimeType: string;
  /** The name the user knows the file by (a download keeps it). */
  downloadName?: string;
}

/** Bytes a store read itself. A file that lives in the machine has no host
 * path, so there is nothing to read twice. */
export interface AssetBytes {
  bytes: Uint8Array;
  mimeType: string;
  /** The name the user knows the file by (a download keeps it). */
  downloadName?: string;
}

/**
 * A picture is drawn small: the conversation gets a downscaled copy, and
 * `preview=0` asks for the original — what a click opens, and what the model
 * reads. Where that copy comes from differs by store, and only here:
 *
 * - `"stored"`: the source is a file whose bytes never change (a name the
 *   store generated and never reuses), so the copy is produced once and kept
 *   beside it (see media/preview-cache.ts) — one read on every draw after.
 * - `"rendered"`: the source has no such guarantee (a file in the machine,
 *   which the agent may change at any moment), so a stored copy could outlive
 *   it and the copy is rendered per request instead.
 * - `"none"`: the asset is never downscaled (an icon).
 */
export type AssetPreview = "stored" | "rendered" | "none";

/**
 * What one asset route answers with. The source and the preview are one
 * union because they constrain each other: a stored copy needs a file to put
 * the copy beside, a rendered one needs the bytes the store already read.
 *
 * `resolvePath` raises the route's own 404 when the request names nothing the
 * store serves, so every surface keeps its own vocabulary ("Visual not
 * found: …" rather than a generic one).
 */
export type ServeAssetOptions =
  | { preview: "stored"; resolvePath: () => Promise<AssetFile> }
  | { preview: "rendered"; resolvePath: () => Promise<AssetBytes> }
  | { preview: "none"; resolvePath: () => Promise<AssetFile | AssetBytes> };

/** The bytes as the body of a response. Copied into a buffer of their own: a
 * buffer read from disk is a view into a possibly larger one, and the whole
 * of it would otherwise travel. */
function bodyOf(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

function respond(
  c: Context,
  bytes: ArrayBuffer,
  source: AssetFile | AssetBytes,
  /** True for the branch that can answer a Range with a slice. */
  acceptRanges = false,
): Response {
  return assetResponse(c, {
    bytes,
    mimeType: source.mimeType,
    ...(source.downloadName === undefined
      ? {}
      : { downloadName: source.downloadName }),
    ...(acceptRanges ? { acceptRanges: true } : {}),
  });
}

/** The bytes of a stored file. The asset is bounded by the store's limit,
 * so buffering it needs no stream handling. */
async function readFile(path: string): Promise<ArrayBuffer> {
  return bodyOf(await fsp.readFile(path));
}

/** One parsed `Range: bytes=...` header, unresolved: `start` and `end` are
 * byte positions with null for the side the header left open (a `start-`
 * range has no end; a `-suffix` range has no start). Positions are resolved
 * against the file's size where the range is served, the only place that
 * knows it. */
interface ByteRange {
  start: number | null;
  end: number | null;
}

/** One `Range` header, or undefined when it is absent, not a bytes range, a
 * multi-range, or malformed — in every such case the answer is the whole
 * file, the same as no header at all. */
function parseRange(header: string | undefined): ByteRange | undefined {
  if (header === undefined) return undefined;
  const spec = header.trim().toLowerCase();
  if (!spec.startsWith("bytes=")) return undefined;
  const range = spec.slice("bytes=".length).trim();
  if (range.includes(",")) return undefined;
  const dash = range.indexOf("-");
  if (dash < 0) return undefined;
  const startText = range.slice(0, dash).trim();
  const endText = range.slice(dash + 1).trim();
  if (!/^\d+$/.test(startText) && startText !== "") return undefined;
  if (!/^\d+$/.test(endText) && endText !== "") return undefined;
  if (startText === "" && endText === "") return undefined;
  const start = startText === "" ? null : Number(startText);
  const end = endText === "" ? null : Number(endText);
  // `start-end` backwards is malformed, and `-0` names zero suffix bytes.
  if (start !== null && end !== null && start > end) return undefined;
  if (start === null && end === 0) return undefined;
  return { start, end };
}

/**
 * Answer a Range request against a stored file: the 206 slice, or 416 when
 * the range starts past the end. Only the asked-for bytes are read — a
 * media file can be tens of MiB, and reading it whole to serve a few of
 * them is the cost this exists to avoid.
 */
async function respondRange(
  c: Context,
  source: AssetFile,
  range: ByteRange,
): Promise<Response> {
  const total = (await fsp.stat(source.path)).size;
  let start: number;
  let end: number;
  if (range.start === null) {
    // A suffix range asks for the last `end` bytes, or the whole file when
    // the file is shorter than the suffix.
    start = Math.max(total - (range.end ?? 0), 0);
    end = total - 1;
  } else {
    start = range.start;
    end = Math.min(range.end ?? total - 1, total - 1);
  }
  const unsatisfiable = (): Response => {
    // Say how long the file is and send nothing. The cache and type headers
    // stay, so the client's picture of the resource does not change with the
    // failure.
    const headers = assetHeaders({
      mimeType: source.mimeType,
      acceptRanges: true,
      ...(source.downloadName === undefined
        ? {}
        : { downloadName: source.downloadName }),
    });
    headers["content-range"] = `bytes */${total}`;
    return c.newResponse(null, 416, headers);
  };
  if (start > end || start >= total) return unsatisfiable();
  const handle = await fsp.open(source.path, "r");
  let slice: Uint8Array;
  try {
    const buffer = new Uint8Array(end - start + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    slice = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  // The file may have shrunk between stat and read; content-range must
  // describe the bytes actually sent, and a file that lost the range
  // entirely is unsatisfiable now.
  if (slice.length === 0) return unsatisfiable();
  const headers = assetHeaders({
    mimeType: source.mimeType,
    acceptRanges: true,
    ...(source.downloadName === undefined
      ? {}
      : { downloadName: source.downloadName }),
  });
  headers["content-range"] =
    `bytes ${start}-${start + slice.length - 1}/${total}`;
  headers["content-length"] = String(slice.length);
  return c.newResponse(bodyOf(slice), 206, headers);
}

/**
 * Answer with one asset: the small copy by default, the original on
 * `preview=0`, a byte range on a `Range` request, and the headers every
 * asset surface shares.
 */
export async function serveAsset(
  c: Context,
  options: ServeAssetOptions,
): Promise<Response> {
  const wantsCopy =
    options.preview !== "none" && c.req.query("preview") !== "0";

  if (options.preview === "stored") {
    const source = await options.resolvePath();
    const range = parseRange(c.req.header("range"));
    if (range !== undefined) {
      // A range is a position in the ORIGINAL file; answering it with a
      // downscaled preview would feed a player bytes from the middle of a
      // different file.
      return await respondRange(c, source, range);
    }
    // Only a picture can have a preview, and asking isPreviewable first
    // keeps a media file (tens of MiB) from being read whole on every
    // request just to learn it has none.
    if (wantsCopy && isPreviewable(source.mimeType)) {
      const preview = await ensurePreview(
        source.path,
        previewPathOf(source.path, basename(source.path)),
        source.mimeType,
      );
      // The downscaled copy is a file of its own and a range of it would be
      // answered from the original (respondRange ignores the preview), so
      // only the original response advertises ranges.
      if (preview !== undefined) return respond(c, bodyOf(preview), source);
    }
    return respond(c, await readFile(source.path), source, true);
  }

  if (options.preview === "rendered") {
    const source = await options.resolvePath();
    const preview = wantsCopy
      ? await renderPreview(source.bytes, source.mimeType)
      : undefined;
    // Nothing to downscale (already small, or not a picture this module can
    // decode): the original is the answer, and smaller than a re-encode.
    return respond(c, bodyOf(preview ?? source.bytes), source);
  }

  const source = await options.resolvePath();
  const bytes =
    "bytes" in source ? bodyOf(source.bytes) : await readFile(source.path);
  return respond(c, bytes, source);
}

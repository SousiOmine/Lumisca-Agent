import { saveBytes, saveFile, saveFileSupported } from "./shell.ts";

/** The name an enlarged picture is saved under: the attachment's own name
 * when it has one, else the last segment of its URL, else a name from its
 * MIME type for a data URL. */
export function imageDownloadName(src: string, name?: string): string {
  const given = name?.trim();
  if (given !== undefined && given !== "") return given;
  if (src.startsWith("data:")) {
    const mime = src
      .slice("data:".length)
      .split(/[;,]/)[0]
      ?.trim()
      .toLowerCase();
    return `image${extensionOf(mime ?? "")}`;
  }
  try {
    const path = new URL(src, "http://localhost").pathname;
    const segment = path.split("/").filter(Boolean).pop();
    if (segment !== undefined) {
      const decoded = decodeURIComponent(segment);
      if (decoded !== "") return decoded;
    }
  } catch {
    // A URL the browser cannot parse is still worth a sensible default name.
  }
  return "image.png";
}

function extensionOf(mime: string): string {
  switch (mime) {
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/svg+xml":
      return ".svg";
    case "image/bmp":
      return ".bmp";
    case "image/avif":
      return ".avif";
    default:
      return ".png";
  }
}

export type ImageSaveResult = "saved" | "cancelled" | "gone" | "failed";

/** Save the picture the enlarged view shows. The desktop window asks the
 * shell for a destination; a plain browser uses its own download flow. */
export async function downloadImage(
  src: string,
  name: string,
): Promise<ImageSaveResult> {
  try {
    // A data URL is not fetched: the page's CSP can refuse `connect-src`
    // for it even though the picture is already in the document. Its bytes
    // are decoded here and handed to the browser as a blob, or on the
    // desktop to the shell's save dialog (the window has no download flow).
    if (src.startsWith("data:")) {
      const payload = parseDataUrl(src);
      if (payload === null) return "failed";
      if (saveFileSupported()) {
        return savedResultOf(
          await saveBytes(base64OfBytes(payload.bytes), name),
        );
      }
      saveBlob(new Blob([payload.bytes], { type: payload.mime }), name);
      return "saved";
    }
    const absolute = new URL(src, globalThis.location?.href).toString();
    if (saveFileSupported() && /^https?:/i.test(absolute)) {
      return savedResultOf(await saveFile(absolute, name));
    }
    const response = await fetch(absolute, {
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) return "gone";
    if (!response.ok) return "failed";
    saveBlob(await response.blob(), name);
    return "saved";
  } catch {
    return "failed";
  }
}

function savedResultOf(result: {
  status: "saved" | "cancelled" | "gone" | "failed";
}): ImageSaveResult {
  return result.status === "saved" ||
    result.status === "cancelled" ||
    result.status === "gone"
    ? result.status
    : "failed";
}

/** The bytes and MIME type a data URL carries, or null when it is not one
 * this app can decode. */
export function parseDataUrl(
  src: string,
): { bytes: Uint8Array<ArrayBuffer>; mime: string } | null {
  const comma = src.indexOf(",");
  if (comma < 0) return null;
  const header = src.slice("data:".length, comma);
  const body = src.slice(comma + 1);
  const parts = header.split(";");
  const mime =
    parts[0] === undefined || parts[0] === "" ? "image/png" : parts[0];
  try {
    if (parts.includes("base64")) {
      const binary = atob(body);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return { bytes, mime };
    }
    return { bytes: new TextEncoder().encode(decodeURIComponent(body)), mime };
  } catch {
    return null;
  }
}

/** Standard base64 of the bytes, in chunks so a large picture does not
 * overflow the argument list of `String.fromCharCode`. */
export function base64OfBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function saveBlob(blob: Blob, name: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
}

import { extname } from "node:path";
import { CoreError } from "../errors.ts";
import type { PromptFileRef } from "../shared/mod.ts";
import {
  attachmentMediaKind,
  attachmentMimeType,
  RASTER_IMAGE_MIME_BY_EXTENSION,
} from "../shared/mod.ts";
import type { VmExec } from "../vm/container.ts";
import {
  type HostPromptFile,
  MAX_PROMPT_IMAGE_BYTES,
  MAX_PROMPT_MEDIA_BYTES,
  type PromptImageFile,
  type PromptImagePlan,
  planPromptImages,
  readUpload,
  savePromptFiles,
} from "../vm/uploads.ts";
import type { SessionServiceDeps } from "./session-deps.ts";

type Deps = Pick<
  SessionServiceDeps,
  "sessions" | "visuals" | "attachments" | "stella"
>;

/** The key of one agent's prompt picture in the pending-write map. */
function pendingUploadKey(agentId: string, ref: string): string {
  return `${agentId}\n${ref}`;
}

/**
 * The files that belong to a session: the images it published for its replies
 * and the files an agent handed to the user (both resolved by name for the
 * asset routes), plus the files a prompt carries into the stella machine.
 *
 * Two directions of travel: published assets are read from a store beside the
 * database, prompt uploads are written into the machine. Both are tied to the
 * session, which is why deleting a session drops the stores too (see
 * SessionLifecycle.deleteSession).
 */
export class SessionAssets {
  /** Reads of a prompt picture wait here while its write is pending (see
   * planPromptImages and resolvePromptUpload), keyed by agent and ref. */
  private readonly pendingUploads = new Map<string, Promise<void>>();

  constructor(private readonly deps: Deps) {}

  /** The file one of a session's published visuals names. */
  resolveSessionVisual(
    sessionId: string,
    name: string,
  ): Promise<{ path: string; mimeType: string } | undefined> {
    return this.deps.visuals.resolve(sessionId, name);
  }

  /** The file one of a session's attachments names. */
  resolveSessionAttachment(
    sessionId: string,
    name: string,
  ): Promise<
    { path: string; mimeType: string; downloadName: string } | undefined
  > {
    return this.deps.attachments.resolve(sessionId, name);
  }

  /** Plan a prompt's attached pictures: the refs the message records now,
   * and the write that puts them into the machine later.
   *
   * The message is announced before the machine is prepared, so the
   * transcript may ask for a picture while its write is still pending. Reads
   * of these refs wait for the write (see resolvePromptUpload) instead of
   * finding no file yet and calling the picture gone. */
  planPromptImages(
    id: string,
    uploads: readonly PromptImageFile[],
  ): PromptImagePlan {
    const { exec, agentId } = this.promptMachine(id);
    const plan = planPromptImages(uploads, { exec, agentId });
    const waiting = Promise.withResolvers<void>();
    const keys = plan.refs.map((file) => pendingUploadKey(agentId, file.ref));
    for (const key of keys) this.pendingUploads.set(key, waiting.promise);
    const release = () => {
      for (const key of keys) this.pendingUploads.delete(key);
      waiting.resolve();
    };
    return {
      refs: plan.refs,
      write: async (signal) => {
        try {
          await plan.write(signal);
        } finally {
          release();
        }
      },
      abandon: release,
    };
  }

  /** Copy one prompt file from this host into the machine. */
  async savePromptFile(
    id: string,
    file: HostPromptFile,
    signal?: AbortSignal,
  ): Promise<PromptFileRef> {
    const { exec, agentId } = this.promptMachine(id);
    const saved = await savePromptFiles([file], {
      exec,
      agentId,
      ...(signal !== undefined ? { signal } : {}),
    });
    return saved[0]!;
  }

  /** The machine a prompt's attachments go into, or the sentence that says
   * why this session has none. */
  private promptMachine(id: string): { exec: VmExec; agentId: string } {
    const session = this.deps.sessions.get(id);
    if (session === undefined) {
      throw new CoreError(`Session not found: ${id}`, "not_found");
    }
    if (session.stella !== true || session.personaId === undefined) {
      throw new CoreError(
        "Attached files can only be sent to a stella conversation: this " +
          "session's tools work on the user's own folders, so there is " +
          "nowhere to put them",
        "invalid",
      );
    }
    const exec = this.deps.stella.exec(session.personaId);
    if (exec === undefined) {
      throw new CoreError(
        "The machine is not available, so the files cannot be put in it",
        "unavailable",
      );
    }
    return { exec, agentId: session.personaId };
  }

  /** Read one file a prompt brought back out of the machine. A reader waits
   * while the prompt's picture write is still pending (see
   * planPromptImages), so a thumbnail asked for as soon as the message is
   * announced is not answered "gone" before the file exists. */
  async resolvePromptUpload(
    agentId: string,
    ref: string,
  ): Promise<{ bytes: Uint8Array; mimeType: string } | undefined> {
    await this.pendingUploads.get(pendingUploadKey(agentId, ref));
    const exec = this.deps.stella.exec(agentId);
    const execBytes = this.deps.stella.execBytes(agentId);
    if (exec === undefined || execBytes === undefined) {
      throw new CoreError(
        "The machine is not available, so the file cannot be read",
        "unavailable",
      );
    }
    // The read-back cap and the served type both come from the stored
    // name's extension — which is also the ref's last segment, so it is
    // known before the read: a media file needs the media cap for a player
    // to fetch it (and the 206 the route answers from these bytes), a
    // picture keeps the image cap, and anything else is a download card,
    // for which the image cap was already the bound.
    const extension = extname(ref).toLowerCase();
    const media = attachmentMediaKind(extension);
    const read = await readUpload(exec, execBytes, {
      agentId,
      ref,
      maxBytes:
        media === null ? MAX_PROMPT_IMAGE_BYTES : MAX_PROMPT_MEDIA_BYTES,
    });
    if (read === undefined) return undefined;
    // The type comes from the extension the store chose, not from the
    // bytes: the name is what the store generated, and a prompt picture
    // was stored under its own type's extension (see the prompt route).
    // Media answers with its own type so the browser plays it; anything
    // that is neither media nor a raster image stays octet-stream — a
    // download, never something the URL renders.
    const mimeType =
      media !== null
        ? attachmentMimeType(extension)
        : (RASTER_IMAGE_MIME_BY_EXTENSION[extension] ??
          "application/octet-stream");
    return { bytes: read.bytes, mimeType };
  }
}

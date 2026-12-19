import { formatAttachmentSize } from "@lumisca/core/shared";
import { IconFile, IconLoader2, IconX } from "@tabler/icons-preact";
import type { ReadingImage } from "../hooks/useAttachments.ts";
import { useT } from "../i18n.ts";
import type { ImagesChange, PendingFile, PendingImage } from "../types.ts";

/**
 * What the composer is about to send besides its text, above the field: the
 * pictures as tiles, the other files as chips carrying their transfer.
 *
 * Split out of Composer.tsx: none of this reads the field or the keyboard.
 * Every chip is the same three facts about one file (its name, how far its
 * transfer got, and the way to drop it), and the strip is the only part of
 * the composer that is drawn solely from the attachment lists.
 *
 * `error` sits here rather than beside the field because it is the answer to
 * the drop or the pick that made these chips: separated from them, a refusal
 * read as a message about the composer.
 */
export function ComposerAttachments({
  error,
  files,
  images,
  reading,
  onImagesChange,
  onRemoveFile,
  onRemoveReading,
}: {
  /** Why the last pick or drop was refused, or null (see useAttachments). */
  error: string | null;
  files: readonly PendingFile[];
  images: readonly PendingImage[];
  /** Pictures whose bytes are still being read. */
  reading: readonly ReadingImage[];
  /** Where the parent keeps the pictures; omitting it says this composer
   * holds none. */
  onImagesChange?: (change: ImagesChange) => void;
  /** Drop one file, stopping its transfer when it is still running. */
  onRemoveFile: (file: PendingFile) => void;
  /** Stop reading one picture and drop its placeholder. */
  onRemoveReading: (id: string) => void;
}) {
  const t = useT();
  // Finished pictures and the reads still in flight are one strip in the
  // order they were picked: `order` is assigned when a file is chosen, so a
  // slow read keeps its place before a fast one that came after it.
  type Slot =
    | { kind: "image"; image: PendingImage; index: number }
    | { kind: "reading"; item: ReadingImage };
  const slots: Slot[] = [
    ...images.map((image, index) => ({ kind: "image" as const, image, index })),
    ...reading.map((item) => ({ kind: "reading" as const, item })),
  ].sort((a, b) => {
    const ao = a.kind === "image" ? (a.image.order ?? -1) : a.item.order;
    const bo = b.kind === "image" ? (b.image.order ?? -1) : b.item.order;
    return ao - bo;
  });
  return (
    <>
      {error !== null && (
        <p className="input-attach-error" role="alert">
          {error}
        </p>
      )}
      {files.length > 0 && (
        <div className="input-files">
          {files.map((file) => {
            const percent =
              file.size === 0
                ? 100
                : Math.min(100, Math.round((file.uploaded / file.size) * 100));
            return (
              <span
                key={file.id}
                className={`input-file ${file.status}`}
                title={
                  file.error ??
                  `${file.name} (${formatAttachmentSize(file.size)})`
                }
              >
                <IconFile size={14} stroke={1.5} />
                <span className="input-file-name">{file.name}</span>
                <span className="input-file-size">
                  {file.status === "failed"
                    ? t("chat.composer.attach.failed")
                    : file.status === "copying"
                      ? t("chat.composer.attach.copying")
                      : file.status === "done"
                        ? formatAttachmentSize(file.size)
                        : `${percent}%`}
                </span>
                {file.status === "uploading" && (
                  <span className="input-file-progress" aria-hidden="true">
                    <span style={{ width: `${percent}%` }} />
                  </span>
                )}
                <button
                  type="button"
                  className="input-file-remove"
                  title={t("chat.composer.image.remove")}
                  onClick={() => onRemoveFile(file)}
                >
                  <IconX size={14} />
                </button>
              </span>
            );
          })}
        </div>
      )}
      {(images.length > 0 || reading.length > 0) && (
        <div className="input-images">
          {slots.map((slot) =>
            slot.kind === "image" ? (
              <div
                key={`${slot.image.name ?? "image"}-${slot.index}`}
                className="input-image"
              >
                <img
                  src={slot.image.data}
                  alt={slot.image.name ?? t("chat.composer.image.alt")}
                />
                <button
                  type="button"
                  className="input-image-remove"
                  title={t("chat.composer.image.remove")}
                  aria-label={t("chat.composer.image.remove")}
                  onClick={() =>
                    onImagesChange?.((current) =>
                      current.filter((item) => item !== slot.image),
                    )
                  }
                >
                  <IconX size={14} />
                </button>
              </div>
            ) : (
              <div
                key={slot.item.id}
                className="input-image reading"
                title={slot.item.name}
              >
                <span
                  className="input-image-spinner"
                  role="status"
                  aria-label={`${t("common.loading")}: ${slot.item.name}`}
                >
                  <IconLoader2 size={18} stroke={1.5} className="spin" />
                </span>
                <button
                  type="button"
                  className="input-image-remove"
                  title={t("chat.composer.image.remove")}
                  aria-label={t("chat.composer.image.remove")}
                  onClick={() => onRemoveReading(slot.item.id)}
                >
                  <IconX size={14} />
                </button>
              </div>
            ),
          )}
        </div>
      )}
    </>
  );
}

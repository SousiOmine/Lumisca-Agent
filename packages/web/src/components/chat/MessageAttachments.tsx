import { formatAttachmentSize } from "@lumisca/core/shared";
import { IconDownload } from "@tabler/icons-preact";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { useT } from "../../i18n.ts";
import { saveFile, saveFileSupported } from "../../shell.ts";
import { Lightbox } from "../Lightbox.tsx";
import { attachmentIcon } from "./attachment-icon.ts";

/** One picture in a message's attachment block. */
export interface AttachmentImage {
  key: string;
  kind: "image";
  /** The name the control announces. Omitted for an image that arrived as a
   * content block, which has no file name. */
  name?: string;
  /** The thumbnail the grid draws. */
  src: string;
  /** The original the lightbox opens. Defaults to `src`. */
  fullSrc?: string;
}

/** One file in a message's attachment block. */
export interface AttachmentFile {
  key: string;
  kind: "file";
  name: string;
  size: number;
  /** Where the file is read from. */
  href: string;
  /** The name the browser saves under. Defaults to `name`. */
  downloadName?: string;
  /** Whether to ask the server before saving, so a file the machine no
   * longer has becomes a gone card. Off for a route that names the file
   * itself and answers with an attachment. */
  check?: boolean;
}

/** One media file in a message's attachment block, played by the browser's
 * own element. */
export interface AttachmentMedia {
  key: string;
  kind: "audio" | "video";
  name: string;
  size: number;
  /** Where the bytes are read from. */
  src: string;
  /** Where the download link points. Defaults to `src`. */
  downloadHref?: string;
  /** The name the browser saves under. Defaults to `name`. */
  downloadName?: string;
}

export type AttachmentView = AttachmentImage | AttachmentFile | AttachmentMedia;

/**
 * The pictures and files one message brought in, as a block of its own.
 *
 * The words are the message and the attachments are what came with it, so
 * this block never draws the capsule's colour: a card is not part of a
 * sentence. The reader's own message keeps it at the right edge; an agent's
 * reply puts it at the left, 10px under the words.
 *
 * A picture is a tile that opens the original in the lightbox; a file is a
 * card with the kind's Tabler icon, its name, its size and a download. The
 * two shapes are one component because both modes hand the reader the same
 * objects, only with different sources: a prompt's files are read from the
 * machine by reference, an agent's from its session's attachment route.
 */
export function MessageAttachments({
  items,
  /** `agent` puts the block under a reply: left-aligned and 10px below the
   * words. The reader's own attachments keep the message's right edge. */
  className,
  /** The sentence a broken picture or a gone file shows. The default is the
   * session store's answer; a prompt file overrides it with the machine's. */
  missingText,
}: {
  items: readonly AttachmentView[];
  className?: string;
  missingText?: string;
}) {
  const t = useT();
  const missing = missingText ?? t("chat.attach.gone");
  const [open, setOpen] = useState<AttachmentImage | null>(null);
  const images = items.filter(
    (item): item is AttachmentImage => item.kind === "image",
  );
  const videos = items.filter(
    (item): item is AttachmentMedia => item.kind === "video",
  );
  const rows = items.filter(
    (item): item is AttachmentFile | AttachmentMedia =>
      item.kind === "file" || item.kind === "audio",
  );

  if (items.length === 0) return null;
  return (
    <div className={`msg-attachments${className ? ` ${className}` : ""}`}>
      {images.length > 0 && (
        <ul
          className={`msg-attachment-images${
            images.length === 1 ? " single" : ""
          }`}
        >
          {images.map((item) => (
            <AttachmentImageTile
              key={item.key}
              item={item}
              missingText={missing}
              onOpen={() => setOpen(item)}
            />
          ))}
        </ul>
      )}
      {videos.map((item) => (
        <AttachmentVideoBlock key={item.key} item={item} />
      ))}
      {rows.length > 0 && (
        <ul className="msg-attachment-files">
          {rows.map((item) => {
            if (item.kind === "file") {
              return (
                <AttachmentFileCard
                  key={item.key}
                  item={item}
                  missingText={missing}
                />
              );
            }
            if (item.kind === "audio") {
              return <AttachmentAudioRow key={item.key} item={item} />;
            }
            return null;
          })}
        </ul>
      )}
      {/* Rendered even when closed: the overlay stays up while it shrinks
          (see Lightbox). */}
      <Lightbox
        src={open === null ? null : (open.fullSrc ?? open.src)}
        alt={open?.name}
        downloadName={open?.name}
        onClose={() => setOpen(null)}
      />
    </div>
  );
}

/** One picture in the grid, or the sentence that says the machine no longer
 * has it. */
function AttachmentImageTile({
  item,
  missingText,
  onOpen,
}: {
  item: AttachmentImage;
  missingText: string;
  onOpen: () => void;
}) {
  const t = useT();
  const [gone, setGone] = useState(false);
  return (
    <li className="msg-attachment-image">
      {gone ? (
        <span className="msg-attachment-gone" title={item.name}>
          {missingText}
        </span>
      ) : (
        <button
          type="button"
          className="msg-attachment-image-button"
          title={item.name}
          aria-label={
            item.name === undefined
              ? t("common.imagePreview")
              : `${t("common.imagePreview")}: ${item.name}`
          }
          onClick={onOpen}
        >
          <img src={item.src} alt="" onError={() => setGone(true)} />
        </button>
      )}
    </li>
  );
}

/** One file as a card that downloads it. */
function AttachmentFileCard({
  item,
  missingText,
}: {
  item: AttachmentFile;
  missingText: string;
}) {
  const t = useT();
  const [status, setStatus] = useState<"idle" | "checking" | "gone" | "failed">(
    "idle",
  );
  const Icon = attachmentIcon(item.name);
  const downloadName = item.downloadName ?? item.name;
  // The desktop window has no browser download settings: it asks the shell
  // for a destination and writes the file there. A plain browser keeps its
  // own download flow.
  const desktop = saveFileSupported();
  // A modified click is the browser's: a new tab or window is a deliberate
  // choice, and the download attribute would ignore it.
  const download = (event: {
    preventDefault: () => void;
    button: number;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
  }) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    if (status === "checking") return;
    setStatus("checking");
    void (async () => {
      try {
        if (desktop) {
          const result = await saveFile(item.href, downloadName);
          // A cancelled dialog leaves the card as it was: the reader chose
          // not to save, which is not an error.
          setStatus(
            result.status === "gone"
              ? "gone"
              : result.status === "failed"
                ? "failed"
                : "idle",
          );
          return;
        }
        // A machine that is starting can take a moment; a request that
        // never settles must not leave the card disabled for the rest of
        // the conversation.
        const response = await fetch(item.href, {
          signal: AbortSignal.timeout(30_000),
        });
        // The machine is the truth. A file the agent moved or deleted is
        // gone from the conversation too, and the card says so rather than
        // sending the reader to an error page.
        if (response.status === 404) {
          setStatus("gone");
          return;
        }
        if (!response.ok) {
          setStatus("failed");
          return;
        }
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = downloadName;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        // Give the browser the tick it needs to start the save before the
        // blob is released.
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
        setStatus("idle");
      } catch {
        setStatus("failed");
      }
    })();
  };

  if (status === "gone") {
    return (
      <li>
        <div className="msg-attachment-file gone" role="status">
          <span className="msg-attachment-file-icon" aria-hidden="true">
            <Icon size={20} stroke={1.5} />
          </span>
          <span className="msg-attachment-file-body">
            <span className="msg-attachment-file-name">{item.name}</span>
            <span className="msg-attachment-file-size">{missingText}</span>
          </span>
        </div>
      </li>
    );
  }

  return (
    <li>
      <a
        className={`msg-attachment-file${
          status === "checking" ? " checking" : ""
        }`}
        href={item.href}
        download={downloadName}
        title={item.name}
        aria-busy={status === "checking" ? true : undefined}
        onClick={
          desktop || item.check === true
            ? (event) => download(event)
            : undefined
        }
      >
        <span className="msg-attachment-file-icon" aria-hidden="true">
          <Icon size={20} stroke={1.5} />
        </span>
        <span className="msg-attachment-file-body">
          <span className="msg-attachment-file-name">{item.name}</span>
          <span
            className={`msg-attachment-file-size${
              status === "failed" ? " error" : ""
            }`}
          >
            {status === "failed"
              ? t("chat.attach.downloadFailed")
              : formatAttachmentSize(item.size)}
          </span>
        </span>
        <IconDownload
          className="msg-attachment-file-action"
          size={16}
          stroke={1.5}
          aria-hidden="true"
        />
        <span className="visually-hidden">{t("chat.attach.download")}</span>
      </a>
    </li>
  );
}

/** The download affordance every media card keeps: a file that cannot play
 * is still a file worth keeping. The desktop window has no download folder
 * of its own, so the click goes to the shell's save dialog; a browser's own
 * download attribute does the rest. */
function MediaDownload({
  href,
  name,
  withText,
  onGone,
}: {
  href: string;
  name: string;
  /** Show the word instead of the bare icon (the failed card's link). */
  withText?: boolean;
  onGone?: () => void;
}) {
  const t = useT();
  const desktop = saveFileSupported();
  const click = (event: {
    preventDefault: () => void;
    button: number;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
  }) => {
    if (
      !desktop ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    void saveFile(href, name).then((result) => {
      // A file the store no longer has is failed playback as far as the
      // card is concerned: the player shows the same state.
      if (result.status === "gone") onGone?.();
    });
  };
  return (
    <a
      className="msg-attachment-media-download"
      href={href}
      download={name}
      aria-label={withText ? undefined : t("chat.attach.download")}
      onClick={click}
    >
      {withText === true ? (
        t("chat.attach.download")
      ) : (
        <IconDownload size={16} stroke={1.5} aria-hidden="true" />
      )}
    </a>
  );
}

/** A media element that will not play is not a broken frame: the card says
 * so and keeps the download. The file may still be there — a codec the
 * browser does not read is far more common than a file that is gone. */
function MediaFailure({
  item,
  icon,
}: {
  item: AttachmentMedia;
  icon: ComponentChildren;
}) {
  const t = useT();
  return (
    <div className="msg-attachment-file gone" role="status">
      <span className="msg-attachment-file-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="msg-attachment-file-body">
        <span className="msg-attachment-file-name">{item.name}</span>
        <span className="msg-attachment-file-size">
          {t("chat.attach.mediaFailed")}
        </span>
      </span>
      <MediaDownload
        href={item.downloadHref ?? item.src}
        name={item.downloadName ?? item.name}
      />
    </div>
  );
}

/** One audio file: a row of the files list with the browser's player in
 * it. No custom controls — the element owns play, seek and volume, and it
 * never plays on its own (`preload="metadata"` only asks for the length). */
function AttachmentAudioRow({ item }: { item: AttachmentMedia }) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  const Icon = attachmentIcon(item.name);
  if (failed) {
    return (
      <li>
        <MediaFailure item={item} icon={<Icon size={20} stroke={1.5} />} />
      </li>
    );
  }
  return (
    <li>
      <div className="msg-attachment-audio">
        <div className="msg-attachment-audio-head">
          <span className="msg-attachment-file-icon" aria-hidden="true">
            <Icon size={20} stroke={1.5} />
          </span>
          <span className="msg-attachment-file-body">
            <span className="msg-attachment-file-name">{item.name}</span>
            <span className="msg-attachment-file-size">
              {formatAttachmentSize(item.size)}
            </span>
          </span>
          <MediaDownload
            href={item.downloadHref ?? item.src}
            name={item.downloadName ?? item.name}
            onGone={() => setFailed(true)}
          />
        </div>
        <audio
          className="msg-attachment-audio-player"
          controls
          preload="metadata"
          src={item.src}
          aria-label={`${t("chat.attach.audio")}: ${item.name}`}
          onError={() => setFailed(true)}
        />
      </div>
    </li>
  );
}

/** One video: a rounded frame of its own above the file rows, holding the
 * browser's player. `playsinline` keeps it inside the conversation on a
 * phone instead of forcing the fullscreen player. */
function AttachmentVideoBlock({ item }: { item: AttachmentMedia }) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  const href = item.downloadHref ?? item.src;
  const downloadName = item.downloadName ?? item.name;
  if (failed) {
    return (
      <div className="msg-attachment-video-gone" role="status">
        <span>{t("chat.attach.mediaFailed")}</span>
        <MediaDownload href={href} name={downloadName} withText />
      </div>
    );
  }
  return (
    <div className="msg-attachment-video">
      <video
        controls
        preload="metadata"
        playsinline
        src={item.src}
        aria-label={`${t("chat.attach.video")}: ${item.name}`}
        onError={() => setFailed(true)}
      />
      <div className="msg-attachment-video-meta">
        <span className="msg-attachment-file-name">{item.name}</span>
        <span className="msg-attachment-file-size">
          {formatAttachmentSize(item.size)}
        </span>
        <MediaDownload
          href={href}
          name={downloadName}
          onGone={() => setFailed(true)}
        />
      </div>
    </div>
  );
}

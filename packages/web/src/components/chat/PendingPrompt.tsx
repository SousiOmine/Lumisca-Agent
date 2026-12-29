/** A prompt that has been sent but whose server message has not arrived
 * yet. It uses the same capsule, attachment block and meta row as the real
 * user row, so the swap does not move anything on screen: the controls and
 * the time are placeholders (hidden, but holding their height) until the
 * server's row carries the real ones. */

import { formatAttachmentSize } from "@lumisca/core/shared";
import {
  IconArrowBackUp,
  IconClipboard,
  IconCornerUpLeft,
  IconFile,
} from "@tabler/icons-preact";
import type { PendingFile, PendingImage, ReplyTarget } from "../../types.ts";
import { ReplyQuote } from "../stella/ReplyQuote.tsx";
import {
  type AttachmentView,
  MessageAttachments,
} from "./MessageAttachments.tsx";

export function PendingPrompt({
  text,
  images,
  files = [],
  modeLabel,
  replyTo,
  agentName = "",
  variant = "code",
}: {
  text: string;
  images: readonly PendingImage[];
  files?: readonly PendingFile[];
  modeLabel?: string;
  replyTo?: ReplyTarget;
  agentName?: string;
  /** Which mode's user row this stands in for: code mode has an action
   * row, stella has the time row under the bubble. */
  variant?: "code" | "stella";
}) {
  const items: AttachmentView[] = images.map((image, index) => ({
    key: String(index),
    kind: "image",
    src: image.data,
    ...(image.name === undefined ? {} : { name: image.name }),
  }));
  return (
    <div className="msg-user-wrap" data-pending="true" aria-busy="true">
      {replyTo !== undefined && (
        <div className="msg-reply-outside">
          <ReplyQuote replyTo={replyTo} agentName={agentName} />
        </div>
      )}
      {text.length > 0 && (
        <div className="msg user">
          <div className="msg-body">
            <p className="msg-user-text">{text}</p>
          </div>
        </div>
      )}
      {items.length > 0 && <MessageAttachments items={items} />}
      {files.length > 0 && (
        <ul className="msg-attachment-files">
          {files.map((file) => (
            <li key={file.id}>
              <div className="msg-attachment-file">
                <span className="msg-attachment-file-icon" aria-hidden="true">
                  <IconFile size={20} stroke={1.5} />
                </span>
                <span className="msg-attachment-file-body">
                  <span className="msg-attachment-file-name">{file.name}</span>
                  <span className="msg-attachment-file-size">
                    {formatAttachmentSize(file.size)}
                  </span>
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {variant === "stella" ? (
        <div className="msg-meta">
          <span className="msg-action-btn" aria-hidden="true">
            <IconCornerUpLeft size={16} stroke={1.5} />
          </span>
          {text.length > 0 && (
            <span className="msg-action-btn" aria-hidden="true">
              <IconArrowBackUp size={16} stroke={1.5} />
            </span>
          )}
          {text.length > 0 && (
            <span className="msg-action-btn" aria-hidden="true">
              <IconClipboard size={16} stroke={1.5} />
            </span>
          )}
          <span className="msg-time" aria-hidden="true">
            00:00
          </span>
        </div>
      ) : (
        <div className="msg-user-actions">
          <span className="msg-action-btn" aria-hidden="true">
            <IconArrowBackUp size={16} stroke={1.5} />
          </span>
          {text.length > 0 && (
            <span className="msg-action-btn" aria-hidden="true">
              <IconClipboard size={16} stroke={1.5} />
            </span>
          )}
          {modeLabel !== undefined && (
            <div className="msg-mode-badge">{modeLabel}</div>
          )}
        </div>
      )}
    </div>
  );
}

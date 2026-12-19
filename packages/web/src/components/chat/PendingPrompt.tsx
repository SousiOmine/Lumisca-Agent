/** A prompt that has been sent but whose server message has not arrived
 * yet. It uses the same capsule and attachment block as the real user row,
 * so the swap does not move anything on screen; only the actions that need
 * a server timestamp (rewind, copy) are absent until it is confirmed. */

import type { PendingImage } from "../../types.ts";
import {
  type AttachmentView,
  MessageAttachments,
} from "./MessageAttachments.tsx";

export function PendingPrompt({
  text,
  images,
  modeLabel,
}: {
  text: string;
  images: readonly PendingImage[];
  modeLabel?: string;
}) {
  const items: AttachmentView[] = images.map((image, index) => ({
    key: String(index),
    kind: "image",
    src: image.data,
    ...(image.name === undefined ? {} : { name: image.name }),
  }));
  return (
    <div className="msg-user-wrap" data-pending="true" aria-busy="true">
      {text.length > 0 && (
        <div className="msg user">
          <div className="msg-body">
            <p className="msg-user-text">{text}</p>
          </div>
        </div>
      )}
      {items.length > 0 && <MessageAttachments items={items} />}
      {modeLabel !== undefined && (
        <div className="msg-user-actions">
          <div className="msg-mode-badge">{modeLabel}</div>
        </div>
      )}
    </div>
  );
}

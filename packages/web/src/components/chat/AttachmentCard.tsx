import type { AttachmentRef } from "@lumisca/core/shared";
import { withToken } from "../../api-client.ts";
import {
  type AttachmentView,
  MessageAttachments,
} from "./MessageAttachments.tsx";

/**
 * The files an agent sent with `chat_attach` or `send_chat`, drawn under
 * its reply with the same block the reader's own attachments use.
 *
 * A picture is a tile that opens the original in the app; audio and video
 * play in place; anything else is a card that downloads it. `base` is the
 * session's attachment URL prefix, which is a plain string so the card can
 * be memoized by identity.
 */
export function AttachmentCard({
  attachments,
  base,
}: {
  attachments: readonly AttachmentRef[];
  base: string;
}) {
  if (attachments.length === 0) return null;
  const items: AttachmentView[] = attachments.map((attachment) => {
    if (attachment.media !== undefined) {
      return {
        key: attachment.name,
        kind: attachment.media,
        name: attachment.displayName,
        size: attachment.size,
        src: withToken(`${base}${attachment.name}`),
      };
    }
    return attachment.inline
      ? {
          key: attachment.name,
          kind: "image",
          name: attachment.displayName,
          src: withToken(`${base}${attachment.name}`),
          fullSrc: withToken(`${base}${attachment.name}?preview=0`),
        }
      : {
          key: attachment.name,
          kind: "file",
          name: attachment.displayName,
          size: attachment.size,
          href: withToken(`${base}${attachment.name}`),
          downloadName: attachment.displayName,
        };
  });
  return <MessageAttachments items={items} className="agent" />;
}

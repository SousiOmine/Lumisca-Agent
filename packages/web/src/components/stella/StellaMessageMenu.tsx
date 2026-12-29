import {
  IconArrowBackUp,
  IconCheck,
  IconClipboard,
  IconCornerUpLeft,
} from "@tabler/icons-preact";
import { useEffect, useRef } from "preact/hooks";
import { useCopy } from "../../hooks/useSave.ts";
import { useT } from "../../i18n.ts";
import type { StellaEntry } from "../../types.ts";

/** The menu a long press (or a right click) on a message opens, as a phone
 * message app does: reply, copy, and — on the reader's own words — restore
 * to the composer. */
export function StellaMessageMenu({
  entry,
  x,
  y,
  canReply,
  canRewind,
  onReply,
  onRewind,
  onClose,
}: {
  entry: StellaEntry;
  x: number;
  y: number;
  canReply: boolean;
  canRewind: boolean;
  onReply: (entry: StellaEntry) => void;
  onRewind: (entry: StellaEntry) => void;
  onClose: () => void;
}) {
  const t = useT();
  const { copied, copy } = useCopy(entry.text);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, []);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".stella-msg-menu")) {
        return;
      }
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    globalThis.addEventListener("pointerdown", onPointerDown, true);
    globalThis.addEventListener("keydown", onKeyDown);
    return () => {
      globalThis.removeEventListener("pointerdown", onPointerDown, true);
      globalThis.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);
  const width = 176;
  const height = 156;
  const viewportWidth = typeof window === "undefined" ? 0 : window.innerWidth;
  const viewportHeight = typeof window === "undefined" ? 0 : window.innerHeight;
  const left = Math.max(8, Math.min(x, viewportWidth - width - 8));
  const top = Math.max(8, Math.min(y, viewportHeight - height - 8));
  return (
    <div
      ref={menuRef}
      className="stella-msg-menu"
      role="menu"
      aria-label={t("chat.message.menu")}
      style={`left: ${left}px; top: ${top}px;`}
      onContextMenu={(event) => event.preventDefault()}
    >
      {canReply && (
        <button
          type="button"
          role="menuitem"
          className="stella-msg-menu-item"
          onClick={() => {
            onClose();
            onReply(entry);
          }}
        >
          <IconCornerUpLeft size={18} stroke={1.5} />
          <span>{t("chat.message.reply")}</span>
        </button>
      )}
      {entry.text && (
        <button
          type="button"
          role="menuitem"
          className="stella-msg-menu-item"
          onClick={() => {
            void copy().then(() => {
              setTimeout(onClose, 650);
            });
          }}
        >
          {copied ? (
            <IconCheck size={18} stroke={1.5} />
          ) : (
            <IconClipboard size={18} stroke={1.5} />
          )}
          <span>
            {copied ? t("chat.message.copied") : t("chat.message.copy")}
          </span>
        </button>
      )}
      {canRewind && entry.text && (
        <button
          type="button"
          role="menuitem"
          className="stella-msg-menu-item"
          onClick={() => {
            onClose();
            onRewind(entry);
          }}
        >
          <IconArrowBackUp size={18} stroke={1.5} />
          <span>{t("chat.message.rewind")}</span>
        </button>
      )}
    </div>
  );
}

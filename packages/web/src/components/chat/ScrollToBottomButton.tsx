import { IconArrowDown } from "@tabler/icons-preact";
import { useExitAnimation } from "../../hooks/useExitAnimation.ts";
import { useT } from "../../i18n.ts";

/** Floating jump-to-latest control drawn at the bottom edge of a transcript
 * only while the reader has scrolled up into earlier history. `open` is the
 * caller's condition; the button itself holds the element for a short fade
 * before it unmounts, so the surface does not teleport out while the scroll
 * that answered it is still moving. */
export function ScrollToBottomButton({
  open,
  onClick,
}: {
  open: boolean;
  onClick: () => void;
}) {
  const t = useT();
  const label = t("chat.transcript.scrollToBottom");
  // 退出は lum-fade-out（opacity のみ）。中央寄せの translateX(-50%) を
  // 上書きする transform 系の退出キーフレームは使えない。
  const exit = useExitAnimation(open, "lum-fade-out");
  if (!exit.mounted) return null;
  return (
    <button
      type="button"
      className="scroll-bottom-btn"
      onClick={onClick}
      aria-label={label}
      title={label}
      data-exit={exit.exiting || undefined}
      onAnimationEnd={exit.onAnimationEnd}
    >
      <IconArrowDown size={16} stroke={1.5} />
    </button>
  );
}

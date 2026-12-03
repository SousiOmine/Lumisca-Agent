/**
 * Re-run `measure` whenever the room around a floating element may have
 * changed: window resizes, any scroll (capture phase — the scroller is an
 * ancestor of the floating element's anchor, and scroll does not bubble),
 * and visual-viewport changes (the software keyboard shrinking the visible
 * slice, pinch-zoom moving it).
 *
 * The events arrive in bursts — a smooth scroll fires one per wheel tick —
 * so the measurement is throttled to one per animation frame. Returns the
 * cleanup: every listener removed, a pending frame cancelled.
 *
 * The one home for the wiring: a popover and a select list re-measure their
 * room on the same four events, and a copy per placement hook is how one of
 * them ends up missing the keyboard or running unthrottled.
 */
export function onRelayout(measure: () => void): () => void {
  let frame = 0;
  const schedule = () => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      measure();
    });
  };
  const viewport = globalThis.visualViewport;
  globalThis.addEventListener("resize", schedule);
  document.addEventListener("scroll", schedule, true);
  viewport?.addEventListener("resize", schedule);
  viewport?.addEventListener("scroll", schedule);
  return () => {
    if (frame !== 0) cancelAnimationFrame(frame);
    globalThis.removeEventListener("resize", schedule);
    document.removeEventListener("scroll", schedule, true);
    viewport?.removeEventListener("resize", schedule);
    viewport?.removeEventListener("scroll", schedule);
  };
}

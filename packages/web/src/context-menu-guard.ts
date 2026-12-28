/**
 * The page's share of the browser's context menu.
 *
 * Lumisca is an app, not a document: its own surfaces draw their own menus on
 * a right click or a long press (a tab, an agent row, an enlarged picture),
 * and a browser menu over a message or a picture offers actions that belong
 * to a web page rather than to the app. Text fields keep the native menu:
 * cut, copy and paste are how a field is edited, especially on a phone.
 */

/** Elements whose own context menu is the browser's editing menu. */
const EDITABLE_SELECTOR =
  "input, textarea, [contenteditable]:not([contenteditable='false'])";

/** The part of an event target this guard reads. Structural so the rule can
 * be tested with plain objects, like drop-guard.ts. */
export interface ContextMenuTarget {
  isContentEditable?: boolean;
  closest?(selector: string): unknown;
}

/** Whether a right click on `target` should leave the browser's own menu. */
export function allowsNativeContextMenu(target: unknown): boolean {
  if (target === null || typeof target !== "object") return false;
  const node = target as ContextMenuTarget;
  if (node.isContentEditable === true) return true;
  if (typeof node.closest !== "function") return false;
  return node.closest(EDITABLE_SELECTOR) !== null;
}

/** Refuse the browser's context menu everywhere except text fields. */
export function installContextMenuGuard(target: Document): void {
  target.addEventListener("contextmenu", (event) => {
    if (event.defaultPrevented) return;
    if (!allowsNativeContextMenu(event.target)) event.preventDefault();
  });
}

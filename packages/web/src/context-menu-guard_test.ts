import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import {
  allowsNativeContextMenu,
  type ContextMenuTarget,
  installContextMenuGuard,
} from "./context-menu-guard.ts";

function targetWith(closestResult: unknown): ContextMenuTarget {
  return { closest: () => closestResult };
}

test("allowsNativeContextMenu: text fields keep the browser's menu", () => {
  assertEquals(allowsNativeContextMenu(targetWith({})), true);
  assertEquals(allowsNativeContextMenu({ isContentEditable: true }), true);
});

test("allowsNativeContextMenu: everything else refuses it", () => {
  assertEquals(allowsNativeContextMenu(null), false);
  assertEquals(allowsNativeContextMenu(undefined), false);
  assertEquals(allowsNativeContextMenu("text"), false);
  assertEquals(allowsNativeContextMenu(targetWith(null)), false);
  assertEquals(allowsNativeContextMenu({}), false);
});

test("installContextMenuGuard: a right click is cancelled except in a field", () => {
  const listeners = new Map<
    string,
    (event: {
      target: unknown;
      defaultPrevented: boolean;
      preventDefault: () => void;
    }) => void
  >();
  const documentLike = {
    addEventListener(type: string, listener: never) {
      listeners.set(type, listener);
    },
  } as unknown as Document;

  installContextMenuGuard(documentLike);

  const listener = listeners.get("contextmenu");
  if (listener === undefined) throw new Error("no contextmenu listener");

  const click = (target: unknown) => {
    const event = {
      target,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
    };
    listener(event);
    return event.defaultPrevented;
  };

  assertEquals(click(targetWith(null)), true);
  assertEquals(click(targetWith({})), false);
});

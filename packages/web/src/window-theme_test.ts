import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { syncWindowTheme } from "./window-theme.ts";

test("native theme sync runs only in the Windows desktop shell", () => {
  const originalBridge = globalThis.__LUMISCA_BRIDGE__;
  const originalPlatform = globalThis.__LUMISCA_PLATFORM__;
  const originalWindow = globalThis.__LUMISCA_WINDOW__;
  const originalFetch = globalThis.fetch;
  const requests: URL[] = [];
  globalThis.__LUMISCA_BRIDGE__ = "http://127.0.0.1:1/shell";
  globalThis.__LUMISCA_PLATFORM__ = "windows";
  globalThis.__LUMISCA_WINDOW__ = "main-2";
  globalThis.fetch = (input: string | URL | Request) => {
    requests.push(
      new URL(input instanceof Request ? input.url : String(input)),
    );
    return Promise.resolve(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  try {
    syncWindowTheme();
    assertEquals(requests.length, 1);
    assertEquals(requests[0]?.pathname, "/shell/window/theme");
    assertEquals(requests[0]?.searchParams.get("scheme"), "light");
    assertEquals(requests[0]?.searchParams.get("window"), "main-2");

    syncWindowTheme("dark");
    assertEquals(requests.length, 2);
    assertEquals(requests[1]?.searchParams.get("scheme"), "dark");

    globalThis.__LUMISCA_PLATFORM__ = "macos";
    syncWindowTheme();
    assertEquals(
      requests.length,
      2,
      "macOS must not send the Windows-only theme action",
    );

    globalThis.__LUMISCA_PLATFORM__ = "windows";
    delete globalThis.__LUMISCA_BRIDGE__;
    syncWindowTheme();
    assertEquals(requests.length, 2, "a plain browser has no shell to theme");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalBridge === undefined) delete globalThis.__LUMISCA_BRIDGE__;
    else globalThis.__LUMISCA_BRIDGE__ = originalBridge;
    if (originalPlatform === undefined) delete globalThis.__LUMISCA_PLATFORM__;
    else globalThis.__LUMISCA_PLATFORM__ = originalPlatform;
    if (originalWindow === undefined) delete globalThis.__LUMISCA_WINDOW__;
    else globalThis.__LUMISCA_WINDOW__ = originalWindow;
  }
});

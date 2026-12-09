import { test } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import { assert, assertEquals } from "@std/assert";
import { messages } from "./shared/i18n/messages.ts";

/**
 * Cross-cutting source checks. Both of them need the whole repository
 * rather than one module's behaviour, so they live beside the other
 * repository-wide suite (stack_smoke_test.ts) instead of inside a module's
 * tests.
 */

/** Repository root: this file is `packages/core/<name>.ts`. */
const ROOT = new URL("../../", import.meta.url);

/** Directories that hold no first-party text: dependencies, build output,
 * VCS metadata, scratch directories and binary fixtures. */
const SKIP_DIRS = new Set([
  ".git",
  ".lumisca-cache",
  ".playwright-mcp",
  ".vscode",
  ".zcode",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "testdata",
]);

/** Extensions that hold first-party text. */
const TEXT_EXTENSIONS = [
  ".css",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".rs",
  ".toml",
  ".ts",
  ".tsx",
  ".yaml",
  ".yml",
];

interface SourceFile {
  url: URL;
  /** Path relative to the repository root, always with "/" separators. */
  path: string;
}

/** Every text file under the repository root, scratch directories aside. */
async function* textFiles(
  dir: URL = ROOT,
  prefix = "",
): AsyncGenerator<SourceFile> {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".tmp-")) {
        continue;
      }
      // The entry name is a path segment, not a URL segment: a legal file
      // name may carry characters like ":" or "#", and new URL would then
      // build something readDir rejects ("Must be a file URL"), taking both
      // hygiene tests down with it. Only the URL is encoded; the reported
      // path keeps the raw name.
      yield* textFiles(
        new URL(`${encodeURIComponent(entry.name)}/`, dir),
        `${prefix}${entry.name}/`,
      );
    } else if (TEXT_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      yield {
        url: new URL(encodeURIComponent(entry.name), dir),
        path: `${prefix}${entry.name}`,
      };
    }
  }
}

/**
 * Code points that only show up when UTF-8 text was read as a legacy
 * Japanese code page: a dash becomes U+7AB6, and the kana/kanji lemmas
 * U+7E3A, U+7E67, U+7E5D and U+8B41 cover the rest. U+FFFD is the
 * replacement character a lossy decode leaves behind. None of them belongs
 * in a source file, and one that reached a translated string would be
 * shown to the user. The literals are written as escapes so that this file
 * does not match its own pattern.
 */
const MOJIBAKE = /[\uFFFD\u7AB6\u7E3A\u7E67\u7E5D\u8B41]/;

/**
 * Every first-party text file, read once. The source-wide checks below each
 * need the whole tree, and reading it per check walked the repository twice
 * (the i18n scan alone took ~1s). One walk, one read, both checks share it.
 */
let sourceCache: SourceFile[] | undefined;
async function allSources(): Promise<SourceFile[]> {
  if (sourceCache !== undefined) return sourceCache;
  const files: SourceFile[] = [];
  for await (const file of textFiles()) files.push(file);
  sourceCache = files;
  return files;
}

/** The contents of every source file, keyed by its repo-relative path. The
 * walk that produced it is the same one allSources() returns, so a check
 * cannot see a different tree than another. */
let textCache: Map<string, string> | undefined;
async function sourceTexts(): Promise<Map<string, string>> {
  if (textCache !== undefined) return textCache;
  const texts = new Map<string, string>();
  for (const file of await allSources()) {
    texts.set(file.path, await fsp.readFile(file.url, "utf8"));
  }
  textCache = texts;
  return texts;
}

test("the runtime is Bun only: no Deno API or shim is left", async () => {
  // The runtime seam was removed with the migration; a reintroduced
  // `Deno` global, type package or Hono adapter would make the app depend on
  // a runtime it does not ship. This test file is the one exception: the
  // pattern below spells the forbidden names.
  const forbidden = /\bDeno\b|runtime\/runtime\.ts|@types\/deno|hono\/deno/;
  const offenders: string[] = [];
  for await (const file of textFiles()) {
    if (file.path === "packages/core/repo_hygiene_test.ts") continue;
    // Build output copied into the desktop bundle (gitignored): its contents
    // follow the source above, so a stale copy is not a source finding.
    if (file.path.startsWith("packages/desktop/src-tauri/resources/")) {
      continue;
    }
    const text = await fsp.readFile(file.url, "utf8");
    if (forbidden.test(text)) offenders.push(file.path);
  }
  assertEquals(offenders, []);
});

test("sources carry no mojibake from a legacy code page", async () => {
  const texts = await sourceTexts();
  // A walk that silently visited nothing would pass vacuously.
  assert(texts.size > 300, `the source walk found only ${texts.size} files`);
  const offenders: string[] = [];
  for (const [path, text] of texts) {
    const found = MOJIBAKE.exec(text);
    if (found !== null) offenders.push(`${path} (${found[0]})`);
  }
  assertEquals(offenders, [], `mojibake found in: ${offenders.join(", ")}`);
});

/**
 * The directory a release archive unpacks to carries no version. The server
 * replaces its own files in place on update (packages/server/update/
 * install.ts), so a version baked into that name would keep advertising the
 * release the directory was *first* unpacked from — and that name is what
 * `ps`, a generated service unit and a support conversation show. A
 * version-free name cannot be misread. The version is answered by the
 * archive's file name (scripts/build-server-manifest.ts refuses a mismatch),
 * the release manifest and the binary itself (`--version`).
 */
test("a packaged install directory carries no version", async () => {
  const workflow = await fsp.readFile(
    new URL(".github/workflows/release.yml", ROOT),
    "utf8",
  );
  // The packaging steps name the directory the archive unpacks to: `DIR=` in
  // the Linux step, `$dir =` in the Windows one. The count is not pinned
  // (a step may be split or added without meaning anything); what matters is
  // that the packaging is found at all — a renamed variable would otherwise
  // make this check pass by inspecting nothing.
  const assignments = workflow
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^(DIR=|\$dir = )/.test(line));
  assert(
    assignments.length > 0,
    "no packaged install directory is named in release.yml: the check found " +
      "nothing to verify",
  );
  for (const line of assignments) {
    assert(
      !/version/i.test(line),
      `the packaged install directory name carries a version: ${line}`,
    );
  }
  for (const line of assignments) {
    assert(
      !/version/i.test(line),
      `the packaged install directory name carries a version: ${line}`,
    );
  }
});

/**
 * The desktop window hands file drops to the page.
 *
 * Tauri's own drag-drop handler replaces the webview's HTML5 one when it is
 * enabled (the default), so a window created without `dragDropEnabled: false`
 * receives no `drop` event at all: dragging a file onto the composer did
 * nothing, and nothing on the page could tell why. The page's half of the
 * arrangement is drop-guard.ts (the drops it does not handle must not
 * navigate the window away from the app).
 */
test("the desktop window lets the page handle file drops", async () => {
  const config = JSON.parse(
    await fsp.readFile(
      new URL("packages/desktop/src-tauri/tauri.conf.json", ROOT),
      "utf8",
    ),
  ) as {
    app?: { windows?: Array<{ label?: string; dragDropEnabled?: boolean }> };
  };
  const main = config.app?.windows?.find((window) => window.label === "main");
  assert(main !== undefined, "tauri.conf.json defines no main window");
  // Omitted, the key defaults to true — the broken behaviour — so only an
  // explicit false passes.
  assertEquals(main.dragDropEnabled, false);
});

/**
 * The desktop window may play the files an agent attaches.
 *
 * The bundled UI is served from the app's own origin (`tauri://localhost`
 * or `http://tauri.localhost`) and reaches the server on another origin, so
 * a media request is judged by this CSP alone: the document the server
 * sends names `media-src`, and the bundled one carries no policy of its
 * own. Without the directive the request falls back to
 * `default-src 'self'`, which names the app's origin, and every audio and
 * video attachment in the desktop app fails to load while pictures still
 * draw (img-src names http and https).
 */
test("the desktop window may play attached audio and video", async () => {
  const config = JSON.parse(
    await fsp.readFile(
      new URL("packages/desktop/src-tauri/tauri.conf.json", ROOT),
      "utf8",
    ),
  ) as { app?: { security?: { csp?: string } } };
  const csp = config.app?.security?.csp;
  assert(typeof csp === "string", "tauri.conf.json sets no CSP");
  const media = csp
    .split(";")
    .map((directive) => directive.trim())
    .find((directive) => directive.startsWith("media-src "));
  assert(media !== undefined, "the desktop CSP names no media-src");
  // The server is the loopback one or a peer, and either scheme has to be
  // named: 'self' is the app's origin, never the server's.
  for (const scheme of ["http:", "https:"]) {
    assert(
      media.split(/\s+/).includes(scheme),
      `media-src does not name ${scheme}: ${media}`,
    );
  }
});

test("every i18n catalogue key is referenced by some source", async () => {
  // The catalogue test (shared/i18n_test.ts) proves the entries are
  // complete and translated; nothing proves they are still used, so a key
  // whose last caller was deleted outlives it silently. Keys are only ever
  // passed as quoted literals (`t("…")`, `translate(locale, "…")`), which is
  // what this search relies on.
  const sources: string[] = [];
  for (const [path, text] of await sourceTexts()) {
    if (!path.startsWith("packages/") && !path.startsWith("scripts/")) {
      continue;
    }
    if (!path.endsWith(".ts") && !path.endsWith(".tsx")) continue;
    // The catalogue itself must not count as a usage.
    if (path.startsWith("packages/core/shared/i18n/")) continue;
    sources.push(text);
  }
  assert(sources.length > 300, `only ${sources.length} sources were read`);

  const haystack = sources.join("\n");
  const unused = Object.keys(messages).filter(
    (key) => !haystack.includes(`"${key}"`),
  );
  assertEquals(
    unused,
    [],
    `i18n keys with no caller (delete them): ${unused.join(", ")}`,
  );
});

/** Resolve a relative specifier against the importing file's directory,
 * yielding a repo-relative path with the extension the resolved file has. */
function resolvePath(dir: string, specifier: string): string {
  const segments: string[] = [];
  for (const segment of `${dir}/${specifier}`.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  const resolved = segments.join("/");
  return /\.tsx?$/.test(resolved) ? resolved : `${resolved}.ts`;
}

test("every export of the core barrel is imported by a consumer", async () => {
  // The barrel is the package's public surface, and a name nothing imports
  // is a false claim about the API: it makes the dependency direction
  // unreadable (which of these does the server actually use?) and turns an
  // internal change into a public one. This check reads the barrel and the
  // import statements that name it, so the two cannot drift.
  const texts = await sourceTexts();
  const barrelPath = "packages/core/mod.ts";
  const barrel = texts.get(barrelPath);
  assert(barrel !== undefined, "the core barrel was not read");

  const exported = new Set<string>();
  for (const block of barrel.matchAll(
    /export\s+(?:type\s+)?\{([\s\S]*?)\}\s+from/g,
  )) {
    for (const part of (block[1] ?? "").split(",")) {
      const text = part.trim().replace(/^type\s+/, "");
      if (text === "") continue;
      const name =
        text
          .split(/\s+as\s+/)
          .pop()
          ?.trim() ?? "";
      if (/^[A-Za-z0-9_]+$/.test(name)) exported.add(name);
    }
  }
  assert(exported.size > 80, `only ${exported.size} names in the barrel`);

  const used = new Set<string>();
  for (const [path, text] of texts) {
    if (path === barrelPath) continue;
    if (!path.endsWith(".ts") && !path.endsWith(".tsx")) continue;
    if (!path.startsWith("packages/") && !path.startsWith("scripts/")) {
      continue;
    }
    // A name is used when someone imports it THROUGH the barrel: the package
    // name from outside, or a relative specifier that resolves to this file
    // (core's own tests read their fixtures that way; a script reaches it as
    // `../packages/core/mod.ts`). Resolving the specifier rather than matching
    // its spelling is what keeps a third spelling from going unnoticed.
    const dir = path.slice(0, path.lastIndexOf("/"));
    for (const block of text.matchAll(
      /(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"([^"]+)"/g,
    )) {
      const specifier = block[2] ?? "";
      const reachesBarrel =
        specifier === "@lumisca/core" ||
        (!specifier.startsWith("@") &&
          !specifier.startsWith("node:") &&
          !specifier.startsWith("jsr:") &&
          !specifier.startsWith("npm:") &&
          !specifier.startsWith("http") &&
          !/^\w+:/.test(specifier) &&
          resolvePath(dir, specifier) === barrelPath);
      if (!reachesBarrel) continue;
      for (const part of (block[1] ?? "").split(",")) {
        const name = (
          part
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)[0] ?? ""
        ).trim();
        if (/^[A-Za-z0-9_]+$/.test(name)) used.add(name);
      }
    }
    // The web package reaches domain types through one namespace import.
    if (/import\s+type\s+\*\s+as\s+core\s+from\s+"@lumisca\/core"/.test(text)) {
      for (const match of text.matchAll(/\bcore\.([A-Za-z0-9_]+)/g)) {
        used.add(match[1]!);
      }
    }
  }

  const unused = [...exported].filter((name) => !used.has(name)).sort();
  assertEquals(
    unused,
    [],
    `core barrel exports nothing imports (delete them): ${unused.join(", ")}`,
  );
});

test("the design documents only name files that exist", async () => {
  // A document that names a file the repository moved away is worse than no
  // reference: the reader trusts it and looks in the wrong place (both docs
  // pointed at `agent/context-compaction.ts` after it moved to `ai/`). Each
  // `*.ts`-style path in backticks is resolved against the directories the
  // docs actually address, so a rename fails here.
  const texts = await sourceTexts();
  const roots = [
    "",
    "packages/core",
    "packages/core/ai",
    "packages/core/agent",
    "packages/core/tools",
    "packages/core/tools/host",
    "packages/core/session",
    "packages/core/shared",
    "packages/core/shared/i18n",
    "packages/core/vm",
    "packages/core/stella",
    "packages/core/computer",
    "packages/core/computer/portal",
    "packages/core/mcp",
    "packages/core/models",
    "packages/core/websearch",
    "packages/core/skills",
    "packages/core/plugins",
    "packages/core/db",
    "packages/core/routine",
    "packages/core/safety",
    "packages/core/workspace",
    "packages/core/browser",
    "packages/core/domain",
    "packages/core/services",
    "packages/core/modes",
    "packages/core/pdf",
    "packages/server",
    "packages/server/routes",
    "packages/server/update",
    "packages/server/systemd",
    "packages/web/src",
    "packages/web/src/components",
    "packages/web/src/components/settings",
    "packages/web/src/components/chat",
    "packages/web/src/components/stella",
    "packages/web/src/hooks",
    "packages/web/src/styles",
    "packages/desktop",
    "packages/desktop/src-tauri",
    "packages/desktop/src-tauri/src",
    "packages/browser-rpc",
    "packages/browser-rpc/src",
    "scripts",
  ];
  const missing: string[] = [];
  for (const doc of ["ARCHITECTURE.md", "AGENTS.md"]) {
    const text = texts.get(doc);
    assert(text !== undefined, `${doc} was not read`);
    const refs = new Set(
      [
        ...text.matchAll(/`([A-Za-z0-9_./-]+\.(?:ts|tsx|rs|css|yml|toml))`/g),
      ].map((match) => match[1]!),
    );
    for (const ref of refs) {
      if (roots.some((root) => fileExistsAt(root, ref))) continue;
      missing.push(`${doc}: ${ref}`);
    }
  }
  assertEquals(
    missing,
    [],
    `the documents name files that do not exist: ${missing.join(", ")}`,
  );
});

/** Whether `ref` names a file under `root` (the docs address files from a
 * handful of package directories, not from the repository root alone). */
function fileExistsAt(root: string, ref: string): boolean {
  const prefix = root === "" ? "" : `${root}/`;
  try {
    fsSync.statSync(new URL(`${prefix}${ref}`, ROOT));
    return true;
  } catch {
    return false;
  }
}

test("the core's own modules form a DAG", async () => {
  // A cycle between modules is a cycle between their responsibilities: two
  // areas that each need the other are one area, or a seam is missing. The
  // graph is read from the import statements, so a new edge is checked the
  // moment it is written.
  //
  // Type-only edges count too. They cost nothing at run time, but they are
  // what made `shared/` (bundled into the browser) depend on the SQLite-backed
  // stella repo, and nothing noticed until the type was needed as a value.
  const texts = await sourceTexts();
  const files = [...texts.keys()].filter(
    (path) =>
      path.startsWith("packages/core/") &&
      (path.endsWith(".ts") || path.endsWith(".tsx")) &&
      !path.includes("_test.") &&
      path !== "packages/core/mod.ts",
  );
  const known = new Set(files);

  function resolve(from: string, specifier: string): string | undefined {
    if (!specifier.startsWith(".")) return undefined;
    const segments: string[] = [];
    for (const segment of `${from}/${specifier}`.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") segments.pop();
      else segments.push(segment);
    }
    const path = segments.join("/");
    for (const candidate of [`${path}.ts`, `${path}.tsx`, path]) {
      if (known.has(candidate)) return candidate;
    }
    return undefined;
  }

  const graph = new Map<string, string[]>();
  for (const path of files) {
    const deps: string[] = [];
    const source = texts.get(path) ?? "";
    for (const match of source.matchAll(
      /(?:import|export)([^;]*?)from\s*"(\.[^"]+)"/g,
    )) {
      // A type-only import is erased: it cannot form a runtime cycle, and the
      // split of ai/types.ts makes the type modules point at one another.
      const declaration = match[0];
      const names =
        declaration
          .match(/\{([^}]*)\}/)?.[1]
          ?.split(",")
          .map((name) => name.trim())
          .filter(Boolean) ?? [];
      const typeOnly =
        /^(?:import|export)\s+type\b/.test(declaration) ||
        (names.length > 0 && names.every((name) => name.startsWith("type ")));
      if (typeOnly) continue;
      const target = resolve(path.slice(0, path.lastIndexOf("/")), match[2]!);
      if (target !== undefined) deps.push(target);
    }
    graph.set(path, deps);
  }

  // Tarjan: every strongly connected component with more than one member is a
  // cycle.
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  let next = 0;
  const visit = (node: string) => {
    index.set(node, next);
    low.set(node, next);
    next++;
    stack.push(node);
    onStack.add(node);
    for (const dep of graph.get(node) ?? []) {
      if (!index.has(dep)) {
        visit(dep);
        low.set(node, Math.min(low.get(node)!, low.get(dep)!));
      } else if (onStack.has(dep)) {
        low.set(node, Math.min(low.get(node)!, index.get(dep)!));
      }
    }
    if (low.get(node) === index.get(node)) {
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
      } while (member !== node);
      if (component.length > 1) cycles.push(component.sort());
    }
  };
  for (const path of files) if (!index.has(path)) visit(path);

  assertEquals(
    cycles.map((cycle) => cycle.join(" ⇄ ")),
    [],
    "modules that depend on each other (join them, or add the missing seam)",
  );
});

/** Test-only packages must not be reachable from production code. A
 * production install would then fail to resolve a module the server imports,
 * and the failure would appear at release time rather than here. */
test("production modules do not import devDependencies", () => {
  const manifest = JSON.parse(
    fsSync.readFileSync(new URL("package.json", ROOT), "utf8"),
  ) as { devDependencies?: Record<string, string> };
  const dev = Object.keys(manifest.devDependencies ?? {});
  const problems: string[] = [];
  const walk = (dir: URL): void => {
    for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const child = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(entry.name)) continue;
      if (entry.name.includes("_test.")) continue;
      if (entry.name === "api-test-utils.ts") continue;
      const text = fsSync.readFileSync(child, "utf8");
      for (const match of text.matchAll(
        /(?:from\s+|import\s*\(\s*)"([^"]+)"/g,
      )) {
        const specifier = match[1]!;
        const hit = dev.find(
          (name) => specifier === name || specifier.startsWith(name + "/"),
        );
        if (hit !== undefined) {
          problems.push(
            `${entry.name} imports ${hit} (a devDependency) at ${child.pathname}`,
          );
        }
      }
    }
  };
  walk(new URL("packages/", ROOT));
  assertEquals(problems, []);
});

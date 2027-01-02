import { test } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import { THEME_COLORS } from "@lumisca/core/shared";
import { assert, assertEquals } from "@std/assert";

/**
 * Guards for the design tokens (styles/tokens.css). Both bugs these catch are
 * invisible in a single theme: a token that only one theme block declares
 * keeps the other theme's value there (the dark theme used to draw its
 * selected tab with a light theme's white card), and a variable reference
 * that resolves nowhere silently falls back to a hardcoded color (the peer
 * status dots asked for a green and a red token that were never declared).
 */

interface Block {
  selector: string;
  /** The custom properties the block declares (`--x: ...`). */
  tokens: string[];
}

/** Split a stylesheet into its top-level rule blocks, ignoring comments. */
function blocks(css: string): Block[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => {
    const [, selector = "", body = ""] = match;
    return {
      selector: selector.trim(),
      tokens: [...body.matchAll(/(--[a-z0-9-]+)\s*:/g)].map(
        (token) => token[1] ?? "",
      ),
    };
  });
}

/** The files under `src` that can carry a design token: the stylesheets and
 * the components (their inline styles use the same variables). */
async function* sourceFiles(dir: URL): AsyncGenerator<URL> {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      yield* sourceFiles(new URL(`${entry.name}/`, dir));
    } else if (/\.(css|ts|tsx)$/.test(entry.name)) {
      yield new URL(entry.name, dir);
    }
  }
}

/** The token names a stylesheet or component references in a variable. */
function referenced(css: string): string[] {
  return [...css.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map(
    (match) => match[1] ?? "",
  );
}

test("both theme blocks declare the same tokens", async () => {
  const css = await fsp.readFile(
    new URL("./styles/tokens.css", import.meta.url),
    "utf8",
  );
  const themed = new Map<string, string[]>();
  for (const block of blocks(css)) {
    // The accent preset blocks pair a theme with an accent value; they
    // override four tokens and are not the two base themes.
    if (block.selector.includes("data-accent")) continue;
    const theme = block.selector.match(/data-theme="([^"]+)"/)?.[1];
    if (theme) themed.set(theme, block.tokens);
  }
  assertEquals(
    [...themed.keys()].sort(),
    ["dark", "light"],
    "tokens.css must carry a dark and a light theme block",
  );
  const dark = new Set(themed.get("dark"));
  const light = new Set(themed.get("light"));
  assertEquals(
    [...light].filter((token) => !dark.has(token)).sort(),
    [],
    "declared by the light theme but not by the dark one",
  );
  assertEquals(
    [...dark].filter((token) => !light.has(token)).sort(),
    [],
    "declared by the dark theme but not by the light one",
  );
  // Light is the default theme: it applies before the client sets data-theme.
  assertEquals(
    blocks(css).some(
      (block) =>
        block.selector.includes(":root") &&
        block.selector.includes('data-theme="light"'),
    ),
    true,
    "the light theme block must also match :root",
  );
});

test("every token reference resolves", async () => {
  const tokensCss = await fsp.readFile(
    new URL("./styles/tokens.css", import.meta.url),
    "utf8",
  );
  const declared = new Set(blocks(tokensCss).flatMap((block) => block.tokens));
  const missing = new Set<string>();
  for await (const file of sourceFiles(new URL("./", import.meta.url))) {
    if (file.pathname.endsWith("styles/tokens.css")) continue;
    for (const token of referenced(await fsp.readFile(file, "utf8"))) {
      if (!declared.has(token)) missing.add(token);
    }
  }
  assertEquals(
    [...missing].sort(),
    [],
    "referenced by the web UI but not declared in styles/tokens.css",
  );
});

/** One rule of a stylesheet, with the media query it sits in. */
interface CssRule {
  selector: string;
  body: string;
  /** The `@media` prelude the rule sits in, `null` for a top-level rule. */
  media: string | null;
}

/** Split a stylesheet into its rules, keeping the `@media` prelude each one
 * sits in. The `blocks` helper above cannot do this: it matches innermost
 * braces, so a rule inside a media query loses the query. Comments are
 * dropped first (a commented-out rule must not count), and nested rules are
 * attributed to the innermost at-rule — which is what the tests below need to
 * tell "hidden on a desktop, revealed on hover" from "hidden on a phone". */
function cssRules(css: string): CssRule[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];
  // The at-rule preludes (e.g. `@media (...)`) currently open.
  const atRules: string[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "{") {
      const prelude = source.slice(start, i).trim();
      if (prelude.startsWith("@")) {
        atRules.push(prelude);
      } else {
        // A plain rule: its body holds declarations, so the next `}` closes
        // it (one level deep is all the sheets use).
        const end = source.indexOf("}", i);
        if (end === -1) break;
        rules.push({
          selector: prelude,
          body: source.slice(i + 1, end),
          media: atRules.find((at) => at.startsWith("@media")) ?? null,
        });
        i = end;
      }
      start = i + 1;
    } else if (char === "}") {
      atRules.pop();
      start = i + 1;
    }
  }
  return rules;
}

/** The elements a hover rule reveals: the last compound selector of each
 * comma-separated part (`...:hover .x` reveals `.x`). */
function revealed(selector: string): string[] {
  return selector
    .split(",")
    .map((part) => {
      const compounds = part.trim().split(/\s+/);
      return compounds[compounds.length - 1] ?? "";
    })
    .filter((compound) => compound !== "");
}

/** The stylesheets under `styles/`, in cascade order. */
async function* styleSheets(): AsyncGenerator<[string, string]> {
  for await (const file of sourceFiles(new URL("./styles/", import.meta.url))) {
    if (!file.pathname.endsWith(".css")) continue;
    yield [
      file.pathname.split("/styles/")[1] ?? file.pathname,
      await fsp.readFile(file, "utf8"),
    ];
  }
}

test("width breakpoints are the documented two", async () => {
  // The narrow-viewport rules are split across the part sheets, so a fourth
  // value would silently fragment the layout. The documented list is in
  // styles/tokens.css (and styles/README.md).
  const used = new Map<string, Set<string>>();
  for await (const [name, css] of styleSheets()) {
    for (const match of css.matchAll(/@media[^{]*max-width:\s*(\d+)px/g)) {
      const width = `${match[1]}px`;
      const files = used.get(width) ?? new Set<string>();
      files.add(name);
      used.set(width, files);
    }
  }
  assertEquals(
    [...used.keys()].sort(),
    ["600px", "900px"],
    `used by: ${[...used.entries()]
      .map(([width, files]) => `${width} (${[...files].sort().join(", ")})`)
      .join("; ")}`,
  );
});

/** The `@media` preludes of a sheet, in source order (one entry per rule, so
 * a block with several selectors repeats several times). */
function mediaOrder(css: string): string[] {
  return cssRules(css)
    .map((rule) => rule.media)
    .filter((media): media is string => media !== null);
}

test("a phone's rules win over a touch device's", async () => {
  // A phone is both narrow and a coarse pointer, so both blocks apply. The
  // cascade decides with equal specificity: the later rule wins. The phone
  // rules therefore have to be the LAST of the two in every sheet they share
  // with the touch rules — otherwise the touch value silently replaces the
  // larger one written for the phone, and the ergonomics tuning does nothing
  // exactly where it was meant to be used (chat.css's message actions did).
  //
  // A sheet may open one phone block early (the one that restructures the
  // layout) and write the ergonomics in a second block at the end; the check
  // is about the two sets, not about a single block each.
  const offenders: string[] = [];
  for await (const [name, css] of styleSheets()) {
    const order = mediaOrder(css);
    const lastOf = (needle: string): number => {
      for (let i = order.length - 1; i >= 0; i--) {
        if (order[i]!.includes(needle)) return i;
      }
      return -1;
    };
    const lastPhone = lastOf("max-width: 600px");
    const lastTouch = lastOf("hover: none");
    if (lastPhone === -1 || lastTouch === -1) continue;
    if (lastPhone < lastTouch) {
      offenders.push(
        `${name}: the last phone block is above the last touch block`,
      );
    }
  }
  assertEquals(
    offenders.sort(),
    [],
    "the phone rules would be overridden by the touch rules",
  );
});

test("hover-only affordances stay visible on touch", async () => {
  // A touch screen never fires :hover, so anything a hover rule reveals
  // (opacity 0 / visibility hidden at rest) is unreachable there unless a
  // touch media query keeps it visible. The rewind buttons of a user message
  // and the workspace row's edit/delete actions were both in that state.
  const missing: string[] = [];
  for await (const [name, css] of styleSheets()) {
    const rules = cssRules(css);
    const hidden = rules
      .filter(
        (rule) =>
          rule.media === null &&
          /(opacity|visibility):\s*(0|hidden)/.test(rule.body),
      )
      .map((rule) => rule.selector);
    const hoverRevealed = new Set(
      rules
        .filter(
          (rule) =>
            rule.media === null &&
            rule.selector.includes(":hover") &&
            /(opacity:\s*1|visibility:\s*visible)/.test(rule.body),
        )
        .flatMap((rule) => revealed(rule.selector)),
    );
    for (const selector of hidden) {
      // Hidden for another reason (a keyboard-only input, a JS-toggled
      // class): only the hover-revealed ones have to be covered.
      if (!hoverRevealed.has(selector)) continue;
      const covered = rules.some(
        (rule) =>
          rule.media?.includes("hover: none") === true &&
          revealed(rule.selector).includes(selector) &&
          /(opacity:\s*1|visibility:\s*visible)/.test(rule.body),
      );
      if (!covered) missing.push(`${name}: ${selector}`);
    }
  }
  assertEquals(
    missing.sort(),
    [],
    "revealed by :hover but nothing shows them on a touch screen",
  );
});

test("the app height follows the visual viewport", async () => {
  // The app is sized by the token (itself the dynamic viewport height) and
  // refined by useAppHeight; a hardcoded height here would put the composer
  // back behind the software keyboard.
  const layout = await fsp.readFile(
    new URL("./styles/layout.css", import.meta.url),
    "utf8",
  );
  assertEquals(
    /\.app\s*\{[^}]*height:\s*var\(--app-height\)/.test(layout),
    true,
    "styles/layout.css must size .app from --app-height",
  );
  const tokens = await fsp.readFile(
    new URL("./styles/tokens.css", import.meta.url),
    "utf8",
  );
  assertEquals(
    /--app-height:\s*\S+/.test(tokens),
    true,
    "--app-height must be declared in styles/tokens.css",
  );
});

test("the page itself never scrolls", async () => {
  // Regression: html/body had no overflow, so an app root a hair taller than
  // the window scrolled the WHOLE UI — the sidebar and title bar slid away
  // from a conversation pane that was already scrolling on its own. Every
  // scrolling surface here is an inner element; the document is the window.
  const base = await fsp.readFile(
    new URL("./styles/base.css", import.meta.url),
    "utf8",
  );
  const rule = /html,\s*body\s*\{([^}]*)\}/.exec(base);
  assertEquals(rule !== null, true, "styles/base.css must style html and body");
  const body = rule![1]!;
  assertEquals(
    /overflow:\s*hidden/.test(body),
    true,
    "html/body must clip: nothing outside the app root may scroll the page",
  );
});

test("corners come from the radius ramp", async () => {
  // The shape of the UI is the radius steps, so a sheet that writes its own
  // pixel value quietly reintroduces the small, square-cornered look the
  // ramp replaced (58 rules once carried a literal 4px). Only the ramp, a
  // reset, and a full circle (a dot, a round icon, a slider knob) are
  // allowed.
  const allowed = new Set([
    "var(--radius-xs)",
    "var(--radius-sm)",
    "var(--radius)",
    "var(--radius-lg)",
    "var(--radius-xl)",
    "var(--radius-bubble)",
    "var(--radius-pill)",
  ]);
  const offenders: string[] = [];
  for await (const [name, css] of styleSheets()) {
    for (const rule of cssRules(css)) {
      for (const match of rule.body.matchAll(/border-radius:\s*([^;]+);/g)) {
        const value = (match[1] ?? "").trim();
        // A shorthand naming one to four corners of the ramp (the bottom
        // edge of a menu, a blockquote's outer side) is still the ramp.
        const parts = value
          .split(/\s+/)
          .filter((part) => part !== "0" && !allowed.has(part));
        if (parts.length > 0 && value !== "50%") {
          offenders.push(`${name}: ${rule.selector} { ${value} }`);
        }
      }
    }
  }
  assertEquals(
    offenders.sort(),
    [],
    "border-radius values outside the documented ramp",
  );
});

test("the machine's screen canvas is left to noVNC to size", () => {
  // Regression: the pane stretched the canvas with `width/height: 100%
  // !important`. noVNC divides every pointer coordinate by the scale it
  // derived from its own `NNNpx` inline size, so the override made the
  // picture look right and the input land elsewhere — a click at the pane's
  // centre reached the machine's bottom edge, and the screen read as
  // unresponsive. Sizing is the client's, not the stylesheet's.
  const css = fsSync.readFileSync(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selector = "", body = ""] = match;
    if (!selector.includes("stella-pane-screen")) continue;
    if (!selector.includes("canvas")) continue;
    assertEquals(
      /(width|height)\s*:/.test(body),
      false,
      `the canvas must keep its own size, but the rule sets one: ${body}`,
    );
  }
});

test("the asleep pane's wake button is not covered by its note", async () => {
  // Regression: `.stella-pane-note` fills the body, because while the screen
  // connects it is what covers the black box. The asleep state reuses that
  // class and puts the wake button beside the note, so the note lay over the
  // button and the one control that wakes the machine could not be pressed.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rule = /\.stella-pane-asleep \.stella-pane-note \{([^}]*)\}/.exec(css);
  assertEquals(
    rule !== null,
    true,
    "the asleep note must give its overlay back",
  );
  assertEquals(
    /position: static/.test(rule![1]!),
    true,
    "the asleep note must sit in the group's flow, above the wake button",
  );
});

/** The elements a rule animates, as the last compound of each selector: the
 * part that names the ELEMENT (`[data-enter] .msg.user` animates `.msg.user`,
 * the thing that moves; the gate in front of it is not an element of its
 * own). Used to match an animated rule against its reduced-motion override,
 * which names the element without the gate. */
function animatedTargets(selector: string): string[] {
  return selector
    .split(",")
    .map((part) => {
      const compounds = part.trim().split(/\s+/);
      return (compounds[compounds.length - 1] ?? "").replace(
        /\[data-[a-z-]+(\]|=[^\]]*\])$/,
        "",
      );
    })
    .filter((target) => target !== "");
}

test("every animation has a reduced-motion override", () => {
  // Reduced motion is a promise about the whole app, and it was being kept
  // one sheet at a time: five selectors (the model popover, the settings
  // select, the connection picker, the server-down banner, the agent's
  // working dot) animated at full strength while everything around them
  // stopped. A sheet cannot enforce that on another one, so the check lives
  // here, over all of them.
  const overrides = new Set<string>();
  const collect = (css: string) => {
    const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const [, selector = ""] = match;
      for (const target of animatedTargets(selector)) overrides.add(target);
    }
  };
  // Only the reduce block counts, and only its animation/transition rules —
  // a selector merely mentioned elsewhere (a comment, another property) is
  // not an override.
  const reduced = fsSync.readFileSync(
    new URL("./styles/reduced-motion.css", import.meta.url),
    "utf8",
  );
  const start = reduced.indexOf("@media (prefers-reduced-motion: reduce)");
  collect(start === -1 ? "" : reduced.slice(start));
  overrides.delete("from");
  overrides.delete("to");

  const missing: string[] = [];
  for (const [name, css] of styleSheetsSync()) {
    if (name === "reduced-motion.css") continue;
    const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const [, selector = "", body = ""] = match;
      if (!/(^|[;\s])animation(-name)?\s*:/.test(body)) continue;
      for (const target of animatedTargets(selector)) {
        if (!overrides.has(target)) missing.push(`${name}: ${target}`);
      }
    }
  }
  assertEquals(
    [...new Set(missing)].sort(),
    [],
    "animated but not covered by reduced-motion.css",
  );
});

test("transitions name their properties and use the motion tokens", async () => {
  // Two rules of the motion contract (styles/README.md): `transition: all`
  // tracks properties nobody chose, and a literal duration or easing forks
  // the scale the tokens define — the app had 30 of them, all slightly
  // different (`120ms ease`, `140ms ease`, `0.15s`).
  const offenders: string[] = [];
  for await (const [name, css] of styleSheets()) {
    const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const [, selector = "", body = ""] = match;
      const transition = body.match(/(^|[;\s])(transition)\s*:\s*([^;]+);/);
      if (transition === null) continue;
      const value = transition[3] ?? "";
      if (/\ball\b/.test(value)) {
        offenders.push(`${name}: ${selector.trim()} uses ` + `transition: all`);
        continue;
      }
      // A duration or an easing written out instead of read from the tokens.
      // The token NAMES contain "ease", so they are removed before looking
      // for a literal one.
      const literal = value.replace(/var\(\s*--[a-z0-9-]+\s*\)/g, "");
      if (
        /\b\d+(\.\d+)?m?s\b/.test(literal) ||
        /\b(ease|linear)\b/.test(literal)
      ) {
        offenders.push(
          `${name}: ${selector.trim()} { transition: ${value.trim()} }`,
        );
      }
    }
  }
  assertEquals(offenders.sort(), [], "transitions outside the motion tokens");
});

/** The part sheets read synchronously (styles_test's helpers above are
 * async generators, and a test may not await inside a sync helper). */
function styleSheetsSync(): [string, string][] {
  const dir = new URL("./styles/", import.meta.url);
  const sheets: [string, string][] = [];
  for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".css")) continue;
    sheets.push([
      entry.name,
      fsSync.readFileSync(new URL(entry.name, dir), "utf8"),
    ]);
  }
  return sheets;
}

test("a card's action lines up with the plain cards around it", async () => {
  // Regression: a registry entry (settings → 接続先サーバー) drew its own
  // padded box instead of using the card's padding, so the 表示 buttons in
  // the column sat a few pixels apart from each other.
  const settings = await fsp.readFile(
    new URL("./styles/settings.css", import.meta.url),
    "utf8",
  );
  assertEquals(
    /\.setting-card-stack\s*\{[^}]*flex-direction:\s*column/.test(settings),
    true,
    ".setting-card-stack must stack its rows",
  );
  // The row keeps the card's own padding: it must not add padding of its own,
  // which is what put the action out of line.
  const row = /\.setting-card-row\s*\{([^}]*)\}/.exec(settings);
  assertEquals(row !== null, true, ".setting-card-row must exist");
  assertEquals(
    /padding/.test(row![1]!),
    false,
    ".setting-card-row must not set its own padding",
  );
  // The action keeps its width: a long name shrinks, the button never does.
  assertEquals(
    /\.setting-card-action\s*\{[^}]*flex:\s*none/.test(settings),
    true,
    ".setting-card-action must not shrink",
  );
});

test("the progress rows stay in the composer's column", async () => {
  // Regression: the progress stack (todo, tasks, background) was a
  // fixed card stack in the window's top-right corner — the same corner the
  // desktop title bar opens the connection picker's menu in. The two drew
  // over each other and whichever came last took the click, so the plan
  // covered the server list. The rows now sit in the input area's own
  // column, where nothing can be stacked on them; this test fails if one
  // goes back to floating over the page.
  const css = await fsp.readFile(
    new URL("./styles/side-panels.css", import.meta.url),
    "utf8",
  );
  const rule = /\.progress-panels\s*\{([^}]*)\}/.exec(css);
  assertEquals(rule !== null, true, ".progress-panels must be styled");
  assertEquals(
    /position\s*:\s*(fixed|absolute)/.test(rule![1]!),
    false,
    "the progress rows must not be taken out of the input area's flow",
  );
  // The panels themselves are rows, not floating faces: a fixed position
  // anywhere in this sheet's progress block brings the overlap back.
  const block = css.slice(
    css.indexOf(".progress-panels"),
    css.indexOf(".question-panel"),
  );
  assertEquals(
    /\bposition\s*:\s*(fixed|absolute)/.test(block),
    false,
    "a progress row must not position itself over the page",
  );
  // They share the composer's width so the column reads as one control.
  assertEquals(
    /max-width:\s*880px/.test(rule![1]!),
    true,
    ".progress-panels must keep the composer's width",
  );
});

test("every class a stylesheet defines is referenced somewhere", async () => {
  // The other direction of the token check: a rule nothing writes is dead
  // weight that reads as a live contract. `.input-hint` and
  // `.model-pref-panel` had accumulated exactly that way.
  //
  // The check is deliberately about WHOLE tokens, not `className="…"`: many
  // classes are composed at run time (`\`mp-${kind}\``, a state suffix on a
  // base, a test's own fixture), so a literal search would report hundreds of
  // live classes as dead. What it catches is a class no source mentions at
  // all — which is what a renamed or abandoned rule looks like.
  const sheets = new Map<string, string>();
  const sources: string[] = [];
  for await (const url of sourceFiles(new URL("./", import.meta.url))) {
    const text = await fsp.readFile(url, "utf8");
    if (url.pathname.endsWith(".css")) sheets.set(url.pathname, text);
    else sources.push(text);
  }
  assertEquals(sheets.size > 10, true, "the stylesheets were not read");
  const haystack = sources.join("\n");

  /** Classes a component builds by concatenation: `Panel.tsx` writes
   * `${kind}-header` for four kinds, so `.todo-panel-header` is real without
   * ever appearing as a literal. The list is the SHAPE, not the names, so a
   * new kind needs no edit here. */
  const COMPOSED = /-(header|title|detail|summary|body)$/;
  const COMPOSED_PREFIXES = ["todo", "task", "background"];

  const missing: string[] = [];
  for (const [path, css] of sheets) {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const classes = new Set(
      [...stripped.matchAll(/\.([a-z][a-z0-9-]*)/g)].map((m) => m[1]!),
    );
    for (const name of classes) {
      if (
        COMPOSED.test(name) &&
        COMPOSED_PREFIXES.some((prefix) => name.startsWith(`${prefix}-panel`))
      ) {
        continue;
      }
      // Any appearance of the name as a whole word counts: a className, a
      // template-literal segment, a state suffix, a test's assertion.
      if (new RegExp(`(^|[^a-z0-9-])${name}([^a-z0-9-]|$)`).test(haystack)) {
        continue;
      }
      missing.push(`${path.split("/").pop()}: .${name}`);
    }
  }
  assertEquals(
    missing.sort(),
    [],
    "stylesheet rules nothing references (delete them, or fix the name):\n" +
      missing.sort().join("\n"),
  );
});

test("the composer draws one frame, and its buttons are one size", async () => {
  // Three rules a reader sees at once. Each was wrong in a way a screenshot
  // shows and a type check does not:
  //
  // - the field drew its own border once it took focus, so the capsule
  //   around it had a box drawn inside it;
  // - the attach control sat with the send buttons, on the far side of the
  //   field from where the writing starts;
  // - the stop and send buttons carried one glyph each but were as wide as
  //   their padding made them, so they were not square.
  const css = await fsp.readFile(
    new URL("./styles/composer.css", import.meta.url),
    "utf8",
  );

  // The field keeps no frame of its own, in either focus state.
  const field =
    /\.input-box,\n\.input-box:focus,\n\.input-box:focus-visible \{([^}]*)\}/;
  const fieldBlock = field.exec(css);
  assertEquals(fieldBlock !== null, true, "the field's rule must cover focus");
  assertEquals(
    /border:\s*none/.test(fieldBlock![1]!),
    true,
    "the field must not draw a border",
  );
  assertEquals(
    /outline:\s*none/.test(fieldBlock![1]!),
    true,
    "the field must not draw an outline",
  );

  // The attach control belongs to the field's row.
  const wrap = /\.input-box-wrap \{([^}]*)\}/.exec(css);
  assertEquals(wrap !== null, true, ".input-box-wrap must exist");
  assertEquals(
    /display:\s*flex/.test(wrap![1]!),
    true,
    "the attach control must sit beside the field, not in the action row",
  );
  assertEquals(
    /\.input-attach \{([^}]*)\}/.exec(css) !== null,
    true,
    ".input-attach must be placed",
  );

  // The icon-only buttons are square, at one size.
  const actions =
    /\.input-actions \.btn:not\(\.btn-with-label\) \{([^}]*)\}/.exec(css);
  assertEquals(actions !== null, true, "the icon buttons need a shape rule");
  assertEquals(
    /aspect-ratio:\s*1/.test(actions![1]!),
    true,
    "a one-glyph button must be square",
  );

  // The attach control and the first line of the message share one centre.
  // They are two boxes side by side, so nothing lines them up on its own: the
  // button was pinned with a fixed `margin-top`, which is level at one of
  // the field's two font sizes and a few pixels off at the other (14px, or
  // 16px on a touch device).
  // The field now pads its top by the difference between the button's
  // square and its own line, and both numbers come from the same token.
  const attach = /\.input-attach \{([^}]*)\}/.exec(css);
  assertEquals(
    /height:\s*var\(--input-attach-size\)/.test(attach![1]!),
    true,
    "the attach button's square must come from the shared token",
  );
  assertEquals(
    /margin-top/.test(attach![1]!),
    false,
    "a fixed margin cannot follow the field's font size",
  );
  assertEquals(
    /padding:\s*calc\(\(var\(--input-attach-size\) - 1lh\) \/ 2\)/.test(
      fieldBlock![1]!,
    ),
    true,
    "the field must centre its first line in the attach button's square",
  );

  // 1lh resolves against the field's own font-size and line-height, so the
  // three size overrides need no second number to keep in step. They must
  // not replace the whole `padding` shorthand, though: that would drop the
  // derived top padding and put the drift back.
  const shorthand = cssRules(css).filter(
    (rule) =>
      rule.selector.includes(".input-box") &&
      /(^|[;{\s])padding:/.test(rule.body),
  );
  assertEquals(
    shorthand.map((rule) => rule.selector),
    [".input-box,\n.input-box:focus,\n.input-box:focus-visible"],
    "the field's other rules must set the sides, not the whole padding",
  );
});

test("a lent folder's frame survives the field taking focus", async () => {
  // While the user's own computer lends a folder, the capsule takes the
  // state colour and the line above it counts the folders (composer.css,
  // the lent folders block). Two things hold that together, and neither is
  // visible to a type check:
  //
  // - `.input-composer.sharing` and `.input-composer:focus-within` have the
  //   same specificity, so only the source order decides which colour wins.
  //   Written beside `.dragging` (above the focus rule), the orange fell
  //   back to --border-strong the moment the field took focus — exactly
  //   when the user starts typing into a conversation that can reach their
  //   disk.
  // - the line above must keep the composer's width, or the column reads as
  //   two unrelated controls instead of one.
  const css = await fsp.readFile(
    new URL("./styles/composer.css", import.meta.url),
    "utf8",
  );
  const focusAt = css.indexOf(".input-composer:focus-within {");
  const sharingAt = css.indexOf(".input-composer.sharing {");
  assertEquals(focusAt !== -1, true, "the composer's focus rule must exist");
  assertEquals(sharingAt !== -1, true, "the sharing rule must exist");
  assertEquals(
    sharingAt > focusAt,
    true,
    "the sharing rule must come after the focus rule (same specificity)",
  );
  const sharing = /\.input-composer\.sharing \{([^}]*)\}/.exec(css);
  assertEquals(
    /border-color:\s*var\(--share\)/.test(sharing![1]!),
    true,
    "the frame must take the share colour",
  );
  // Focus keeps its ring, and the ring keeps the colour: a loan does not end
  // because the user clicked the field.
  assertEquals(
    /\.input-composer\.sharing:focus-within \{[^}]*var\(--share-soft\)/.test(
      css,
    ),
    true,
    "the focused sharing state needs its own ring",
  );
  const notice = /\.share-notice \{([^}]*)\}/.exec(css);
  assertEquals(notice !== null, true, ".share-notice must be styled");
  assertEquals(
    /max-width:\s*880px/.test(notice![1]!),
    true,
    ".share-notice must keep the composer's width",
  );
});

test("the message field keeps one type size between the two views", async () => {
  // The new-session screen and a session both show the message field. Its
  // type used to differ by a step between them, so selecting a session (or
  // coming back to the new-session tab) resized the text the reader was
  // writing. The height still tells the two apart; the type does not.
  const css = await fsp.readFile(
    new URL("./styles/composer.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(css);
  const shared = rules.find((rule) =>
    rule.selector.includes(".input-box:focus-visible"),
  );
  assertEquals(shared !== undefined, true, "the shared field rule is missing");
  assertEquals(
    /font-size:\s*var\(--type-md\)/.test(shared!.body),
    true,
    "the message field must take the shared type size",
  );
  // `.large` may change the height and the line-height; a second font size
  // is what made the text jump.
  const large = rules.find((rule) => rule.selector === ".input-box.large");
  assertEquals(large !== undefined, true, ".input-box.large must exist");
  assertEquals(
    /(^|[;{\s])font-size:/.test(large!.body),
    false,
    ".input-box.large must not set its own font size",
  );
});

test("the message field keeps its 16px touch size while focused", async () => {
  // A phone and a touch device raise the field to 16px. The shared rule
  // writes its 14px under `.input-box:focus`, and a pseudo-class outranks
  // the bare class the media overrides use, so the field fell back to 14px
  // the moment it took focus. iOS Safari zooms a page whose focused field is
  // under 16px, so the text also jumped as the keyboard opened.
  const css = await fsp.readFile(
    new URL("./styles/composer.css", import.meta.url),
    "utf8",
  );
  const sized = cssRules(css).filter(
    (rule) =>
      rule.selector.includes(".input-box") &&
      /font-size:\s*var\(--type-touch\)/.test(rule.body),
  );
  assertEquals(sized.length > 0, true, "the 16px overrides are missing");
  for (const rule of sized) {
    assertEquals(
      rule.selector.includes(".input-box:focus"),
      true,
      `the focused field falls back to the shared size: ${rule.selector}`,
    );
  }
});

test("the composer field grows to twelve lines and then scrolls", async () => {
  // The field follows the message (hooks/useAutoGrow.ts writes its height
  // from `scrollHeight`) up to a ceiling the sheet owns. Two things break the
  // growth without breaking anything a type check sees: a fixed `height`
  // (the field never moves), and a ceiling in pixels (the two sizes the
  // field takes would each need their own number, and the new-session one
  // would keep a different idea of "too tall").
  const css = await fsp.readFile(
    new URL("./styles/composer.css", import.meta.url),
    "utf8",
  );
  const field = cssRules(css).filter((rule) =>
    rule.selector.includes(".input-box"),
  );
  const shared = field.find((rule) =>
    rule.selector.includes(".input-box:focus-visible"),
  );
  assertEquals(shared !== undefined, true, "the shared field rule is missing");
  const body = shared!.body;

  // The height comes from the content, never from the sheet.
  assertEquals(
    /(^|[;{\s])height:/.test(body),
    false,
    "a fixed height stops the field from following its text",
  );
  // At rest it is one line, not a fixed two-line box: the 48px floor kept
  // the composer open at two lines before the first key. `rows={1}` is what
  // makes an empty field measure one line in the first place.
  assertEquals(
    /min-height:\s*calc\(\s*1lh\s*\+/.test(body),
    true,
    "the field must start at one line",
  );
  assertEquals(
    /min-height:\s*48px/.test(body),
    false,
    "a fixed floor keeps the field taller than its line",
  );
  const component = await fsp.readFile(
    new URL("./components/Composer.tsx", import.meta.url),
    "utf8",
  );
  assert(
    component.includes("rows={1}"),
    "the field must ask for one row, or scrollHeight measures two",
  );
  // Twelve whole lines of the field's own type (`1lh` follows both font
  // sizes), plus the padding inside the border-box.
  assertEquals(
    /max-height:\s*min\(\s*calc\(\s*12lh\s*\+/.test(body),
    true,
    "the ceiling must be twelve lines of the field's own type",
  );
  // …and the screen, because the input area never takes height back from the
  // composer: an unbounded field on a short window (a phone with the
  // keyboard open) puts the send button outside the pane.
  assertEquals(
    /calc\(\s*var\(--app-height\)\s*\*\s*0\.45\s*\)/.test(body),
    true,
    "the ceiling must also answer to the window's height",
  );
  // Past the ceiling the field scrolls rather than growing, and the gutter is
  // reserved so the scrollbar cannot narrow the text into more lines.
  assertEquals(/overflow-y:\s*auto/.test(body), true, "it must scroll");
  assertEquals(
    /scrollbar-gutter:\s*stable/.test(body),
    true,
    "the scrollbar must not re-wrap the text",
  );
  assertEquals(/resize:\s*none/.test(body), true, "no drag handle");

  // The new-session field only raises the floor: the same ceiling applies,
  // and a drag handle would be undone by the next keystroke.
  const large = field.find((rule) => rule.selector === ".input-box.large");
  assertEquals(large !== undefined, true, ".input-box.large must exist");
  assertEquals(
    /max-height/.test(large!.body),
    false,
    ".input-box.large must take the shared ceiling, not its own",
  );
  assertEquals(
    /resize/.test(large!.body),
    false,
    ".input-box.large must not offer a resize handle",
  );
});

test("the machine's screen fills the window without reflowing it", async () => {
  // The pane grows from its column to the whole viewport. `position: fixed`
  // is what makes that possible without re-parenting the element (a new
  // parent would mount a new noVNC client and drop the connection), and
  // without reflowing the transcript behind it.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rule = /\.stella-pane\.fullscreen \{([^}]*)\}/.exec(css);
  assertEquals(rule !== null, true, ".stella-pane.fullscreen must exist");
  const body = rule![1]!;
  assertEquals(
    /position:\s*fixed/.test(body),
    true,
    "it must cover the window",
  );
  assertEquals(/inset:\s*0/.test(body), true, "it must reach every edge");
  // Its own frame goes away: a rounded, shadowed box inset from the edges is
  // a column, not a screen.
  assertEquals(/border:\s*none/.test(body), true, "no border in full screen");
  assertEquals(/border-radius:\s*0/.test(body), true, "no rounding");
  // The width is NOT transitioned: noVNC derives its scale from this box, so
  // an animated width would re-scale the streamed picture every frame.
  assertEquals(
    /transition:[^;]*width/.test(body),
    false,
    "the box must not animate its width",
  );
});

test("full screen leaves the title bar to grab the window", async () => {
  // The window is undecorated: the title bar is its drag strip and holds
  // the minimize, maximize and close buttons. A full-screen pane that
  // covered it left an app window that could not be moved or closed.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rule = /\.app\.desktop \.stella-pane\.fullscreen \{([^}]*)\}/.exec(css);
  assertEquals(rule !== null, true, "the desktop rule must exist");
  assertEquals(
    /top:\s*calc\(var\(--titlebar-inset\) \+ var\(--tab-height\)\)/.test(
      rule![1]!,
    ),
    true,
    "the pane must start below the title bar",
  );
});

test("a square phone can scroll the machine's pane", async () => {
  // A square phone is shorter than the hand-over's text and the picture
  // together. The pane's base rule keeps `overflow: hidden` (it is a
  // floating column elsewhere), and on the fixed phone sheet that clip left
  // the bottom of the picture unreachable. The pane therefore scrolls there,
  // the header sticks so the close button stays in reach, and the loans take
  // their own height instead of collapsing to zero under the overflowing
  // content.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const phone = (selector: string) =>
    cssRules(css)
      .filter(
        (rule) =>
          rule.media?.includes("max-width: 600px") === true &&
          rule.selector === selector,
      )
      .pop();
  const pane = phone(".stella-pane");
  assertEquals(pane !== undefined, true, "the pane needs a phone rule");
  assertEquals(
    /overflow-y:\s*auto/.test(pane!.body),
    true,
    "the pane must scroll on a phone",
  );
  assertEquals(
    /overscroll-behavior:\s*contain/.test(pane!.body),
    true,
    "scrolling the pane must not reach the page behind it",
  );
  const header = phone(".stella-pane-header");
  assertEquals(header !== undefined, true, "the header needs a phone rule");
  assertEquals(
    /position:\s*sticky/.test(header!.body),
    true,
    "the close button must stay reachable while the pane scrolls",
  );
  assertEquals(
    /top:\s*0/.test(header!.body),
    true,
    "the header sticks to the top of the pane",
  );
  const shares = phone(".stella-shares");
  assertEquals(shares !== undefined, true, "the loans need a phone rule");
  assertEquals(
    /flex:\s*none/.test(shares!.body),
    true,
    "the loans must keep their height under the overflowing content",
  );
});

test("a tablet keeps the machine's pane beside the conversation", async () => {
  // Regression: below the compact width the pane was stacked under the
  // conversation at 40vh. A 10-inch tablet held upright is 800-834px wide,
  // so it landed there: the 16:10 screen became a letterbox at the bottom,
  // and the information under it scrolled in a slot a few rows tall. The
  // list is a screen of its own at this width, which leaves the
  // conversation's row the whole window to share with the pane — the same
  // column a desktop window shows.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const tablet = cssRules(css).filter(
    (rule) => rule.media?.includes("max-width: 900px") === true,
  );
  const stella = tablet.filter((rule) => rule.selector === ".stella");
  assertEquals(
    stella.some((rule) => /flex-direction:\s*column/.test(rule.body)),
    false,
    "the pane must not stack under the conversation",
  );
  assertEquals(
    stella.some((rule) => /flex-direction:\s*row/.test(rule.body)),
    true,
    "the pane and the conversation share one row",
  );
  const pane = tablet.filter((rule) => rule.selector === ".stella-pane");
  assertEquals(
    pane.some((rule) => /(width:\s*100%|max-height:\s*40vh)/.test(rule.body)),
    false,
    "the pane keeps its column width and height on a tablet",
  );
});

test("the information panel's lower half scrolls as one column", async () => {
  // The pane used to scroll only the loans. The settings section lives under
  // them, and a second scroll area in a 240-560px column would make the
  // reader guess which one moves; the two sections share one scroll instead.
  // On a phone the pane itself scrolls, so the info area must not nest one.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(css);
  assertEquals(
    declarations(rules, ".stella-pane-info").get("overflow-y"),
    "auto",
    "the info area is the pane's scroll",
  );
  assertEquals(
    declarations(rules, ".stella-shares").get("flex"),
    "none",
    "the loans must not claim the scroll that the info area owns",
  );
  const phone = rules
    .filter(
      (rule) =>
        rule.media?.includes("max-width: 600px") === true &&
        rule.selector === ".stella-pane-info",
    )
    .pop();
  assertEquals(phone !== undefined, true, "the info area needs a phone rule");
  assertEquals(
    /overflow:\s*visible/.test(phone!.body),
    true,
    "the phone scrolls the pane, not the info area inside it",
  );
});

test("the pane's width follows its box, never the conversation", async () => {
  // The pane's width transition smooths a viewport resize. Its arrival and
  // departure are a margin animation in StellaPane: the pane's box keeps the
  // one width noVNC derives the picture's scale from, while the conversation's
  // right edge moves. A transition on the conversation's flex-basis cannot do
  // that — the property is `auto` in both states, and a browser cannot
  // interpolate auto.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const pane = /\.stella-pane \{([^}]*)\}/.exec(css);
  assertEquals(pane !== null, true, ".stella-pane must exist");
  assertEquals(
    /transition: width var\(--lum-dur-mid\)/.test(pane![1]!),
    true,
    "the pane must animate its width with the motion token",
  );
  const main = /\.stella-main \{([^}]*)\}/.exec(css);
  assertEquals(main !== null, true, ".stella-main must exist");
  assertEquals(
    /transition:/.test(main![1]!),
    false,
    "the conversation must follow the pane's margin, not a transition of its own",
  );
});

test("the conversation sheet clips instead of becoming a scroll container", async () => {
  // overflow: hidden still accepts programmatic scrolling: scrollIntoView from
  // the transcript scrolled .stella-main, hiding the search bar and leaving a
  // blank strip under the composer. clip does not make a scroll container.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const main = declarations(cssRules(css), ".stella-main");
  assertEquals(main.get("overflow"), "clip");
});

test("stella draws no conversation until an agent is picked", async () => {
  // With nobody picked the window holds one thing: the list. The sheet is not
  // drawn at all — an empty transcript, a placeholder above it and a disabled
  // send button all said "there is nothing here", three times, and the reader's
  // next move is the list's.
  //
  // The rule is top-level, not inside the compact block: this is a wide
  // window's layout too (it also happens to be what makes the list a screen of
  // its own below the breakpoint). A rule that only lived in the media query
  // would leave a desktop window showing an empty conversation beside the list.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(css);
  const hidden = rules.find(
    (rule) =>
      rule.selector === '.stella-shell[data-screen="list"] .stella' &&
      rule.media === null,
  );
  assertEquals(
    hidden !== undefined,
    true,
    "the conversation must be hidden at every width while nothing is picked",
  );
  assertEquals(/display:\s*none/.test(hidden!.body), true);

  // The list stands in the middle of the room the two columns share: half of
  // it, minus half of the list. `left`, not a `transform` — a transformed
  // element is a containing block, and the row's menu and the three agent
  // dialogs are `position: fixed` INSIDE the list: they would be placed against
  // its own box instead of the window.
  const centred = declarations(
    rules,
    '.stella-shell[data-screen="list"] .stella-sidebar',
  );
  assertEquals(
    centred.get("left"),
    "calc((100% - var(--stella-list-width)) / 2)",
    "the list alone in the window stands in the middle",
  );

  // Nothing is beside it, so the list takes the room instead of the column:
  // at the column's width the rows (a name, a time, the last message) were a
  // strip in the middle of an empty window. The variable is re-pointed rather
  // than the width written again, which is what keeps the offset above
  // measuring the box the list has.
  assertEquals(
    centred.get("--stella-list-width"),
    "var(--stella-list-width-alone)",
    "the list alone in the window is the wider one",
  );
  const tokens = declarations(
    cssRules(
      await fsp.readFile(
        new URL("./styles/tokens.css", import.meta.url),
        "utf8",
      ),
    ),
    ":root",
  );
  assertEquals(
    parseFloat(tokens.get("--stella-list-width-alone") ?? "0") >
      parseFloat(tokens.get("--stella-list-width") ?? "0"),
    true,
    "the list alone must actually be wider than the column (tokens.css)",
  );

  // Both places the list can be in are lengths (`0` and the offset above),
  // which is what makes the move between them a transition rather than a jump
  // — and the offset is computed from the width the list actually has.
  const sidebar = declarations(rules, ".stella-sidebar");
  assertEquals(sidebar.get("left"), "0");
  assertEquals(sidebar.get("position"), "relative");
  assertEquals(
    sidebar.get("width"),
    "var(--stella-list-width)",
    "the centred offset must follow the list's own width",
  );
  // The first property is the travel across the window; the other three are
  // the collapse, so the speed of each is read from the state it happens in
  // (see "the sidebar folds out of the row" below).
  assertEquals(
    sidebar.get("transition")?.replace(/\s+/g, " "),
    "left var(--lum-dur-slow) var(--lum-ease-in-out), " +
      "margin-left var(--lum-dur-mid) var(--lum-ease-out), " +
      "opacity var(--lum-dur-mid) var(--lum-ease-out), " +
      "visibility var(--lum-dur-mid) var(--lum-ease-out)",
    "the list travels across the window, so it takes the motion tokens",
  );
});

test("stella's list and conversation are two screens on a tablet", async () => {
  // A tablet held upright is 800-834px wide. Side by side, the 216px list
  // leaves the conversation a phone's width; above the conversation (what
  // this block used to do) the list was a band of wide, sparse rows over a
  // conversation that had lost a third of its height. So below the compact
  // breakpoint the two are one screen each — the same two elements serve
  // both, and `data-screen` (the selection) says which one shows.
  //
  // A width alone is what went wrong before: the sidebar's `width: 100%` in
  // a row squeezed the conversation to the 2px of its border and left a
  // horizontal scroll in stella only, because code mode has no column beside
  // its chat. The hide is therefore the part worth pinning.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(css);
  const tablet = (selector: string): CssRule | undefined =>
    rules.find(
      (rule) =>
        rule.selector === selector &&
        rule.media?.includes("max-width: 900px") === true,
    );
  const rule = tablet(
    '.stella-shell[data-screen="conversation"] .stella-sidebar',
  );
  assertEquals(
    rule !== undefined,
    true,
    "the list must be off the conversation's screen",
  );
  assertEquals(/display:\s*none/.test(rule!.body), true);

  // The list is a screen, not a strip above one: the width and the height the
  // one screen has. It also gives up the centred offset — it is the room now,
  // not a column standing in the middle of one (the top-level rule).
  const list = tablet('.stella-shell[data-screen="list"] .stella-sidebar');
  assertEquals(list !== undefined, true, "the list screen must be sized");
  for (const [property, value] of [
    ["width", "100%"],
    ["flex", "1"],
    ["left", "0"],
  ]) {
    assertEquals(
      new RegExp(`${property}:\\s*${value}`).test(list!.body),
      true,
      `the list screen must take the ${property}`,
    );
  }

  // One screen replacing another is the page-level slide (styles/motion.css);
  // the sheet's own arrival from the right would be a second movement inside
  // it, from a side that does not exist where there is no column beside it.
  const arrival = tablet(
    '.stella-shell[data-screen="conversation"][data-enter] .stella-main',
  );
  assertEquals(
    arrival !== undefined,
    true,
    "the sheet's arrival must be ruled",
  );
  assertEquals(/animation:\s*none/.test(arrival!.body), true);
});

test("the sidebar folds out of the row instead of vanishing from it", async () => {
  // The title bar's sidebar button used to change `display: none`, so the
  // list and the conversation's shared edge both landed in their new places
  // on one frame, while the machine's screen pane beside them slid in over
  // 200ms. The list now keeps its box and hands its room to the conversation
  // through a negative margin, the same device the pane uses from the other
  // side (StellaPane): a width is not animated (styles/README.md, rule 4),
  // because it is the box the conversation follows.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(css);
  const collapsed = rules.find(
    (rule) =>
      rule.media === null &&
      rule.selector.replace(/\s+/g, " ") ===
        '.stella-shell[data-screen="conversation"][data-sidebar="collapsed"] .stella-sidebar',
  );
  assertEquals(collapsed !== undefined, true, "the collapse must be ruled");
  const body = collapsed!.body.replace(/\s+/g, " ");
  assertEquals(
    /display:\s*none/.test(body),
    false,
    "removing the column from the row is what made it jump",
  );

  // The margin is the list's own width plus the row's gap: its margin box
  // then measures nothing, and the conversation starts at the row's edge.
  // The gap is read from the shell, so the two cannot drift apart.
  assertEquals(
    body.includes(
      "margin-left: calc(-1 * (var(--stella-list-width) + var(--app-inset)))",
    ),
    true,
    "the list must give up its width and the gap beside it",
  );
  assertEquals(
    declarations(rules, ".stella-shell").get("gap"),
    "var(--app-inset)",
    "the margin must stay in step with the row's gap",
  );

  // Visibility is what leaves the tab order, and it starts from `visible`:
  // a discrete value holds that through the transition, so the rows stay
  // readable while the list folds instead of blinking out on the first frame.
  assertEquals(/visibility:\s*hidden/.test(body), true);
  assertEquals(body.includes("pointer-events: none"), true);

  // Both directions are transitions, and each reads the tokens; leaving is
  // the faster one, as the pane's exit is.
  const entering =
    declarations(rules, ".stella-sidebar")
      .get("transition")
      ?.replace(/\s+/g, " ") ?? "";
  assert(
    entering.includes("margin-left var(--lum-dur-mid) var(--lum-ease-out)") &&
      entering.includes("opacity var(--lum-dur-mid) var(--lum-ease-out)"),
    "the list must slide back in rather than appear",
  );
  assert(
    body.includes(
      "transition: margin-left var(--lum-dur-fast) var(--lum-ease-out)",
    ) && body.includes("visibility var(--lum-dur-fast) var(--lum-ease-out)"),
    "leaving is the faster move",
  );

  // A reader who asked for less motion gets the room, not the travel. The
  // collapsed rule is more specific than the plain class the sheet used to
  // name, so it has to be named again or its transition survives the
  // override.
  const reduced = cssRules(
    await fsp.readFile(
      new URL("./styles/reduced-motion.css", import.meta.url),
      "utf8",
    ),
  ).filter((rule) => rule.media?.includes("prefers-reduced-motion") === true);
  // The selector wraps across lines in the sheet, so the comparison reads it
  // as one line the way the cascade does.
  const stopped = reduced.flatMap((rule) =>
    rule.selector
      .split(",")
      .map((part) => part.trim().replace(/\s+/g, " "))
      .filter(
        (part) =>
          part === ".stella-sidebar" ||
          part ===
            '.stella-shell[data-screen="conversation"][data-sidebar="collapsed"] .stella-sidebar',
      )
      .map((part) => ({ part, body: rule.body.trim() })),
  );
  assertEquals(
    stopped.map((entry) => [entry.part, entry.body]),
    [
      [".stella-sidebar", "transition: none;"],
      [
        '.stella-shell[data-screen="conversation"][data-sidebar="collapsed"] .stella-sidebar',
        "transition: none;",
      ],
    ],
    "the fold must not travel under reduced motion",
  );
});

test("a conversation arrives from the right beside the list", async () => {
  // The list travels to the left margin and the sheet comes in from the right:
  // one movement, so the sheet is not also faded up from nothing — the travel
  // says which side it came from.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(css);
  const arrival = rules.find(
    (rule) =>
      rule.selector ===
        '.stella-shell[data-screen="conversation"][data-enter] .stella-main' &&
      rule.media === null,
  );
  assertEquals(arrival !== undefined, true, "the sheet must have an entrance");
  // `backwards`, not `both`: holding the last keyframe would leave a
  // `transform` on the sheet once the animation ends, and with it a containing
  // block for anything `position: fixed` inside the conversation.
  assertEquals(
    /animation:\s*lum-enter-right var\(--lum-dur-slow\)\s+var\(--lum-ease-drawer\)\s+backwards/.test(
      arrival!.body.replace(/\s+/g, " "),
    ),
    true,
    "the entrance must read its times from the tokens and release the end state",
  );

  // Only opacity and transform move (styles/README.md, rule 4): the transcript
  // is streaming and the noVNC canvas reads its box for the scale.
  const motion = await fsp.readFile(
    new URL("./styles/motion.css", import.meta.url),
    "utf8",
  );
  const block = /@keyframes lum-enter-right \{[\s\S]*?\n\}/.exec(motion);
  assertEquals(block !== null, true, "lum-enter-right must be declared");
  for (const property of ["opacity", "transform"]) {
    assertEquals(
      new RegExp(`${property}:`).test(block![0]),
      true,
      `the entrance moves ${property}`,
    );
  }
  assertEquals(
    /\b(width|height|top|left):/.test(block![0]),
    false,
    "an entrance may move nothing but its own opacity and offset",
  );
});

test("the conversation's fade releases its end state", async () => {
  // `both` holds the fade's last frame for good, and a filled opacity
  // animation keeps a stacking context on the transcript. The enlarged
  // picture is `position: fixed`: inside that context it is placed against
  // the conversation and painted under the sidebar and the composer, which is
  // what the dim must cover.
  const css = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const fade = cssRules(css).find(
    (rule) => rule.selector === ".stella-transcript" && rule.media === null,
  );
  assertEquals(fade !== undefined, true, "the transcript must fade in");
  assertEquals(
    /animation:\s*lum-fade var\(--lum-dur-fast\) var\(--lum-ease-out\)\s+backwards/.test(
      fade!.body.replace(/\s+/g, " "),
    ),
    true,
    "the fade must release the end state",
  );
});

test("the model picker's panel is capped by the room it measured", () => {
  // The height is a cap, not a size: the panel is one column whose list
  // scrolls (it used to be a fixed height, which left an empty box under a
  // two-model catalogue). A `height` here would bring that box back, and an
  // uncapped panel would run past the screen — the room is measured per
  // opening by hooks/usePopoverPlacement.ts.
  return fsp
    .readFile(new URL("./styles/model-picker.css", import.meta.url), "utf8")
    .then((css) => {
      const panel = cssRules(css).find(
        (rule) => rule.selector === ".mp-popover" && rule.media === null,
      );
      assertEquals(panel !== undefined, true, ".mp-popover must be placed");
      assertEquals(
        /max-height:\s*var\(--mp-space\)/.test(panel!.body),
        true,
        "the panel must be capped by the measured room",
      );
      assertEquals(
        /(^|[^-])height:\s*var\(--mp-space\)/.test(panel!.body),
        false,
        "the panel must shrink to its contents below the cap",
      );
    });
});

test("the context usage card clears a phone's edge", async () => {
  // The card is 300px wide and hangs from the meter's right edge. On a phone
  // that edge sits about 73px from the window's right edge (the two icon
  // buttons and the composer's padding), so the card's left part landed
  // outside the screen and the chat pane's `overflow: hidden` cut it.
  //
  // Below the phone breakpoint the capsule is the card's containing block
  // instead: its right edge settles on the composer's inner edge, and the
  // capsule's room caps a window narrower than the card. The two rules are
  // split across two sheets because each moves its own element — the
  // composer (composer.css) and the card (model-picker.css).
  const models = cssRules(
    await fsp.readFile(
      new URL("./styles/model-picker.css", import.meta.url),
      "utf8",
    ),
  );
  const phone = (rules: CssRule[], selector: string): CssRule[] =>
    rules.filter(
      (rule) =>
        rule.selector === selector &&
        rule.media?.includes("max-width: 600px") === true,
    );
  const declares = (rules: CssRule[], declaration: RegExp): boolean =>
    rules.some((rule) => declaration.test(rule.body));
  const wrap = phone(models, ".ctx-wrap");
  assertEquals(wrap.length > 0, true, ".ctx-wrap needs a phone rule");
  assertEquals(
    declares(wrap, /position:\s*static/),
    true,
    "the card must stop hanging from the meter on a phone",
  );
  const card = phone(models, ".ctx-popover");
  assertEquals(card.length > 0, true, ".ctx-popover needs a phone rule");
  assertEquals(
    declares(card, /max-width:\s*100%/),
    true,
    "a window narrower than the card must shrink it, not cut its left edge",
  );
  const composer = phone(
    cssRules(
      await fsp.readFile(
        new URL("./styles/composer.css", import.meta.url),
        "utf8",
      ),
    ),
    ".input-composer",
  );
  assertEquals(composer.length > 0, true, ".input-composer needs a phone rule");
  assertEquals(
    declares(composer, /position:\s*relative/),
    true,
    "the capsule is what the card is placed against on a phone",
  );
});

/** The canvas colour a theme's block declares (`--bg`), or undefined when
 * the block or the token is missing. */
function canvasColor(css: string, theme: "dark" | "light"): string | undefined {
  const block = css.match(
    new RegExp(`html\\[data-theme="${theme}"\\]\\s*\\{([\\s\\S]*?)\\}`),
  )?.[1];
  return block?.match(/--bg:\s*([^;]+);/)?.[1]?.trim();
}

test("the manifest's theme colours are the themes' --bg", async () => {
  // The server answers the Web App Manifest's `theme_color` and the page's
  // `theme-color` from THEME_COLORS — it cannot read this stylesheet — so
  // the two have to name the same colours. A mismatch paints the splash
  // screen and the installed app's status bar in a colour the app never
  // shows.
  const css = await fsp.readFile(
    new URL("./styles/tokens.css", import.meta.url),
    "utf8",
  );
  for (const theme of ["dark", "light"] as const) {
    assertEquals(canvasColor(css, theme), THEME_COLORS[theme], theme);
  }
});

/** The declarations of one rule (the last one for a selector wins, matching
 * the cascade for the repeated selectors these checks look at). */
function declarations(rules: CssRule[], selector: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const rule of rules) {
    if (rule.selector !== selector || rule.media !== null) continue;
    for (const match of rule.body.matchAll(/([a-z-]+)\s*:\s*([^;]+);/g)) {
      found.set(match[1] ?? "", (match[2] ?? "").trim());
    }
  }
  return found;
}

test("the window controls keep the right edge of the title bar", async () => {
  // Regression: stella mode's strip inside the title bar claimed the whole
  // width (`width: 100%` + `flex: none`), so the controls beside it started
  // past the window's right edge. A remote window (`decorations: false`)
  // then had no button to close, maximize or minimize it — while the strip
  // still dragged, which is why the report was "the buttons disappear but
  // the window still moves".
  //
  // The strip is a column child in a plain browser (nothing to share a row
  // with), so its width belongs to that case; inside the bar it has to be
  // the flexible child, exactly like the tab bar.
  const chrome = await fsp.readFile(
    new URL("./styles/chrome.css", import.meta.url),
    "utf8",
  );
  const stella = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const controls = declarations(cssRules(chrome), ".titlebar-controls");
  assertEquals(
    controls.get("flex"),
    "none",
    "the controls must not shrink; a wide sibling has to give way",
  );

  const inBar = declarations(
    cssRules(stella),
    ".titlebar .stella-titlebar-strip",
  );
  assertEquals(
    inBar.get("flex"),
    "1",
    "inside the title bar the stella strip must take the room left over",
  );
  assertEquals(
    inBar.get("width"),
    "auto",
    "inside the title bar the strip must not claim the whole width",
  );

  // The tab bar is the same contract, and the one the strip was copied
  // from: if this rule ever stops being the pattern, the check above should
  // be read again rather than silently kept.
  const tabbar = declarations(cssRules(chrome), ".titlebar .tabbar");
  assertEquals(tabbar.get("flex"), "1");
});

test("the code-mode sheet is the window's paper, with one edge of canvas", async () => {
  // The sheet used to float on the canvas on all four sides: a margin, a
  // border, the largest radius and a shadow. It runs to the window's left,
  // right and bottom edges now, so only the top edge has a shape to draw — a
  // hairline under the strip of canvas the tab bar leaves. Rounding or
  // shadowing it again would draw the window's own edge a second time.
  const chat = await fsp.readFile(
    new URL("./styles/chat.css", import.meta.url),
    "utf8",
  );
  const sheet = declarations(cssRules(chat), ".chat");
  assertEquals(sheet.get("margin"), "var(--chat-top-gap) 0 0");
  assertEquals(sheet.get("border"), "0");
  assertEquals(sheet.get("border-top"), "1px solid var(--border)");
  assertEquals(sheet.get("border-radius"), "0");
  assertEquals(sheet.get("box-shadow"), "none");
});

test("a link in a message is blue and keeps its underline", async () => {
  // Regression: links took --accent, the same near-black as prose in the
  // light theme and the same near-white in the dark one, so only a hairline
  // underline said a URL could be opened. The link now takes its own hue.
  // The underline stays: colour alone does not separate it for every reader
  // (WCAG 1.4.1).
  const chat = await fsp.readFile(
    new URL("./styles/chat.css", import.meta.url),
    "utf8",
  );
  const link = declarations(cssRules(chat), ".markdown a");
  assertEquals(link.get("color"), "var(--link)");
  assertEquals(link.get("text-decoration"), "underline");
  assertEquals(link.get("text-decoration-thickness"), "1px");
  const hover = declarations(cssRules(chat), ".markdown a:hover");
  assertEquals(hover.get("color"), "var(--link-hover)");
});

test("the enlarged picture fits the window in either direction", async () => {
  // Regression: the overlay was a grid with one implicit `auto` row. The row
  // grew to the picture's intrinsic height, so `max-height: 100%` on the
  // picture resolved against an indefinite size, and a tall screenshot was
  // clipped by `overflow: hidden` with no scrollbar to reach the rest. The
  // explicit fractions give the picture a definite box to shrink into.
  const chat = await fsp.readFile(
    new URL("./styles/chat.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(chat);
  const overlay = declarations(rules, ".lightbox");
  assertEquals(overlay.get("grid-template-columns"), "minmax(0, 1fr)");
  assertEquals(overlay.get("grid-template-rows"), "minmax(0, 1fr)");
  const image = declarations(rules, ".lightbox-image");
  assertEquals(image.get("max-width"), "100%");
  assertEquals(image.get("max-height"), "100%");
});

test("a single picture's frame takes the picture's ratio", async () => {
  // Regression: the single-picture button was as wide as its column, so a
  // portrait picture sat in a 320px frame with bands of surface-2 on both
  // sides. A fit-content button closes the border on the picture's own edge;
  // the reader's message keeps that edge at the right, an agent's at the
  // left.
  const chat = await fsp.readFile(
    new URL("./styles/chat.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(chat);
  const button = declarations(
    rules,
    ".msg-attachment-images.single .msg-attachment-image-button",
  );
  assertEquals(button.get("width"), "fit-content");
  assertEquals(button.get("max-width"), "100%");
  assertEquals(
    button.get("margin-left"),
    "auto",
    "the reader's picture keeps the message's right edge",
  );
  assertEquals(
    declarations(
      rules,
      ".msg-attachments.agent .msg-attachment-image-button",
    ).get("margin-left"),
    "0",
    "an agent's picture keeps the reply's left edge",
  );
  const image = declarations(
    rules,
    ".msg-attachment-images.single .msg-attachment-image-button img",
  );
  assertEquals(image.get("width"), "auto");
  assertEquals(image.get("max-height"), "240px");
  assertEquals(image.get("aspect-ratio"), "auto");
});

test("the answer's copy control is drawn without a hover", async () => {
  // Regression: the control existed — stella's answer carries one under its
  // clock — but nothing drew it. `.msg-action-btn` is held at `opacity: 0`
  // and revealed by `.msg-user-wrap` (the reader's own message), and an
  // answer owns no such wrapper, so it answered the pointer and its tooltip
  // while showing nothing. The fix is the visible variant, which the agent's
  // answer uses in both modes (chat.css, MessageCopyButton.tsx).
  const chat = await fsp.readFile(
    new URL("./styles/chat.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(chat);
  assertEquals(
    declarations(rules, ".msg-action-btn").get("opacity"),
    "0",
    "the reader's own actions are still revealed on hover",
  );
  const rest = declarations(rules, ".msg-action-btn.rest");
  assertEquals(rest.get("opacity"), "1");
  assertEquals(rest.get("color"), "var(--text-faint)");
  assertEquals(
    declarations(rules, ".msg-action-btn.rest:hover").get("color"),
    "var(--text)",
  );
});

test("a pane behind another tab is not laid out", async () => {
  // Every open tab keeps its pane mounted so a switch does not rebuild its
  // transcript (components/SessionPane); what hides one is `hidden` on the
  // `.chat` root. This rule is what makes that work: `.chat`'s own
  // `display: flex` outranks the user agent's `[hidden]`, so without it two
  // transcripts would be stacked in the window — and the hidden pane would
  // still be laid out and (for a screen reader) still be there.
  const chat = await fsp.readFile(
    new URL("./styles/chat.css", import.meta.url),
    "utf8",
  );
  assertEquals(
    declarations(cssRules(chat), ".chat[hidden]").get("display"),
    "none",
  );
});

test("the tab bar keeps its cards off the window's edges", async () => {
  // The bar paints the canvas, so its cards keep the canvas margin even though
  // the sheet below is the window's edge and offers no line to line up with. A
  // card written to the edge would read as a tab strip cut in half.
  const chrome = await fsp.readFile(
    new URL("./styles/chrome.css", import.meta.url),
    "utf8",
  );
  assertEquals(
    declarations(cssRules(chrome), ".tabbar").get("padding"),
    "0 var(--app-inset)",
  );
});

test("stella's strip starts where the list's rows do", async () => {
  // The strip carries the agent's face and name above the list that repeats
  // the same pair row by row. The row's box is one margin in from the pane,
  // and the row steps in by its own padding, so the strip's content has to
  // take both: a gutter of its own left the two left edges a few pixels
  // apart. The shell's and the rows' narrower values (stella.css: the two
  // screens, the phone) carry their own strip rule beside them.
  const stella = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(stella);
  assertEquals(
    declarations(rules, ".stella-titlebar").get("padding"),
    "0 calc(var(--app-inset) + 8px)",
  );
  assertEquals(
    declarations(rules, ".stella-shell").get("padding"),
    "var(--app-inset)",
    "the pane margin the rows sit in",
  );
  // The 8px the strip adds is the row's own left padding: the two numbers
  // are one sum, so a row that steps in or out must move the strip with it.
  const row = declarations(rules, ".stella-agent-name").get("padding") ?? "";
  assertEquals(
    row.split(/\s+/).at(-1),
    "8px",
    "the list row's left padding is what the strip adds",
  );
});

test("a screen transition slides where one screen shows and fades elsewhere", async () => {
  // The two halves of the screen-transition contract (<htmldata-vt> is written
  // by screen-transition.ts). A direction that reached the wide layout would
  // slide a full-width column sideways, and a `view-transition-name` on an
  // inner element would snapshot it separately — which makes it a containing
  // block and moves `position: fixed` surfaces (every dialog, the machine's
  // screen) out from under themselves.
  //
  // The breakpoint is the compact one, not the phone's: it is where both
  // layouts (stella's two screens, settings' list and page) stop showing the
  // destination beside the source.
  const motion = await fsp.readFile(
    new URL("./styles/motion.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(motion);
  const named = rules.filter((rule) => /view-transition-name/.test(rule.body));
  assertEquals(
    named.map((rule) => `${rule.selector} { view-transition-name }`),
    [],
    "a view-transition-name snapshots an inner element apart from the page",
  );

  // Wide windows fade: the travelling keyframes are the narrow layout's, and
  // the default pair is the fade.
  const fade = rules.filter(
    (rule) =>
      rule.media === null && /animation-name: lum-vt-fade/.test(rule.body),
  );
  assertEquals(
    fade.map((rule) => rule.selector).sort(),
    ["::view-transition-new(root)", "::view-transition-old(root)"],
    "the wide layout cross-fades the two screens",
  );
  const travel = rules.filter(
    (rule) =>
      rule.media?.includes("max-width: 900px") === true &&
      /animation-name: var\(--vt-(old|new)-name\)/.test(rule.body),
  );
  assertEquals(
    travel.map((rule) => rule.selector).sort(),
    ["::view-transition-new(root)", "::view-transition-old(root)"],
    "the slide belongs to the breakpoint where the screens are exclusive",
  );

  // Both directions have travel — and the slide keyframes — to read: a
  // direction without them would animate from the same place as the other,
  // which reads as a fade with a jump. A directionless move ("fade") sets
  // none of them, so it keeps the default cross-fade at any width. Read from
  // the narrow block, where the directions live.
  for (const direction of ["push", "back"]) {
    const selector = `html[data-vt="${direction}"]`;
    const bodies = rules
      .filter((rule) => rule.selector === selector)
      .map((rule) => rule.body)
      .join("");
    for (const name of [
      "--vt-in",
      "--vt-out",
      "--vt-old-z",
      "--vt-new-z",
      "--vt-old-name",
      "--vt-new-name",
    ]) {
      assert(
        new RegExp(`${name}\\s*:`).test(bodies),
        `${selector} must set ${name}`,
      );
    }
  }

  // Reduced motion keeps the fades and drops the travel (the sheet's own
  // rule: fewer and gentler, not none).
  const reduced = await fsp.readFile(
    new URL("./styles/reduced-motion.css", import.meta.url),
    "utf8",
  );
  const overrides = cssRules(reduced).filter(
    (rule) =>
      rule.media?.includes("prefers-reduced-motion") === true &&
      rule.selector.startsWith("::view-transition-"),
  );
  assertEquals(
    overrides.map((rule) => rule.selector).sort(),
    ["::view-transition-new(root)", "::view-transition-old(root)"],
    "a screen transition must cross-fade under reduced motion",
  );
});

test("a disclosure animates its height, and only that", async () => {
  // The one place the app moves a size (styles/README.md rule 4): a body
  // that opens has no height to transform, so the row is animated as
  // `grid-template-rows: 0fr` ⇄ `1fr`. `height`/`width` stay forbidden — the
  // former has no "as tall as the content" answer and would be a number
  // written from a measurement that the streaming body invalidates, and the
  // latter the noVNC canvas reads for its scale.
  const motion = await fsp.readFile(
    new URL("./styles/motion.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(motion);
  const base = declarations(rules, ".collapse");
  assertEquals(
    base.get("grid-template-rows"),
    "0fr",
    "a closed disclosure has no height",
  );
  assertEquals(
    base.get("visibility"),
    "hidden",
    "a closed body must leave the tab order",
  );
  const opened = declarations(rules, '.collapse[data-open="true"]');
  assertEquals(
    opened.get("grid-template-rows"),
    "1fr",
    "an open disclosure is as tall as its content",
  );

  // The row's own transition is the height; the body's fade is the only
  // other thing that moves. No rule measures a size.
  const rowRules = rules.filter((rule) =>
    /^\.collapse(\[data-open="true"\])?$/.test(rule.selector),
  );
  assertEquals(rowRules.length, 2, "the collapse has one rule per state");
  for (const rule of rowRules) {
    const transition = /transition\s*:([^;]+);/.exec(rule.body)?.[1] ?? "";
    assertEquals(
      /^\s*grid-template-rows\b/.test(transition.trim()),
      true,
      `a disclosure animates its row, not: ${transition}`,
    );
  }
  for (const rule of rules) {
    const transition = /transition\s*:([^;]+);/.exec(rule.body)?.[1] ?? "";
    if (!rule.selector.includes("collapse")) continue;
    assertEquals(
      /\b(width|height)\b/.test(transition),
      false,
      `a disclosure must not animate a size: ${transition}`,
    );
  }

  // Reduced motion: the travel goes and the fade stays (rule 6).
  const reduced = await fsp.readFile(
    new URL("./styles/reduced-motion.css", import.meta.url),
    "utf8",
  );
  const stopped = cssRules(reduced).filter(
    (rule) =>
      rule.media?.includes("prefers-reduced-motion") === true &&
      rule.selector.split(",").some((part) => part.trim() === ".collapse"),
  );
  assertEquals(
    stopped.map((rule) => rule.body.trim()),
    ["transition: none;"],
    "a disclosure must not travel under reduced motion",
  );
});

test("a disclosure's body is always mounted", async () => {
  // A body that unmounts cannot animate closed, so `{open && <div>…}` is the
  // thing this rule forbids. The state travels as `data-open` instead.
  const sources = [
    "components/Panel.tsx",
    "components/ToolCall.tsx",
    "components/SystemRow.tsx",
    "components/chat/ConversationTurn.tsx",
  ];
  const missing: string[] = [];
  for (const name of sources) {
    const source = await fsp.readFile(
      new URL(`./${name}`, import.meta.url),
      "utf8",
    );
    if (!/className="collapse/.test(source)) {
      missing.push(`${name}: no collapse`);
    }
    if (!/className="collapse-inner"/.test(source)) {
      missing.push(`${name}: no collapse-inner`);
    }
  }
  assertEquals(missing, [], "disclosures that do not use the shared shape");
});

test("a section's action keeps the right edge, heading or not", async () => {
  // 保存済みプロンプト and MCPサーバー have no section heading (the page title
  // names them), and their 追加 button then sat at the left edge, one line
  // under that title: read as another heading rather than as the action over
  // the list it adds to, and off the right edge where each row's own buttons
  // are. A section that does have a heading pushes its action there through
  // the heading's own growth, which is why both halves are checked.
  const settings = await fsp.readFile(
    new URL("./styles/settings.css", import.meta.url),
    "utf8",
  );
  const head = declarations(cssRules(settings), ".settings-section-head");
  assertEquals(head.get("justify-content"), "flex-end");
  const heading = declarations(cssRules(settings), ".settings-section-head h3");
  assertEquals(heading.get("flex"), "1");
});

test("a settings pane keeps the height its rows need", async () => {
  // A pane that grows by itself split the page's spare height with the next
  // pane, so the second group of rows started half a page down: on アプリ the
  // app-info section sat far below the send-key row. Only the pane that is
  // meant to fill its page (`.settings-fill`) grows.
  const settings = await fsp.readFile(
    new URL("./styles/settings.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(settings);
  assertEquals(declarations(rules, ".settings-pane").has("flex"), false);
  assertEquals(
    declarations(rules, ".settings-pane.settings-fill").get("flex"),
    "1",
  );
});

test("a routine's state stays on its name's line", async () => {
  // A stopped routine's badge wrapped under a long name and was read as part
  // of the line below: the row looked like one that still runs. The title row
  // never wraps; the name gives way (measured per row, so a name that fits
  // keeps its last letters) and fades into the row instead of being cut
  // square beside the badge.
  const stella = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(stella);
  assertEquals(
    declarations(rules, ".routine-title").get("flex-wrap"),
    "nowrap",
    "the badges must not wrap away from the name",
  );
  const name = declarations(rules, ".routine-name");
  assertEquals(name.get("min-width"), "0", "the name must be able to shrink");
  assertEquals(name.get("white-space"), "nowrap");
  assertEquals(
    declarations(rules, ".routine-name.cut").get("mask-image"),
    "linear-gradient(to right, #000 calc(100% - 20px), transparent)",
  );
  assertEquals(
    declarations(rules, ".routine-badge").get("flex"),
    "none",
    "a badge must not shrink with the name",
  );
});

test("a routine's request folds to three lines", async () => {
  // Routines are written by the agent and can be pages long; shown whole, one
  // filled the panel and the next was below the fold. The fold lives in the
  // stylesheet, and the disclosure that opens it in the component
  // (RoutinePrompt).
  const stella = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(stella);
  const prompt = declarations(rules, ".routine-prompt");
  assertEquals(prompt.get("-webkit-line-clamp"), "3");
  assertEquals(prompt.get("overflow"), "hidden");
  assertEquals(
    declarations(rules, ".routine-prompt.open").get("-webkit-line-clamp"),
    "none",
    "an opened request must show all of its lines",
  );
});

test("a scrolling settings page keeps a field's focus ring whole", async () => {
  // The page body and the setup body scroll, and a scroll container clips
  // what leaves its padding box. The app's focus ring is 2px wide and sits
  // 2px off the border, so a full-width field at the body's edge lost its
  // left and right strokes. Four pixels of padding is that ring; the equal
  // negative margin keeps the content on the page header's left edge.
  for (const [file, selector] of [
    ["./styles/settings.css", ".settings-page-body"],
    ["./styles/setup.css", ".setup-body"],
  ] as const) {
    const css = await fsp.readFile(new URL(file, import.meta.url), "utf8");
    const rule = declarations(cssRules(css), selector);
    assertEquals(
      rule.get("padding"),
      "4px",
      `${selector} must give the focus ring 4px on every side`,
    );
    assertEquals(
      rule.get("margin"),
      "-4px",
      `${selector}'s negative margin must keep its content in place`,
    );
  }
});

test("ui-app inputs keep keyboard focus rings and 16px touch sizing", async () => {
  const css = await fsp.readFile(
    new URL("./styles/ui-app.css", import.meta.url),
    "utf8",
  );
  const rules = cssRules(css);
  const focusVisible = rules.find(
    (rule) =>
      rule.selector === ".app-input:focus-visible" &&
      /outline:\s*none/.test(rule.body),
  );
  assertEquals(
    focusVisible,
    undefined,
    ".app-input must not strip the keyboard :focus-visible outline",
  );
  const touchInput = rules.find(
    (rule) =>
      rule.media?.includes("hover: none") === true &&
      rule.selector === ".app-input" &&
      /font-size:\s*var\(--type-touch\)/.test(rule.body),
  );
  assert(
    touchInput !== undefined,
    ".app-input must grow to 16px on touch devices so iOS Safari does not zoom",
  );
});

test("html and body share the canvas background", async () => {
  const base = await fsp.readFile(
    new URL("./styles/base.css", import.meta.url),
    "utf8",
  );
  const rule = /html,\s*body\s*\{([^}]*)\}/.exec(base);
  assert(rule !== null, "styles/base.css must style html and body together");
  assertEquals(
    /background:\s*var\(--bg\)/.test(rule![1]!),
    true,
    "html and body must share --bg so iOS overscroll matches the canvas",
  );
});

test("native Mica clears the opaque canvas only under html[data-mica]", async () => {
  const [base, layout, motion, boot] = await Promise.all([
    fsp.readFile(new URL("./styles/base.css", import.meta.url), "utf8"),
    fsp.readFile(new URL("./styles/layout.css", import.meta.url), "utf8"),
    fsp.readFile(new URL("./styles/motion.css", import.meta.url), "utf8"),
    fsp.readFile(new URL("./theme-boot.ts", import.meta.url), "utf8"),
  ]);
  assert(
    /html\[data-mica\],\s*html\[data-mica\] body\s*\{[^}]*background:\s*transparent/.test(
      base,
    ),
    "html and body must clear their canvas when the shell reports Mica",
  );
  assert(
    /html\[data-mica\] \.app\s*\{[^}]*background:\s*transparent/.test(layout),
    ".app must let DWM's Mica backdrop show through",
  );
  assert(
    /html\[data-mica\]::view-transition\s*\{[^}]*background:\s*transparent/.test(
      motion,
    ),
    "the view-transition backdrop must not flash the CSS canvas over Mica",
  );
  assert(
    boot.includes("__LUMISCA_MICA__") &&
      boot.includes('document.documentElement.dataset.mica = "true"'),
    "the boot script must mark the document before the first frame",
  );
});

test("the phone title bar drops the server picker and opens search from the menu", async () => {
  const [chrome, stella] = await Promise.all([
    fsp.readFile(new URL("./styles/chrome.css", import.meta.url), "utf8"),
    fsp.readFile(new URL("./styles/stella.css", import.meta.url), "utf8"),
  ]);
  const phoneChrome = chrome.slice(
    chrome.lastIndexOf("@media (max-width: 600px)"),
  );
  assert(
    /\.connection-picker[^{]*{[^}]*display: *none/.test(phoneChrome),
    "a phone-width window hides the server picker in its title bar",
  );
  assert(
    /@media \(max-width: 600px\)[\s\S]*\.stella-titlebar\.searching \.stella-search-box[^{]*{[^}]*display: *flex/.test(
      stella,
    ),
    "the menu's search entry shows the search field at phone width",
  );
});

test("agent avatars use perceptually uniform oklch lightness", async () => {
  const stella = await fsp.readFile(
    new URL("./styles/stella.css", import.meta.url),
    "utf8",
  );
  const initial = declarations(cssRules(stella), ".agent-avatar-initial");
  assertEquals(
    initial.get("background")?.startsWith("oklch("),
    true,
    "agent avatars must use oklch() so white initials stay >= 4.5:1 across hues",
  );
});

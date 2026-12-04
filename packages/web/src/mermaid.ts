/**
 * Drawing for a `mermaid` fence.
 *
 * markdown.ts turns a closed mermaid fence into a block that carries its
 * source; this module finds those blocks once the HTML is in the document and
 * replaces the source with the picture.
 *
 * Two constraints shape it. Mermaid is large, so it is fetched on the first
 * diagram rather than with the app: a conversation without diagrams loads
 * what it did before. And the text comes from the model, so the drawing is
 * made with `securityLevel: "strict"`, HTML labels are off, and the SVG is
 * stripped of anything that could run before it is placed in the page.
 */
import { escapeHtml, type Translator } from "@lumisca/core/shared";

/** The colour scheme the app is painted in. */
export type DiagramTheme = "light" | "dark";

/** Draws one source. Replaced in tests. */
export type DiagramRenderer = (
  source: string,
  theme: DiagramTheme,
) => Promise<string>;

/** The part of mermaid this module uses. Keeping the surface small keeps the
 * package's own types out of the client's type graph. */
interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  parse(text: string): Promise<unknown>;
  render(id: string, text: string): Promise<{ svg: string }>;
}

/** The figures this module can draw: their state, the theme they were drawn
 * in, and the source they were drawn from. */
interface Figure extends HTMLElement {
  readonly dataset: DOMStringMap;
  querySelector<E extends Element = Element>(selectors: string): E | null;
}

/** What one call may override. The app passes nothing. */
export interface HydrateOptions {
  render?: DiagramRenderer;
  theme?: DiagramTheme;
}

/** How many drawn diagrams stay in memory. A streamed reply rebuilds its
 * markup on every delta, so a block that was already drawn is drawn again
 * from this cache rather than through mermaid. */
const CACHE_LIMIT = 40;

const cache = new Map<string, string>();

let api: Promise<MermaidApi> | null = null;
let configuredTheme: DiagramTheme | null = null;
let sequence = 0;

/** Draw a source as an SVG element. The result is safe to place in the page:
 * see sanitizeMermaidSvg. */
export async function renderMermaid(
  source: string,
  theme: DiagramTheme,
): Promise<string> {
  const key = cacheKey(theme, source);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const mermaid = await mermaidApi(theme);
  const id = `lumisca-mermaid-${++sequence}`;
  try {
    await mermaid.parse(source);
    const { svg } = await mermaid.render(id, source);
    const clean = sanitizeMermaidSvg(svg);
    remember(key, clean);
    return clean;
  } finally {
    // A failed render leaves its own error diagram behind; the block shows
    // the failure in its own words instead.
    document.getElementById(id)?.remove();
    document.getElementById(`d${id}`)?.remove();
  }
}

/** What one drawing is a function of: the source and the colours it was
 * drawn in. */
function cacheKey(theme: DiagramTheme, source: string): string {
  return `${theme}\n${source}`;
}

function remember(key: string, svg: string): void {
  cache.set(key, svg);
  if (cache.size <= CACHE_LIMIT) return;
  const oldest = cache.keys().next();
  if (!oldest.done) cache.delete(oldest.value);
}

/** Mermaid, loaded once and configured for the theme in use. */
async function mermaidApi(theme: DiagramTheme): Promise<MermaidApi> {
  api ??= import("mermaid").then(
    (module) => (module as unknown as { default: MermaidApi }).default,
  );
  const loaded = await api;
  if (configuredTheme !== theme) {
    loaded.initialize(configFor(theme));
    configuredTheme = theme;
  }
  return loaded;
}

/** Mermaid's own colours, read from the app's tokens so a diagram looks like
 * the reply around it in either theme. */
function configFor(theme: DiagramTheme): Record<string, unknown> {
  const color = (name: string, fallback: string): string => {
    const value = getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim();
    return value === "" ? fallback : value;
  };
  return {
    startOnLoad: false,
    // The source is model output: never let a label carry markup, a click
    // target or a script.
    securityLevel: "strict",
    htmlLabels: false,
    // "base" is the theme that takes its colours from themeVariables; the
    // named ones keep their own palette and would ignore the tokens below.
    theme: "base",
    fontFamily: color("--ui", "system-ui, sans-serif"),
    themeVariables: {
      darkMode: theme === "dark",
      background: "transparent",
      fontFamily: color("--ui", "system-ui, sans-serif"),
      // The reply's own size: a diagram set larger than the prose around it
      // reads as an insert rather than a sentence of the answer.
      fontSize: "14px",
      primaryColor: color("--surface-3", "#eceef4"),
      primaryTextColor: color("--text", "#191920"),
      primaryBorderColor: color("--border-strong", "#d0d3dd"),
      mainBkg: color("--surface-3", "#eceef4"),
      nodeBorder: color("--border-strong", "#d0d3dd"),
      nodeTextColor: color("--text", "#191920"),
      secondaryColor: color("--surface-2", "#f5f6fa"),
      secondaryTextColor: color("--text", "#191920"),
      secondaryBorderColor: color("--border-strong", "#d0d3dd"),
      tertiaryColor: color("--surface", "#ffffff"),
      tertiaryTextColor: color("--text", "#191920"),
      tertiaryBorderColor: color("--border-strong", "#d0d3dd"),
      lineColor: color("--text-dim", "#52525e"),
      defaultLinkColor: color("--text-dim", "#52525e"),
      textColor: color("--text", "#191920"),
      titleColor: color("--text", "#191920"),
      edgeLabelBackground: color("--surface", "#ffffff"),
      labelBackground: color("--surface", "#ffffff"),
      clusterBkg: color("--surface-2", "#f5f6fa"),
      clusterBorder: color("--border", "#e6e8f0"),
      errorBkgColor: color("--error-soft", "rgba(196, 43, 28, 0.08)"),
      errorTextColor: color("--error", "#c42b1c"),
    },
    flowchart: { htmlLabels: false, useMaxWidth: true },
    sequence: { useMaxWidth: true },
    gantt: { useMaxWidth: true },
  };
}

/** Remove what could run or reach out once the SVG is placed in the page as
 * markup. Mermaid's strict mode already refuses labels with markup and click
 * handlers; this is the second line, because the diagram comes from the
 * model and an attribute inside an SVG fires like any other. */
export function sanitizeMermaidSvg(svg: string): string {
  return svg
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, "")
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, "")
    .replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, "")
    .replace(
      /\s(?:href|xlink:href)\s*=\s*"(?:javascript|data:text\/html)[^"]*"/gi,
      "",
    )
    .replace(
      /\s(?:href|xlink:href)\s*=\s*'(?:javascript|data:text\/html)[^']*'/gi,
      "",
    );
}

/** The colour scheme the document is in. */
export function currentTheme(): DiagramTheme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

const watchers = new Set<() => void>();
let observer: MutationObserver | null = null;

/** Call back when the app's colour scheme changes: a drawn diagram carries
 * its colours, so it has to be drawn again. Returns the subscription's
 * cancel. */
export function watchTheme(onChange: () => void): () => void {
  watchers.add(onChange);
  // The observer outlives the subscriptions: a streamed reply rebuilds its
  // block on every delta, and a MutationObserver per delta would cost more
  // than the one this leaves watching the document.
  observer ??= new MutationObserver(() => {
    for (const watcher of watchers) watcher();
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  return () => {
    watchers.delete(onChange);
  };
}

/** Draw every figure under `root` that has no picture yet, and draw again the
 * ones drawn in another theme.
 *
 * A source that was drawn before is filled from the cache in this same turn,
 * without the queue: a reply that is still streaming rebuilds its elements on
 * every delta, and going back through mermaid would show the source for a
 * frame each time. */
export function hydrateMermaid(
  root: Pick<ParentNode, "querySelectorAll">,
  t: Translator,
  options: HydrateOptions = {},
): void {
  const theme = options.theme ?? currentTheme();
  const render = options.render ?? renderMermaid;
  for (const figure of root.querySelectorAll<Figure>("[data-mermaid]")) {
    if (figure.dataset.mermaidState === "rendering") continue;
    if (
      figure.dataset.mermaidState === "rendered" &&
      figure.dataset.mermaidTheme === theme
    ) {
      continue;
    }
    const stage = figure.querySelector<HTMLElement>(".md-mermaid-stage");
    const source = figure.querySelector("pre > code")?.textContent ?? "";
    if (stage === null || source.trim() === "") continue;
    const cached = cache.get(cacheKey(theme, source));
    if (cached !== undefined) {
      stage.innerHTML = cached;
      figure.dataset.mermaidState = "rendered";
      figure.dataset.mermaidTheme = theme;
      continue;
    }
    void draw(figure, stage, source, theme, t, render);
  }
}

/** Mermaid measures text and lays the diagram out on the main thread: one
 * diagram at a time keeps a reply with several of them from stalling the
 * page. */
let queue: Promise<unknown> = Promise.resolve();

function draw(
  figure: Figure,
  stage: HTMLElement,
  source: string,
  theme: DiagramTheme,
  t: Translator,
  render: DiagramRenderer,
): Promise<void> {
  figure.dataset.mermaidState = "rendering";
  figure.dataset.mermaidTheme = theme;
  const job = queue.then(
    () => render(source, theme),
    () => render(source, theme),
  );
  queue = job.catch(() => {});
  return job.then(
    (svg) => {
      stage.innerHTML = svg;
      figure.dataset.mermaidState = "rendered";
    },
    (error: unknown) => {
      const reason = errorText(error);
      stage.innerHTML =
        `<p class="md-mermaid-error">` +
        `<span class="md-mermaid-error-title">${escapeHtml(t("chat.visual.error.mermaid"))}</span>` +
        (reason === ""
          ? ""
          : ` <span class="md-mermaid-error-reason">${escapeHtml(reason)}</span>`) +
        `</p>`;
      figure.dataset.mermaidState = "error";
    },
  );
}

/** The first line of a renderer's failure, short enough for the block. */
function errorText(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return (message.split("\n")[0] ?? "").trim().slice(0, 200);
}

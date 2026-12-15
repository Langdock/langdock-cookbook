import { flattenHtmlDocument as flattenHtmlInBrowser, rewriteMediaQueries } from "./flatten.ts";
import { extractImportUrls, isAllowedFontUrl } from "./fonts.ts";
import type { SlideComponent } from "./types.ts";

export interface InheritedBlockStyle {
  fontFamily?: string;
  color?: string;
  backgroundColor?: string;
  cssVariables?: Record<string, string>;
}

interface BlockInput {
  html: string;
  width?: number;
  maxWidth?: number;
  autoWidth?: boolean;
  pageWidth?: number;
  pageHeight?: number;
  inheritedStyle?: InheritedBlockStyle;
  fontUrls?: string[];
  fontHosts?: string[];
  baseFontFamily?: string;
  baseStyles?: string | Record<string, string>;
}

declare global {
  interface Window {
    __compileHtmlBlock: typeof compile;
  }
}

/** Shared by both compilers. Hidden panels move too, but do not reserve space. */
export function normalizeBlock(components: SlideComponent[]) {
  let left = Infinity, top = Infinity;
  for (const layer of components) {
    // Native form controls often report inset/outset borders, which have no editor equivalent.
    if (layer.borderStyle && !["none", "solid", "dashed", "dotted"].includes(layer.borderStyle)) layer.borderStyle = "solid";
    if (![layer.x, layer.y, layer.width, layer.height].every(Number.isFinite)) throw new Error("Invalid dimensions");
    left = Math.min(left, layer.x);
    top = Math.min(top, layer.y);
  }
  let width = 1, height = 1;
  for (const c of components) {
    c.x -= left;
    c.y -= top;
    if (c.flow) c.flow.top -= top;
    if (c.x1 != null) c.x1 -= left;
    if (c.x2 != null) c.x2 -= left;
    if (c.y1 != null) c.y1 -= top;
    if (c.y2 != null) c.y2 -= top;
    if (!c.hidden) {
      width = Math.max(width, c.x + c.width);
      height = Math.max(height, c.y + c.height);
    }
  }
  return { components, width, height };
}

// Treat inherited tokens as values, never as rules or network-loadable CSS.
const THEME_FUNCTIONS = new Set(["rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch",
  "color", "color-mix", "calc", "clamp", "min", "max", "var", "linear-gradient", "radial-gradient", "conic-gradient"]);

function themeValue(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1024 || /[{};@<>!\\\u0000-\u001f\u007f]|\/\*/u.test(value)) return false;
  return [...value.matchAll(/([\w-]+)\s*\(/g)].every(([, name]) => THEME_FUNCTIONS.has(name.toLowerCase()));
}

function pinViewport(css: string, width: number, height: number) {
  const units: Record<string, number> = { vw: width, vh: height, vmin: Math.min(width, height), vmax: Math.max(width, height) };
  // Pin once here because the general importer detects document size from CSS,
  // and a fragment's containing width is independent of its viewport width.
  return rewriteMediaQueries(css, width, height)
    .replace(/(\d*\.\d+|\d+)((?:[sdl]?v[wh])|vmin|vmax)\b/gi, (_, n: string, unit: string) => {
      const key = unit.toLowerCase().replace(/^[sdl]/, "");
      return `${Number(n) * units[key] / 100}px`;
    });
}

// The flattener waits for layout twice. Offscreen Chromium can throttle
// paint frames and timers, but this pass only needs current layout, not pixels.
// Flush layout on the next microtask in the dedicated compiler page instead.
function withLayoutFrames<T>(visit: () => Promise<T>): Promise<T> {
  const request = window.requestAnimationFrame;
  let frame = 0;
  window.requestAnimationFrame = (callback) => {
    queueMicrotask(() => {
      document.documentElement.getBoundingClientRect();
      callback(performance.now());
    });
    return ++frame;
  };
  return visit().finally(() => { window.requestAnimationFrame = request; });
}

async function compile(input: BlockInput) {
  window.__EXTRA_FONT_HOSTS__ = input.fontHosts ?? [];
  const limit = Math.max(40, input.maxWidth ?? 1200);
  const width = Math.max(40, Math.min(input.width ?? limit, limit));
  const viewportWidth = input.pageWidth ?? width;
  const viewportHeight = input.pageHeight ?? 1080;
  const parsed = new DOMParser().parseFromString(input.html, "text/html");
  parsed.querySelectorAll("style").forEach(el => { el.textContent = pinViewport(el.textContent ?? "", viewportWidth, viewportHeight); });
  parsed.querySelectorAll("[style]").forEach(el => el.setAttribute("style", pinViewport(el.getAttribute("style")!, viewportWidth, viewportHeight)));

  const root = document.createElement("div");
  if (typeof input.baseStyles === "string") root.style.cssText = input.baseStyles;
  else for (const [key, value] of Object.entries(input.baseStyles ?? {})) root.style.setProperty(key, value);
  const theme = input.inheritedStyle;
  for (const [name, value] of [["font-family", theme?.fontFamily ?? input.baseFontFamily], ["color", theme?.color]]) {
    if (themeValue(value) && CSS.supports(name!, value)) root.style.setProperty(name!, value);
  }
  const themeRoot = document.createElement("div");
  for (const [name, value] of Object.entries(theme?.cssVariables ?? {})) {
    if (/^--[a-zA-Z0-9_-]+$/.test(name) && themeValue(value)) themeRoot.style.setProperty(name, value);
  }
  // A transparent canvas keeps white wrappers as movable layers on any destination.
  root.style.background = "linear-gradient(transparent,transparent)";
  root.style.width = input.autoWidth || !input.width ? "fit-content" : `${width}px`;
  root.style.maxWidth = `${width}px`;
  for (const url of (input.fontUrls ?? []).filter(isAllowedFontUrl)) {
    const link = parsed.createElement("link");
    link.rel = "stylesheet";
    link.href = url;
    parsed.head.append(link);
  }
  const base = parsed.createElement("style");
  const escapeStyle = (css: string) => pinViewport(css, viewportWidth, viewportHeight).replaceAll("<", "\\3c ");
  base.textContent = `:root{${escapeStyle(themeRoot.style.cssText)}}body{${escapeStyle(root.style.cssText)}}`;
  parsed.head.prepend(base);

  // About:blank uses the flattener's inert Shadow DOM path. A theme background
  // is a host backdrop, not a component to insert into the destination.
  const host = document.documentElement;
  const previous = host.style.backgroundColor;
  if (themeValue(theme?.backgroundColor) && CSS.supports("background-color", theme.backgroundColor)) {
    host.style.backgroundColor = theme.backgroundColor;
  }
  try {
    const deck = await withLayoutFrames(() => flattenHtmlInBrowser(parsed.documentElement.outerHTML));
    const layers = deck.slides[0]?.components;
    if (!layers?.length || deck.slides.length !== 1) throw new Error("Expected a single visible block");
    return {
      ...normalizeBlock(layers),
      fontUrls: [...new Set(extractImportUrls(deck.fontCss ?? ""))],
      warnings: [] as string[],
    };
  } finally {
    host.style.backgroundColor = previous;
  }
}

if (typeof window !== "undefined") {
  // crypto.randomUUID isn't available on opaque about:blank pages. uid() uses
  // the first eight characters; keep the same random bits in this context.
  if (!crypto.randomUUID) Object.defineProperty(crypto, "randomUUID", {
    value: () => crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0"),
  });
  window.__compileHtmlBlock = compile;
}

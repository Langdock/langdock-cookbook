import { FONT_DEADLINE_MS, withBrowserContext } from "./block-compiler.ts";
import { isAllowedFontUrl } from "./fonts.ts";
import { deckToHtml } from "./html.ts";
import { slideSize, type Deck } from "./types.ts";

type Rect = { x: number; y: number; w: number; h: number };

export interface SnapshotOptions {
  slideIndex?: number;
  mode?: "full" | "region" | "component";
  region?: Rect;
  componentIds?: string[];
  padding?: number;
  maxWidth?: number;
  maxHeight?: number;
  /** Hard cap on the encoded picture, in raw bytes (default 180 000 ≈ 240 KB as base64). */
  maxImageBytes?: number;
  timeoutMs?: number;
}

/** Raw picture bytes; ~240 KB once base64-encoded, so a snapshot reply stays well under 300 KB. */
export const DEFAULT_MAX_IMAGE_BYTES = 180_000;

export interface SnapshotDiagnostics {
  overflows: Array<{ id: string; scrollW: number; clientW: number; scrollH: number; clientH: number; preview: string }>;
  lowContrast: Array<{ id: string; textColor: string; bgColor: string; ratio: number; required: number; preview: string }>;
  outOfBounds: Array<{ id: string } & Rect>;
}

export interface CanvasSnapshotResult {
  imageBase64: string;
  mimeType: "image/png" | "image/jpeg";
  width: number;
  height: number;
  /** Encoded picture size in raw bytes (always <= the byte budget). */
  imageBytes: number;
  /** Page units actually captured vertically (the clip height). */
  clippedHeight: number;
  clip: Rect;
  /** Final scale used for the picture; below the requested scale when it had to shrink to fit the budget. */
  scale: number;
  /** True when the picture was shrunk or re-encoded as JPEG to respect the byte budget. */
  reducedToFit: boolean;
  diagnostics: SnapshotDiagnostics;
  elapsedMs: number;
  warnings: string[];
}

function clampClip({ x, y, w, h }: Rect, width: number, height: number): Rect {
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
    throw new Error("Choose a capture area with finite coordinates and positive width and height.");
  }
  const left = Math.max(0, Math.floor(x));
  const top = Math.max(0, Math.floor(y));
  const right = Math.min(width, Math.ceil(x + w));
  const bottom = Math.min(height, Math.ceil(y + h));
  if (right <= left || bottom <= top) throw new Error("The capture area does not intersect the page.");
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function jpegSize(bytes: Buffer): { width: number; height: number } {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue; }
    const marker = bytes[i + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    }
    i += 2 + bytes.readUInt16BE(i + 2);
  }
  throw new Error("Could not read the picture size.");
}

function outputLimit(value: number | undefined, defaultValue: number) {
  if (value === undefined) return defaultValue;
  if (!Number.isFinite(value) || value < 1) throw new Error("Snapshot size limits must be positive.");
  return Math.min(4096, Math.floor(value));
}

/** Runs in Chromium after the isolated, script-free document is mounted. */
function measurePage({ width, height }: { width: number; height: number }) {
  const surface = document.querySelector<HTMLElement>("main > section.slide")!;
  const diagnostics: SnapshotDiagnostics = { overflows: [], lowContrast: [], outOfBounds: [] };
  const bounds: Array<{ id: string } & Rect> = [];
  const surfaceRect = surface.getBoundingClientRect();
  type Rgba = [number, number, number, number];
  const colors = new Map<string, Rgba>();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const rgb = (css: string): Rgba => {
    const cached = colors.get(css);
    if (cached) return cached;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    const value: Rgba = [r, g, b, a / 255];
    colors.set(css, value);
    return value;
  };
  const composite = (fg: Rgba, bg: Rgba): Rgba => [
    fg[0] * fg[3] + bg[0] * (1 - fg[3]),
    fg[1] * fg[3] + bg[1] * (1 - fg[3]),
    fg[2] * fg[3] + bg[2] * (1 - fg[3]), 1,
  ];
  const luminance = ([r, g, b]: Rgba) => {
    const lin = (value: number) => {
      const n = value / 255;
      return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const effectiveBackground = (text: Element, owner: HTMLElement, rect: DOMRect) => {
    const x = Math.max(0.5, Math.min(width - 0.5, rect.left + rect.width / 2));
    const y = Math.max(0.5, Math.min(height - 0.5, rect.top + rect.height / 2));
    const stack = document.elementsFromPoint(x, y);
    const at = stack.findIndex(node => node === owner || owner.contains(node));
    if (at < 0) return undefined;
    const layers = [...new Set([text, ...stack.slice(at)])];
    const colorsInFront: Rgba[] = [];
    let opaque: Rgba = [255, 255, 255, 1];
    for (const layer of layers) {
      if (layer !== surface && !surface.contains(layer)) continue;
      const style = getComputedStyle(layer);
      if (Number(style.opacity) === 0) continue;
      // Do not guess contrast against a photo, gradient, or arbitrary raster.
      if (style.backgroundImage !== "none" || /^(IMG|SVG|CANVAS|VIDEO)$/i.test(layer.tagName)) return undefined;
      const [r, g, b, a] = rgb(style.backgroundColor);
      const alpha = a * Number(style.opacity);
      if (alpha >= 1) { opaque = [r, g, b, 1]; break; }
      if (alpha > 0) colorsInFront.push([r, g, b, alpha]);
    }
    return colorsInFront.reduceRight((bg, fg) => composite(fg, bg), opaque);
  };

  for (const element of surface.querySelectorAll<HTMLElement>(":scope > [data-component-id]")) {
    const id = element.dataset.componentId!;
    const style = getComputedStyle(element);
    if (element.hidden || style.display === "none" || style.visibility === "hidden") continue;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const box = { id, x: rect.x - surfaceRect.x, y: rect.y - surfaceRect.y, w: rect.width, h: rect.height };
    bounds.push(box);
    if (box.x < -0.5 || box.y < -0.5 || box.x + box.w > width + 0.5 || box.y + box.h > height + 0.5) {
      diagnostics.outOfBounds.push(box);
    }
    if (Number(style.opacity) === 0) continue;
    const kind = element.dataset.component;
    const text = kind === "text" || kind === "input" ? element.firstElementChild
      : kind === "arrow" ? element.querySelector(".arrow-label") : undefined;
    if (!text) continue;
    const value = text instanceof HTMLTextAreaElement || text instanceof HTMLInputElement
      ? (text.type === "password" ? "" : text.value || text.placeholder) : text.textContent;
    const preview = (value ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
    if (!preview) continue;
    if (kind !== "arrow") {
      const isField = kind === "input";
      const scrollW = Math.max(text.scrollWidth, element.scrollWidth);
      const scrollH = Math.max(text.scrollHeight, element.scrollHeight);
      const clientW = isField ? text.clientWidth : element.clientWidth;
      const clientH = isField ? text.clientHeight : element.clientHeight;
      if (scrollH > clientH + 3 || scrollW > clientW + 3) {
        diagnostics.overflows.push({ id, scrollW, clientW, scrollH, clientH, preview });
      }
    }
    const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    let first = walker.nextNode();
    while (first && !first.textContent?.trim()) first = walker.nextNode();
    const colorNode = first?.parentElement ?? text;
    const bg = effectiveBackground(colorNode, element, rect);
    if (bg) {
      const textColor = getComputedStyle(colorNode).color;
      const fg = [...rgb(textColor)] as Rgba;
      fg[3] *= Number(style.opacity);
      const l1 = luminance(composite(fg, bg));
      const l2 = luminance(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      // WCAG AA: 3:1 for large text (>= 24px, or >= 18.66px and bold), else 4.5:1.
      const textStyle = getComputedStyle(colorNode);
      const px = parseFloat(textStyle.fontSize) || 16;
      const weight = Number(textStyle.fontWeight) || (/bold/i.test(textStyle.fontWeight) ? 700 : 400);
      const required = px >= 24 || (px >= 18.66 && weight >= 700) ? 3 : 4.5;
      if (ratio < required) diagnostics.lowContrast.push({ id, textColor,
        bgColor: `rgb(${bg.slice(0, 3).map(Math.round).join(", ")})`, ratio: Math.round(ratio * 100) / 100, required, preview });
    }
  }
  return { diagnostics, bounds };
}

/** Render the supplied revision only; never reread or write a deck in this function. */
export async function renderCanvasSnapshot(deck: Deck, options: SnapshotOptions = {}): Promise<CanvasSnapshotResult> {
  const start = performance.now();
  const index = options.slideIndex ?? 0;
  const slide = deck.slides[index];
  if (!Number.isInteger(index) || !slide) throw new Error(`Page ${index + 1} does not exist.`);
  const { width, height } = slideSize(deck, slide);
  if (![width, height].every(Number.isFinite) || width > 32768 || height > 32768 || width * height > 64_000_000) {
    throw new Error("This page is too large to capture safely.");
  }
  const mode = options.mode ?? "full";
  let clip: Rect = { x: 0, y: 0, w: width, h: height };
  if (mode === "region") {
    if (!options.region) throw new Error("Choose an area of the page to capture.");
    clip = clampClip(options.region, width, height);
  }
  const componentIds = [...new Set(options.componentIds ?? [])];
  if (mode === "component" && !componentIds.length) throw new Error("Choose at least one layer to capture.");
  const padding = options.padding ?? 48;
  if (!Number.isFinite(padding) || padding < 0) throw new Error("Capture padding must be zero or more.");
  const maxWidth = outputLimit(options.maxWidth, 1024);
  const maxHeight = outputLimit(options.maxHeight, 1440);
  const deadline = options.timeoutMs ?? 5000;
  // Export synchronously, before waiting for a browser slot. The renderer may
  // normalize its fontCss argument, so give it a copy rather than the live deck.
  const html = deckToHtml({ ...deck, slides: [slide] });
  const needsInter = slide.components.some(c => /\bInter\b/i.test(c.fontFamily ?? "Inter") &&
    (c.type === "text" || c.type === "input" || c.type === "arrow" || Boolean(c.controlMeta)));
  const customFonts = (deck.customFontUrls ?? []).filter(isAllowedFontUrl);

  return withBrowserContext(async ({ page, warnings }) => {
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    // tsx/esbuild adds __name to functions with inferred names. Puppeteer
    // sends their bodies without module helpers; naming is irrelevant here.
    await page.evaluate(() => { Reflect.set(globalThis, "__name", (value: unknown) => value); });
    const fontWaitExpired = await page.evaluate(async ({ html, customFonts, needsInter, fontMs }) => {
      // The parsed document is inert; the export's presentation program is
      // never attached. The context additionally enforces a script-free CSP
      // and guarded resource interception before any content is parsed.
      const parsed = new DOMParser().parseFromString(html, "text/html");
      const slide = parsed.querySelector<HTMLElement>("main.deck > section.slide")!;
      slide.querySelectorAll("script, iframe, object, embed, base, meta, link, template").forEach(el => el.remove());
      for (const el of [slide, ...slide.querySelectorAll("*")]) {
        for (const { name } of [...el.attributes]) {
          if (/^on/i.test(name) || name === "srcdoc" || name === "autofocus") el.removeAttribute(name);
        }
      }
      for (const el of slide.querySelectorAll<HTMLElement>(":scope > [data-component][data-id]")) {
        el.dataset.componentId = el.dataset.id;
      }
      const assets: Promise<void>[] = [];
      const mountStyles = (node: HTMLStyleElement | HTMLLinkElement, wait: boolean) => {
        if (wait) assets.push(new Promise(resolve => {
          node.addEventListener("load", () => resolve(), { once: true });
          node.addEventListener("error", () => resolve(), { once: true });
        }));
        document.head.append(node);
      };
      for (const css of parsed.head.querySelectorAll<HTMLStyleElement>(":scope > style")) {
        mountStyles(css, /@import\b/i.test(css.textContent ?? ""));
      }
      const fontUrls = new Set(customFonts);
      if (needsInter) for (const link of parsed.head.querySelectorAll<HTMLLinkElement>(":scope > link[rel=stylesheet]")) {
        fontUrls.add(link.href);
      }
      for (const url of fontUrls) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = url;
        mountStyles(link, true);
      }
      const restyle = document.createElement("style");
      restyle.textContent = `html,body{background:#fff;margin:0;overflow:hidden}
        main.snapshot{position:relative;margin:0;padding:0}
        main.snapshot>section.slide{display:block;position:relative;inset:auto;transform:none;box-shadow:none;margin:0}
        *,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}`;
      document.head.append(restyle);
      const main = document.createElement("main");
      main.className = "snapshot";
      main.append(slide);
      document.body.replaceChildren(main);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          (async () => {
            await Promise.all(assets);
            // Force layout so document.fonts.ready includes faces used by this page.
            slide.getBoundingClientRect();
            await Promise.all([document.fonts.ready,
              ...Array.from(slide.querySelectorAll("img"), image => image.decode().catch(() => {}))]);
            return false;
          })(),
          new Promise<true>(resolve => { timer = setTimeout(() => resolve(true), fontMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }, { html, customFonts, needsInter, fontMs: Math.min(FONT_DEADLINE_MS + 50, Math.max(1, deadline / 2)) });
    if (fontWaitExpired) warnings.add("Some page assets were still loading when the image was captured.");
    const { diagnostics, bounds } = await page.evaluate(measurePage, { width, height });
    if (mode === "component") {
      const byId = new Map(bounds.map(box => [box.id, box]));
      const found = componentIds.flatMap(id => byId.get(id) ?? []);
      const missing = componentIds.filter(id => !byId.has(id));
      if (!found.length) throw new Error(`None of the requested layers are visible on this page: ${missing.join(", ")}.`);
      if (missing.length) warnings.add(`Layers not visible on this page: ${missing.join(", ")}.`);
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (const box of found) {
        left = Math.min(left, box.x); top = Math.min(top, box.y);
        right = Math.max(right, box.x + box.w); bottom = Math.max(bottom, box.y + box.h);
      }
      clip = clampClip({ x: left - padding, y: top - padding, w: right - left + 2 * padding,
        h: bottom - top + 2 * padding }, width, height);
    }
    const requestedScale = Math.min(1, maxWidth / clip.w, maxHeight / clip.h);
    const maxImageBytes = Math.max(10_000, Math.floor(options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES));
    const shoot = async (scale: number, format: "png" | "jpeg", quality?: number) => {
      const image = Buffer.from(await page.screenshot({ type: format, ...(quality ? { quality } : {}),
        captureBeyondViewport: true, clip: { x: clip.x, y: clip.y, width: clip.w, height: clip.h, scale } }));
      const size = format === "png" ? { width: image.readUInt32BE(16), height: image.readUInt32BE(20) } : jpegSize(image);
      return { image, scale, format, ...size };
    };
    // Enforce a strict byte budget: crisp PNG first; when it is too big (photos,
    // very tall pages) re-encode as JPEG at falling quality, then shrink the scale.
    const minScale = Math.min(requestedScale, 128 / clip.w);
    let shot = await shoot(requestedScale, "png");
    for (const [quality, shrink] of [[80, 1], [62, 1], [45, 1], [45, 0.75], [40, 0.56], [35, 0.42]] as const) {
      if (shot.image.length <= maxImageBytes) break;
      shot = await shoot(Math.max(minScale, requestedScale * shrink), "jpeg", quality);
    }
    if (shot.image.length > maxImageBytes) {
      throw new Error(`This page is too detailed to capture within ${Math.round(maxImageBytes / 1000)} KB. Capture a smaller region or a single layer instead.`);
    }
    const reducedToFit = shot.format !== "png" || shot.scale < requestedScale - 1e-9;
    if (reducedToFit) warnings.add(shot.format === "jpeg"
      ? `Picture re-encoded as JPEG at ${Math.round(shot.scale * 100)}% scale to stay within ${Math.round(maxImageBytes / 1000)} KB.`
      : `Picture shrunk to ${Math.round(shot.scale * 100)}% scale to stay within ${Math.round(maxImageBytes / 1000)} KB.`);
    return { imageBase64: shot.image.toString("base64"), mimeType: shot.format === "png" ? "image/png" as const : "image/jpeg" as const,
      width: shot.width, height: shot.height, imageBytes: shot.image.length, clippedHeight: clip.h, clip, scale: shot.scale, reducedToFit,
      diagnostics, elapsedMs: performance.now() - start, warnings: [...warnings] };
  }, { timeoutMs: deadline, queueTimeoutMs: deadline });
}

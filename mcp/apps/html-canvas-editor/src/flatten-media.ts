/**
 * Standalone media & SVG flattening helpers for the HTML canvas flattener.
 *
 * Pure, dependency-free helpers designed to be wired into `src/flatten.ts`:
 *   - `serializeSvgElement`: self-contained SVG data URI serialization with
 *     sprite `<use>` / `url(#id)` resolution, computed text/shape style inlining,
 *     `currentColor` resolution, and explicit `viewBox`/`width`/`height`.
 *   - `splitBackgroundImageLayers`: paren- and quote-aware CSS `background-image`
 *     comma splitter returning layers in bottom-to-top paint order.
 *   - `captureCanvasOrVideoPoster`: safe `<canvas>` snapshot / `<video poster>` extractor.
 */

export interface SerializedSvgResult {
  dataUri: string;
  width: number;
  height: number;
}

export interface SvgDimensionInput {
  widthAttr?: string | null;
  heightAttr?: string | null;
  viewBox?: string | null;
  rectWidth?: number;
  rectHeight?: number;
}

export interface ResolvedSvgDimensions {
  width: number;
  height: number;
  viewBox: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const SVG_SHAPE_TAGS = new Set([
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
]);

const SVG_TEXT_TAGS = new Set(["text", "tspan", "textPath"]);

const PAINT_REF_ATTRS = [
  "fill",
  "stroke",
  "clip-path",
  "mask",
  "filter",
  "marker-start",
  "marker-mid",
  "marker-end",
  "style",
];

function parsePositivePx(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.endsWith("%")) return null;
  const match = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i);
  if (!match) return null;
  const n = Number.parseFloat(match[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseViewBox(viewBox: string | null | undefined): { x: number; y: number; w: number; h: number } | null {
  if (!viewBox) return null;
  const parts = viewBox
    .trim()
    .split(/[\s,]+/)
    .map((p) => Number.parseFloat(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [x, y, w, h] = parts;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function roundDim(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Resolve explicit pixel `width`, `height`, and `viewBox` for an SVG so it renders
 * crisply at its exact layout dimensions when embedded via an `<img>` data URI.
 */
export function resolveSvgDimensions(input: SvgDimensionInput): ResolvedSvgDimensions | null {
  const vb = parseViewBox(input.viewBox);
  const attrW = parsePositivePx(input.widthAttr);
  const attrH = parsePositivePx(input.heightAttr);
  const rectW = typeof input.rectWidth === "number" && Number.isFinite(input.rectWidth) && input.rectWidth > 0 ? input.rectWidth : null;
  const rectH = typeof input.rectHeight === "number" && Number.isFinite(input.rectHeight) && input.rectHeight > 0 ? input.rectHeight : null;

  let width = rectW ?? attrW ?? vb?.w ?? null;
  let height = rectH ?? attrH ?? vb?.h ?? null;

  if (width && !height && vb) {
    height = (width * vb.h) / vb.w;
  } else if (height && !width && vb) {
    width = (height * vb.w) / vb.h;
  }

  if (!width || !height || width <= 0 || height <= 0) return null;

  const finalW = roundDim(width);
  const finalH = roundDim(height);
  const viewBox = vb
    ? `${vb.x} ${vb.y} ${vb.w} ${vb.h}`
    : `0 0 ${roundDim(attrW ?? finalW)} ${roundDim(attrH ?? finalH)}`;

  return { width: finalW, height: finalH, viewBox };
}

/**
 * Extract all unique internal fragment IDs referenced via `<use href="#id">`,
 * `xlink:href="#id"`, or CSS/SVG `url(#id)` inside SVG markup.
 */
export function extractSvgFragmentRefs(svgMarkup: string): string[] {
  const ids = new Set<string>();
  const hrefRe = /\b(?:xlink:)?href\s*=\s*(?:"\s*#([^"\s]+)\s*"|'\s*#([^'\s]+)\s*')/gi;
  let match: RegExpExecArray | null;
  while ((match = hrefRe.exec(svgMarkup)) !== null) {
    const id = (match[1] || match[2] || "").trim();
    if (id) ids.add(id);
  }
  const urlRe = /\burl\(\s*(?:"\s*#([^"\s)]+)\s*"|'\s*#([^'\s)]+)\s*'|#([^\s)]+))\s*\)/gi;
  while ((match = urlRe.exec(svgMarkup)) !== null) {
    const id = (match[1] || match[2] || match[3] || "").trim();
    if (id) ids.add(id);
  }
  return [...ids];
}

/**
 * Replace `currentColor` tokens (case-insensitive) in SVG attributes and inline CSS
 * with a concrete resolved color so standalone `<img>` rendering preserves text/icon tint.
 */
export function replaceCurrentColorInSvgMarkup(markup: string, resolvedColor: string): string {
  const safeColor = (resolvedColor || "#111827").trim() || "#111827";
  return markup.replace(/\bcurrentColor\b/gi, safeColor);
}

/**
 * Ensure the SVG root carries the required XML namespace(s) and encode it as a UTF-8
 * `data:image/svg+xml` URI.
 */
export function encodeSvgDataUri(svgMarkup: string): string {
  let markup = svgMarkup.trim();
  if (!/\bxmlns\s*=\s*["']http:\/\/www\.w3\.org\/2000\/svg["']/i.test(markup)) {
    markup = markup.replace(/<svg\b/i, `<svg xmlns="${SVG_NS}"`);
  }
  if (/\bxlink:/i.test(markup) && !/\bxmlns:xlink\s*=/i.test(markup)) {
    markup = markup.replace(/<svg\b/i, `<svg xmlns:xlink="${XLINK_NS}"`);
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
}

function escapeCssId(id: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(id);
  }
  return id.replace(/([^\w-])/g, "\\$1");
}

function lookupElementById(id: string, svg: Element, doc: Document): Element | null {
  if (!id) return null;
  const escaped = escapeCssId(id);
  const root = typeof svg.getRootNode === "function" ? svg.getRootNode() : null;
  if (root && root !== doc && "querySelector" in root && typeof (root as ParentNode).querySelector === "function") {
    try {
      const found = (root as ParentNode).querySelector(`#${escaped}`);
      if (found) return found;
    } catch {
      // ignore selector errors
    }
  }
  if (typeof doc.getElementById === "function") {
    const found = doc.getElementById(id);
    if (found) return found;
  }
  if (typeof doc.querySelector === "function") {
    try {
      return doc.querySelector(`#${escaped}`);
    } catch {
      return null;
    }
  }
  return null;
}

function collectElementFragmentIds(el: Element): string[] {
  const ids: string[] = [];
  const collectFromUrlString = (val: string | null) => {
    if (!val || !val.includes("#")) return;
    const urlRe = /\burl\(\s*(?:"\s*#([^"\s)]+)\s*"|'\s*#([^'\s)]+)\s*'|#([^\s)]+))\s*\)/gi;
    let m: RegExpExecArray | null;
    while ((m = urlRe.exec(val)) !== null) {
      const id = (m[1] || m[2] || m[3] || "").trim();
      if (id) ids.push(id);
    }
  };

  const href = el.getAttribute("href") || el.getAttribute("xlink:href") || el.getAttributeNS?.(XLINK_NS, "href") || "";
  if (href.trim().startsWith("#")) {
    const id = href.trim().slice(1);
    if (id) ids.push(id);
  }
  for (const attr of PAINT_REF_ATTRS) {
    collectFromUrlString(el.getAttribute(attr));
  }
  if (el.tagName.toLowerCase() === "style" && el.textContent) {
    collectFromUrlString(el.textContent);
  }
  return ids;
}

function resolveExternalRefsIntoClone(clone: Element, sourceSvg: Element, doc: Document): void {
  const existingIds = new Set<string>();
  const recordIds = (node: Element) => {
    const id = node.getAttribute("id");
    if (id) existingIds.add(id);
    const all = node.querySelectorAll?.("[id]") ?? [];
    for (const child of all) {
      const cid = child.getAttribute("id");
      if (cid) existingIds.add(cid);
    }
  };
  recordIds(clone);

  const queue: string[] = [];
  const enqueueFromSubtree = (node: Element) => {
    queue.push(...collectElementFragmentIds(node));
    const all = node.querySelectorAll?.("*") ?? [];
    for (const child of all) {
      queue.push(...collectElementFragmentIds(child));
    }
  };
  enqueueFromSubtree(clone);

  let defs: Element | null = clone.querySelector?.("defs") ?? null;
  const visited = new Set<string>();
  let guard = 0;

  while (queue.length > 0 && guard < 128) {
    guard += 1;
    const id = queue.shift()!;
    if (!id || visited.has(id) || existingIds.has(id)) continue;
    visited.add(id);

    const target = lookupElementById(id, sourceSvg, doc);
    if (!target) continue;

    if (!defs) {
      defs =
        typeof doc.createElementNS === "function"
          ? doc.createElementNS(SVG_NS, "defs")
          : doc.createElement("defs");
      clone.insertBefore(defs, clone.firstChild);
    }

    const copied = target.cloneNode(true) as Element;
    defs.appendChild(copied);
    recordIds(copied);
    enqueueFromSubtree(copied);
  }
}

function isUrlPaint(value: string | null | undefined): boolean {
  return Boolean(value && /\burl\s*\(/i.test(value));
}

function inlineComputedSvgStyles(
  sourceRoot: Element,
  cloneRoot: Element,
  doc: Document,
  resolvedColor: string,
): void {
  const view = doc.defaultView;
  if (!view || typeof view.getComputedStyle !== "function") return;

  const sourceNodes = [sourceRoot, ...(sourceRoot.querySelectorAll?.("*") ?? [])];
  const cloneNodes = [cloneRoot, ...(cloneRoot.querySelectorAll?.("*") ?? [])];
  const count = Math.min(sourceNodes.length, cloneNodes.length);

  for (let i = 0; i < count; i++) {
    const src = sourceNodes[i];
    const dst = cloneNodes[i];
    const tag = src.tagName.toLowerCase();
    if (tag === "defs" || tag === "style" || tag === "title" || tag === "desc" || tag === "metadata") {
      continue;
    }

    let cs: CSSStyleDeclaration;
    try {
      cs = view.getComputedStyle(src);
    } catch {
      continue;
    }

    const elemColor = (cs.color && !/^currentcolor$/i.test(cs.color.trim()) ? cs.color : resolvedColor).trim();

    // Replace explicit `currentColor` attributes on any descendant
    for (const attr of ["fill", "stroke", "stop-color", "color"]) {
      const raw = dst.getAttribute(attr);
      if (raw && /^currentcolor$/i.test(raw.trim())) {
        dst.setAttribute(attr, elemColor);
      }
    }

    if (SVG_TEXT_TAGS.has(tag)) {
      if (cs.fontFamily) dst.setAttribute("font-family", cs.fontFamily);
      if (cs.fontSize) dst.setAttribute("font-size", cs.fontSize);
      if (cs.fontWeight) dst.setAttribute("font-weight", cs.fontWeight);
      if (cs.fontStyle && cs.fontStyle !== "normal") dst.setAttribute("font-style", cs.fontStyle);
      if (cs.letterSpacing && cs.letterSpacing !== "normal" && cs.letterSpacing !== "0px") {
        dst.setAttribute("letter-spacing", cs.letterSpacing);
      }
      const textAnchor = cs.getPropertyValue?.("text-anchor");
      if (textAnchor && textAnchor !== "start") dst.setAttribute("text-anchor", textAnchor);
      const dominantBaseline = cs.getPropertyValue?.("dominant-baseline");
      if (dominantBaseline && dominantBaseline !== "auto") {
        dst.setAttribute("dominant-baseline", dominantBaseline);
      }
      if (!isUrlPaint(dst.getAttribute("fill")) && cs.fill) {
        dst.setAttribute("fill", /^currentcolor$/i.test(cs.fill) ? elemColor : cs.fill);
      }
      if (!isUrlPaint(dst.getAttribute("stroke")) && cs.stroke && cs.stroke !== "none") {
        dst.setAttribute("stroke", /^currentcolor$/i.test(cs.stroke) ? elemColor : cs.stroke);
        if (cs.strokeWidth) dst.setAttribute("stroke-width", cs.strokeWidth);
      }
      if (cs.opacity && cs.opacity !== "1") dst.setAttribute("opacity", cs.opacity);
      continue;
    }

    if (SVG_SHAPE_TAGS.has(tag)) {
      const dstFill = dst.getAttribute("fill");
      if (!isUrlPaint(dstFill) && cs.fill) {
        dst.setAttribute("fill", /^currentcolor$/i.test(cs.fill) ? elemColor : cs.fill);
      }
      const dstStroke = dst.getAttribute("stroke");
      if (!isUrlPaint(dstStroke) && cs.stroke && cs.stroke !== "none") {
        dst.setAttribute("stroke", /^currentcolor$/i.test(cs.stroke) ? elemColor : cs.stroke);
        if (cs.strokeWidth && cs.strokeWidth !== "1px") {
          dst.setAttribute("stroke-width", cs.strokeWidth);
        }
        if (cs.strokeLinecap && cs.strokeLinecap !== "butt") {
          dst.setAttribute("stroke-linecap", cs.strokeLinecap);
        }
        if (cs.strokeLinejoin && cs.strokeLinejoin !== "miter") {
          dst.setAttribute("stroke-linejoin", cs.strokeLinejoin);
        }
        if (cs.strokeDasharray && cs.strokeDasharray !== "none") {
          dst.setAttribute("stroke-dasharray", cs.strokeDasharray);
        }
      }
      if (cs.fillOpacity && cs.fillOpacity !== "1") dst.setAttribute("fill-opacity", cs.fillOpacity);
      if (cs.strokeOpacity && cs.strokeOpacity !== "1") dst.setAttribute("stroke-opacity", cs.strokeOpacity);
      if (cs.opacity && cs.opacity !== "1") dst.setAttribute("opacity", cs.opacity);
    }
  }
}

/**
 * Serialize an inline `<svg>` element into a self-contained `data:image/svg+xml` URI:
 * - Resolves `<use href="#id">`, `<use xlink:href="#id">`, and `url(#id)` references
 *   from hidden SVG sprites / `<defs>` anywhere in the shadow root or document.
 * - Preserves internal `<style>` tags and inlines computed typography & paint styles
 *   on `<text>`/`<tspan>` and shape descendants.
 * - Resolves `currentColor` to `computedStyle.color`.
 * - Ensures explicit `viewBox`, `width`, and `height` for crisp rendering.
 */
export function serializeSvgElement(
  svg: SVGSVGElement,
  doc: Document,
  computedStyle: CSSStyleDeclaration,
): SerializedSvgResult | null {
  const rect = typeof svg.getBoundingClientRect === "function" ? svg.getBoundingClientRect() : null;
  const dims = resolveSvgDimensions({
    widthAttr: svg.getAttribute("width"),
    heightAttr: svg.getAttribute("height"),
    viewBox: svg.getAttribute("viewBox"),
    rectWidth: rect?.width,
    rectHeight: rect?.height,
  });
  if (!dims) return null;

  const resolvedColor = (computedStyle?.color || "#111827").trim() || "#111827";
  const clone = svg.cloneNode(true) as SVGSVGElement;

  clone.setAttribute("xmlns", SVG_NS);
  clone.setAttribute("width", String(dims.width));
  clone.setAttribute("height", String(dims.height));
  clone.setAttribute("viewBox", dims.viewBox);
  clone.setAttribute("color", resolvedColor);

  // Inline computed styles BEFORE injecting external `<defs>` so source/clone tree indices align 1:1.
  inlineComputedSvgStyles(svg, clone, doc, resolvedColor);
  resolveExternalRefsIntoClone(clone, svg, doc);

  let markup = "";
  if (typeof XMLSerializer !== "undefined") {
    try {
      markup = new XMLSerializer().serializeToString(clone);
    } catch {
      markup = (clone as unknown as { outerHTML?: string }).outerHTML ?? "";
    }
  } else {
    markup = (clone as unknown as { outerHTML?: string }).outerHTML ?? "";
  }
  if (!markup) return null;

  markup = replaceCurrentColorInSvgMarkup(markup, resolvedColor);
  return {
    dataUri: encodeSvgDataUri(markup),
    width: dims.width,
    height: dims.height,
  };
}

/**
 * Split a CSS `background-image` value on top-level commas (respecting nested
 * parentheses like `rgba(...)`/`linear-gradient(...)` and quoted strings like
 * `url("data:image/svg+xml,...")`) and return layers in **bottom-to-top** paint
 * order (CSS lists the topmost layer first, so the result is reversed for canvas
 * paint order).
 */
export function splitBackgroundImageLayers(bgImage: string): string[] {
  const raw = (bgImage ?? "").trim();
  if (!raw || raw.toLowerCase() === "none") return [];

  const layers: string[] = [];
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let start = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth > 0) depth -= 1;
    } else if (ch === "," && depth === 0) {
      const piece = raw.slice(start, i).trim();
      if (piece && piece.toLowerCase() !== "none") {
        layers.push(piece);
      }
      start = i + 1;
    }
  }

  const tail = raw.slice(start).trim();
  if (tail && tail.toLowerCase() !== "none") {
    layers.push(tail);
  }

  // CSS stacks the first listed background-image on top; reverse to bottom-to-top paint order.
  return layers.reverse();
}

/**
 * Safely capture a `<canvas>` element via `toDataURL()` (returning `null` on tainted
 * cross-origin canvases or zero-sized buffers) or extract a `<video poster="...">` URL.
 */
export function captureCanvasOrVideoPoster(el: Element): string | null {
  const tag = (el?.tagName || "").toUpperCase();

  if (tag === "CANVAS") {
    const canvas = el as HTMLCanvasElement;
    if ((typeof canvas.width === "number" && canvas.width <= 0) || (typeof canvas.height === "number" && canvas.height <= 0)) {
      return null;
    }
    if (typeof canvas.toDataURL !== "function") return null;
    try {
      const dataUrl = canvas.toDataURL("image/png");
      if (!dataUrl || dataUrl === "data:," || !dataUrl.startsWith("data:image/")) {
        return null;
      }
      return dataUrl;
    } catch {
      // Tainted canvas (SecurityError) or unsupported rendering context.
      return null;
    }
  }

  if (tag === "VIDEO") {
    const rawPoster =
      (typeof el.getAttribute === "function" ? el.getAttribute("poster") : null) ||
      (el as HTMLVideoElement).poster ||
      "";
    const trimmed = rawPoster.trim();
    if (!trimmed || /^javascript:/i.test(trimmed)) return null;
    const baseUri = el.ownerDocument?.baseURI;
    if (baseUri && !/^(?:data:|blob:|https?:|\/)/i.test(trimmed)) {
      try {
        return new URL(trimmed, baseUri).href;
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }

  return null;
}

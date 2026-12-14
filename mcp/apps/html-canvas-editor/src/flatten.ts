import { colorAlpha, cssColorValue, isTransparent, parseBorder } from "./color.ts";
import {
  ensureDeckFontImports,
  extractImportUrls,
  getCustomFontUrls,
  isAllowedFontUrl,
  isStandardOrSystemFont,
  normalizeFontCssOrder,
} from "./fonts.ts";
import { detectDeclaredPageSize } from "./html.ts";
import { detectInteraction, nativeControl, computeHangingListMarker, describeFormControl, isInsideClosedDetails } from "./flatten-controls.ts";
import { captureCanvasOrVideoPoster, serializeSvgElement, splitBackgroundImageLayers } from "./flatten-media.ts";

export { isInsideClosedDetails };
import type { AnimationEffect, ArrowDash, ArrowHeads, ArrowStyle, BorderStyle, Deck, LayerAnimation, Slide, SlideComponent } from "./types.ts";
import {
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  safeHref, type InteractiveFields,
  clampComponent,
  deckHasUnmeasuredLayout,
  emptyDeck,
  emptySlide,
  syncArrowBounds,
  uid,
} from "./types.ts";

const INLINE_FORMATTING_TAGS = new Set([
  "SPAN",
  "B",
  "STRONG",
  "I",
  "EM",
  "U",
  "S",
  "MARK",
  "SMALL",
  "SUB",
  "SUP",
  "CODE",
  "KBD",
  "ABBR",
  "CITE",
  "Q",
  "DEL",
  "INS",
  "A",
  "BR",
  "WBR",
]);

function px(value: string | null | undefined, fallback = 0): number {
  const n = Number.parseFloat(value ?? "");
  return Number.isFinite(n) ? n : fallback;
}



function isElementNode(node: Node | null | undefined): node is Element {
  return Boolean(node && node.nodeType === 1);
}

function computedStyleOf(el: Element): CSSStyleDeclaration {
  const view = el.ownerDocument?.defaultView ?? window;
  return view.getComputedStyle(el);
}

function escapeInlineHtmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function applyTextTransform(value: string, textTransform: string): string {
  if (textTransform === "uppercase") return value.toUpperCase();
  if (textTransform === "lowercase") return value.toLowerCase();
  return value;
}

/**
 * Union of the line boxes the given DOM nodes occupy.
 */
function collectNodeClientRects(nodes: Node[]): DOMRect[] {
  const rects: DOMRect[] = [];
  for (const node of nodes) {
    if (isInsideClosedDetails(node)) continue;
    const doc = node.ownerDocument ?? document;
    const range = doc.createRange();
    if (node.nodeType === 3) {
      if (!node.textContent?.trim()) continue;
      range.selectNodeContents(node);
    } else if (isElementNode(node)) {
      const tag = node.tagName.toUpperCase();
      if (tag === "BR" || tag === "WBR") continue;
      range.selectNodeContents(node);
    } else {
      continue;
    }
    for (const rect of range.getClientRects()) {
      if (rect.width < 0.5 || rect.height < 0.5) continue;
      rects.push(DOMRect.fromRect(rect));
    }
  }
  return rects;
}

function nodesTextRect(nodes: Node[]): DOMRect | null {
  let union: DOMRect | null = null;
  for (const rect of collectNodeClientRects(nodes)) {
    union = union
      ? new DOMRect(
          Math.min(union.x, rect.x),
          Math.min(union.y, rect.y),
          Math.max(union.right, rect.right) - Math.min(union.x, rect.x),
          Math.max(union.bottom, rect.bottom) - Math.min(union.y, rect.y),
        )
      : DOMRect.fromRect(rect);
  }
  return union;
}

export interface LineMetrics {
  lineCount: number;
  lineHeight: number;
  firstLineHeight: number;
}

/**
 * Pure helper to cluster `Range.getClientRects()` into visual lines and compute
 * an accurate unitless `lineHeight` (handling `line-height: normal` via
 * consecutive line-top steps or single-line glyph box height).
 */
export function computeLineMetricsFromRects(
  rects: ReadonlyArray<{ top: number; bottom: number; width: number; height: number }>,
  rawFontSize: number,
  computedLineHeight: string,
): LineMetrics {
  const safeFs = Math.max(rawFontSize || 16, 1);
  const visible = rects
    .filter((r) => r.width >= 0.5 && r.height >= 0.5)
    .slice()
    .sort((a, b) => a.top - b.top);

  const lines: Array<{ top: number; bottom: number; height: number }> = [];
  for (const r of visible) {
    const prev = lines[lines.length - 1];
    const tol = prev ? Math.max(4, Math.min(r.height, prev.height) * 0.5) : 0;
    if (prev && Math.abs(r.top - prev.top) <= tol) {
      prev.top = Math.min(prev.top, r.top);
      prev.bottom = Math.max(prev.bottom, r.bottom);
      prev.height = prev.bottom - prev.top;
    } else {
      lines.push({ top: r.top, bottom: r.bottom, height: r.height });
    }
  }

  const lineCount = Math.max(1, lines.length);
  const firstLineHeight = lines[0]?.height ?? safeFs * 1.2;

  const parsedLh = Number.parseFloat(computedLineHeight);
  if (Number.isFinite(parsedLh) && parsedLh > 0) {
    return {
      lineCount,
      lineHeight: parsedLh / safeFs,
      firstLineHeight,
    };
  }

  // `line-height: normal` — infer from actual rendered line spacing.
  if (lines.length >= 2) {
    const steps: number[] = [];
    for (let i = 1; i < lines.length; i++) {
      const step = lines[i]!.top - lines[i - 1]!.top;
      if (step > safeFs * 0.8 && step < safeFs * 3.5) steps.push(step);
    }
    if (steps.length > 0) {
      steps.sort((a, b) => a - b);
      const mid = Math.floor(steps.length / 2);
      const median = steps.length % 2 === 1 ? steps[mid]! : (steps[mid - 1]! + steps[mid]!) / 2;
      return {
        lineCount,
        lineHeight: Math.max(1.05, Math.min(3.0, median / safeFs)),
        firstLineHeight,
      };
    }
  }

  const singleRatio = lines[0] ? lines[0].height / safeFs : 1.25;
  return {
    lineCount,
    lineHeight: Math.max(1.15, Math.min(2.2, singleRatio)),
    firstLineHeight,
  };
}

function measureLineMetrics(nodes: Node[], rawFontSize: number, computedLineHeight: string): LineMetrics {
  return computeLineMetricsFromRects(collectNodeClientRects(nodes), rawFontSize, computedLineHeight);
}

/**
 * An inline run's text, one piece per rendered line, each with the box of its
 * words. A wrapped `<span>`'s own box covers every line it touches, so one
 * layer made from it re-wraps inside the wrong box and lands on its neighbours.
 */
function inlineLines(el: Element): { text: string; rect: DOMRect }[] {
  const lines: { text: string; rect: DOMRect }[] = [];
  const doc = el.ownerDocument ?? document;
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (const word of (node.textContent ?? "").matchAll(/\S+/g)) {
      const range = doc.createRange();
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      const rect = range.getBoundingClientRect();
      if (rect.width < 0.5 || rect.height < 0.5) continue;
      const line = lines[lines.length - 1];
      if (line && Math.abs(rect.top - line.rect.top) < rect.height / 2) {
        line.text += ` ${word[0]}`;
        const left = Math.min(line.rect.left, rect.left);
        const top = Math.min(line.rect.top, rect.top);
        line.rect = new DOMRect(left, top, Math.max(line.rect.right, rect.right) - left, Math.max(line.rect.bottom, rect.bottom) - top);
      } else {
        lines.push({ text: word[0], rect: DOMRect.fromRect(rect) });
      }
    }
  }
  return lines;
}

function layerName(text: string): string {
  const flat = text.replace(/\s*\n\s*/g, " ");
  return flat.length > 28 ? `${flat.slice(0, 27)}…` : flat;
}

function visibleText(el: Element): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

/**
 * True when `child` is an inline formatting element (`<strong>`, `<em>`, `<a>`,
 * inline `<span>`, `<br>`, etc.) that should stay part of its parent text flow
 * rather than being extracted as a separate positioned layer.
 * Pill/badge elements (with background fill, border, box-shadow, or non-inline
 * display like `inline-block`/`inline-flex`) return `false` so they become
 * their own container+text layers at their own coordinates.
 */
/**
 * Split a CSS `box-shadow` value into top-level shadow layers (ignoring commas
 * inside `rgb(...)` / `rgba(...)` / `hsl(...)` color functions) and return
 * true when every shadow layer is an `inset` highlight/underline shadow.
 */
export function isInlineHighlightBoxShadow(boxShadow: string | undefined): boolean {
  const raw = (boxShadow ?? "").trim();
  if (!raw || raw.toLowerCase() === "none") return true;
  const layers: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      layers.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  layers.push(raw.slice(start).trim());
  const nonEmpty = layers.filter(Boolean);
  return nonEmpty.length > 0 && nonEmpty.every((layer) => /\binset\b/i.test(layer));
}

function isInlineFormattingElement(child: Element): boolean {
  if (isInsideClosedDetails(child)) return false;
  const tag = child.tagName.toUpperCase();
  if (tag === "BR" || tag === "WBR") return true;
  if (!INLINE_FORMATTING_TAGS.has(tag) || child.matches("[role=tab],[data-tab],[data-tab-target],[role=button],[data-toggle],[data-href],[data-copy],[onclick]") || inertHandlers.has(child)) return false;
  if (child.getAttribute("data-slot") || child.getAttribute("data-component")) return false;
  const style = computedStyleOf(child);
  const disp = style.display;
  if (disp !== "inline" && disp !== "inline-block") return false;
  if (style.position === "absolute" || style.position === "fixed") return false;
  if (style.float && style.float !== "none") return false;
  if (style.backgroundImage && style.backgroundImage !== "none") return false;

  const isCodeOrKbd = tag === "CODE" || tag === "KBD";
  const padL = px(style.paddingLeft);
  const padR = px(style.paddingRight);
  const padT = px(style.paddingTop);
  const padB = px(style.paddingBottom);
  const marginT = Math.abs(px(style.marginTop));
  const marginB = Math.abs(px(style.marginBottom));

  if (disp === "inline-block") {
    // Allow compact inline-block pills/badges (e.g. <span class="pill">Popular</span>)
    // and inline-block <kbd>/<code> chips inside prose or table cells, while keeping
    // CTA links (<a>), empty decorative dots/swatches, kickers/eyebrows with larger
    // padding or vertical margins as standalone layers.
    if (tag === "A") return false;
    if (!visibleText(child)) return false;
    if (marginT > 6 || marginB > 6) return false;
    if (padL > 12 || padR > 12 || padT > 5 || padB > 5) return false;
    if (style.boxShadow && style.boxShadow !== "none" && !isCodeOrKbd && !isInlineHighlightBoxShadow(style.boxShadow)) {
      return false;
    }
    return [...child.children].every((grandchild) => isInlineFormattingElement(grandchild));
  }

  if (style.boxShadow && style.boxShadow !== "none" && !isCodeOrKbd && !isInlineHighlightBoxShadow(style.boxShadow)) {
    return false;
  }

  // Keep inline highlighted spans (<span class="hl">, <mark>, <code>, <kbd>, <a>)
  // inside their parent prose flow even when <code>/<kbd> have a full 4-sided chip border
  // or subtle keycap box-shadow.
  const hasTopBorder =
    Boolean(style.borderTopStyle && style.borderTopStyle !== "none") &&
    px(style.borderTopWidth) > 0 &&
    !isTransparent(style.borderTopColor);
  const hasRightBorder =
    Boolean(style.borderRightStyle && style.borderRightStyle !== "none") &&
    px(style.borderRightWidth) > 0 &&
    !isTransparent(style.borderRightColor);
  const hasLeftBorder =
    Boolean(style.borderLeftStyle && style.borderLeftStyle !== "none") &&
    px(style.borderLeftWidth) > 0 &&
    !isTransparent(style.borderLeftColor);
  if (!isCodeOrKbd && (hasTopBorder || hasRightBorder || hasLeftBorder)) return false;

  if ((padL > 12 || padR > 12 || padT > 6 || padB > 6) && !isCodeOrKbd && tag !== "MARK") return false;

  return [...child.children].every((grandchild) => isInlineFormattingElement(grandchild));
}

/**
 * Extract plain text and optional inline rich HTML from a contiguous run of
 * text nodes and inline formatting elements inside `parentEl`.
 */
function serializeInlineNodes(
  nodes: Node[],
  parentStyle: CSSStyleDeclaration,
  scale: number,
  shouldSkipElement?: (el: Element) => boolean,
): { text: string; html?: string } {
  const preserveNewlines = /^pre/.test(parentStyle.whiteSpace);
  const parentWeight = Number.parseInt(parentStyle.fontWeight, 10) || 400;
  const parentFontStyle = parentStyle.fontStyle || "normal";
  const parentFontFamily = (parentStyle.fontFamily || "").trim();
  const parentColor = cssColorValue(parentStyle.color);
  const parentSize = Number.parseFloat(parentStyle.fontSize) || 16;
  const parentDeco = parentStyle.textDecorationLine || parentStyle.textDecoration || "none";
  const parentLetterSpacing = px(parentStyle.letterSpacing);

  let hasRichMarkup = false;
  const textParts: string[] = [];
  const htmlParts: string[] = [];

  const walk = (node: Node, inheritedTransform: string) => {
    if (isInsideClosedDetails(node)) return;
    if (node.nodeType === 3) {
      const raw = node.textContent ?? "";
      const transformed = applyTextTransform(raw, inheritedTransform);
      textParts.push(transformed);
      htmlParts.push(escapeInlineHtmlText(transformed));
      return;
    }
    if (!isElementNode(node)) return;
    if (shouldSkipElement?.(node)) return;
    const tag = node.tagName.toUpperCase();
    if (tag === "BR") {
      textParts.push("\n");
      htmlParts.push("<br>");
      return;
    }
    if (tag === "WBR") return;

    const style = computedStyleOf(node);
    const transform = style.textTransform && style.textTransform !== "none" ? style.textTransform : inheritedTransform;
    const weight = Number.parseInt(style.fontWeight, 10) || parentWeight;
    const fontStyle = style.fontStyle || "normal";
    const fontFamily = (style.fontFamily || "").trim();
    const color = cssColorValue(style.color);
    const fontSize = Number.parseFloat(style.fontSize) || parentSize;
    const deco = style.textDecorationLine || style.textDecoration || "none";

    const inlineStyles: string[] = [];
    if (style.display === "inline-block") inlineStyles.push("display:inline-block");
    if (style.whiteSpace === "nowrap") inlineStyles.push("white-space:nowrap");
    if (fontFamily && fontFamily !== parentFontFamily) {
      inlineStyles.push(`font-family:${fontFamily.replaceAll('"', "'")}`);
    }
    if (weight !== parentWeight) inlineStyles.push(`font-weight:${weight}`);
    if (fontStyle !== parentFontStyle && (fontStyle === "italic" || fontStyle === "oblique")) {
      inlineStyles.push("font-style:italic");
    }
    if (color && color !== parentColor) inlineStyles.push(`color:${color}`);
    if (Math.abs(fontSize - parentSize) > 0.5) {
      inlineStyles.push(`font-size:${Math.round(fontSize * scale * 100) / 100}px`);
    }
    const ls = px(style.letterSpacing);
    if (Math.abs(ls - parentLetterSpacing) > 0.05) {
      inlineStyles.push(`letter-spacing:${Math.round(ls * scale * 100) / 100}px`);
    }
    if (style.fontVariantNumeric && style.fontVariantNumeric !== "normal" && style.fontVariantNumeric !== parentStyle.fontVariantNumeric) {
      inlineStyles.push(`font-variant-numeric:${style.fontVariantNumeric}`);
    }
    if (style.verticalAlign && style.verticalAlign !== "baseline" && style.verticalAlign !== parentStyle.verticalAlign) {
      inlineStyles.push(`vertical-align:${style.verticalAlign}`);
    }
    if (deco !== parentDeco && (deco.includes("underline") || deco.includes("line-through"))) {
      const cleanDeco = [
        deco.includes("underline") ? "underline" : "",
        deco.includes("line-through") ? "line-through" : "",
      ]
        .filter(Boolean)
        .join(" ");
      if (cleanDeco) inlineStyles.push(`text-decoration:${cleanDeco}`);
    }
    const hasInlineBg = !isTransparent(style.backgroundColor);
    if (hasInlineBg) {
      inlineStyles.push(`background-color:${cssColorValue(style.backgroundColor)}`);
    }
    const btW =
      style.borderTopStyle && style.borderTopStyle !== "none" && !isTransparent(style.borderTopColor)
        ? px(style.borderTopWidth)
        : 0;
    const brW =
      style.borderRightStyle && style.borderRightStyle !== "none" && !isTransparent(style.borderRightColor)
        ? px(style.borderRightWidth)
        : 0;
    const bbW =
      style.borderBottomStyle && style.borderBottomStyle !== "none" && !isTransparent(style.borderBottomColor)
        ? px(style.borderBottomWidth)
        : 0;
    const blW =
      style.borderLeftStyle && style.borderLeftStyle !== "none" && !isTransparent(style.borderLeftColor)
        ? px(style.borderLeftWidth)
        : 0;
    const hasAllBorders = btW > 0 && brW > 0 && bbW > 0 && blW > 0;
    const hasAnyBorder = btW > 0 || brW > 0 || bbW > 0 || blW > 0;
    if (hasAllBorders) {
      inlineStyles.push(
        `border:${Math.max(1, Math.round(btW * scale * 10) / 10)}px ${style.borderTopStyle} ${cssColorValue(style.borderTopColor)}`,
      );
    } else {
      if (btW > 0) {
        inlineStyles.push(
          `border-top:${Math.max(1, Math.round(btW * scale * 10) / 10)}px ${style.borderTopStyle} ${cssColorValue(style.borderTopColor)}`,
        );
      }
      if (brW > 0) {
        inlineStyles.push(
          `border-right:${Math.max(1, Math.round(brW * scale * 10) / 10)}px ${style.borderRightStyle} ${cssColorValue(style.borderRightColor)}`,
        );
      }
      if (bbW > 0) {
        inlineStyles.push(
          `border-bottom:${Math.max(1, Math.round(bbW * scale * 10) / 10)}px ${style.borderBottomStyle} ${cssColorValue(style.borderBottomColor)}`,
        );
      }
      if (blW > 0) {
        inlineStyles.push(
          `border-left:${Math.max(1, Math.round(blW * scale * 10) / 10)}px ${style.borderLeftStyle} ${cssColorValue(style.borderLeftColor)}`,
        );
      }
    }
    const hasInlineShadow = Boolean(
      style.boxShadow &&
        style.boxShadow !== "none" &&
        (isInlineHighlightBoxShadow(style.boxShadow) || tag === "KBD" || tag === "CODE"),
    );
    if (hasInlineShadow) {
      inlineStyles.push(`box-shadow:${style.boxShadow}`);
    }
    if (hasInlineBg || hasAnyBorder || hasInlineShadow || style.display === "inline-block") {
      const radius = px(style.borderRadius);
      if (radius > 0) inlineStyles.push(`border-radius:${Math.round(radius * scale * 10) / 10}px`);
      const padT = Math.round(px(style.paddingTop) * scale * 10) / 10;
      const padR = Math.round(px(style.paddingRight) * scale * 10) / 10;
      const padB = Math.round(px(style.paddingBottom) * scale * 10) / 10;
      const padL = Math.round(px(style.paddingLeft) * scale * 10) / 10;
      if (padT > 0 || padR > 0 || padB > 0 || padL > 0) {
        inlineStyles.push(`padding:${padT}px ${padR}px ${padB}px ${padL}px`);
      } else if (tag === "MARK" || tag === "CODE" || tag === "KBD") {
        inlineStyles.push("padding:0 3px");
      }
      if (style.display !== "inline-block") {
        inlineStyles.push("box-decoration-break:clone");
        inlineStyles.push("-webkit-box-decoration-break:clone");
      }
    }

    const outTag =
      tag === "B" || tag === "STRONG"
        ? "strong"
        : tag === "I" || tag === "EM"
          ? "em"
          : tag === "U"
            ? "u"
            : tag === "S"
              ? "s"
              : tag === "CODE"
                ? "code"
                : tag === "KBD"
                  ? "kbd"
                  : tag === "ABBR"
                    ? "abbr"
                    : tag === "CITE"
                      ? "cite"
                      : tag === "Q"
                        ? "q"
                        : tag === "DEL"
                          ? "del"
                          : tag === "INS"
                            ? "ins"
                            : tag === "MARK"
                              ? "mark"
                              : tag === "SMALL"
                                ? "small"
                                : tag === "SUB"
                                  ? "sub"
                                  : tag === "SUP"
                                    ? "sup"
                                    : tag === "A"
                                      ? "a"
                                      : "span";

    const needsWrapper = outTag !== "span" || inlineStyles.length > 0;
    if (needsWrapper) {
      hasRichMarkup = true;
      const styleAttr = inlineStyles.length ? ` style="${escapeInlineHtmlText(inlineStyles.join(";"))}"` : "";
      const href = outTag === "a" ? safeHref(node.getAttribute("href")) : undefined;
      const target = node.getAttribute("target") === "_self" ? "_self" : "_blank";
      const hrefAttr = href ? ` href="${escapeInlineHtmlText(href)}" target="${target}" rel="noopener noreferrer"` : "";
      htmlParts.push(`<${outTag}${hrefAttr}${styleAttr}>`);
      node.childNodes.forEach((child) => walk(child, transform));
      htmlParts.push(`</${outTag}>`);
    } else {
      node.childNodes.forEach((child) => walk(child, transform));
    }
  };

  const rootTransform = parentStyle.textTransform || "none";
  for (const node of nodes) walk(node, rootTransform);

  const normalizeLines = (raw: string) =>
    raw
      .split("\n")
      .map((line) => (preserveNewlines ? line : line.replace(/\s+/g, " ")).trim())
      .join("\n")
      .replace(/\n{2,}/g, "\n")
      .trim();

  const text = normalizeLines(textParts.join(""));
  if (!text) return { text: "" };
  if (!hasRichMarkup) return { text };

  const html = htmlParts
    .join("")
    .split("<br>")
    .map((line) => (preserveNewlines ? line : line.replace(/\s+/g, " ")).trim())
    .join("<br>")
    .replace(/(?:<br>){2,}/g, "<br>")
    .trim();
  return { text, html: html || undefined };
}

function urlFromCss(value: string): string {
  const match = value.match(/url\((['"]?)(.*?)\1\)/i);
  return match?.[2] ?? "";
}

function isGradient(value: string): boolean {
  return /gradient\(/i.test(value);
}

/**
 * The CSS `background` an element paints with: gradient image if any,
 * otherwise its colour (alpha preserved). Empty when it paints nothing.
 */
function paintedBackground(style: CSSStyleDeclaration): string {
  const image = style.backgroundImage;
  if (image && image !== "none" && isGradient(image)) {
    const color = isTransparent(style.backgroundColor) ? "" : ` ${cssColorValue(style.backgroundColor)}`;
    return `${image}${color}`;
  }
  if (!isTransparent(style.backgroundColor)) return cssColorValue(style.backgroundColor);
  return "";
}

function extractRotationDeg(transformStr: string): number | undefined {
  const m = (transformStr || "").match(/^matrix\(([^)]+)\)$/);
  if (!m) return undefined;
  const parts = m[1]!.split(",").map(Number);
  if (parts.length < 4 || !parts.slice(0, 4).every(Number.isFinite)) return undefined;
  const [a, b, c, d] = parts as [number, number, number, number];
  if (Math.abs(a - d) > 0.02 || Math.abs(b + c) > 0.02) return undefined;
  const deg = Math.round(((Math.atan2(b, a) * 180) / Math.PI) * 100) / 100;
  return Math.abs(deg) >= 0.25 ? deg : undefined;
}

export interface ClipBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  /** Inner corner radii [tl, tr, br, bl] in layout px from overflow:hidden + border-radius. */
  radii?: [number, number, number, number];
}

function intersectClipBounds(a: ClipBounds | null, b: ClipBounds): ClipBounds {
  if (!a) return b;
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.max(left, Math.min(a.right, b.right));
  const bottom = Math.max(top, Math.min(a.bottom, b.bottom));
  const cornerRadius = (
    idx: 0 | 1 | 2 | 3,
    matchAX: boolean,
    matchAY: boolean,
    matchBX: boolean,
    matchBY: boolean,
  ): number => {
    const ra = matchAX && matchAY ? (a.radii?.[idx] ?? 0) : 0;
    const rb = matchBX && matchBY ? (b.radii?.[idx] ?? 0) : 0;
    return Math.max(ra, rb);
  };
  const eps = 0.5;
  const aL = Math.abs(left - a.left) <= eps;
  const aT = Math.abs(top - a.top) <= eps;
  const aR = Math.abs(right - a.right) <= eps;
  const aB = Math.abs(bottom - a.bottom) <= eps;
  const bL = Math.abs(left - b.left) <= eps;
  const bT = Math.abs(top - b.top) <= eps;
  const bR = Math.abs(right - b.right) <= eps;
  const bB = Math.abs(bottom - b.bottom) <= eps;
  const radii: [number, number, number, number] = [
    cornerRadius(0, aL, aT, bL, bT),
    cornerRadius(1, aR, aT, bR, bT),
    cornerRadius(2, aR, aB, bR, bB),
    cornerRadius(3, aL, aB, bL, bB),
  ];
  const hasRadii = radii.some((r) => r > 0.5);
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    radii: hasRadii ? radii : undefined,
  };
}

export function computeClipInsetCss(
  rect: Pick<DOMRect, "left" | "top" | "right" | "bottom">,
  clipRect: ClipBounds | null,
  scaleX: number,
  scaleY: number,
): string | undefined {
  if (!clipRect) return undefined;
  const round2 = (v: number) => Math.round(v * 100) / 100;
  const top = Math.max(0, round2((clipRect.top - rect.top) * scaleY));
  const right = Math.max(0, round2((rect.right - clipRect.right) * scaleX));
  const bottom = Math.max(0, round2((rect.bottom - clipRect.bottom) * scaleY));
  const left = Math.max(0, round2((clipRect.left - rect.left) * scaleX));
  const hasInset = top > 0.5 || right > 0.5 || bottom > 0.5 || left > 0.5;

  let effRadii: [number, number, number, number] | null = null;
  if (clipRect.radii) {
    const [rtl, rtr, rbr, rbl] = clipRect.radii;
    const scaleR = Math.min(scaleX, scaleY);
    const cornerEff = (r: number, dx: number, dy: number): number => {
      if (r <= 0.5 || dx >= r || dy >= r) return 0;
      const eff = Math.max(0, r - Math.max(dx, dy)) * scaleR;
      return eff > 0.5 ? round2(eff) : 0;
    };
    const dxL = Math.max(0, rect.left - clipRect.left);
    const dxR = Math.max(0, clipRect.right - rect.right);
    const dyT = Math.max(0, rect.top - clipRect.top);
    const dyB = Math.max(0, clipRect.bottom - rect.bottom);
    const c: [number, number, number, number] = [
      cornerEff(rtl, dxL, dyT),
      cornerEff(rtr, dxR, dyT),
      cornerEff(rbr, dxR, dyB),
      cornerEff(rbl, dxL, dyB),
    ];
    if (c.some((v) => v > 0.5)) effRadii = c;
  }

  if (!hasInset && !effRadii) return undefined;
  if (effRadii) {
    return `inset(${top}px ${right}px ${bottom}px ${left}px round ${effRadii[0]}px ${effRadii[1]}px ${effRadii[2]}px ${effRadii[3]}px)`;
  }
  return `inset(${top}px ${right}px ${bottom}px ${left}px)`;
}

function mapRect(
  rect: DOMRect,
  root: DOMRect,
  scaleX: number,
  scaleY: number,
): { x: number; y: number; width: number; height: number } {
  return {
    x: (rect.left - root.left) * scaleX,
    y: (rect.top - root.top) * scaleY,
    width: rect.width * scaleX,
    height: rect.height * scaleY,
  };
}

function measureNaturalBounds(root: Element, rootRect: DOMRect): { width: number; height: number } {
  const htmlEl = root as HTMLElement;
  let maxRight = Math.max(rootRect.width, htmlEl.scrollWidth || 0);
  let maxBottom = Math.max(rootRect.height, htmlEl.scrollHeight || 0);
  root.querySelectorAll("*").forEach((el) => {
    if (isInsideClosedDetails(el)) return;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return;
    const r = el.getBoundingClientRect();
    if (isVisuallyHiddenOrOffscreen(el, style, r, rootRect)) return;
    if (r.width > 0.5 && r.height > 0.5) {
      maxRight = Math.max(maxRight, r.right - rootRect.left);
      maxBottom = Math.max(maxBottom, r.bottom - rootRect.top);
    }
  });
  return {
    width: Math.max(320, Math.round(maxRight || SLIDE_WIDTH)),
    height: Math.max(200, Math.round(maxBottom || SLIDE_HEIGHT)),
  };
}

const EXISTING_LIST_MARKER_RE = /^(?:[\u2022\u25e6\u25aa\u25ab\u25b8\u25b9\u25ba\u2013\u2014\-*]|\d+[.)]|[a-zA-Z][.)]|[ivxlcdmIVXLCDM]+\.)\s/;

function formatOrderedListMarker(n: number, styleType: string): string {
  const lower = styleType.toLowerCase();
  if (lower === "decimal-leading-zero") {
    return `${n >= 0 && n < 10 ? "0" : ""}${n}. `;
  }
  if (lower === "lower-alpha" || lower === "lower-latin" || lower === "upper-alpha" || lower === "upper-latin") {
    if (n <= 0) return `${n}. `;
    let num = n;
    let out = "";
    while (num > 0) {
      num--;
      out = String.fromCharCode(97 + (num % 26)) + out;
      num = Math.floor(num / 26);
    }
    return `${lower.startsWith("upper") ? out.toUpperCase() : out}. `;
  }
  if (lower === "lower-roman" || lower === "upper-roman") {
    if (n <= 0 || n >= 4000) return `${n}. `;
    const vals = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1];
    const syms = ["m", "cm", "d", "cd", "c", "xc", "l", "xl", "x", "ix", "v", "iv", "i"];
    let num = n;
    let out = "";
    for (let i = 0; i < vals.length; i++) {
      while (num >= vals[i]!) {
        out += syms[i]!;
        num -= vals[i]!;
      }
    }
    return `${lower.startsWith("upper") ? out.toUpperCase() : out}. `;
  }
  return `${n}. `;
}

function unquoteCssContent(value: string | undefined): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (trimmed === "none" || trimmed === "normal" || trimmed === "\"\"" || trimmed === "''") return "";
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).replace(/\\(["'\\])/g, "$1");
  }
  return "";
}

function computeListMarker(el: Element, style: CSSStyleDeclaration): string | null {
  const tagUpper = el.tagName.toUpperCase();
  const isSummary = tagUpper === "SUMMARY" && el.parentElement?.tagName.toUpperCase() === "DETAILS";
  const isListItem = tagUpper === "LI" || isSummary || style.display === "list-item";
  if (!isListItem) return null;

  const listStyleType = (style.listStyleType || "").trim();
  const lower = listStyleType.toLowerCase();

  if (lower === "none") {
    try {
      const win = el.ownerDocument?.defaultView ?? window;
      const before = win.getComputedStyle(el, "::before");
      if (before && before.display !== "none" && before.visibility !== "hidden") {
        const text = unquoteCssContent(before.content).trim();
        if (text && text.length <= 8) return `${text} `;
      }
    } catch {
      // ignore pseudo-element lookup errors
    }
    return null;
  }

  if (lower === "disclosure-open") return "\u25bc ";
  if (lower === "disclosure-closed") return "\u25b8 ";
  if (isSummary) return el.parentElement!.hasAttribute("open") ? "\u25bc " : "\u25b8 ";
  if (lower === "disc") return "\u2022 ";
  if (lower === "circle") return "\u25e6 ";
  if (lower === "square") return "\u25aa ";

  if (
    lower === "decimal" ||
    lower === "decimal-leading-zero" ||
    lower === "lower-alpha" ||
    lower === "lower-latin" ||
    lower === "upper-alpha" ||
    lower === "upper-latin" ||
    lower === "lower-roman" ||
    lower === "upper-roman"
  ) {
    const parent = el.parentElement;
    const siblings = parent
      ? [...parent.children].filter((child) => child.tagName.toUpperCase() === "LI")
      : [el];
    const isOl = parent?.tagName.toUpperCase() === "OL";
    const reversed = Boolean(isOl && parent?.hasAttribute("reversed"));
    const startAttr = isOl ? Number.parseInt(parent?.getAttribute("start") ?? "", 10) : Number.NaN;
    let current = Number.isFinite(startAttr) ? startAttr : reversed ? siblings.length : 1;
    for (const sib of siblings) {
      const valAttr = Number.parseInt(sib.getAttribute("value") ?? "", 10);
      if (Number.isFinite(valAttr)) current = valAttr;
      if (sib === el) {
        return formatOrderedListMarker(current, lower);
      }
      current += reversed ? -1 : 1;
    }
    return formatOrderedListMarker(1, lower);
  }

  const customString = unquoteCssContent(listStyleType);
  if (customString) {
    return /\s$/.test(customString) ? customString : `${customString} `;
  }

  if (el.parentElement?.tagName.toUpperCase() === "OL") {
    const siblings = [...el.parentElement.children].filter((child) => child.tagName.toUpperCase() === "LI");
    const idx = Math.max(0, siblings.indexOf(el));
    return `${idx + 1}. `;
  }
  return "\u2022 ";
}

const VISUALLY_HIDDEN_CLASS_RE =
  /^(sr-only|visually-hidden|screen-reader-text|skip-link|skip-to-content|skip-nav)$/i;

/**
 * True when an element is intentionally hidden visually or parked offscreen
 * (e.g. keyboard skip-links with `translateY(-100%)`, `.sr-only`,
 * `clip: rect(0,0,0,0)`, `clip-path: inset(50%)`, or 1×1 hidden boxes).
 * Skipped during both `revealBuildSteps` and `visit` so offscreen a11y
 * elements never leak onto the visible canvas.
 */
export function isVisuallyHiddenOrOffscreen(
  el: Element,
  style: Pick<
    CSSStyleDeclaration,
    "display" | "visibility" | "position" | "overflow" | "overflowX" | "overflowY" | "clip" | "clipPath"
  >,
  rect: Pick<DOMRect, "left" | "top" | "right" | "bottom" | "width" | "height">,
  rootRect: Pick<DOMRect, "left" | "top" | "right" | "bottom" | "width" | "height">,
): boolean {
  if (style.display === "none" || style.visibility === "hidden") return true;
  if (el.classList) {
    for (const cls of el.classList) {
      if (VISUALLY_HIDDEN_CLASS_RE.test(cls)) return true;
    }
  }
  const clip = (style.clip || "").replace(/\s+/g, "").toLowerCase();
  if (clip === "rect(0px,0px,0px,0px)" || clip === "rect(0,0,0,0)" || clip === "rect(1px,1px,1px,1px)") {
    return true;
  }
  const clipPath = (style.clipPath || "").replace(/\s+/g, "").toLowerCase();
  if (/^inset\((50%|100%)/.test(clipPath)) {
    return true;
  }
  const isPositioned = style.position === "absolute" || style.position === "fixed";
  const clipsOverflow =
    style.overflow === "hidden" || style.overflowX === "hidden" || style.overflowY === "hidden";
  if (isPositioned && clipsOverflow && rect.width <= 2 && rect.height <= 2) {
    return true;
  }
  // Entirely above or left of the canvas root (e.g. skip-link with translateY(-100%) or left: -9999px)
  if (rootRect.width > 0 && rootRect.height > 0) {
    if (rect.bottom <= rootRect.top + 1 || rect.right <= rootRect.left + 1) {
      return true;
    }
  }
  return false;
}

function resolveCssAxisPosition(raw: string, containerSize: number, itemSize: number): number {
  const value = raw.trim().toLowerCase();
  if (!value || value === "left" || value === "top") return 0;
  if (value === "center") return (containerSize - itemSize) / 2;
  if (value === "right" || value === "bottom") return containerSize - itemSize;

  const edgeOffset = value.match(/^(left|right|top|bottom)\s+(-?\d*\.?\d+)(px|%)$/);
  if (edgeOffset) {
    const edge = edgeOffset[1]!;
    const num = Number.parseFloat(edgeOffset[2]!);
    const offset = edgeOffset[3] === "%" ? (containerSize * num) / 100 : num;
    if (edge === "right" || edge === "bottom") return containerSize - itemSize - offset;
    return offset;
  }

  const calcMatch = value.match(/^calc\(\s*(-?\d*\.?\d+)%\s*([+-])\s*(-?\d*\.?\d+)px\s*\)$/);
  if (calcMatch) {
    const pct = Number.parseFloat(calcMatch[1]!);
    const sign = calcMatch[2] === "-" ? -1 : 1;
    const px = Number.parseFloat(calcMatch[3]!);
    return (containerSize - itemSize) * (pct / 100) + sign * px;
  }

  if (value.endsWith("%")) {
    const pct = Number.parseFloat(value);
    if (Number.isFinite(pct)) return (containerSize - itemSize) * (pct / 100);
  }
  const px = Number.parseFloat(value);
  return Number.isFinite(px) ? px : 0;
}

/**
 * Extract intrinsic pixel dimensions from an inline `data:image/svg+xml` URI
 * (via `width`/`height` attributes or `viewBox`) so `background-size: auto`
 * icons (like custom `<select>` chevrons) keep their true size instead of
 * stretching across the whole control.
 */
export function parseSvgDataUriSize(dataUri: string): { width: number; height: number } | null {
  if (!dataUri || !/^data:image\/svg\+xml/i.test(dataUri.trim())) return null;
  const comma = dataUri.indexOf(",");
  if (comma < 0) return null;
  const header = dataUri.slice(0, comma).toLowerCase();
  const payload = dataUri.slice(comma + 1);
  let svgText = "";
  try {
    if (header.includes(";base64")) {
      svgText = typeof atob === "function" ? atob(payload) : Buffer.from(payload, "base64").toString("utf8");
    } else {
      svgText = decodeURIComponent(payload);
    }
  } catch {
    return null;
  }
  const openTag = svgText.match(/<svg\b([^>]*)>/i)?.[1];
  if (!openTag) return null;
  const parsePxAttr = (name: string): number | null => {
    const m = openTag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]+)"|'([^']+)')`, "i"));
    const raw = (m?.[1] ?? m?.[2] ?? "").trim();
    if (!raw || raw.endsWith("%")) return null;
    const n = Number.parseFloat(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  let w = parsePxAttr("width");
  let h = parsePxAttr("height");
  const vbMatch = openTag.match(/\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  const vbParts = (vbMatch?.[1] ?? vbMatch?.[2] ?? "")
    .trim()
    .split(/[\s,]+/)
    .map((v) => Number.parseFloat(v));
  const vbW = vbParts.length === 4 && Number.isFinite(vbParts[2]) && vbParts[2]! > 0 ? vbParts[2]! : null;
  const vbH = vbParts.length === 4 && Number.isFinite(vbParts[3]) && vbParts[3]! > 0 ? vbParts[3]! : null;
  if (w == null && h == null) {
    if (vbW != null && vbH != null) return { width: vbW, height: vbH };
    return null;
  }
  if (w == null) w = vbW && vbH ? h! * (vbW / vbH) : h!;
  if (h == null) h = vbW && vbH ? w * (vbH / vbW) : w;
  return w > 0 && h > 0 ? { width: w, height: h } : null;
}

/**
 * Keep centered and right-aligned text anchored around its measured visual
 * alignment when adding `widthSlack` so extra safety width never shifts
 * centered buttons or right-aligned badges off-center.
 */
export function computeAlignedTextBox(
  x: number,
  width: number,
  widthSlack: number,
  textAlign: "left" | "center" | "right",
): { x: number; width: number } {
  const baseW = Math.ceil(width);
  const nextW = baseW + widthSlack;
  const delta = nextW - width;
  if (textAlign === "center") {
    return { x: x - delta / 2, width: nextW };
  }
  if (textAlign === "right") {
    return { x: x - delta, width: nextW };
  }
  return { x, width: nextW };
}

/**
 * CSS 2.1 painting order bucket for sibling elements within a container:
 * negative z-index -> normal static flow -> positioned (auto/0) -> positive z-index.
 */
export function cssPaintRank(position: string | undefined, zIndex: string | undefined): [number, number] {
  const pos = (position || "static").toLowerCase();
  if (pos === "static") return [1, 0];
  const rawZ = (zIndex || "auto").trim().toLowerCase();
  if (rawZ && rawZ !== "auto") {
    const parsed = Number.parseInt(rawZ, 10);
    if (Number.isFinite(parsed)) {
      if (parsed < 0) return [0, parsed];
      if (parsed > 0) return [3, parsed];
      return [2, 0];
    }
  }
  return [2, 0];
}

export function resolveSmallBgImageRect(
  style: Pick<CSSStyleDeclaration, "backgroundRepeat" | "backgroundSize" | "backgroundPositionX" | "backgroundPositionY" | "backgroundPosition">,
  rect: { left: number; top: number; width: number; height: number },
  bgImage?: string,
): DOMRect | null {
  const repeat = (style.backgroundRepeat || "").toLowerCase();
  if (!repeat.includes("no-repeat")) return null;
  const rawSize = (style.backgroundSize || "").split(",")[0]?.trim().toLowerCase() ?? "";
  if (rawSize === "cover" || rawSize === "contain") return null;

  const parts = rawSize ? rawSize.split(/\s+/) : ["auto"];
  const parseDim = (token: string | undefined, ref: number): number | null => {
    if (!token || token === "auto") return null;
    if (token.endsWith("%")) {
      const p = Number.parseFloat(token);
      return Number.isFinite(p) ? (ref * p) / 100 : null;
    }
    const n = Number.parseFloat(token);
    return Number.isFinite(n) ? n : null;
  };
  let w = parseDim(parts[0], rect.width);
  let h = parseDim(parts[1], rect.height);
  if (w == null || h == null) {
    const intrinsic = bgImage ? parseSvgDataUriSize(bgImage) : null;
    if (intrinsic) {
      if (w == null && h == null) {
        w = intrinsic.width;
        h = intrinsic.height;
      } else if (w == null) {
        w = h! * (intrinsic.width / intrinsic.height);
      } else {
        h = w * (intrinsic.height / intrinsic.width);
      }
    } else if (w == null && h == null) {
      return null;
    } else if (w == null) {
      w = h!;
    } else {
      h = w;
    }
  }
  if (w == null || h == null || w <= 0 || h <= 0) return null;
  // Treat large backgrounds as full-box images rather than small embedded icons.
  if (w >= rect.width * 0.72 && h >= rect.height * 0.72) return null;

  const posXRaw =
    (style.backgroundPositionX || "").split(",")[0]?.trim() ||
    (style.backgroundPosition || "").split(",")[0]?.trim().split(/\s+/)[0] ||
    "0px";
  const posYRaw =
    (style.backgroundPositionY || "").split(",")[0]?.trim() ||
    (style.backgroundPosition || "").split(",")[0]?.trim().split(/\s+/)[1] ||
    "50%";

  const ox = resolveCssAxisPosition(posXRaw, rect.width, w);
  const oy = resolveCssAxisPosition(posYRaw, rect.height, h);
  const clampedX = Math.max(0, Math.min(rect.width - w, ox));
  const clampedY = Math.max(0, Math.min(rect.height - h, oy));
  const x = rect.left + clampedX;
  const y = rect.top + clampedY;
  return typeof DOMRect === "function"
    ? new DOMRect(x, y, w, h)
    : ({ x, y, width: w, height: h, left: x, top: y, right: x + w, bottom: y + h, toJSON: () => ({}) } as DOMRect);
}

function parseCounterOperations(raw: string | undefined, defaultValue: number): Array<{ name: string; value: number }> {
  if (!raw || raw === "none" || raw === "normal") return [];
  const tokens = raw.trim().split(/\s+/);
  const ops: Array<{ name: string; value: number }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i]!;
    if (!name || name === "none") continue;
    const next = tokens[i + 1];
    if (next && /^-?\d+$/.test(next)) {
      ops.push({ name, value: Number.parseInt(next, 10) });
      i += 1;
    } else {
      ops.push({ name, value: defaultValue });
    }
  }
  return ops;
}

function formatCssCounter(value: number, styleName = "decimal"): string {
  const s = styleName.trim().toLowerCase();
  if (s === "decimal-leading-zero") {
    return value >= 0 && value < 10 ? `0${value}` : String(value);
  }
  if (s === "lower-alpha" || s === "lower-latin") {
    if (value >= 1 && value <= 26) return String.fromCharCode(96 + value);
  }
  if (s === "upper-alpha" || s === "upper-latin") {
    if (value >= 1 && value <= 26) return String.fromCharCode(64 + value);
  }
  if (s === "upper-roman" || s === "lower-roman") {
    const map: Array<[number, string]> = [
      [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"],
      [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
    ];
    let n = Math.max(1, Math.min(3999, Math.round(value)));
    let out = "";
    for (const [v, sym] of map) {
      while (n >= v) {
        out += sym;
        n -= v;
      }
    }
    return s === "lower-roman" ? out.toLowerCase() : out;
  }
  return String(value);
}

function decodeCssEscapes(str: string): string {
  return str
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/\\(.)/g, "$1");
}

function resolvePseudoContent(
  rawContent: string,
  el: Element,
  counters: Map<string, number>,
): { kind: "none" } | { kind: "empty" } | { kind: "text"; text: string } {
  const trimmed = (rawContent || "").trim();
  if (!trimmed || trimmed === "none" || trimmed === "normal") return { kind: "none" };
  if (trimmed === '""' || trimmed === "''") return { kind: "empty" };

  let out = "";
  let matchedAny = false;
  const tokenRe = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|counter\(\s*([a-z0-9_-]+)(?:\s*,\s*([a-z0-9_-]+))?\s*\)|attr\(\s*([a-z0-9_-]+)\s*\)/gi;
  for (const m of trimmed.matchAll(tokenRe)) {
    matchedAny = true;
    if (m[1] !== undefined) {
      out += decodeCssEscapes(m[1]);
    } else if (m[2] !== undefined) {
      out += decodeCssEscapes(m[2]);
    } else if (m[3] !== undefined) {
      const val = counters.get(m[3]) ?? 0;
      out += formatCssCounter(val, m[4] || "decimal");
    } else if (m[5] !== undefined) {
      out += el.getAttribute(m[5]) ?? "";
    }
  }
  if (!matchedAny) return { kind: "none" };
  return out === "" ? { kind: "empty" } : { kind: "text", text: out };
}

const inertHandlers = new WeakMap<Element, string>();

/** Index relationships before measuring. Keep IDs as opaque strings, not selectors. */
function inspectActions(root: Element) {
  const actions = new Map<Element, InteractiveFields>();
  const panels = new Map<Element, Element>();
  const ids = new Map([...root.querySelectorAll("[id]")].map((el) => [el.id, el]));
  const groups = new Map<Element, string>();
  const tabs = new Map<string, Element[]>();
  for (const el of root.querySelectorAll("*")) {
    if (
      !inertHandlers.has(el) &&
      !el.matches(
        "a[href],button,summary,[role=button],[role=tab],[data-tab],[data-tab-target]," +
          "[data-copy],[data-clipboard-text],[data-href],[data-toggle],[aria-controls],[aria-expanded],[data-target],[onclick],input",
      )
    )
      continue;
    const attrs = Object.fromEntries([...el.attributes].map((a) => [a.name, a.value]));
    attrs.onclick = inertHandlers.get(el) ?? attrs.onclick ?? "";
    const parent = el.closest("[role=tablist],[data-tab-group]") ?? el.parentElement!;
    if (!groups.has(parent)) groups.set(parent, parent.getAttribute("data-tab-group") || parent.id || uid("tabs"));
    const copyTarget = attrs["data-clipboard-target"] || attrs["data-copy"];
    const explicitCode = copyTarget?.startsWith("#") ? ids.get(copyTarget.slice(1)) : undefined;
    if (explicitCode) attrs["data-copy"] = explicitCode.textContent || "";
    const code =
      [el.previousElementSibling, el.nextElementSibling].find((e) => e?.matches("pre,code")) ??
      (el.parentElement?.children.length === 2 ? el.parentElement.querySelector("pre,code") : null);
    const fields = detectInteraction(
      el.localName,
      attrs,
      el.textContent?.trim() || attrs.value || "",
      code?.textContent?.trim(),
      groups.get(parent),
    );
    const action = fields.interaction;
    if (!action) continue;
    fields.interactionId = uid("action");
    actions.set(el, fields);
    if (action.kind === "toggle") {
      if (el.localName === "summary" && el.parentElement?.localName === "details") {
        action.open = el.parentElement.hasAttribute("open");
        panels.set(el.parentElement, el);
      } else {
        for (const id of action.targetIds) {
          const panel = ids.get(id);
          if (!panel || panel.contains(el)) continue;
          if (!el.hasAttribute("aria-expanded")) action.open = computedStyleOf(panel).display !== "none";
          panels.set(panel, el);
        }
      }
      action.targetIds = [];
    } else if (action.kind === "tab") {
      const panel =
        ids.get(action.panelIds![0]) ??
        ids.get("panel-" + action.tabId) ??
        [...root.querySelectorAll("[data-tab-panel],[data-panel],[role=tabpanel]")].find(
          (p) =>
            p.getAttribute("data-tab-panel") === action.tabId ||
            p.getAttribute("data-panel") === action.tabId ||
            (el.id && p.getAttribute("aria-labelledby") === el.id),
        );
      action.panelIds = [];
      if (panel && !panel.contains(el)) panels.set(panel, el);
      const members = tabs.get(action.tabGroup) ?? [];
      members.push(el);
      tabs.set(action.tabGroup, members);
    }
  }
  for (const members of tabs.values()) {
    const selected =
      members.find((el) => {
        const a = actions.get(el)?.interaction;
        return a?.kind === "tab" && a.active;
      }) ??
      [...panels].find(([panel, el]) => members.includes(el) && computedStyleOf(panel).display !== "none")?.[1] ??
      members[0];
    for (const member of members) {
      const a = actions.get(member)?.interaction;
      if (a?.kind === "tab") a.active = member === selected;
    }
  }
  return { actions, panels };
}

function flattenSlideEl(
  root: Element,
  index: number,
  isSlideDeck = true,
  declaredSize?: { width?: number; height?: number },
): Slide {
  const slide = emptySlide(`Slide ${index + 1}`);
  revealBuildSteps(root);
  const rootRect = root.getBoundingClientRect();
  const natural = measureNaturalBounds(root, rootRect);
  const effectiveW = rootRect.width >= 200 ? rootRect.width : natural.width >= 200 ? natural.width : SLIDE_WIDTH;
  const effectiveH = rootRect.height >= 200 ? rootRect.height : natural.height >= 200 ? natural.height : SLIDE_HEIGHT;
  const scaleX = isSlideDeck ? SLIDE_WIDTH / Math.max(effectiveW, 1) : 1;
  const scaleY = isSlideDeck ? SLIDE_HEIGHT / Math.max(effectiveH, 1) : 1;
  const scale = scaleX;
  if (!isSlideDeck) {
    slide.width = declaredSize?.width ? Math.max(declaredSize.width, natural.width) : natural.width;
    slide.height = declaredSize?.height ? Math.max(declaredSize.height, natural.height) : natural.height;
  } else if (natural.height > effectiveH * 1.15 && effectiveH > 0) {
    slide.width = SLIDE_WIDTH;
    slide.height = Math.round(natural.height * scaleX);
  }
  const rootStyle = getComputedStyle(root);
  let rootBackground = paintedBackground(rootStyle);
  if (!rootBackground) {
    let anc: Element | null = root.parentElement;
    while (anc && !rootBackground) {
      rootBackground = paintedBackground(getComputedStyle(anc));
      anc = anc.parentElement;
    }
  }
  if (rootBackground) slide.background = rootBackground;
  // A translucent slide root shows the page behind it; bake that in.
  if (rootBackground && colorAlpha(rootStyle.backgroundColor) < 1 && !isGradient(rootBackground)) {
    let behind = "";
    let anc: Element | null = root.parentElement;
    while (anc && !behind) {
      behind = paintedBackground(getComputedStyle(anc));
      anc = anc.parentElement;
    }
    if (behind) slide.background = `linear-gradient(${rootBackground}, ${rootBackground}) ${behind}`;
  }

  const { actions, panels } = inspectActions(root);
  const layers = new Map<Element, SlideComponent[]>();
  const rememberAnchor = (items: SlideComponent[], id: string) => {
    const first = items.reduce<SlideComponent | undefined>((a, b) => !a || b.y < a.y ? b : a, undefined);
    if (!first) return;
    if (!first.anchorId) first.anchorId = id;
    else if (first.anchorId !== id) (first.anchorAliases ??= []).push(id);
  };
  const steps = collectSteps(root);
  // Every layer made from the element being visited carries its entrance and group.
  let animation: LayerAnimation | undefined;
  let currentGroupId: string | undefined;
  const round = (value: number) => Math.round(value * 100) / 100;
  const round1 = (value: number) => Math.round(value * 10) / 10;
  const add = (component: SlideComponent) => {
    const withGroup =
      currentGroupId && !component.groupId ? { ...component, groupId: currentGroupId } : component;
    const boxed = clampComponent(animation ? { ...withGroup, animation } : withGroup);
    const minW = boxed.type === "container" ? 1 : 8;
    const minH = boxed.type === "container" ? 1 : 4;
    if (boxed.width < minW || boxed.height < minH) return;
    slide.components.push(boxed);
  };

  const isSkippedChild = (child: Element): boolean => {
    if (isInsideClosedDetails(child)) return true;
    const t = child.tagName.toUpperCase();
    if (t === "SCRIPT" || t === "STYLE" || t === "NOSCRIPT" || t === "TEMPLATE") return true;
    const cStyle = computedStyleOf(child);
    if (cStyle.display === "none" || cStyle.visibility === "hidden" || Number.parseFloat(cStyle.opacity) === 0) {
      return true;
    }
    const cRect = child.getBoundingClientRect();
    return isVisuallyHiddenOrOffscreen(child, cStyle, cRect, rootRect);
  };

  const emitTextRun = (
    el: Element,
    runNodes: Node[],
    style: CSSStyleDeclaration,
    rect: DOMRect,
    opacity: number,
    hasNonInlineSiblings: boolean,
    prefixMarker?: string,
  ) => {
    const visibleRunNodes = runNodes.filter((n) => !isElementNode(n) || !isSkippedChild(n));
    const serialized = serializeInlineNodes(visibleRunNodes, style, scale, isSkippedChild);
    let text = serialized.text;
    let html = serialized.html;
    if (!text) return;
    const appliedMarker =
      prefixMarker && !EXISTING_LIST_MARKER_RE.test(text) ? prefixMarker : undefined;
    if (appliedMarker) {
      text = appliedMarker + text;
      if (html) html = escapeInlineHtmlText(appliedMarker) + html;
    }

    const textRect = nodesTextRect(visibleRunNodes);
    const padL = Number.parseFloat(style.paddingLeft) || 0;
    const padR = Number.parseFloat(style.paddingRight) || 0;
    const padT = Number.parseFloat(style.paddingTop) || 0;
    const padB = Number.parseFloat(style.paddingBottom) || 0;
    const borderL = Number.parseFloat(style.borderLeftWidth) || 0;
    const borderR = Number.parseFloat(style.borderRightWidth) || 0;
    const borderT = Number.parseFloat(style.borderTopWidth) || 0;
    const borderB = Number.parseFloat(style.borderBottomWidth) || 0;

    const contentLeft = rect.left + borderL + padL;
    const contentRight = Math.max(contentLeft + 8, rect.right - borderR - padR);
    const contentTop = rect.top + borderT + padT;
    const contentBottom = Math.max(contentTop + 4, rect.bottom - borderB - padB);
    const contentWidth = Math.max(8, contentRight - contentLeft);

    const rawFontSize = px(style.fontSize, 24);
    const fontSize = Math.max(8, round1(rawFontSize * scale));
    const metrics = measureLineMetrics(visibleRunNodes, rawFontSize, style.lineHeight);
    const lineHeight = metrics.lineHeight;
    const letterSpacing = px(style.letterSpacing) * scale;
    const wordSpacing = px(style.wordSpacing) * scale;
    const fontVariantNumeric =
      style.fontVariantNumeric && style.fontVariantNumeric !== "normal" ? style.fontVariantNumeric : undefined;
    const rawWordBreak = (style.wordBreak || "").toLowerCase();
    const rawOverflowWrap = (style.overflowWrap || "").toLowerCase();
    const wordBreak: SlideComponent["wordBreak"] =
      rawWordBreak === "break-all"
        ? "break-all"
        : rawWordBreak === "break-word" || rawOverflowWrap === "break-word" || rawOverflowWrap === "anywhere"
          ? "break-word"
          : undefined;
    const textOverflow: SlideComponent["textOverflow"] =
      style.textOverflow === "ellipsis" && style.overflow === "hidden" ? "ellipsis" : undefined;
    const rawAlign = (style.textAlign || "").toLowerCase();
    let textAlign: NonNullable<SlideComponent["textAlign"]> =
      rawAlign === "center" || rawAlign === "-webkit-center"
        ? "center"
        : rawAlign === "right" || rawAlign === "-webkit-right" || rawAlign === "end"
          ? "right"
          : "left";
    if (!hasNonInlineSiblings && textAlign === "left") {
      const disp = (style.display || "").toLowerCase();
      if (disp === "flex" || disp === "inline-flex" || disp === "grid" || disp === "inline-grid") {
        const jc = (style.justifyContent || "").toLowerCase();
        const ji = (style.justifyItems || "").toLowerCase();
        if (jc === "center" || ji === "center") textAlign = "center";
        else if (jc === "flex-end" || jc === "end" || jc === "right" || ji === "end" || ji === "right") {
          textAlign = "right";
        }
      }
    }

    const wrappedInlineOnly =
      !hasNonInlineSiblings &&
      !html &&
      style.display === "inline" &&
      el.getClientRects().length > 1;
    const lines = wrappedInlineOnly ? inlineLines(el) : [];
    if (lines.length > 1) {
      for (const line of lines) {
        const lineText = applyTextTransform(line.text, style.textTransform || "none");
        const lineBox = mapRect(line.rect, rootRect, scaleX, scaleY);
        add({
          id: uid("text"),
          type: "text",
          name: layerName(lineText),
          x: round(lineBox.x),
          y: round(lineBox.y),
          width: Math.ceil(lineBox.width + Math.max(8, fontSize * 0.5)),
          height: Math.ceil(Math.max(lineBox.height, fontSize * lineHeight) + 2),
          opacity: round(opacity),
          text: lineText,
          fontSize,
          fontWeight: Number.parseInt(style.fontWeight, 10) || 400,
          fontFamily: style.fontFamily,
          fontStyle: style.fontStyle === "italic" || style.fontStyle === "oblique" ? "italic" : undefined,
          textDecoration: (style.textDecorationLine || style.textDecoration || "").includes("underline")
            ? "underline"
            : (style.textDecorationLine || style.textDecoration || "").includes("line-through")
              ? "line-through"
              : undefined,
          color: cssColorValue(style.color),
          textAlign: "left",
          lineHeight: round(lineHeight),
          letterSpacing: Number.isFinite(letterSpacing) && letterSpacing !== 0 ? round(letterSpacing) : undefined,
        });
      }
      return;
    }

    // Position the text layer using its actual content/text bounds rather than the outer border box.
    // This prevents asymmetric padding (e.g. padding-left: 14px, padding-top: 0) or adjacent floats/badges
    // from placing text at the wrong x coordinate.
    let rawLeft = contentLeft;
    let rawTop = contentTop;
    let rawWidth = contentWidth;
    let rawHeight = Math.max(contentBottom - contentTop, textRect?.height ?? 0);

    const rawSingleLineH = (fontSize / Math.max(scale, 0.01)) * lineHeight;
    const tagNameUpper = el.tagName.toUpperCase();
    const styleNoWrap = style.whiteSpace === "nowrap" || style.whiteSpace === "pre";
    const isInteractiveControl =
      tagNameUpper === "BUTTON" ||
      tagNameUpper === "A" ||
      tagNameUpper === "LABEL" ||
      Boolean(el.closest("button, a"));
    const isSingleLine = Boolean(textRect && textRect.height <= rawSingleLineH * 1.65 && !text.includes("\n"));
    const preserveNoWrap =
      !text.includes("\n") &&
      (styleNoWrap || (isSingleLine && isInteractiveControl && text.length <= 60));

    if (textRect) {
      rawTop = textRect.top;
      rawHeight = Math.max(textRect.height, rawSingleLineH);
      const boundedRight = Math.min(contentRight, Math.max(rootRect.right, textRect.right));
      if (preserveNoWrap) {
        if (!hasNonInlineSiblings && textAlign === "center") {
          const needed = Math.max(contentWidth, textRect.width + 6);
          rawLeft = contentLeft + contentWidth / 2 - needed / 2;
          rawWidth = needed;
        } else if (!hasNonInlineSiblings && textAlign === "right") {
          const needed = Math.max(contentWidth, textRect.width + 6);
          rawLeft = contentRight - needed;
          rawWidth = needed;
        } else {
          rawLeft = hasNonInlineSiblings || textRect.left > contentLeft + 1.5 ? textRect.left : Math.max(contentLeft, textRect.left);
          rawWidth = Math.max(textRect.width + 6, Math.min(contentWidth, textRect.width * 1.18 + Math.max(20, fontSize)));
        }
      } else if (!hasNonInlineSiblings && textAlign === "center") {
        const needed = Math.max(boundedRight - contentLeft, textRect.width);
        rawLeft = contentLeft + (boundedRight - contentLeft) / 2 - needed / 2;
        rawWidth = needed;
      } else if (!hasNonInlineSiblings && textAlign === "right") {
        const needed = Math.max(boundedRight - contentLeft, textRect.width);
        rawLeft = boundedRight - needed;
        rawWidth = needed;
      } else if (isSingleLine && textAlign === "left") {
        rawLeft = hasNonInlineSiblings || textRect.left > contentLeft + 1.5 ? textRect.left : Math.max(contentLeft, textRect.left);
        const tightWidth = Math.ceil(textRect.width * 1.2 + Math.max(24, fontSize));
        rawWidth = Math.max(8, Math.min(Math.max(textRect.width, boundedRight - rawLeft), tightWidth));
      } else if (hasNonInlineSiblings || textRect.left > contentLeft + 1.5) {
        // Text is offset to the right of a badge, float, bullet, or sibling element
        rawLeft = textRect.left;
        rawWidth = Math.max(textRect.width, boundedRight - textRect.left);
      } else {
        rawLeft = Math.max(contentLeft, textRect.left);
        rawWidth = Math.max(textRect.width, boundedRight - rawLeft);
      }
    }

    if (appliedMarker && textAlign === "left") {
      const rawFontSize = Number.parseFloat(style.fontSize) || 16;
      const desiredGutter = Math.max(rawFontSize * 0.9, appliedMarker.length * rawFontSize * 0.55);
      const shift = Math.min(desiredGutter, Math.max(0, rawLeft - rootRect.left));
      rawLeft -= shift;
      rawWidth += shift + (desiredGutter - shift);
    }

    if (textRect) {
      // Range.getClientRects() returns glyph ascent-to-descent boxes, which sit
      // half-leading below the CSS line box top. Shift rawTop up by half-leading
      // so the rendered text layer's glyphs align with the source page.
      const halfLeading = Math.min(
        Math.max(0, (rawSingleLineH - metrics.firstLineHeight) / 2),
        rawFontSize * 0.4,
      );
      if (halfLeading > 0.25) {
        rawTop = Math.max(contentTop, rawTop - halfLeading);
      }
    }

    const mapped = mapRect(
      new DOMRect(rawLeft, rawTop, rawWidth, rawHeight),
      rootRect,
      scaleX,
      scaleY,
    );
    const singleLineH = fontSize * lineHeight;
    const minLinesHeight = Math.ceil(metrics.lineCount * fontSize * lineHeight);
    const isMultiLineWrapped = metrics.lineCount > 1 && !text.includes("\n");
    const isSingleLineOrHardBreak = metrics.lineCount <= 1 || mapped.height <= singleLineH * 1.65 || text.includes("\n");
    const widthSlack = preserveNoWrap
      ? Math.max(10, Math.ceil(fontSize * 0.5))
      : isMultiLineWrapped
        ? 2
        : isSingleLineOrHardBreak
          ? Math.max(8, Math.ceil(fontSize * 0.4))
          : 2;

    const alignedBox = computeAlignedTextBox(mapped.x, mapped.width, widthSlack, textAlign);
    add({
      id: uid("text"),
      type: "text",
      name: el.getAttribute("data-slot") || layerName(text),
      x: round(alignedBox.x),
      y: round(mapped.y),
      width: alignedBox.width,
      height: Math.ceil(Math.max(mapped.height, minLinesHeight)) + 4,
      opacity: round(opacity),
      text,
      html,
      fontSize,
      fontWeight: Number.parseInt(style.fontWeight, 10) || 400,
      fontFamily: style.fontFamily,
      fontStyle: style.fontStyle === "italic" || style.fontStyle === "oblique" ? "italic" : undefined,
      textDecoration: (style.textDecorationLine || style.textDecoration || "").includes("underline")
        ? "underline"
        : (style.textDecorationLine || style.textDecoration || "").includes("line-through")
          ? "line-through"
          : undefined,
      color: cssColorValue(style.color),
      textAlign,
      lineHeight: round(lineHeight),
      letterSpacing: Number.isFinite(letterSpacing) && letterSpacing !== 0 ? round(letterSpacing) : undefined,
      wordSpacing: Number.isFinite(wordSpacing) && wordSpacing !== 0 ? round(wordSpacing) : undefined,
      fontVariantNumeric,
      wordBreak,
      textOverflow,
      whiteSpace: preserveNoWrap ? "nowrap" : undefined,
    });
  };

  const cssCounters = new Map<string, number>();

  const emitPseudoElement = (
    el: Element,
    pseudo: "::before" | "::after",
    parentRect: DOMRect,
    parentStyle: CSSStyleDeclaration,
    opacity: number,
    skipForListMarker: boolean,
    inheritedBg: string = slide.background,
  ) => {
    if (skipForListMarker && pseudo === "::before") return;
    const view = el.ownerDocument?.defaultView ?? window;
    const pStyle = view.getComputedStyle(el, pseudo);
    if (!pStyle || pStyle.display === "none" || pStyle.visibility === "hidden") return;
    const pOwnOp = Number.parseFloat(pStyle.opacity);
    const pOpacity = opacity * (Number.isFinite(pOwnOp) ? pOwnOp : 1);
    if (pOpacity <= 0.01) return;

    // Apply counter-increment declared on the pseudo-element itself (if any).
    for (const op of parseCounterOperations(pStyle.counterIncrement, 1)) {
      cssCounters.set(op.name, (cssCounters.get(op.name) ?? 0) + op.value);
    }

    const resolved = resolvePseudoContent(pStyle.content, el, cssCounters);
    if (resolved.kind === "none") return;

    const padL = (Number.parseFloat(parentStyle.paddingLeft) || 0) + (Number.parseFloat(parentStyle.borderLeftWidth) || 0);
    const padR = (Number.parseFloat(parentStyle.paddingRight) || 0) + (Number.parseFloat(parentStyle.borderRightWidth) || 0);
    const padT = (Number.parseFloat(parentStyle.paddingTop) || 0) + (Number.parseFloat(parentStyle.borderTopWidth) || 0);
    const padB = (Number.parseFloat(parentStyle.paddingBottom) || 0) + (Number.parseFloat(parentStyle.borderBottomWidth) || 0);
    const pPos = pStyle.position;
    const isAbs = pPos === "absolute" || pPos === "fixed";

    const parseOffset = (val: string): number | null => {
      if (!val || val === "auto") return null;
      const n = Number.parseFloat(val);
      return Number.isFinite(n) ? n : null;
    };

    const resolveAbsXY = (w: number, h: number): { x: number; y: number } => {
      const leftVal = parseOffset(pStyle.left);
      const rightVal = parseOffset(pStyle.right);
      const topVal = parseOffset(pStyle.top);
      const bottomVal = parseOffset(pStyle.bottom);
      const tf = parseTransform(pStyle.transform);
      let x = parentRect.left + (Number.parseFloat(parentStyle.borderLeftWidth) || 0);
      if (leftVal !== null) x += leftVal;
      else if (rightVal !== null) x = parentRect.right - (Number.parseFloat(parentStyle.borderRightWidth) || 0) - rightVal - w;
      let y = parentRect.top + (Number.parseFloat(parentStyle.borderTopWidth) || 0);
      if (topVal !== null) y += topVal;
      else if (bottomVal !== null) y = parentRect.bottom - (Number.parseFloat(parentStyle.borderBottomWidth) || 0) - bottomVal - h;
      return { x: x + tf.tx, y: y + tf.ty };
    };

    const pBg = paintedBackground(pStyle);
    const pBt =
      pStyle.borderTopStyle && pStyle.borderTopStyle !== "none" && !isTransparent(pStyle.borderTopColor)
        ? Number.parseFloat(pStyle.borderTopWidth) || 0
        : 0;
    const pBl =
      pStyle.borderLeftStyle && pStyle.borderLeftStyle !== "none" && !isTransparent(pStyle.borderLeftColor)
        ? Number.parseFloat(pStyle.borderLeftWidth) || 0
        : 0;
    const pBr =
      pStyle.borderRightStyle && pStyle.borderRightStyle !== "none" && !isTransparent(pStyle.borderRightColor)
        ? Number.parseFloat(pStyle.borderRightWidth) || 0
        : 0;
    const pBb =
      pStyle.borderBottomStyle && pStyle.borderBottomStyle !== "none" && !isTransparent(pStyle.borderBottomColor)
        ? Number.parseFloat(pStyle.borderBottomWidth) || 0
        : 0;
    const pHasFullBorder = pBt > 0 && pBr > 0 && pBb > 0 && pBl > 0;
    const pRadius = round((Number.parseFloat(pStyle.borderRadius) || 0) * scale);

    if (resolved.kind === "empty") {
      let rawW = Number.parseFloat(pStyle.width);
      let rawH = Number.parseFloat(pStyle.height);
      if (!Number.isFinite(rawW) || rawW <= 0) rawW = pBl + pBr;
      if (!Number.isFinite(rawH) || rawH <= 0) rawH = pBt + pBb;
      if (rawW < 1 || rawH < 1) return;
      const fill = pBg || (pBt > 0 ? cssColorValue(pStyle.borderTopColor) : pBb > 0 ? cssColorValue(pStyle.borderBottomColor) : pBl > 0 ? cssColorValue(pStyle.borderLeftColor) : "");
      if (!fill && !pHasFullBorder) return;

      let rawX: number;
      let rawY: number;
      if (isAbs) {
        const pt = resolveAbsXY(rawW, rawH);
        rawX = pt.x;
        rawY = pt.y;
      } else {
        rawX = pseudo === "::before" ? parentRect.left + padL : parentRect.right - padR - rawW;
        const innerH = Math.max(rawH, parentRect.height - padT - padB);
        rawY = parentRect.top + padT + (innerH - rawH) / 2;
      }
      const mapped = mapRect(new DOMRect(rawX, rawY, rawW, rawH), rootRect, scaleX, scaleY);
      const bWidth = pHasFullBorder ? round(pBt * scale) : undefined;
      const bStyle = pHasFullBorder ? ((pStyle.borderTopStyle as BorderStyle) || "solid") : undefined;
      const bColor = pHasFullBorder ? cssColorValue(pStyle.borderTopColor) : undefined;
      add({
        id: uid("container"),
        type: "container",
        name: pseudo === "::before" ? "Accent" : "Accent",
        x: round(mapped.x),
        y: round(mapped.y),
        width: Math.max(1, round(mapped.width)),
        height: Math.max(1, round(mapped.height)),
        opacity: round(pOpacity),
        background: pBg || fill || "transparent",
        borderRadius: pRadius,
        border: pHasFullBorder ? `${bWidth}px ${bStyle} ${bColor}` : undefined,
        borderWidth: bWidth,
        borderStyle: bStyle,
        borderColor: bColor,
      });
      return;
    }

    const text = applyTextTransform(resolved.text, pStyle.textTransform || "none").trim();
    if (!text) return;
    const rawFs = Number.parseFloat(pStyle.fontSize) || Number.parseFloat(parentStyle.fontSize) || 14;
    const pFontSize = Math.max(8, round1(rawFs * scale));
    const pLineHeight = Number.parseFloat(pStyle.lineHeight) / Math.max(rawFs, 1) || 1.25;
    const pLetterSpacing = Number.parseFloat(pStyle.letterSpacing) * scale;
    const pPadL = Number.parseFloat(pStyle.paddingLeft) || 0;
    const pPadR = Number.parseFloat(pStyle.paddingRight) || 0;
    const pPadT = Number.parseFloat(pStyle.paddingTop) || 0;
    const pPadB = Number.parseFloat(pStyle.paddingBottom) || 0;
    const explicitW = Number.parseFloat(pStyle.width);
    const explicitH = Number.parseFloat(pStyle.height);
    const estTextW = Math.max(rawFs * 1.05, text.length * rawFs * 0.68 + 8) + pPadL + pPadR;
    const rawW = Number.isFinite(explicitW) && explicitW > 0 ? Math.max(explicitW, estTextW) : estTextW;
    const rawH = Number.isFinite(explicitH) && explicitH > 0 ? explicitH : rawFs * pLineHeight + pPadT + pPadB;

    let rawX: number;
    let rawY: number;
    if (isAbs) {
      const pt = resolveAbsXY(rawW, rawH);
      rawX = pt.x;
      rawY = pt.y;
    } else {
      const isBlockDisplay = (d: string) =>
        d === "block" || d === "flex" || d === "grid" || d === "table" || d === "list-item" || d === "flow-root";
      const visibleChildren = [...el.children].filter((c) => !isSkippedChild(c));
      const adjacentChild = pseudo === "::before" ? visibleChildren[0] : visibleChildren[visibleChildren.length - 1];
      let hasDirectTextBesidePseudo = false;
      if (adjacentChild) {
        const childNodes = [...el.childNodes];
        if (pseudo === "::before") {
          for (const n of childNodes) {
            if (n === adjacentChild) break;
            if (n.nodeType === 3 && n.textContent?.trim()) {
              hasDirectTextBesidePseudo = true;
              break;
            }
          }
        } else {
          for (let i = childNodes.length - 1; i >= 0; i--) {
            const n = childNodes[i]!;
            if (n === adjacentChild) break;
            if (n.nodeType === 3 && n.textContent?.trim()) {
              hasDirectTextBesidePseudo = true;
              break;
            }
          }
        }
      }
      const adjacentIsBlock = Boolean(
        adjacentChild && !hasDirectTextBesidePseudo && isBlockDisplay(computedStyleOf(adjacentChild).display),
      );
      const isCol =
        pStyle.display === "block" ||
        adjacentIsBlock ||
        ((parentStyle.display === "flex" || parentStyle.display === "inline-flex") &&
          parentStyle.flexDirection.startsWith("column"));
      const textRect = nodesTextRect([...el.childNodes]);
      const gap = Number.parseFloat(parentStyle.columnGap) || Number.parseFloat(parentStyle.gap) || 6;
      const pMarginL = px(pStyle.marginLeft);
      const pMarginT = px(pStyle.marginTop);
      const pMarginB = px(pStyle.marginBottom);
      if (isCol) {
        rawX = parentRect.left + padL + pMarginL;
        rawY =
          pseudo === "::before"
            ? parentRect.top + padT + pMarginT
            : Math.max(parentRect.top + padT, parentRect.bottom - padB - pMarginB - rawH);
      } else if (pseudo === "::before") {
        rawX = parentRect.left + padL;
        rawY = textRect ? textRect.top + (textRect.height - rawH) / 2 : parentRect.top + (parentRect.height - rawH) / 2;
      } else {
        rawX = textRect ? Math.min(parentRect.right - padR - rawW, textRect.right + Math.max(4, gap)) : parentRect.right - padR - rawW;
        rawY = textRect ? textRect.top + (textRect.height - rawH) / 2 : parentRect.top + (parentRect.height - rawH) / 2;
      }
    }

    const mapped = mapRect(new DOMRect(rawX, rawY, rawW, rawH), rootRect, scaleX, scaleY);
    const bWidth = pHasFullBorder ? round(pBt * scale) : undefined;
    const bStyle = pHasFullBorder ? ((pStyle.borderTopStyle as BorderStyle) || "solid") : undefined;
    const bColor = pHasFullBorder ? cssColorValue(pStyle.borderTopColor) : undefined;
    const hasBadgeBox = Boolean((pBg && pBg !== inheritedBg) || pHasFullBorder);
    add({
      id: uid("text"),
      type: "text",
      name: layerName(text),
      x: round(mapped.x),
      y: round(mapped.y),
      width: Math.ceil(mapped.width) + 6,
      height: Math.ceil(Math.max(mapped.height, pFontSize * pLineHeight)) + 2,
      opacity: round(pOpacity),
      text,
      fontSize: pFontSize,
      fontWeight: Number.parseInt(pStyle.fontWeight, 10) || 600,
      fontFamily: pStyle.fontFamily || parentStyle.fontFamily,
      color: cssColorValue(pStyle.color),
      background: hasBadgeBox ? pBg || "transparent" : undefined,
      borderRadius: hasBadgeBox ? pRadius : undefined,
      border: pHasFullBorder ? `${bWidth}px ${bStyle} ${bColor}` : undefined,
      borderWidth: bWidth,
      borderStyle: bStyle,
      borderColor: bColor,
      textAlign: hasBadgeBox ? "center" : "left",
      lineHeight: round(pLineHeight),
      letterSpacing: Number.isFinite(pLetterSpacing) && pLetterSpacing !== 0 ? round(pLetterSpacing) : undefined,
      whiteSpace: "nowrap",
    });
  };

  const resolveCellBackground = (cell: Element, cellStyle: CSSStyleDeclaration): string => {
    const own = paintedBackground(cellStyle);
    if (own) return own;
    let cur: Element | null = cell.parentElement;
    while (cur) {
      const t = cur.tagName.toUpperCase();
      if (t === "TR" || t === "THEAD" || t === "TBODY" || t === "TFOOT") {
        const bg = paintedBackground(computedStyleOf(cur));
        if (bg) return bg;
      } else {
        break;
      }
      cur = cur.parentElement;
    }
    return "";
  };

  const visit = (
    el: Element,
    inheritedOpacity: number,
    inheritedGroupId?: string,
    inheritedBg: string = slide.background,
    clipRect: ClipBounds | null = null,
  ) => {
    if (el !== root && isInsideClosedDetails(el)) return;
    const style = computedStyleOf(el);
    const ownOpacity = Number.parseFloat(style.opacity);
    const opacity = inheritedOpacity * (Number.isFinite(ownOpacity) ? ownOpacity : 1);
    if (style.display === "none" || style.visibility === "hidden" || opacity <= 0.01) {
      return;
    }
    const rawRect = el.getBoundingClientRect();
    if (el !== root && isVisuallyHiddenOrOffscreen(el, style, rawRect, rootRect)) return;
    if (rawRect.width < 1 || rawRect.height < 1 || (rawRect.width < 4 && rawRect.height < 4)) return;
    if (
      clipRect &&
      (rawRect.right <= clipRect.left + 0.5 ||
        rawRect.left >= clipRect.right - 0.5 ||
        rawRect.bottom <= clipRect.top + 0.5 ||
        rawRect.top >= clipRect.bottom - 0.5)
    ) {
      return;
    }
    const rotation = el !== root ? extractRotationDeg(style.transform) : undefined;
    let rect = rawRect;
    if (rotation !== undefined && (el as HTMLElement).offsetWidth > 0 && (el as HTMLElement).offsetHeight > 0) {
      const htmlEl = el as HTMLElement;
      const cx = rawRect.left + rawRect.width / 2;
      const cy = rawRect.top + rawRect.height / 2;
      rect = new DOMRect(cx - htmlEl.offsetWidth / 2, cy - htmlEl.offsetHeight / 2, htmlEl.offsetWidth, htmlEl.offsetHeight);
    }
    const box = mapRect(rect, rootRect, scaleX, scaleY);
    const clipInset = rotation === undefined ? computeClipInsetCss(rect, clipRect, scaleX, scaleY) : undefined;
    animation = detectAnimation(el, root, steps);
    const tagUpper = el.tagName.toUpperCase();

    // Scoped CSS counters: counter-reset starts a new counter for this subtree,
    // counter-increment updates the active counter in place.
    const savedResetCounters: Array<[string, number | undefined]> = [];
    for (const op of parseCounterOperations(style.counterReset, 0)) {
      savedResetCounters.push([op.name, cssCounters.get(op.name)]);
      cssCounters.set(op.name, op.value);
    }
    for (const op of parseCounterOperations(style.counterIncrement, 1)) {
      cssCounters.set(op.name, (cssCounters.get(op.name) ?? 0) + op.value);
    }
    const restoreCounters = () => {
      for (const [name, prev] of savedResetCounters) {
        if (prev === undefined) cssCounters.delete(name);
        else cssCounters.set(name, prev);
      }
    };

    const start = slide.components.length;
    try {
    const ownGroupId =
      el.getAttribute("data-group") ||
      (tagUpper === "TABLE" ? uid("grp-table") : undefined);
    let groupId = ownGroupId || inheritedGroupId;
    currentGroupId = groupId;

    if (el.getAttribute("data-component") === "arrow" || el.getAttribute("data-component-type") === "arrow") {
      const x1 = Number(el.getAttribute("data-x1"));
      const y1 = Number(el.getAttribute("data-y1"));
      const x2 = Number(el.getAttribute("data-x2"));
      const y2 = Number(el.getAttribute("data-y2"));
      const labelEl = el.querySelector(".arrow-label");
      const labelText = el.getAttribute("data-label") ?? labelEl?.textContent?.trim() ?? "";
      const labelInnerHtml = labelEl?.innerHTML?.trim() ?? "";
      const fontSizeAttr = Number(el.getAttribute("data-font-size"));
      const fontWeightAttr = Number(el.getAttribute("data-font-weight"));
      const fontFamilyAttr = el.getAttribute("data-font-family") || undefined;
      const arrowComp: SlideComponent = {
        id: el.getAttribute("data-id") || uid("arrow"),
        type: "arrow",
        name: labelText || "Arrow",
        ...box,
        opacity: round(opacity),
        x1: Number.isFinite(x1) ? x1 * scaleX : box.x + 16,
        y1: Number.isFinite(y1) ? y1 * scaleY : box.y + box.height / 2,
        x2: Number.isFinite(x2) ? x2 * scaleX : box.x + box.width - 16,
        y2: Number.isFinite(y2) ? y2 * scaleY : box.y + box.height / 2,
        arrowStyle: (el.getAttribute("data-arrow-style") as ArrowStyle) || "straight",
        arrowHeads: (el.getAttribute("data-arrow-heads") as ArrowHeads) || "end",
        arrowDash: (el.getAttribute("data-arrow-dash") as ArrowDash) || "solid",
        arrowCurve: Number(el.getAttribute("data-arrow-curve")) || 0,
        strokeColor: el.getAttribute("data-stroke-color") || "#2563eb",
        color: el.getAttribute("data-stroke-color") || "#2563eb",
        strokeWidth: Number(el.getAttribute("data-stroke-width")) || 3,
        text: labelText,
        html: /<(strong|b|em|i|u|s|mark|small|sub|sup|code|a|span|br)\b/i.test(labelInnerHtml) ? labelInnerHtml : undefined,
        fontSize: Number.isFinite(fontSizeAttr) && fontSizeAttr > 0 ? fontSizeAttr : undefined,
        fontWeight: Number.isFinite(fontWeightAttr) && fontWeightAttr > 0 ? fontWeightAttr : undefined,
        fontFamily: fontFamilyAttr,
        groupId: el.getAttribute("data-group") || undefined,
      };
      add(syncArrowBounds(arrowComp));
      return;
    }

    if (tagUpper === "IMG" && (el as HTMLImageElement).src) {
      const imgEl = el as HTMLImageElement;
      add({
        id: uid("image"),
        type: "image",
        name: imgEl.alt || "Image",
        ...box,
        opacity: round(opacity),
        src: imgEl.src,
        objectFit: (style.objectFit as SlideComponent["objectFit"]) || "cover",
      });
      return;
    }

    // Inline icons/illustrations become image layers; text inside is skipped.
    if (tagUpper === "SVG") {
      const svgDoc = el.ownerDocument ?? document;
      const serializedSvg = serializeSvgElement(el as unknown as SVGSVGElement, svgDoc, style);
      if (serializedSvg && serializedSvg.dataUri && serializedSvg.dataUri.length <= 280_000) {
        add({
          id: uid("image"),
          type: "image",
          name: el.getAttribute("aria-label") || el.querySelector("title")?.textContent?.trim() || "Icon",
          ...box,
          opacity: round(opacity),
          src: serializedSvg.dataUri,
          objectFit: "contain",
          clipInset,
          rotation,
        });
      }
      return;
    }

    if (tagUpper === "CANVAS" || tagUpper === "VIDEO") {
      const capturedSrc = captureCanvasOrVideoPoster(el);
      if (capturedSrc) {
        add({
          id: uid("image"),
          type: "image",
          name: el.getAttribute("aria-label") || (tagUpper === "CANVAS" ? "Chart" : "Video poster"),
          ...box,
          opacity: round(opacity),
          src: capturedSrc,
          objectFit: (style.objectFit as SlideComponent["objectFit"]) || (tagUpper === "CANVAS" ? "contain" : "cover"),
          clipInset,
          rotation,
        });
        return;
      }
    }

    const elementChildrenForCell = [...el.children];
    const allChildrenInlineForCell =
      elementChildrenForCell.length === 0 ||
      elementChildrenForCell.every((child) => isInlineFormattingElement(child));

    if ((tagUpper === "TH" || tagUpper === "TD") && allChildrenInlineForCell) {
      const visibleCellNodes = [...el.childNodes].filter((n) => !isElementNode(n) || !isSkippedChild(n));
      const { text: cellText, html: cellHtml } = serializeInlineNodes(visibleCellNodes, style, scale, isSkippedChild);
      const cellBg = resolveCellBackground(el, style);
      const hasEffectiveCellBg = Boolean(cellBg && cellBg !== inheritedBg);

      const btCell =
        style.borderTopStyle && style.borderTopStyle !== "none" && !isTransparent(style.borderTopColor)
          ? px(style.borderTopWidth)
          : 0;
      const brCell =
        style.borderRightStyle && style.borderRightStyle !== "none" && !isTransparent(style.borderRightColor)
          ? px(style.borderRightWidth)
          : 0;
      const bbCell =
        style.borderBottomStyle && style.borderBottomStyle !== "none" && !isTransparent(style.borderBottomColor)
          ? px(style.borderBottomWidth)
          : 0;
      const blCell =
        style.borderLeftStyle && style.borderLeftStyle !== "none" && !isTransparent(style.borderLeftColor)
          ? px(style.borderLeftWidth)
          : 0;
      const hasFullCellBorder = btCell > 0 && brCell > 0 && bbCell > 0 && blCell > 0;
      const hasAnyCellBorder = btCell > 0 || brCell > 0 || bbCell > 0 || blCell > 0;

      // Skip purely empty spacer cells (e.g. `<td width="4%">&nbsp;</td>`) that paint nothing.
      if (!cellText && !hasEffectiveCellBg && !hasAnyCellBorder) {
        return;
      }

      const rawFsCell = px(style.fontSize, 14);
      const fontSizeCell = Math.max(8, round1(rawFsCell * scale));
      const cellMetrics = measureLineMetrics(visibleCellNodes, rawFsCell, style.lineHeight);
      const lineHeightCell = cellMetrics.lineHeight;
      const letterSpacingCell = px(style.letterSpacing) * scale;
      const wordSpacingCell = px(style.wordSpacing) * scale;
      const fontVariantNumericCell =
        style.fontVariantNumeric && style.fontVariantNumeric !== "normal" ? style.fontVariantNumeric : undefined;
      const rawAlignCell = (style.textAlign || "").toLowerCase();
      const textAlignCell: NonNullable<SlideComponent["textAlign"]> =
        rawAlignCell === "center" || rawAlignCell === "-webkit-center"
          ? "center"
          : rawAlignCell === "right" || rawAlignCell === "-webkit-right" || rawAlignCell === "end"
            ? "right"
            : "left";
      const rawVAlignCell = (style.verticalAlign || "").toLowerCase();
      const verticalAlignCell: SlideComponent["verticalAlign"] =
        rawVAlignCell === "middle"
          ? "middle"
          : rawVAlignCell === "bottom" || rawVAlignCell === "text-bottom"
            ? "bottom"
            : "top";

      let padT = Math.max(0, round(px(style.paddingTop) * scale));
      let padR = Math.max(0, round(px(style.paddingRight) * scale));
      let padB = Math.max(0, round(px(style.paddingBottom) * scale));
      let padL = Math.max(0, round(px(style.paddingLeft) * scale));

      const fullBorderW = hasFullCellBorder ? Math.max(1, round(btCell * scale)) : 0;
      const fullBorderStyle = hasFullCellBorder ? ((style.borderTopStyle as BorderStyle) || "solid") : undefined;
      const fullBorderColor = hasFullCellBorder ? cssColorValue(style.borderTopColor) : undefined;

      const cellWidth = Math.max(12, round(box.width));
      let cellHeight = Math.max(12, Math.ceil(box.height));

      if (cellText) {
        const neededInnerH = Math.ceil(cellMetrics.lineCount * fontSizeCell * lineHeightCell);
        const availInnerH = cellHeight - padT - padB - fullBorderW * 2;
        if (neededInnerH > availInnerH) {
          let deficit = neededInnerH - availInnerH;
          // Prefer trimming up to 2px per side from vertical padding so row boxes stay aligned.
          const trimB = Math.min(padB, Math.min(deficit, 2));
          padB = round(padB - trimB);
          deficit -= trimB;
          if (deficit > 0) {
            const trimT = Math.min(padT, Math.min(deficit, 2));
            padT = round(padT - trimT);
            deficit -= trimT;
          }
          if (deficit > 0) {
            cellHeight = Math.ceil(cellHeight + deficit);
          }
        }
      }

      const cellGroupId = groupId || uid("grp-table");
      const cellNoWrap = style.whiteSpace === "nowrap" && !cellText.includes("\n");
      add({
        id: el.getAttribute("data-id") || uid("cell"),
        type: "text",
        name: el.getAttribute("data-slot") || layerName(cellText || (tagUpper === "TH" ? "Header" : "Cell")),
        x: round(box.x),
        y: round(box.y),
        width: cellWidth,
        height: cellHeight,
        opacity: round(opacity),
        text: cellText || "",
        html: cellHtml,
        fontSize: fontSizeCell,
        fontWeight: Number.parseInt(style.fontWeight, 10) || (tagUpper === "TH" ? 700 : 400),
        fontFamily: style.fontFamily,
        fontStyle: style.fontStyle === "italic" || style.fontStyle === "oblique" ? "italic" : undefined,
        textDecoration: (style.textDecorationLine || style.textDecoration || "").includes("underline")
          ? "underline"
          : (style.textDecorationLine || style.textDecoration || "").includes("line-through")
            ? "line-through"
            : undefined,
        color: cssColorValue(style.color),
        background: hasEffectiveCellBg ? cellBg : "transparent",
        border: hasFullCellBorder ? `${fullBorderW}px ${fullBorderStyle} ${fullBorderColor}` : undefined,
        borderWidth: hasFullCellBorder ? fullBorderW : undefined,
        borderStyle: fullBorderStyle,
        borderColor: fullBorderColor,
        paddingTop: padT,
        paddingRight: padR,
        paddingBottom: padB,
        paddingLeft: padL,
        textAlign: textAlignCell,
        verticalAlign: verticalAlignCell,
        lineHeight: round(lineHeightCell),
        letterSpacing: Number.isFinite(letterSpacingCell) && letterSpacingCell !== 0 ? round(letterSpacingCell) : undefined,
        wordSpacing: Number.isFinite(wordSpacingCell) && wordSpacingCell !== 0 ? round(wordSpacingCell) : undefined,
        fontVariantNumeric: fontVariantNumericCell,
        whiteSpace: cellNoWrap ? "nowrap" : undefined,
        groupId: cellGroupId,
      });

      // Emit crisp partial border dividers when the cell only specifies a subset of sides.
      if (!hasFullCellBorder) {
        if (btCell > 0 && cellWidth >= 4) {
          add({
            id: uid("container"),
            type: "container",
            name: "Cell border",
            x: round(box.x),
            y: round(box.y),
            width: cellWidth,
            height: Math.max(1, round(btCell * scale)),
            opacity: round(opacity),
            background: cssColorValue(style.borderTopColor),
            groupId: cellGroupId,
          });
        }
        if (bbCell > 0 && cellWidth >= 4) {
          const h = Math.max(1, round(bbCell * scale));
          add({
            id: uid("container"),
            type: "container",
            name: "Cell border",
            x: round(box.x),
            y: round(box.y + cellHeight - h),
            width: cellWidth,
            height: h,
            opacity: round(opacity),
            background: cssColorValue(style.borderBottomColor),
            groupId: cellGroupId,
          });
        }
        if (blCell > 0 && cellHeight >= 4) {
          add({
            id: uid("container"),
            type: "container",
            name: "Cell border",
            x: round(box.x),
            y: round(box.y),
            width: Math.max(1, round(blCell * scale)),
            height: cellHeight,
            opacity: round(opacity),
            background: cssColorValue(style.borderLeftColor),
            groupId: cellGroupId,
          });
        }
        if (brCell > 0 && cellHeight >= 4) {
          const w = Math.max(1, round(brCell * scale));
          add({
            id: uid("container"),
            type: "container",
            name: "Cell border",
            x: round(box.x + cellWidth - w),
            y: round(box.y),
            width: w,
            height: cellHeight,
            opacity: round(opacity),
            background: cssColorValue(style.borderRightColor),
            groupId: cellGroupId,
          });
        }
      }
      return;
    }

    const bgLayers = splitBackgroundImageLayers(style.backgroundImage);
    const hasUrlBgLayer = bgLayers.some((layer) => Boolean(urlFromCss(layer)));
    const bgImage = urlFromCss(style.backgroundImage);
    // Suppress container painting for TR/THEAD/TBODY/TFOOT backgrounds so zebra stripes
    // never paint over rowspan cells from earlier rows; TD/TH cells inherit those fills instead.
    const isTableRowGroup = tagUpper === "TR" || tagUpper === "THEAD" || tagUpper === "TBODY" || tagUpper === "TFOOT";
    const solidBg =
      tagUpper === "TD" || tagUpper === "TH"
        ? resolveCellBackground(el, style)
        : isTableRowGroup || isTransparent(style.backgroundColor)
          ? ""
          : cssColorValue(style.backgroundColor);
    const background =
      tagUpper === "TD" || tagUpper === "TH"
        ? solidBg
        : isTableRowGroup
          ? ""
          : hasUrlBgLayer
            ? solidBg
            : paintedBackground(style);
    const bt =
      style.borderTopStyle && style.borderTopStyle !== "none" && !isTransparent(style.borderTopColor)
        ? Number.parseFloat(style.borderTopWidth) || 0
        : 0;
    const br =
      style.borderRightStyle && style.borderRightStyle !== "none" && !isTransparent(style.borderRightColor)
        ? Number.parseFloat(style.borderRightWidth) || 0
        : 0;
    const bb =
      style.borderBottomStyle && style.borderBottomStyle !== "none" && !isTransparent(style.borderBottomColor)
        ? Number.parseFloat(style.borderBottomWidth) || 0
        : 0;
    const bl =
      style.borderLeftStyle && style.borderLeftStyle !== "none" && !isTransparent(style.borderLeftColor)
        ? Number.parseFloat(style.borderLeftWidth) || 0
        : 0;
    const hasBorder = bt > 0 && br > 0 && bb > 0 && bl > 0;
    const rawBackdrop = (
      style.backdropFilter ||
      (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter ||
      ""
    ).trim();
    const backdropFilter = rawBackdrop && rawBackdrop !== "none" ? rawBackdrop : undefined;
    const tlR = round((Number.parseFloat(style.borderTopLeftRadius) || 0) * scale);
    const trR = round((Number.parseFloat(style.borderTopRightRadius) || 0) * scale);
    const brR = round((Number.parseFloat(style.borderBottomRightRadius) || 0) * scale);
    const blR = round((Number.parseFloat(style.borderBottomLeftRadius) || 0) * scale);
    const borderRadiusVal = tlR;
    const borderRadiusCssVal =
      tlR === trR && trR === brR && brR === blR ? undefined : `${tlR}px ${trR}px ${brR}px ${blR}px`;

    const hasPaintedBox =
      el !== root &&
      ((Boolean(background && background !== inheritedBg)) ||
        hasBorder ||
        Boolean(backdropFilter) ||
        Boolean(style.boxShadow && style.boxShadow !== "none"));
    const nextInheritedBg =
      bgLayers.length > 0
        ? bgLayers.join(", ") + (solidBg ? ` ${solidBg}` : "")
        : background &&
            (isGradient(background) ||
              colorAlpha(style.backgroundColor) >= 0.99 ||
              tagUpper === "TD" ||
              tagUpper === "TH")
          ? background
          : inheritedBg;
    const smallBgIconRect = bgImage && bgLayers.length <= 1 ? resolveSmallBgImageRect(style, rect, bgImage) : null;

    // Group atomic UI controls (buttons, pills, styled links, <select>, <input>, <textarea>, <progress>, <meter>, small painted badges)
    // so dragging/selecting them moves background + label + icon as one unit.
    const rawElementChildren = [...el.children].filter((child) => !isSkippedChild(child));
    const allInlineNow =
      rawElementChildren.length === 0 ||
      rawElementChildren.every((child) => isInlineFormattingElement(child));
    const isAtomicControl =
      !groupId &&
      el !== root &&
      (tagUpper === "BUTTON" ||
        tagUpper === "SELECT" ||
        tagUpper === "INPUT" ||
        tagUpper === "TEXTAREA" ||
        tagUpper === "PROGRESS" ||
        tagUpper === "METER" ||
        (tagUpper === "A" && (hasPaintedBox || rect.height <= 64)) ||
        (hasPaintedBox && allInlineNow && rect.height <= 72 && rect.width <= 440 && visibleText(el).length > 0 && visibleText(el).length <= 80));
    if (isAtomicControl) {
      groupId = uid("grp-ctrl");
      currentGroupId = groupId;
    }

    const emitPaintedBox = (forceTransparent = false) => {
      if (!hasPaintedBox && !forceTransparent && !actions.has(el) && !el.matches("select,input,textarea")) return;
      const bWidth = hasBorder ? round(bt * scale) : undefined;
      const bStyle = hasBorder ? ((style.borderTopStyle as BorderStyle) || "solid") : undefined;
      const bColor = hasBorder ? cssColorValue(style.borderTopColor) : undefined;
      const borderStr = hasBorder ? `${bWidth}px ${bStyle} ${bColor}` : undefined;
      add({
        id: uid("container"),
        type: "container",
        name: el.getAttribute("data-slot") || (typeof el.className === "string" && el.className.split(/\s+/)[0]) || el.tagName.toLowerCase() || "Frame",
        ...box,
        opacity: round(opacity),
        background: background || "transparent",
        borderRadius: borderRadiusVal,
        borderRadiusCss: borderRadiusCssVal,
        border: borderStr,
        borderWidth: bWidth,
        borderStyle: bStyle,
        borderColor: bColor,
        boxShadow: style.boxShadow && style.boxShadow !== "none" ? style.boxShadow : undefined,
        backdropFilter,
        clipInset,
        rotation,
      });
    };

    const emitBgImageLayer = () => {
      if (bgLayers.length === 0) return;
      if (!hasUrlBgLayer) return;
      if (bgLayers.length === 1 && smallBgIconRect && bgImage) {
        const iconBox = mapRect(smallBgIconRect, rootRect, scaleX, scaleY);
        add({
          id: uid("image"),
          type: "image",
          name: "Icon",
          ...iconBox,
          opacity: round(opacity),
          src: bgImage,
          objectFit: "contain",
          clipInset,
          rotation,
        });
        return;
      }
      for (const layer of bgLayers) {
        if (isGradient(layer)) {
          add({
            id: uid("container"),
            type: "container",
            name: "Background gradient",
            ...box,
            opacity: round(opacity),
            background: layer,
            borderRadius: borderRadiusVal,
            borderRadiusCss: borderRadiusCssVal,
            clipInset,
            rotation,
          });
        } else {
          const layerUrl = urlFromCss(layer);
          if (!layerUrl) continue;
          add({
            id: uid("image"),
            type: "image",
            name: "Background image",
            ...box,
            opacity: round(opacity),
            src: layerUrl,
            objectFit: style.backgroundSize === "contain" ? "contain" : "cover",
            borderRadius: borderRadiusVal,
            borderRadiusCss: borderRadiusCssVal,
            clipInset,
            rotation,
          });
        }
      }
    };

    if (tagUpper === "SELECT" || tagUpper === "INPUT" || tagUpper === "TEXTAREA" || tagUpper === "PROGRESS" || tagUpper === "METER") {
      if (tagUpper !== "SELECT") {
        const ctrl = describeFormControl(el, style);
        if (!ctrl) return;
        if (ctrl.kind === "checkbox" || ctrl.kind === "radio") {
          const isRadio = ctrl.kind === "radio";
          const minSide = Math.max(12, Math.min(box.width, box.height));
          const radius = isRadio ? round(minSide / 2) : Math.max(3, round(minSide * 0.2));
          const accent = ctrl.accentColor || "#2563eb";
          if (ctrl.checked) {
            add({
              id: uid("container"),
              type: "container",
              name: isRadio ? "Radio (selected)" : "Checkbox (checked)",
              ...box,
              opacity: round(opacity),
              background: accent,
              borderRadius: radius,
            });
            if (isRadio) {
              const dotSize = Math.max(4, round(minSide * 0.42));
              add({
                id: uid("container"),
                type: "container",
                name: "Radio dot",
                x: round(box.x + (box.width - dotSize) / 2),
                y: round(box.y + (box.height - dotSize) / 2),
                width: dotSize,
                height: dotSize,
                opacity: round(opacity),
                background: "#ffffff",
                borderRadius: round(dotSize / 2),
              });
            } else {
              const checkFs = Math.max(10, round1(minSide * 0.72));
              add({
                id: uid("text"),
                type: "text",
                name: "Checkmark",
                x: round(box.x),
                y: round(box.y + Math.max(0, (box.height - checkFs * 1.1) / 2)),
                width: Math.max(12, Math.ceil(box.width)),
                height: Math.max(12, Math.ceil(box.height)),
                opacity: round(opacity),
                text: "✓",
                fontSize: checkFs,
                fontWeight: 700,
                fontFamily: style.fontFamily || "Inter, system-ui, sans-serif",
                color: "#ffffff",
                textAlign: "center",
                lineHeight: 1.05,
                whiteSpace: "nowrap",
              });
            }
          } else if (hasPaintedBox) {
            emitPaintedBox();
          } else {
            add({
              id: uid("container"),
              type: "container",
              name: isRadio ? "Radio" : "Checkbox",
              ...box,
              opacity: round(opacity),
              background: "#ffffff",
              borderRadius: radius,
              border: "1.5px solid #6b7280",
              borderWidth: 1.5,
              borderStyle: "solid",
              borderColor: "#6b7280",
            });
          }
          return;
        }
        if (ctrl.kind === "range") {
          const trackH = Math.max(4, Math.min(8, round(box.height * 0.28)));
          const trackY = round(box.y + (box.height - trackH) / 2);
          const ratio = Math.max(0, Math.min(1, ctrl.ratio ?? 0.5));
          const thumbSize = Math.max(12, Math.min(20, round(Math.min(box.height, 18))));
          const accent = ctrl.accentColor || "#2563eb";
          add({
            id: uid("container"),
            type: "container",
            name: "Slider track",
            x: round(box.x),
            y: trackY,
            width: round(box.width),
            height: trackH,
            opacity: round(opacity),
            background: "#e5e7eb",
            borderRadius: round(trackH / 2),
          });
          if (ratio > 0.01) {
            add({
              id: uid("container"),
              type: "container",
              name: "Slider fill",
              x: round(box.x),
              y: trackY,
              width: Math.max(4, round(box.width * ratio)),
              height: trackH,
              opacity: round(opacity),
              background: accent,
              borderRadius: round(trackH / 2),
            });
          }
          const thumbX = round(box.x + Math.max(0, Math.min(box.width - thumbSize, (box.width - thumbSize) * ratio)));
          add({
            id: uid("container"),
            type: "container",
            name: "Slider thumb",
            x: thumbX,
            y: round(box.y + (box.height - thumbSize) / 2),
            width: thumbSize,
            height: thumbSize,
            opacity: round(opacity),
            background: accent,
            borderRadius: round(thumbSize / 2),
            border: "2px solid #ffffff",
            borderWidth: 2,
            borderStyle: "solid",
            borderColor: "#ffffff",
            boxShadow: "0 1px 3px rgba(0,0,0,0.25)",
          });
          return;
        }
        if (ctrl.kind === "color") {
          emitPaintedBox();
          const inset = Math.min(4, Math.floor(Math.min(box.width, box.height) * 0.18));
          add({
            id: uid("container"),
            type: "container",
            name: "Color swatch",
            x: round(box.x + inset),
            y: round(box.y + inset),
            width: Math.max(4, round(box.width - inset * 2)),
            height: Math.max(4, round(box.height - inset * 2)),
            opacity: round(opacity),
            background: ctrl.swatchColor || "#000000",
            borderRadius: Math.max(2, borderRadiusVal - inset),
          });
          return;
        }
        if (ctrl.kind === "progress" || ctrl.kind === "meter") {
          const trackBg = background && background !== inheritedBg ? background : "#e5e7eb";
          const radius = borderRadiusVal > 0 ? borderRadiusVal : round(box.height / 2);
          add({
            id: uid("container"),
            type: "container",
            name: ctrl.kind === "progress" ? "Progress track" : "Meter track",
            ...box,
            opacity: round(opacity),
            background: trackBg,
            borderRadius: radius,
            border: hasBorder ? `${round(bt * scale)}px ${(style.borderTopStyle as BorderStyle) || "solid"} ${cssColorValue(style.borderTopColor)}` : undefined,
            borderWidth: hasBorder ? round(bt * scale) : undefined,
            borderStyle: hasBorder ? ((style.borderTopStyle as BorderStyle) || "solid") : undefined,
            borderColor: hasBorder ? cssColorValue(style.borderTopColor) : undefined,
          });
          const fillColor =
            ctrl.kind === "meter"
              ? ctrl.meterState === "critical"
                ? "#dc2626"
                : ctrl.meterState === "suboptimal"
                  ? "#d97706"
                  : "#16a34a"
              : ctrl.accentColor || "#2563eb";
          const ratio = ctrl.indeterminate ? 0.4 : Math.max(0, Math.min(1, ctrl.ratio ?? 0));
          if (ratio > 0.005) {
            add({
              id: uid("container"),
              type: "container",
              name: ctrl.kind === "progress" ? "Progress fill" : "Meter fill",
              x: round(box.x),
              y: round(box.y),
              width: Math.max(4, round(box.width * ratio)),
              height: round(box.height),
              opacity: round(opacity),
              background: fillColor,
              borderRadius: radius,
            });
          }
          return;
        }
        // text-input, textarea, button, file
        emitPaintedBox();
        emitBgImageLayer();
        const labelText = ctrl.displayText;
        if (labelText) {
          const rawFs = Number.parseFloat(style.fontSize) || 14;
          const ctrlFontSize = Math.max(8, round1(rawFs * scale));
          const ctrlLineHeight = Number.parseFloat(style.lineHeight) / Math.max(rawFs, 1) || 1.25;
          const padL = (Number.parseFloat(style.paddingLeft) || 10) + (Number.parseFloat(style.borderLeftWidth) || 0);
          const padR = Math.max(
            (Number.parseFloat(style.paddingRight) || 10) + (Number.parseFloat(style.borderRightWidth) || 0),
            smallBgIconRect ? rect.right - smallBgIconRect.left + 6 : 10,
          );
          const padT = (Number.parseFloat(style.paddingTop) || 6) + (Number.parseFloat(style.borderTopWidth) || 0);
          const padB = (Number.parseFloat(style.paddingBottom) || 6) + (Number.parseFloat(style.borderBottomWidth) || 0);
          const textW = Math.max(16, rect.width - padL - padR);
          const textH = ctrl.multiline ? Math.max(rawFs * ctrlLineHeight, rect.height - padT - padB) : rawFs * ctrlLineHeight;
          const textTop = ctrl.multiline ? rect.top + padT : rect.top + (rect.height - textH) / 2;
          const mapped = mapRect(new DOMRect(rect.left + padL, textTop, textW, textH), rootRect, scaleX, scaleY);
          const resolvedColor = ctrl.isPlaceholder ? "#9ca3af" : cssColorValue(style.color);
          add({
            id: uid("text"),
            type: "text",
            name: el.getAttribute("aria-label") || layerName(labelText),
            x: round(mapped.x),
            y: round(mapped.y),
            width: Math.ceil(mapped.width) + 6,
            height: Math.ceil(Math.max(mapped.height, ctrlFontSize * ctrlLineHeight)) + 2,
            opacity: round(opacity),
            text: labelText,
            fontSize: ctrlFontSize,
            fontWeight: Number.parseInt(style.fontWeight, 10) || (ctrl.kind === "button" ? 600 : 400),
            fontFamily: style.fontFamily,
            color: resolvedColor,
            textAlign: ctrl.kind === "button" ? "center" : "left",
            lineHeight: round(ctrlLineHeight),
            whiteSpace: ctrl.multiline ? "pre-wrap" : "nowrap",
            clipInset,
          });
        }
        return;
      }

      // SELECT
      emitPaintedBox();
      emitBgImageLayer();
      const sel = el as HTMLSelectElement;
      const labelText = (sel.selectedOptions?.[0]?.textContent ?? sel.options?.[0]?.textContent ?? "").replace(/\s+/g, " ").trim();
      if (labelText) {
        const rawFs = Number.parseFloat(style.fontSize) || 14;
        const ctrlFontSize = Math.max(8, round1(rawFs * scale));
        const ctrlLineHeight = Number.parseFloat(style.lineHeight) / Math.max(rawFs, 1) || 1.25;
        const padL = (Number.parseFloat(style.paddingLeft) || 10) + (Number.parseFloat(style.borderLeftWidth) || 0);
        const padR = Math.max(
          (Number.parseFloat(style.paddingRight) || 10) + (Number.parseFloat(style.borderRightWidth) || 0),
          smallBgIconRect ? rect.right - smallBgIconRect.left + 6 : 24,
        );
        const textH = rawFs * ctrlLineHeight;
        const textW = Math.max(16, rect.width - padL - padR);
        const textTop = rect.top + (rect.height - textH) / 2;
        const mapped = mapRect(new DOMRect(rect.left + padL, textTop, textW, textH), rootRect, scaleX, scaleY);
        add({
          id: uid("text"),
          type: "text",
          name: el.getAttribute("aria-label") || layerName(labelText),
          x: round(mapped.x),
          y: round(mapped.y),
          width: Math.ceil(mapped.width) + 6,
          height: Math.ceil(Math.max(mapped.height, ctrlFontSize * ctrlLineHeight)) + 2,
          opacity: round(opacity),
          text: labelText,
          fontSize: ctrlFontSize,
          fontWeight: Number.parseInt(style.fontWeight, 10) || 500,
          fontFamily: style.fontFamily,
          color: cssColorValue(style.color),
          textAlign: "left",
          lineHeight: round(ctrlLineHeight),
          whiteSpace: "nowrap",
          clipInset,
        });
      }
      if (
        !smallBgIconRect &&
        !hasUrlBgLayer &&
        (style.appearance || "").toLowerCase() !== "none" &&
        !sel.multiple &&
        sel.size <= 1 &&
        rect.width >= 48 &&
        rect.height >= 16
      ) {
        const chevColor = cssColorValue(style.color) || "#475569";
        const chevSize = Math.max(10, Math.min(14, Math.round(rect.height * 0.34)));
        const chevPadR = Math.max(8, Math.min(14, (Number.parseFloat(style.paddingRight) || 10)));
        const chevRect = new DOMRect(
          rect.right - (Number.parseFloat(style.borderRightWidth) || 0) - chevPadR - chevSize,
          rect.top + (rect.height - chevSize) / 2,
          chevSize,
          chevSize,
        );
        const chevBox = mapRect(chevRect, rootRect, scaleX, scaleY);
        const chevSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><path d="M2.5 4.25L6 7.75L9.5 4.25" fill="none" stroke="${chevColor}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
        add({
          id: uid("image"),
          type: "image",
          name: "Dropdown arrow",
          x: round(chevBox.x),
          y: round(chevBox.y),
          width: Math.max(8, round(chevBox.width)),
          height: Math.max(8, round(chevBox.height)),
          opacity: round(opacity * 0.8),
          src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(chevSvg)}`,
          objectFit: "contain",
          clipInset,
        });
      }
      return;
    }

    if (smallBgIconRect) {
      emitPaintedBox();
      emitBgImageLayer();
    } else if (hasUrlBgLayer) {
      emitPaintedBox();
      emitBgImageLayer();
    } else {
      emitPaintedBox();
    }
    if (el !== root && !hasBorder) {
      if (bl > 0 && box.height >= 8) {
        add({
          id: uid("container"),
          type: "container",
          name: "Accent bar",
          x: round(box.x),
          y: round(box.y),
          width: Math.max(2, round(bl * scale)),
          height: round(box.height),
          opacity: round(opacity),
          background: cssColorValue(style.borderLeftColor),
          borderRadius: round(Math.min(4, (Number.parseFloat(style.borderRadius) || 0) * scale)),
        });
      }
      if (bb > 0 && box.width >= 16) {
        add({
          id: uid("container"),
          type: "container",
          name: "Divider",
          x: round(box.x),
          y: round(box.y + box.height - Math.max(1, bb * scale)),
          width: round(box.width),
          height: Math.max(1, round(bb * scale)),
          opacity: round(opacity),
          background: cssColorValue(style.borderBottomColor),
        });
      }
      if (bt > 0 && box.width >= 16) {
        add({
          id: uid("container"),
          type: "container",
          name: "Divider",
          x: round(box.x),
          y: round(box.y),
          width: round(box.width),
          height: Math.max(1, round(bt * scale)),
          opacity: round(opacity),
          background: cssColorValue(style.borderTopColor),
        });
      }
      if (br > 0 && box.height >= 8) {
        const w = Math.max(1, round(br * scale));
        add({
          id: uid("container"),
          type: "container",
          name: "Divider",
          x: round(box.x + box.width - w),
          y: round(box.y),
          width: w,
          height: round(box.height),
          opacity: round(opacity),
          background: cssColorValue(style.borderRightColor),
        });
      }
    }

    const elementChildren = [...el.children].filter((child) => !isSkippedChild(child));
    const allChildrenInline =
      elementChildren.length === 0 ||
      elementChildren.every((child) => isInlineFormattingElement(child));

    const listMarker = computeListMarker(el, style);
    const skipBeforeForMarker = Boolean(
      listMarker && (tagUpper === "LI" || (tagUpper === "SUMMARY" && (style.listStyleType || "").toLowerCase() === "none")),
    );
    emitPseudoElement(el, "::before", rect, style, opacity, skipBeforeForMarker, nextInheritedBg);

    const rawListAlign = (style.textAlign || "").toLowerCase();
    const isOutsideHangingMarker = Boolean(
      listMarker &&
        tagUpper !== "SUMMARY" &&
        (style.listStylePosition || "").toLowerCase() !== "inside" &&
        rawListAlign !== "center" &&
        rawListAlign !== "-webkit-center" &&
        rawListAlign !== "right" &&
        rawListAlign !== "-webkit-right" &&
        rawListAlign !== "end",
    );

    const emitHangingListMarker = (targetNodes?: Node[]): boolean => {
      if (!listMarker) return false;
      const firstTextSample = (el.textContent || "").trimStart();
      if (firstTextSample && EXISTING_LIST_MARKER_RE.test(firstTextSample)) return false;
      const rawFontSize = Number.parseFloat(style.fontSize) || 16;
      const markerFontSize = Math.max(8, round1(rawFontSize * scale));
      const sampleNodes = targetNodes
        ? targetNodes.filter((n) => !isElementNode(n) || !isSkippedChild(n))
        : (() => {
            for (const ch of [...el.childNodes]) {
              if (ch.nodeType === 3 && ch.textContent?.trim()) return [ch];
              if (isElementNode(ch) && !isSkippedChild(ch)) return [ch];
            }
            return [] as Node[];
          })();
      const metrics = sampleNodes.length
        ? measureLineMetrics(sampleNodes, rawFontSize, style.lineHeight)
        : null;
      const markerLineHeight =
        metrics?.lineHeight ||
        Number.parseFloat(style.lineHeight) / Math.max(rawFontSize, 1) ||
        1.25;
      let firstChildTextRect = sampleNodes.length ? nodesTextRect(sampleNodes) : null;
      if (!firstChildTextRect && sampleNodes.length && isElementNode(sampleNodes[0])) {
        const r = sampleNodes[0].getBoundingClientRect();
        if (r && r.width > 0.5 && r.height > 0.5) firstChildTextRect = r;
      }
      if (firstChildTextRect && metrics) {
        const rawSingleLineH = rawFontSize * markerLineHeight;
        const halfLeading = Math.min(
          Math.max(0, (rawSingleLineH - metrics.firstLineHeight) / 2),
          rawFontSize * 0.4,
        );
        if (halfLeading > 0.25) {
          const contentTop = rect.top + (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.paddingTop) || 0);
          firstChildTextRect = new DOMRect(
            firstChildTextRect.left,
            Math.max(contentTop, firstChildTextRect.top - halfLeading),
            firstChildTextRect.width,
            firstChildTextRect.height,
          );
        }
      }
      const hanging = computeHangingListMarker(rect, firstChildTextRect, listMarker, rawFontSize, {
        lineHeight: markerLineHeight,
        minLeft: rootRect.left,
        paddingLeft: Number.parseFloat(style.paddingLeft) || 0,
        paddingTop: Number.parseFloat(style.paddingTop) || 0,
      });
      const markerBox = mapRect(
        new DOMRect(hanging.left, hanging.top, hanging.width, hanging.height),
        rootRect,
        scaleX,
        scaleY,
      );
      const markerW = Math.max(10, Math.ceil(markerBox.width));
      const markerX = round(markerBox.x + markerBox.width - markerW);
      add({
        id: uid("text"),
        type: "text",
        name: "List marker",
        x: Math.max(0, markerX),
        y: round(markerBox.y),
        width: markerW,
        height: Math.ceil(Math.max(markerBox.height, markerFontSize * markerLineHeight) + 2),
        opacity: round(opacity),
        text: hanging.text,
        fontSize: markerFontSize,
        fontWeight: Number.parseInt(style.fontWeight, 10) || 400,
        fontFamily: style.fontFamily,
        color: cssColorValue(style.color),
        textAlign: hanging.textAlign,
        lineHeight: round(markerLineHeight),
        whiteSpace: "nowrap",
      });
      return true;
    };

    if (allChildrenInline) {
      const childNodesList = [...el.childNodes];
      const emittedHanging = isOutsideHangingMarker ? emitHangingListMarker(childNodesList) : false;
      emitTextRun(el, childNodesList, style, rect, opacity, false, emittedHanging ? undefined : listMarker ?? undefined);
      emitPseudoElement(el, "::after", rect, style, opacity, false, nextInheritedBg);
      return;
    }

    if (listMarker) {
      emitHangingListMarker();
    }

    // Mixed children: group contiguous text nodes + inline formatting elements into single rich text runs,
    // and recursively visit non-inline children ordered by CSS painting order (static flow before
    // positioned siblings like `position: absolute` icons/badges, preserving DOM order within each tier).
    type MixedItem =
      | { kind: "run"; nodes: Node[]; rank: [number, number]; order: number }
      | { kind: "el"; el: Element; rank: [number, number]; order: number };
    const mixedItems: MixedItem[] = [];
    let currentRun: Node[] = [];
    let orderIdx = 0;
    const flushRun = () => {
      if (!currentRun.length) return;
      mixedItems.push({ kind: "run", nodes: currentRun, rank: [1, 0], order: orderIdx++ });
      currentRun = [];
    };

    for (const node of [...el.childNodes]) {
      if (node.nodeType === 3) {
        currentRun.push(node);
      } else if (isElementNode(node)) {
        if (isSkippedChild(node)) continue;
        if (isInlineFormattingElement(node)) {
          currentRun.push(node);
        } else {
          flushRun();
          const cStyle = computedStyleOf(node);
          mixedItems.push({
            kind: "el",
            el: node,
            rank: cssPaintRank(cStyle.position, cStyle.zIndex),
            order: orderIdx++,
          });
        }
      }
    }
    flushRun();

    mixedItems.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.order - b.order);
    const clipsChildren =
      el !== root &&
      (style.overflow === "hidden" ||
        style.overflow === "clip" ||
        style.overflowX === "hidden" ||
        style.overflowX === "clip" ||
        style.overflowY === "hidden" ||
        style.overflowY === "clip");
    const childClipRect = clipsChildren
      ? (() => {
          const innerL = rect.left + bl;
          const innerT = rect.top + bt;
          const innerW = Math.max(0, rect.width - bl - br);
          const innerH = Math.max(0, rect.height - bt - bb);
          const rawTl = Math.max(0, px(style.borderTopLeftRadius) - Math.max(bt, bl));
          const rawTr = Math.max(0, px(style.borderTopRightRadius) - Math.max(bt, br));
          const rawBr = Math.max(0, px(style.borderBottomRightRadius) - Math.max(bb, br));
          const rawBl = Math.max(0, px(style.borderBottomLeftRadius) - Math.max(bb, bl));
          let radii: [number, number, number, number] | undefined;
          if (rawTl > 0.5 || rawTr > 0.5 || rawBr > 0.5 || rawBl > 0.5) {
            const f = Math.min(
              1,
              rawTl + rawTr > 0 ? innerW / (rawTl + rawTr) : 1,
              rawBl + rawBr > 0 ? innerW / (rawBl + rawBr) : 1,
              rawTl + rawBl > 0 ? innerH / (rawTl + rawBl) : 1,
              rawTr + rawBr > 0 ? innerH / (rawTr + rawBr) : 1,
            );
            radii = [rawTl * f, rawTr * f, rawBr * f, rawBl * f];
          }
          return intersectClipBounds(clipRect, {
            left: innerL,
            top: innerT,
            right: innerL + innerW,
            bottom: innerT + innerH,
            width: innerW,
            height: innerH,
            radii,
          });
        })()
      : clipRect;
    for (const item of mixedItems) {
      if (item.kind === "run") {
        emitTextRun(el, item.nodes, style, rect, opacity, true);
      } else {
        visit(item.el, opacity, groupId, nextInheritedBg, childClipRect);
        currentGroupId = groupId;
      }
    }
    emitPseudoElement(el, "::after", rect, style, opacity, false, nextInheritedBg);
    } finally {
      restoreCounters();
      const fields = actions.get(el);
      const control = nativeControl(el);
      if (fields || control || el.id || panels.has(el) || el.localName === "summary") {
        const items = slide.components.slice(start);
        layers.set(el, items);
        if (fields) {
          for (const c of items) {
            if (!c.interaction || (fields.href && c.interaction.kind === "button")) Object.assign(c, fields);
          }
        }
        if (control && items.length) {
          items[0].controlMeta = control;
          for (const decoration of items.slice(1)) decoration.controlDecoration = true;
        }
        if (el.id && items.length) rememberAnchor(items, el.id);
      }
    }
  };

  // Apply root-level counter-reset (e.g. body { counter-reset: step; }) before walking children.
  for (const op of parseCounterOperations(rootStyle.counterReset, 0)) {
    cssCounters.set(op.name, op.value);
  }

  const initialOpacity = 1;
  // Also handle direct text nodes on root if any
  const rootInlineNodes = [...root.childNodes].filter(
    (n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim(),
  );
  if (rootInlineNodes.length) {
    emitTextRun(root, rootInlineNodes, rootStyle, rootRect, initialOpacity, true);
  }
  const rootChildren = [...root.children]
    .map((child, idx) => {
      const cStyle = computedStyleOf(child);
      return { child, rank: cssPaintRank(cStyle.position, cStyle.zIndex), idx };
    })
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.idx - b.idx);
  for (const item of rootChildren) visit(item.child, initialOpacity, undefined, slide.background);

  // Freeze the original layout first. Only revisit the concealed subtree, so
  // opening it during measurement cannot move any already captured siblings.
  for (const [panel, trigger] of panels) {
    const fields = actions.get(trigger)!;
    const action = fields.interaction!;
    if (action.kind !== "toggle" && action.kind !== "tab") continue;
    const details = panel.localName === "details";
    const open = action.kind === "toggle" ? action.open : action.active;
    const original = layers.get(panel) ?? [];
    const summary = layers.get(trigger) ?? [];
    const rect = panel.getBoundingClientRect();
    const frames = details ? original.filter(c => c.type === "container" && !summary.includes(c) &&
      Math.abs(c.y - (rect.top - rootRect.top) * scaleY) < 1 && Math.abs(c.height - rect.height * scaleY) < 1) : [];
    let body = original.filter(c => !summary.includes(c) && !frames.includes(c));
    let measuredRect = rect;
    let height = rect.height;
    if (details) {
      const wasOpen = panel.hasAttribute("open");
      const name = panel.getAttribute("name");
      panel.removeAttribute("name");
      panel.toggleAttribute("open", !wasOpen);
      height = Math.abs(panel.getBoundingClientRect().height - rect.height);
      if (!wasOpen) {
        const start = slide.components.length;
        // Reuse the regular visitor (including mixed direct text runs).
        visit(panel, initialOpacity);
        const measured = slide.components.splice(start);
        const repeated = layers.get(trigger) ?? [];
        const fullHeight = panel.getBoundingClientRect().height * scaleY;
        body = measured.filter(c => !repeated.includes(c) && !(c.type === "container" &&
          Math.abs(c.height - fullHeight) < 1 && Math.abs(c.y - (rect.top - rootRect.top) * scaleY) < 1));
        slide.components.push(...body);
        layers.set(trigger, summary);
        layers.set(panel, original);
      }
      panel.toggleAttribute("open", wasOpen);
      if (name !== null) panel.setAttribute("name", name);
    } else if (!body.length) {
      const prior = panel.getAttribute("style");
      const style = (panel as HTMLElement).style;
      style.setProperty("display", "block", "important");
      style.setProperty("visibility", "visible", "important");
      style.setProperty("opacity", "1", "important");
      measuredRect = panel.getBoundingClientRect();
      height = measuredRect.height;
      visit(panel, initialOpacity);
      body = layers.get(panel) ?? [];
      if (prior == null) panel.removeAttribute("style");
      else panel.setAttribute("style", prior);
    }
    if (action.kind === "toggle") {
      action.targetIds.push(...body.map(c => c.id));
      for (const item of body) item.disclosure = { toggleId: fields.interactionId!, hiddenWhenClosed: true };
      const top = details ? rect.bottom - (open ? height : 0) : measuredRect.top;
      for (const item of summary) item.flow = { top: round((top - rootRect.top) * scaleY),
        height: round(height * scaleY), frameIds: frames.map(c => c.id) };
    } else {
      action.panelIds!.push(...body.map(c => c.id));
      const sibling = [...panels].find(([, other]) => {
        const a = actions.get(other)?.interaction;
        return a?.kind === "tab" && a.tabGroup === action.tabGroup && a.active;
      })?.[0];
      const activeRect = sibling?.getBoundingClientRect();
      const origin = activeRect ?? measuredRect;
      const offset = (origin.top - measuredRect.top) * scaleY;
      for (const item of summary) item.flow = { top: round((origin.top - rootRect.top) * scaleY), height: round(height * scaleY) };
      for (const item of body) {
        item.y += offset;
        item.tabPanel = { tabGroup: action.tabGroup, tabId: action.tabId, active: open };
      }
    }
    for (const item of body) item.hidden = !open;
  }
  if (root.id) rememberAnchor(slide.components, root.id);

  if (!slide.components.length) {
    const fallback = visibleText(root);
    if (fallback) {
      slide.components.push(
        clampComponent({
          id: uid("text"),
          type: "text",
          name: "Text",
          x: 80,
          y: 80,
          width: 1760,
          height: 200,
          opacity: 1,
          text: fallback,
          fontSize: 36,
          fontWeight: 500,
          fontFamily: "Inter, system-ui, sans-serif",
          color: "#111827",
          textAlign: "left",
          lineHeight: 1.25,
        }),
      );
    }
  }
  return slide;
}

const SLIDE_SELECTOR =
  ".slide, section.slide, [data-slide], section[class*='slide'], div[class*='slide-'], div[class*='-slide']";
const CHROME_SELECTOR =
  "nav, header.controls, .controls, .nav, .navigation, .progress, .progress-bar, .toolbar, .pagination, button";
/** Slide overview rails, minimaps, thumbnails: copies of slides that are not slides. */
const THUMB_ANCESTOR =
  "aside, nav, .rail, .sidebar, .sidenav, .overview, .thumbs, .thumbnails, .minimap, [class*='thumb'], [class*='overview'], [class*='preview'], [class*='minimap'], [class*='mini-'], [class*='-mini']";
/**
 * Decks reveal content with classes their script toggles. Scripts do not run
 * in the import, so give every slide the usual "current" markers up front.
 */
const STATE_CLASSES = [
  "active",
  "is-active",
  "current",
  "is-current",
  "visible",
  "is-visible",
  "show",
  "shown",
  "in-view",
  "revealed",
  "is-revealed",
  "animate",
  "animated",
  "loaded",
  "ready",
];
const PAGE_STATE_CLASSES = ["js", "loaded", "is-loaded", "ready", "is-ready", "fonts-loaded"];

/** Build steps inside a slide (reveal.js fragments, AOS, hand-rolled data-step). */
const FRAGMENT_SELECTOR = [
  ".fragment",
  ".frag",
  ".step",
  ".build",
  ".reveal",
  ".appear",
  ".fade",
  ".fade-in",
  ".fade-up",
  ".slide-in",
  ".slide-up",
  ".anim",
  ".animate",
  ".animated",
  "[data-step]",
  "[data-reveal]",
  "[data-animate]",
  "[data-animation]",
  "[data-aos]",
  "[data-fragment]",
  "[data-build]",
  "[data-delay]",
].join(", ");
const FRAGMENT_STATE_CLASSES = [...STATE_CLASSES, "on", "aos-animate", "fragment-visible", "current-fragment", "past"];

/**
 * A transform an element parks at before it animates in (offset, shrink).
 * Layout transforms — centring with translate(-50%, -50%), rotation, skew —
 * are left alone so revealing does not move things that were placed on
 * purpose.
 */
function isEntranceTransform(value: string): boolean {
  if (!value || value === "none") return false;
  const match = value.match(/^matrix\(([^)]+)\)$/);
  if (!match) return /^matrix3d\(/.test(value);
  const [a, b, c, d, tx, ty] = match[1]!.split(",").map(Number) as [number, number, number, number, number, number];
  const noRotation = Math.abs(b) < 1e-6 && Math.abs(c) < 1e-6;
  const gentleScale = a > 0.4 && a < 1.6 && d > 0.4 && d < 1.6;
  return noRotation && gentleScale && Math.hypot(tx, ty) <= 400;
}

/**
 * Show the slide's final state. The deck's script would reveal build steps
 * one click at a time; without it they sit invisible at their start state.
 * First give known fragment markup its "shown" classes, then treat anything
 * still laid out but invisible as an unfired step and reveal it in place.
 * `display: none` is left alone: that is real hiding, not a pending step.
 */
function revealBuildSteps(root: Element) {
  const rootRect = root.getBoundingClientRect();
  root.querySelectorAll(FRAGMENT_SELECTOR).forEach((el) => {
    if (isInsideClosedDetails(el)) return;
    const style = getComputedStyle(el);
    if (isVisuallyHiddenOrOffscreen(el, style, el.getBoundingClientRect(), rootRect)) return;
    el.classList.add(...FRAGMENT_STATE_CLASSES);
    el.removeAttribute("hidden");
    if (el.getAttribute("aria-hidden") === "true") el.setAttribute("aria-hidden", "false");
  });
  finishMotion(root);
  root.querySelectorAll<HTMLElement>("*").forEach((el) => {
    if (isInsideClosedDetails(el)) return;
    const style = getComputedStyle(el);
    if (style.display === "none") return;
    if (isVisuallyHiddenOrOffscreen(el, style, el.getBoundingClientRect(), rootRect)) return;
    const invisible = Number.parseFloat(style.opacity) < 0.05 || style.visibility === "hidden";
    if (!invisible) return;
    const inline = el.style;
    inline.setProperty("opacity", "1", "important");
    inline.setProperty("visibility", "visible", "important");
    inline.setProperty("clip-path", "none", "important");
    inline.setProperty("filter", "none", "important");
    // Undo the offset only for elements that were hidden: a visible element
    // with a small translate is placed there on purpose.
    if (isEntranceTransform(style.transform)) inline.setProperty("transform", "none", "important");
  });
  finishMotion(root);
}

/**
 * Jump every running transition and animation to its end. FREEZE_CSS only
 * wins against plain rules: a deck's own `transition: … !important` that is
 * more specific still runs, and measuring then catches it at opacity 0.
 */
function finishMotion(root: Element) {
  for (const animation of root.getAnimations({ subtree: true })) {
    try {
      animation.finish();
    } catch {
      // Infinite animations cannot finish; they are not entrances.
    }
  }
}

/** Slides in "presentation mode" decks are hidden until active; show them all. */
function forceVisible(el: Element) {
  const beforeRect = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  el.classList.add(...STATE_CLASSES);
  el.removeAttribute("hidden");
  el.removeAttribute("inert");
  if (el.getAttribute("aria-hidden") === "true") el.setAttribute("aria-hidden", "false");
  const style = (el as HTMLElement).style;
  style.display = cs.display === "none" ? "block" : style.display;
  style.visibility = "visible";
  style.opacity = "1";
  style.transform = "none";
  style.transition = "none";
  style.animation = "none";
  if (cs.position === "fixed" || cs.position === "absolute") {
    style.position = "relative";
  }
  style.left = style.top = "auto";
  const afterRect = el.getBoundingClientRect();
  if (afterRect.height < 120) {
    style.minHeight = `${Math.max(beforeRect.height >= 120 ? Math.round(beforeRect.height) : SLIDE_HEIGHT, 540)}px`;
  }
  if (afterRect.width < 200) {
    style.minWidth = `${Math.max(beforeRect.width >= 200 ? Math.round(beforeRect.width) : SLIDE_WIDTH, 960)}px`;
  }
}

function isSlideSized(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width >= 480 && rect.height >= 200;
}

function isWidescreen(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  const aspect = rect.width / Math.max(rect.height, 1);
  return aspect > 1.5 && aspect < 2.1;
}

function isFullSlideCandidate(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width < 800 || rect.height < 450) return false;
  return isWidescreen(el);
}

function hasExplicitSlides(scope: ParentNode & { children: HTMLCollection }): boolean {
  if (scope.querySelector('main.deck[data-mode="free"], [data-mode="free"]')) return false;
  if (scope.querySelector('main.deck[data-mode="slide"], [data-mode="slide"]')) return true;
  const matches = [...scope.querySelectorAll(SLIDE_SELECTOR)].filter(
    (el) => !el.matches(CHROME_SELECTOR) && !el.closest(CHROME_SELECTOR) && !el.closest(THUMB_ANCESTOR),
  );
  if (matches.length > 0) return true;
  if (scope.querySelector("main, article, header, footer")) return false;
  const children = [...scope.children].filter(
    (el) =>
      !["SCRIPT", "STYLE", "LINK", "TEMPLATE"].includes(el.tagName) &&
      !el.matches(CHROME_SELECTOR) &&
      !el.matches(THUMB_ANCESTOR),
  );
  if (children.length < 2) return false;
  const fullSlides = children.filter((el) => isFullSlideCandidate(el));
  return fullSlides.length >= 2 && fullSlides.length === children.length;
}

function collectSlideRoots(scope: ParentNode & { children: HTMLCollection }): Element[] {
  const matches = [...scope.querySelectorAll(SLIDE_SELECTOR)].filter(
    (el) => !el.matches(CHROME_SELECTOR) && !el.closest(CHROME_SELECTOR) && !el.closest(THUMB_ANCESTOR),
  );
  // Outermost matches only: a `.slide` wrapper often contains `.slide-content`.
  const outermost = matches.filter((el) => !matches.some((other) => other !== el && other.contains(el)));
  if (outermost.length) {
    outermost.forEach(forceVisible);
    // Geometry decides between real slides and same-class thumbnails: a slide
    // is big and roughly 16:9. Fall back gently when a deck sizes oddly.
    const sized = outermost.filter(isSlideSized);
    const widescreen = sized.filter(isWidescreen);
    return widescreen.length ? widescreen : sized.length ? sized : outermost;
  }
  const children = [...scope.children].filter(
    (el) =>
      !["SCRIPT", "STYLE", "LINK", "TEMPLATE"].includes(el.tagName) &&
      !el.matches(CHROME_SELECTOR) &&
      !el.matches(THUMB_ANCESTOR),
  );
  children.forEach(forceVisible);
  // Drop zero-size leftovers (empty wrappers, hidden helpers).
  const sized = children.filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.width >= 64 && rect.height >= 36;
  });
  if (sized.length) return sized;
  return [scope as unknown as Element];
}

function settle(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 80)));
}

/**
 * Decks built for presenting animate their content in (staggered fade-ups,
 * slide-ins). Measuring mid-flight yields faint, displaced layers, so every
 * animation jumps to its final keyframe and transitions are off.
 */
const FREEZE_CSS =
  "*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;animation-fill-mode:forwards!important;transition:none!important;scroll-behavior:auto!important}";

/* ---------------------------------------------------------------------------
 * Animation preservation
 *
 * Before anything is frozen or revealed, every element's *start* state is
 * recorded: opacity, transform, and the declared animation/transition timing.
 * Once layers are measured in their final state, the difference tells us the
 * entrance effect (parked 30px below and invisible → fade-up, 200ms delay),
 * which is stored on the layer and re-emitted on export.
 * ------------------------------------------------------------------------- */

type StartState = {
  opacity: number;
  hidden: boolean;
  tx: number;
  ty: number;
  scale: number;
  animationName: string;
  animationDuration: number;
  animationDelay: number;
  transitionDuration: number;
  transitionDelay: number;
};

const startStates = new WeakMap<Element, StartState>();

/** Click-revealed build steps (as opposed to on-load entrances). */
const STEP_SELECTOR = ".fragment, .frag, .step, [data-step], [data-fragment], [data-fragment-index], [data-build]";

/** First time in a comma list, in ms ("0.6s, 0.2s" → 600). */
function msOf(value: string): number {
  const first = value.split(",")[0]?.trim() ?? "";
  const number = Number.parseFloat(first);
  if (!Number.isFinite(number)) return 0;
  return first.endsWith("ms") ? number : number * 1000;
}

function parseTransform(value: string): { tx: number; ty: number; scale: number } {
  const match = value.match(/^matrix\(([^)]+)\)$/);
  if (!match) {
    const m3 = value.match(/^matrix3d\(([^)]+)\)$/);
    if (!m3) return { tx: 0, ty: 0, scale: 1 };
    const v = m3[1]!.split(",").map(Number);
    return { tx: v[12] ?? 0, ty: v[13] ?? 0, scale: v[0] ?? 1 };
  }
  const [a, , , d, tx, ty] = match[1]!.split(",").map(Number) as [number, number, number, number, number, number];
  return { tx, ty, scale: (a + d) / 2 };
}

/** Record the pre-animation state of everything under `scope`. */
function captureStartStates(scope: ParentNode) {
  scope.querySelectorAll("*").forEach((el) => {
    const style = getComputedStyle(el);
    const opacity = Number.parseFloat(style.opacity);
    startStates.set(el, {
      opacity: Number.isFinite(opacity) ? opacity : 1,
      hidden: style.visibility === "hidden",
      ...parseTransform(style.transform),
      animationName: style.animationName,
      animationDuration: msOf(style.animationDuration),
      animationDelay: msOf(style.animationDelay),
      transitionDuration: msOf(style.transitionDuration),
      transitionDelay: msOf(style.transitionDelay),
    });
  });
}

function effectFromName(name: string): AnimationEffect | undefined {
  const lower = name.toLowerCase();
  if (lower === "none" || !lower) return undefined;
  if (/up|rise|bottom/.test(lower)) return "fade-up";
  if (/down|top/.test(lower)) return "fade-down";
  if (/left/.test(lower)) return "fade-left";
  if (/right/.test(lower)) return "fade-right";
  if (/zoom|scale|pop|grow/.test(lower)) return "scale";
  if (/fade|in|appear|reveal|show|enter/.test(lower)) return "fade";
  return undefined;
}

function ownAnimation(el: Element): Omit<LayerAnimation, "step"> | undefined {
  const start = startStates.get(el);
  if (!start) return undefined;
  const cssAnimation = start.animationName !== "none" && start.animationDuration > 0;
  const invisible = start.opacity < 0.05 || start.hidden;
  // Only something that starts hidden or declares an animation counts; a
  // visible element with a small translate is placed there on purpose.
  if (!cssAnimation && !invisible) return undefined;
  const offset = Math.hypot(start.tx, start.ty) > 2;
  const shrunk = Math.abs(start.scale - 1) > 0.02;
  let effect: AnimationEffect | undefined;
  if (offset) {
    effect =
      Math.abs(start.ty) >= Math.abs(start.tx)
        ? start.ty > 0
          ? "fade-up"
          : "fade-down"
        : start.tx > 0
          ? "fade-left"
          : "fade-right";
  } else if (shrunk) {
    effect = "scale";
  } else if (invisible) {
    effect = "fade";
  } else {
    effect = effectFromName(start.animationName);
  }
  if (!effect) return undefined;
  const duration = cssAnimation ? start.animationDuration : start.transitionDuration || 600;
  const delay = cssAnimation ? start.animationDelay : start.transitionDelay;
  return {
    effect,
    delay: Math.max(0, Math.round(delay)),
    duration: Math.round(Math.min(Math.max(duration, 100), 3000)),
  };
}

/**
 * Animation for the layer made from `el`: its own, or the nearest animated
 * ancestor's (a fading card fades its text with it). Build-step order comes
 * from the same ancestor chain.
 */
function detectAnimation(el: Element, root: Element, steps: Map<Element, number>): LayerAnimation | undefined {
  for (let node: Element | null = el; node && node !== root; node = node.parentElement) {
    const own = ownAnimation(node);
    if (!own) continue;
    let step: number | undefined;
    for (let s: Element | null = node; s && s !== root; s = s.parentElement) {
      if (steps.has(s)) {
        step = steps.get(s);
        break;
      }
    }
    return step ? { ...own, step } : own;
  }
  return undefined;
}

function collectSteps(root: Element): Map<Element, number> {
  const steps = new Map<Element, number>();
  let order = 0;
  root.querySelectorAll(STEP_SELECTOR).forEach((el) => {
    const explicit = Number.parseInt(
      el.getAttribute("data-step") ?? el.getAttribute("data-fragment-index") ?? el.getAttribute("data-build") ?? "",
      10,
    );
    order += 1;
    steps.set(el, Number.isFinite(explicit) && explicit > 0 ? explicit : order);
  });
  return steps;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([promise, new Promise<undefined>((resolve) => setTimeout(resolve, ms))]);
}

/** Stylesheets, webfonts and images all move text around; wait for them. */
async function waitForAssets(scope: ParentNode, doc: Document): Promise<void> {
  const loaded = (el: Element, done: boolean) =>
    done
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          el.addEventListener("load", () => resolve(), { once: true });
          el.addEventListener("error", () => resolve(), { once: true });
        });
  const scopeLinks = [...scope.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')];
  const headFontLinks = doc.head
    ? [...doc.head.querySelectorAll<HTMLLinkElement>('link[data-deck-font-link="1"]')]
    : [];
  const allLinks = [...new Set([...scopeLinks, ...headFontLinks])];
  await withTimeout(
    Promise.all([
      ...allLinks.map((link) => loaded(link, !!link.sheet)),
      ...[...scope.querySelectorAll("img")].map((img) => loaded(img, img.complete)),
    ]),
    4000,
  );
  // Fonts only start loading once text that uses them is laid out, and at this
  // point hidden slides may still be `display:none`. However, `doc.fonts` also
  // holds hundreds of editor-curated font faces that this import does not use —
  // calling `.load()` on all of them saturates connections and blows the timeout
  // before the imported document's actual webfonts finish loading. Collect the
  // font families actually referenced by this document and load only those faces.
  await settle();
  const usedFamilies = new Set<string>();
  const addStack = (rawStack: string | undefined) => {
    if (!rawStack) return;
    for (const part of rawStack.split(",")) {
      const fam = part.trim().replace(/^["']|["']$/g, "").trim().toLowerCase();
      if (!fam || GENERIC_FONT.test(fam)) continue;
      usedFamilies.add(fam);
    }
  };
  const scopeEls = [...scope.querySelectorAll("*")];
  for (let i = 0; i < scopeEls.length; i++) {
    const el = scopeEls[i]!;
    try {
      addStack(computedStyleOf(el).fontFamily);
    } catch {
      // ignore detached elements
    }
  }
  const deckFontsCss = doc.getElementById("deck-fonts")?.textContent ?? "";
  for (const m of deckFontsCss.matchAll(/font-family\s*:\s*([^;}\n]+)/gi)) {
    addStack(m[1]);
  }
  for (const url of extractImportUrls(deckFontsCss)) {
    for (const famMatch of url.matchAll(/[?&]family=([^&:]+)/gi)) {
      try {
        addStack(decodeURIComponent((famMatch[1] ?? "").replace(/\+/g, " ")));
      } catch {
        // ignore malformed family query
      }
    }
  }
  const allFaces = [...doc.fonts];
  const targetFaces =
    usedFamilies.size > 0
      ? allFaces.filter((face) => {
          const fam = face.family.trim().replace(/^["']|["']$/g, "").trim().toLowerCase();
          return usedFamilies.has(fam);
        })
      : allFaces;
  if (targetFaces.length > 0) {
    await withTimeout(
      Promise.all(targetFaces.map((face) => face.load().catch(() => undefined))),
      3500,
    );
  }
  await withTimeout(doc.fonts.ready, 1500);
  await settle();
}

/**
 * Slide masters add per-slide chrome at runtime: a `<template>` (footer with
 * deck title and page number) that a boot script clones into every slide.
 * Scripts do not run on import, so replay that here: clone each template's
 * root into slides that lack it and fill the title/page slots.
 */
function applySlideMasterTemplates(scope: ParentNode, docTitle: string) {
  const templates = [...scope.querySelectorAll("template")].filter((template) => {
    const id = `${template.id} ${template.className}`.toLowerCase();
    return /footer|master|chrome|header/.test(id) && template.content.firstElementChild;
  });
  if (!templates.length) return;
  const slides = [...scope.querySelectorAll<HTMLElement>(".slide, section[class*='slide']")].filter(
    (slide) => !slide.closest("template") && !slide.parentElement?.closest(".slide"),
  );
  slides.forEach((slide, index) => {
    const title = slide.dataset.presentationTitle ?? slide.dataset.deckTitle ?? slide.dataset.title ?? docTitle;
    for (const template of templates) {
      const master = template.content.firstElementChild!;
      const marker = master.classList[0];
      if (marker && slide.querySelector(`.${marker}`)) continue;
      const clone = master.cloneNode(true) as HTMLElement;
      (slide.querySelector(":scope > .frame") ?? slide).append(clone);
      clone.querySelectorAll<HTMLElement>("[class*='title']").forEach((el) => (el.textContent = title));
      clone
        .querySelectorAll<HTMLElement>("[class*='page'], [class*='number'], [class*='num']")
        .forEach((el) => (el.textContent = `P. ${String(index + 1).padStart(2, "0")}`));
    }
  });
}

/**
 * The CSS the imported deck's typography depends on: webfont stylesheets and
 * `@font-face` rules. Everything else about the source layout is baked into
 * the flattened layers; this is the one part that has to travel with them.
 */
export function collectFontCss(doc: Document): string {
  const parts: string[] = [];
  for (const customUrl of getCustomFontUrls()) {
    parts.push(`@import url("${customUrl}");`);
  }
  doc.querySelectorAll('link[rel~="stylesheet"]').forEach((link) => {
    const href = (link.getAttribute("href") ?? "").trim();
    if (isAllowedFontUrl(href)) parts.push(`@import url("${href}");`);
  });
  doc.querySelectorAll("style").forEach((style) => {
    const css = (style.textContent ?? "").replace(/<\/style/gi, "");
    for (const url of extractImportUrls(css)) {
      if (isAllowedFontUrl(url)) parts.push(`@import url("${url}");`);
    }
    for (const match of css.matchAll(/@font-face\s*\{[^}]*\}/g)) {
      parts.push(match[0].replace(/<\/style/gi, ""));
    }
  });
  return normalizeFontCssOrder([...new Set(parts)].join("\n")) ?? "";
}

/**
 * Preferred path: a same-origin iframe gives true document semantics
 * (body styles, vw/vh against 1920×1080). Returns null when the host sandbox
 * makes the frame's document inaccessible.
 */
function detectInitialLayoutSize(html: string): { width: number; height: number; declaredHeight?: number } {
  const declared = detectDeclaredPageSize(html);
  if (declared) {
    return {
      width: declared.width,
      height: declared.height ?? SLIDE_HEIGHT,
      declaredHeight: declared.height,
    };
  }
  if (/class=["'][^"']*\bslide\b|data-slide\b/i.test(html)) {
    return { width: SLIDE_WIDTH, height: SLIDE_HEIGHT };
  }
  return { width: 1280, height: 900 };
}

async function flattenViaIframe(html: string): Promise<Deck | null> {
  const initialSize = detectInitialLayoutSize(html);
  const initialWidth = initialSize.width;
  const initialHeight = initialSize.height;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-same-origin");
  iframe.style.cssText =
    `position:fixed;left:-10000px;top:0;width:${initialWidth}px;height:${initialHeight}px;border:0;opacity:0;pointer-events:none`;
  document.body.append(iframe);
  try {
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, 2500);
      iframe.addEventListener(
        "load",
        () => {
          window.clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      iframe.srcdoc = html;
    });
    let imported: Document | null = null;
    try {
      imported = iframe.contentDocument;
    } catch {
      imported = null;
    }
    if (!imported?.body) return null;
    applySlideMasterTemplates(imported.body, imported.title);
    captureStartStates(imported.body);
    const freeze = imported.createElement("style");
    freeze.textContent = FREEZE_CSS;
    imported.head.append(freeze);
    imported.body.classList.add(...PAGE_STATE_CLASSES);
    await waitForAssets(imported, imported);
    const explicitSlides = hasExplicitSlides(imported.body);
    if (explicitSlides && (initialWidth !== SLIDE_WIDTH || initialHeight !== SLIDE_HEIGHT)) {
      iframe.style.width = `${SLIDE_WIDTH}px`;
      iframe.style.height = `${SLIDE_HEIGHT}px`;
      await settle();
    }
    const roots = explicitSlides ? collectSlideRoots(imported.body) : [imported.body];
    const deck = emptyDeck(imported.title || "Imported deck");
    deck.source = "user";
    deck.mode = explicitSlides ? "slide" : "free";
    deck.fontCss = collectFontCss(imported) || undefined;
    const declaredSize = explicitSlides
      ? undefined
      : { width: initialWidth, height: initialSize.declaredHeight };
    deck.slides = roots.map((root, index) => flattenSlideEl(root, index, explicitSlides, declaredSize));
    if (!explicitSlides && deck.slides[0]) {
      deck.width = deck.slides[0].width || SLIDE_WIDTH;
      deck.height = deck.slides[0].height || SLIDE_HEIGHT;
    }
    return deck;
  } finally {
    iframe.remove();
  }
}

/**
 * Scope `:root`/`html`/`body` selectors to the wrapper and pin viewport units
 * to 1920×1080. `:root` matters most: in a shadow tree it matches nothing, so
 * every `var(--…)` a deck defines there would silently fall back (white slide,
 * black text, no accents).
 */
function parseMediaLengthPx(raw: string, layoutWidth: number, layoutHeight: number): number | null {
  const match = raw.trim().toLowerCase().match(/^(-?\d*\.?\d+)(px|em|rem|vw|vh)?$/);
  if (!match) return null;
  const num = Number.parseFloat(match[1]!);
  if (!Number.isFinite(num)) return null;
  const unit = match[2] || "px";
  if (unit === "em" || unit === "rem") return num * 16;
  if (unit === "vw") return (num * layoutWidth) / 100;
  if (unit === "vh") return (num * layoutHeight) / 100;
  return num;
}

function compareMediaOp(lhs: number, op: string, rhs: number): boolean {
  if (op === "<") return lhs < rhs;
  if (op === "<=") return lhs <= rhs;
  if (op === ">") return lhs > rhs;
  if (op === ">=") return lhs >= rhs;
  if (op === "=") return Math.abs(lhs - rhs) < 0.5;
  return false;
}

function evaluateMediaFeature(featureExpr: string, layoutWidth: number, layoutHeight: number): boolean {
  const inner = featureExpr.trim().replace(/^\(|\)$/g, "").trim();
  if (!inner) return true;

  // Double range syntax: (600px <= width <= 1024px)
  const doubleRange = inner.match(
    /^(-?\d*\.?\d+(?:px|em|rem|vw|vh)?)\s*(<=|<|>=|>)\s*(width|height)\s*(<=|<|>=|>)\s*(-?\d*\.?\d+(?:px|em|rem|vw|vh)?)$/i,
  );
  if (doubleRange) {
    const low = parseMediaLengthPx(doubleRange[1]!, layoutWidth, layoutHeight);
    const axis = doubleRange[3]!.toLowerCase() === "width" ? layoutWidth : layoutHeight;
    const high = parseMediaLengthPx(doubleRange[5]!, layoutWidth, layoutHeight);
    if (low === null || high === null) return false;
    return compareMediaOp(low, doubleRange[2]!, axis) && compareMediaOp(axis, doubleRange[4]!, high);
  }

  // Single range syntax: (width <= 900px) or (900px >= width)
  const rangeLeft = inner.match(/^(width|height)\s*(<=|<|>=|>|=)\s*(-?\d*\.?\d+(?:px|em|rem|vw|vh)?)$/i);
  if (rangeLeft) {
    const axis = rangeLeft[1]!.toLowerCase() === "width" ? layoutWidth : layoutHeight;
    const rhs = parseMediaLengthPx(rangeLeft[3]!, layoutWidth, layoutHeight);
    if (rhs === null) return false;
    return compareMediaOp(axis, rangeLeft[2]!, rhs);
  }
  const rangeRight = inner.match(/^(-?\d*\.?\d+(?:px|em|rem|vw|vh)?)\s*(<=|<|>=|>|=)\s*(width|height)$/i);
  if (rangeRight) {
    const lhs = parseMediaLengthPx(rangeRight[1]!, layoutWidth, layoutHeight);
    const axis = rangeRight[3]!.toLowerCase() === "width" ? layoutWidth : layoutHeight;
    if (lhs === null) return false;
    return compareMediaOp(lhs, rangeRight[2]!, axis);
  }

  const colonIdx = inner.indexOf(":");
  if (colonIdx === -1) {
    const bare = inner.toLowerCase();
    if (bare === "color" || bare === "width" || bare === "height") return true;
    return true;
  }
  const prop = inner.slice(0, colonIdx).trim().toLowerCase();
  const val = inner.slice(colonIdx + 1).trim().toLowerCase();

  if (prop === "min-width") {
    const px = parseMediaLengthPx(val, layoutWidth, layoutHeight);
    return px !== null && layoutWidth >= px;
  }
  if (prop === "max-width") {
    const px = parseMediaLengthPx(val, layoutWidth, layoutHeight);
    return px !== null && layoutWidth <= px;
  }
  if (prop === "width") {
    const px = parseMediaLengthPx(val, layoutWidth, layoutHeight);
    return px !== null && Math.abs(layoutWidth - px) < 0.5;
  }
  if (prop === "min-height") {
    const px = parseMediaLengthPx(val, layoutWidth, layoutHeight);
    return px !== null && layoutHeight >= px;
  }
  if (prop === "max-height") {
    const px = parseMediaLengthPx(val, layoutWidth, layoutHeight);
    return px !== null && layoutHeight <= px;
  }
  if (prop === "height") {
    const px = parseMediaLengthPx(val, layoutWidth, layoutHeight);
    return px !== null && Math.abs(layoutHeight - px) < 0.5;
  }
  if (prop === "orientation") {
    return val === "portrait" ? layoutHeight >= layoutWidth : val === "landscape" ? layoutWidth > layoutHeight : false;
  }
  if (prop === "prefers-reduced-motion") {
    return val !== "reduce";
  }
  if (prop === "prefers-color-scheme") {
    return val === "light";
  }
  if (prop === "forced-colors") {
    return val === "none";
  }
  if (prop === "hover") {
    return val === "hover";
  }
  if (prop === "pointer") {
    return val === "fine";
  }
  return true;
}

/**
 * Evaluate a CSS `@media` query against the target virtual canvas dimensions
 * (`layoutWidth` × `layoutHeight`), NOT the host iframe's viewport width.
 */
export function evaluateMediaQuery(query: string, layoutWidth: number, layoutHeight: number): boolean {
  const cleaned = query.replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  if (!cleaned) return true;

  // Split comma-separated OR branches at paren depth 0.
  const branches: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      branches.push(cleaned.slice(start, i).trim());
      start = i + 1;
    }
  }
  branches.push(cleaned.slice(start).trim());

  for (const rawBranch of branches) {
    if (!rawBranch) continue;
    let branch = rawBranch;
    let negate = false;
    if (/^not\s+/i.test(branch)) {
      negate = true;
      branch = branch.replace(/^not\s+/i, "").trim();
    } else if (/^only\s+/i.test(branch)) {
      branch = branch.replace(/^only\s+/i, "").trim();
    }

    // Split on `and` outside parentheses.
    const parts: string[] = [];
    let pDepth = 0;
    let segStart = 0;
    for (let i = 0; i < branch.length; i++) {
      const ch = branch[i];
      if (ch === "(") pDepth++;
      else if (ch === ")") pDepth = Math.max(0, pDepth - 1);
      else if (pDepth === 0) {
        const rest = branch.slice(i);
        const andMatch = rest.match(/^\s+and\s+/i);
        if (andMatch) {
          parts.push(branch.slice(segStart, i).trim());
          i += andMatch[0].length - 1;
          segStart = i + 1;
        }
      }
    }
    parts.push(branch.slice(segStart).trim());

    let branchOk = true;
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("(") && part.endsWith(")")) {
        if (!evaluateMediaFeature(part, layoutWidth, layoutHeight)) {
          branchOk = false;
          break;
        }
      } else {
        const mediaType = part.toLowerCase();
        if (mediaType === "all" || mediaType === "screen") {
          continue;
        }
        if (
          mediaType === "print" ||
          mediaType === "speech" ||
          mediaType === "aural" ||
          mediaType === "braille" ||
          mediaType === "embossed" ||
          mediaType === "handheld" ||
          mediaType === "projection" ||
          mediaType === "tty" ||
          mediaType === "tv"
        ) {
          branchOk = false;
          break;
        }
      }
    }

    const result = negate ? !branchOk : branchOk;
    if (result) return true;
  }
  return false;
}

/**
 * Resolve `@media` blocks statically against `layoutWidth` × `layoutHeight`:
 * matching blocks are unwrapped so their rules apply regardless of the host
 * iframe's narrow viewport width; non-matching blocks (e.g. mobile `max-width: 900px`
 * or `@media print`) are stripped out cleanly.
 */
export function rewriteMediaQueries(css: string, layoutWidth: number, layoutHeight: number): string {
  if (!/@media\b/i.test(css)) return css;
  let out = "";
  let i = 0;
  const len = css.length;

  while (i < len) {
    // Preserve CSS comments verbatim without inspecting their contents
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const stop = end === -1 ? len : end + 2;
      out += css.slice(i, stop);
      i = stop;
      continue;
    }
    // Preserve quoted strings verbatim
    if (css[i] === '"' || css[i] === "'") {
      const quote = css[i];
      let j = i + 1;
      while (j < len) {
        if (css[j] === "\\") {
          j += 2;
          continue;
        }
        if (css[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      out += css.slice(i, j);
      i = j;
      continue;
    }

    // Detect @media rule
    if (css[i] === "@" && /^@media(?=[\s(])/i.test(css.slice(i, i + 7))) {
      let headerEnd = i + 6;
      while (headerEnd < len && css[headerEnd] !== "{" && css[headerEnd] !== ";") {
        if (css[headerEnd] === "/" && css[headerEnd + 1] === "*") {
          const end = css.indexOf("*/", headerEnd + 2);
          headerEnd = end === -1 ? len : end + 2;
          continue;
        }
        headerEnd++;
      }
      if (headerEnd >= len || css[headerEnd] === ";") {
        out += css.slice(i, Math.min(len, headerEnd + 1));
        i = Math.min(len, headerEnd + 1);
        continue;
      }

      const query = css.slice(i + 6, headerEnd).trim();
      let depth = 1;
      let j = headerEnd + 1;
      while (j < len && depth > 0) {
        if (css[j] === "/" && css[j + 1] === "*") {
          const end = css.indexOf("*/", j + 2);
          j = end === -1 ? len : end + 2;
          continue;
        }
        if (css[j] === '"' || css[j] === "'") {
          const quote = css[j];
          j++;
          while (j < len) {
            if (css[j] === "\\") {
              j += 2;
              continue;
            }
            if (css[j] === quote) {
              j++;
              break;
            }
            j++;
          }
          continue;
        }
        if (css[j] === "{") depth++;
        else if (css[j] === "}") depth--;
        j++;
      }
      const body = css.slice(headerEnd + 1, Math.max(headerEnd + 1, j - 1));
      if (evaluateMediaQuery(query, layoutWidth, layoutHeight)) {
        out += rewriteMediaQueries(body, layoutWidth, layoutHeight);
      }
      i = j;
      continue;
    }

    out += css[i];
    i++;
  }
  return out;
}

export function rewriteCss(css: string, layoutWidth = SLIDE_WIDTH, layoutHeight = SLIDE_HEIGHT): string {
  const vwUnit = layoutWidth / 100;
  const vhUnit = layoutHeight / 100;
  const mediaResolved = rewriteMediaQueries(css, layoutWidth, layoutHeight);
  const vminUnit = Math.min(layoutWidth, layoutHeight) / 100;
  const vmaxUnit = Math.max(layoutWidth, layoutHeight) / 100;
  return mediaResolved
    .replace(/:root\b/g, ".__body")
    .replace(/(^|[\s,}>~+])(html|body)(?=[\s,{.:#[>~+])/g, "$1.__body")
    .replace(/(\d*\.?\d+)(?:s|d|l)?vw\b/g, (_, n: string) => `${(Number(n) * vwUnit).toFixed(2)}px`)
    .replace(/(\d*\.?\d+)(?:s|d|l)?vh\b/g, (_, n: string) => `${(Number(n) * vhUnit).toFixed(2)}px`)
    .replace(/(\d*\.?\d+)vmin\b/g, (_, n: string) => `${(Number(n) * vminUnit).toFixed(2)}px`)
    .replace(/(\d*\.?\d+)vmax\b/g, (_, n: string) => `${(Number(n) * vmaxUnit).toFixed(2)}px`);
}

/** `rem` resolves against the page, not the wrapper; pin it to the deck's root size. */
function rewriteRem(css: string, rootPx: number): string {
  return css.replace(/(\d*\.?\d+)rem\b/g, (_, n: string) => `${(Number(n) * rootPx).toFixed(2)}px`);
}

function makeInert(parsed: ParentNode) {
  parsed.querySelectorAll("template").forEach(template => makeInert(template.content));
  parsed.querySelectorAll("script, noscript, iframe, object, embed, base, meta[http-equiv]").forEach((el) => el.remove());
  // Never mount event attributes (including load/error). Save click literals
  // out of band on the inert nodes and transfer the nodes without reparsing.
  for (const el of parsed.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) {
      if (attr.name === "onclick") inertHandlers.set(el, attr.value);
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
    }
  }
}

/**
 * Fallback used inside MCP host sandboxes (no allow-same-origin, so nested
 * frames are opaque). Renders the import inside a shadow root of this
 * document: styles stay scoped, layout and computed styles still work.
 */
async function flattenViaShadow(html: string): Promise<Deck> {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  makeInert(parsed);
  const initialSize = detectInitialLayoutSize(html);
  const preExplicitSlides = hasExplicitSlides(parsed.body);
  const layoutWidth = preExplicitSlides ? SLIDE_WIDTH : initialSize.width;
  const layoutHeight = preExplicitSlides ? SLIDE_HEIGHT : initialSize.height;

  const hasFixedHeight = preExplicitSlides || Boolean(initialSize.declaredHeight);
  const hostHeightCss = hasFixedHeight ? `${layoutHeight}px` : "auto";
  const bodyMinHeightCss = hasFixedHeight ? `${layoutHeight}px` : "0";

  const host = document.createElement("div");
  host.style.cssText =
    `position:fixed;left:-20000px;top:0;width:${layoutWidth}px;height:${hostHeightCss};overflow:visible;pointer-events:none;`;
  document.body.append(host);
  try {
    const shadow = host.attachShadow({ mode: "open" });

    const reset = document.createElement("style");
    // The transform makes the wrapper the containing block for `position:
    // fixed` descendants (counters, logos), which would otherwise position
    // against the real viewport and land off-slide.
    reset.textContent =
      `:host{all:initial;display:block}.__body{position:relative;width:${layoutWidth}px;min-height:${bodyMinHeightCss};margin:0;transform:translateZ(0);font-family:Inter,system-ui,sans-serif}`;
    shadow.append(reset);

    parsed.querySelectorAll('link[rel~="stylesheet"]').forEach((link) => {
      const rawHref = (link.getAttribute("href") ?? "").trim();
      if (isAllowedFontUrl(rawHref)) return;
      const clone = document.createElement("link");
      clone.rel = "stylesheet";
      clone.href = (link as HTMLLinkElement).href;
      shadow.append(clone);
    });
    // Webfonts are document-wide, and @import inside a shadow <style> is
    // ignored, so font CSS goes into the page head (and stays: the editor
    // renders the flattened text with these same fonts).
    const fontCss = collectFontCss(parsed);
    ensureFontStyles(fontCss);
    parsed.querySelectorAll("style").forEach((style) => {
      const clone = document.createElement("style");
      clone.textContent = rewriteCss(style.textContent ?? "", layoutWidth, layoutHeight);
      shadow.append(clone);
    });
    // The wrapper stands in for both <html> and <body>: theme switches live on
    // either (`<html data-theme="dark">`, `<body class="dark">`).
    const wrapper = document.createElement("div");
    const htmlEl = parsed.documentElement;
    wrapper.className = `__body ${htmlEl.className} ${parsed.body.className}`.trim();
    for (const attr of [...htmlEl.attributes, ...parsed.body.attributes]) {
      if (attr.name === "class" || attr.name === "style" || attr.name === "lang") continue;
      wrapper.setAttribute(attr.name, attr.value);
    }
    const inlineRoot = [htmlEl.getAttribute("style"), parsed.body.getAttribute("style")].filter(Boolean).join(";");
    if (inlineRoot) wrapper.setAttribute("style", rewriteCss(inlineRoot, layoutWidth, layoutHeight));
    wrapper.append(...parsed.body.childNodes);
    // Inline vw/vh on elements too.
    wrapper.querySelectorAll<HTMLElement>("[style]").forEach((el) => {
      const inline = el.getAttribute("style") ?? "";
      if (/\d(vw|vh)\b/.test(inline)) el.setAttribute("style", rewriteCss(inline, layoutWidth, layoutHeight));
    });
    shadow.append(wrapper);

    // Decks that scale type with `html { font-size: … }` + rem: the wrapper now
    // carries the html rules, so its font-size is the intended root size.
    const rootPx = Number.parseFloat(getComputedStyle(wrapper).fontSize) || 16;
    if (Math.abs(rootPx - 16) > 0.05) {
      shadow.querySelectorAll("style").forEach((style) => {
        if (style.textContent?.includes("rem")) style.textContent = rewriteRem(style.textContent, rootPx);
      });
      wrapper.querySelectorAll<HTMLElement>("[style]").forEach((el) => {
        const inline = el.getAttribute("style") ?? "";
        if (/\drem\b/.test(inline)) el.setAttribute("style", rewriteRem(inline, rootPx));
      });
    }

    applySlideMasterTemplates(wrapper, parsed.title);
    // Start state first (what the deck looks like at t=0, nothing revealed),
    // then freeze time and flag the page as booted.
    captureStartStates(wrapper);
    const freeze = document.createElement("style");
    freeze.textContent = FREEZE_CSS;
    shadow.append(freeze);
    wrapper.classList.add(...PAGE_STATE_CLASSES);

    await waitForAssets(shadow, document);
    const explicitSlides = hasExplicitSlides(wrapper);
    const roots = explicitSlides ? collectSlideRoots(wrapper) : [wrapper];
    const deck = emptyDeck(parsed.title || "Imported deck");
    deck.source = "user";
    deck.mode = explicitSlides ? "slide" : "free";
    deck.fontCss = fontCss || undefined;
    const declaredSize = explicitSlides
      ? undefined
      : { width: layoutWidth, height: initialSize.declaredHeight };
    deck.slides = roots.map((root, index) => flattenSlideEl(root, index, explicitSlides, declaredSize));
    if (!explicitSlides && deck.slides[0]) {
      deck.width = deck.slides[0].width || SLIDE_WIDTH;
      deck.height = deck.slides[0].height || SLIDE_HEIGHT;
    }
    return deck;
  } finally {
    host.remove();
  }
}

/**
 * Generics and stacks we never isolate. Custom webfonts (BrandSans, …) get a
 * per-weight family name so a glyph missing from Medium cannot be borrowed
 * from Bold of the same family in subsetted deck fonts.
 */
const GENERIC_FONT =
  /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-sans-serif|ui-serif|ui-monospace|ui-rounded|emoji|math|fangsong|inherit|initial|unset|Arial|Helvetica|Times|Georgia|Inter)$/i;

function unquoteFamily(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}

function isIsolatedFamily(family: string): boolean {
  return /-\d{3}$/.test(family);
}

/** `BrandSans` + 500 → `BrandSans-500` (idempotent). */
export function isolatedFamilyName(family: string, weight: number): string {
  const name = unquoteFamily(family);
  if (!name || GENERIC_FONT.test(name) || isStandardOrSystemFont(name) || isIsolatedFamily(name)) return name;
  const w = Number.isFinite(weight) ? Math.round(weight) : 400;
  return `${name}-${w}`;
}

/**
 * Rewrite each `@font-face` to its own family (`Name-400`, `Name-500`, …).
 * Idempotent: faces already renamed are left alone.
 */
function parseFontWeightKeyword(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "bold" || trimmed === "bolder") return 700;
  if (trimmed === "normal" || trimmed === "lighter") return 400;
  const num = Number.parseInt(trimmed, 10);
  return Number.isFinite(num) && num >= 100 && num <= 1000 ? num : undefined;
}

/**
 * Rewrite each `@font-face` to its own family (`Name-400`, `Name-500`, …).
 * Skips variable-font weight ranges (e.g. `font-weight: 100 900`).
 * Idempotent: faces already renamed are left alone.
 */
export function isolateFontFacesByWeight(fontCss: string): string {
  if (!fontCss) return fontCss;
  return fontCss.replace(/@font-face\s*\{([\s\S]*?)\}/g, (full, body: string) => {
    const familyMatch = body.match(/font-family\s*:\s*([^;}\n]+)/i);
    if (!familyMatch) return full;
    const family = unquoteFamily(familyMatch[1] ?? "");
    if (!family || GENERIC_FONT.test(family) || isStandardOrSystemFont(family) || isIsolatedFamily(family)) return full;
    const weightDecl = body.match(/font-weight\s*:\s*([^;}\n]+)/i)?.[1]?.trim();
    if (weightDecl && /^\d+\s+\d+$/.test(weightDecl)) {
      return full;
    }
    const weight = parseFontWeightKeyword(weightDecl) ?? 400;
    const isolated = isolatedFamilyName(family, weight);
    if (isolated === family) return full;
    const next = body.replace(
      /font-family\s*:\s*[^;}\n]+/i,
      `font-family:${JSON.stringify(isolated)}`,
    );
    return `@font-face{${next}}`;
  });
}

function parseFontCssMeta(fontCss: string | undefined): {
  isolatedWeights: Map<string, Set<number>>;
  variableFamilies: Set<string>;
} {
  const isolatedWeights = new Map<string, Set<number>>();
  const variableFamilies = new Set<string>();
  if (!fontCss) return { isolatedWeights, variableFamilies };
  for (const match of fontCss.matchAll(/@font-face\s*\{([\s\S]*?)\}/gi)) {
    const body = match[1] ?? "";
    const familyMatch = body.match(/font-family\s*:\s*([^;}\n]+)/i);
    if (!familyMatch) continue;
    const family = unquoteFamily(familyMatch[1] ?? "");
    if (!family) continue;
    const weightDecl = body.match(/font-weight\s*:\s*([^;}\n]+)/i)?.[1]?.trim();
    if (weightDecl && /^\d+\s+\d+$/.test(weightDecl)) {
      variableFamilies.add(family.toLowerCase());
      continue;
    }
    const isoMatch = family.match(/^(.*)-(\d{3})$/);
    if (isoMatch) {
      const base = isoMatch[1]!;
      const weight = Number(isoMatch[2]!);
      let set = isolatedWeights.get(base);
      if (!set) {
        set = new Set();
        isolatedWeights.set(base, set);
      }
      set.add(weight);
    }
  }
  return { isolatedWeights, variableFamilies };
}

function resolveAvailableWeight(targetWeight: number, available?: Set<number>): number {
  if (!available || available.size === 0) return targetWeight;
  if (available.has(targetWeight)) return targetWeight;
  const wantBold = targetWeight >= 600;
  const sameBand = [...available].filter((w) => (wantBold ? w >= 600 : w < 600));
  if (!sameBand.length) return targetWeight;
  sameBand.sort((a, b) => Math.abs(a - targetWeight) - Math.abs(b - targetWeight) || b - a);
  return sameBand[0]!;
}

/**
 * Point a text layer's stack at the weight-specific face produced by
 * `isolateFontFacesByWeight`, keeping the rest of the fallback stack.
 */
export function fontFamilyForWeight(
  fontFamily: string | undefined,
  weight: number | undefined,
  availableWeightsByBase?: Map<string, Set<number>>,
  variableFamilies?: Set<string>,
): string | undefined {
  if (!fontFamily) return fontFamily;
  const parts = fontFamily.split(",").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return fontFamily;
  const primary = unquoteFamily(parts[0] ?? "");
  if (!primary || GENERIC_FONT.test(primary) || isStandardOrSystemFont(primary) || isIsolatedFamily(primary)) return fontFamily;
  if (variableFamilies?.has(primary.toLowerCase())) return fontFamily;
  if (availableWeightsByBase && !availableWeightsByBase.has(primary)) return fontFamily;
  const chosenWeight = resolveAvailableWeight(weight ?? 400, availableWeightsByBase?.get(primary));
  const isolated = isolatedFamilyName(primary, chosenWeight);
  const quoted = JSON.stringify(isolated);
  const rest = parts.slice(1);
  return rest.length ? `${quoted}, ${rest.join(", ")}` : `${quoted}, system-ui, sans-serif`;
}

/**
 * Rewrite inline formatting tags (`<strong>`, `<b>`, or elements with an
 * explicit `font-weight` differing from the component's base weight) inside
 * `component.html` so they select the weight-specific isolated `@font-face`
 * instead of inheriting the base weight face and triggering Chromium faux-bold
 * (Type 3 bitmap fonts in PDF export). Idempotent.
 */
export function rewriteInlineHtmlFonts(
  html: string,
  componentFontFamily: string | undefined,
  baseWeight: number,
  availableWeightsByBase?: Map<string, Set<number>>,
  variableFamilies?: Set<string>,
): string {
  if (!html || !componentFontFamily) return html;
  const parts = componentFontFamily.split(",").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return html;
  const primary = unquoteFamily(parts[0] ?? "");
  if (!primary || GENERIC_FONT.test(primary)) return html;
  const baseFamily = primary.replace(/-\d{3}$/, "");
  if (
    !baseFamily ||
    GENERIC_FONT.test(baseFamily) ||
    isStandardOrSystemFont(baseFamily) ||
    variableFamilies?.has(baseFamily.toLowerCase()) ||
    (availableWeightsByBase && !availableWeightsByBase.has(baseFamily))
  ) {
    return html;
  }
  const rest = parts.slice(1).map((p) => p.replaceAll('"', "'"));
  const fallbackTail = rest.length ? rest.join(", ") : "system-ui, sans-serif";

  return html.replace(
    /<(strong|b|span|em|i|u|s|mark|small|sub|sup|code|a)(\b[^>]*)>/gi,
    (full, tagName: string, attrs: string) => {
      const lowerTag = tagName.toLowerCase();
      const styleMatch = attrs.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const rawStyle = styleMatch ? (styleMatch[1] ?? styleMatch[2] ?? "") : "";
      const explicitWeightMatch = rawStyle.match(/(?:^|;)\s*font-weight\s*:\s*([^;]+)/i);
      const explicitWeight = parseFontWeightKeyword(explicitWeightMatch?.[1]);
      const targetWeight = explicitWeight ?? (lowerTag === "strong" || lowerTag === "b" ? 700 : undefined);
      if (targetWeight === undefined || targetWeight === baseWeight) return full;

      const chosenWeight = resolveAvailableWeight(targetWeight, availableWeightsByBase?.get(baseFamily));
      const isolated = isolatedFamilyName(baseFamily, chosenWeight);
      const safeFamily = isolated.replaceAll("'", "");
      const inlineStack = `'${safeFamily}', ${fallbackTail}`;

      if (styleMatch) {
        const cleanedStyle = rawStyle.trim().replace(/;+$/, "");
        const updatedStyle = /(?:^|;)\s*font-family\s*:/i.test(cleanedStyle)
          ? cleanedStyle.replace(/((?:^|;)\s*font-family\s*:\s*)[^;]*/i, `$1${inlineStack}`)
          : cleanedStyle
            ? `${cleanedStyle};font-family:${inlineStack}`
            : `font-family:${inlineStack}`;
        const updatedAttrs = attrs.replace(styleMatch[0], `style="${updatedStyle}"`);
        return `<${tagName}${updatedAttrs}>`;
      }
      return `<${tagName}${attrs} style="font-family:${inlineStack}">`;
    },
  );
}

/**
 * Stop subsetted multi-weight families from borrowing glyphs across weights.
 * Also rewrites inline rich-text bold/weight spans to use weight-specific faces
 * so Chromium never synthesizes faux-bold (Type 3 bitmap) glyphs in PDF export.
 * Safe to call more than once.
 */
export function prepareDeckFonts(deck: Deck): void {
  if (deck.fontCss) deck.fontCss = isolateFontFacesByWeight(deck.fontCss);
  const { isolatedWeights, variableFamilies } = parseFontCssMeta(deck.fontCss);
  for (const slide of deck.slides) {
    for (const component of slide.components) {
      if (component.type !== "text" && component.type !== "arrow" && component.type !== "input") continue;
      component.fontFamily = fontFamilyForWeight(
        component.fontFamily,
        component.fontWeight,
        isolatedWeights,
        variableFamilies,
      );
      if (component.html && (component.type === "text" || component.type === "arrow")) {
        component.html = rewriteInlineHtmlFonts(
          component.html,
          component.fontFamily,
          component.fontWeight ?? (component.type === "arrow" ? 600 : 400),
          isolatedWeights,
          variableFamilies,
        );
      }
    }
  }
  ensureDeckFontImports(deck);
}

/**
 * Make a deck's font CSS available in this document (idempotent). The editor
 * calls this for whatever deck it shows; the import calls it so measuring
 * and rendering use the same fonts.
 */
export function ensureFontStyles(fontCss: string | undefined, customFontUrls: string[] = []) {
  const css = normalizeFontCssOrder(fontCss ?? "") ?? "";
  if (css || customFontUrls.length) {
    for (const url of [...extractImportUrls(css), ...customFontUrls]) {
      if (!url || !isAllowedFontUrl(url)) continue;
      const existing = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')].some(
        (link) => link.getAttribute("href") === url || link.href === url,
      );
      if (!existing) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = url;
        link.setAttribute("data-deck-font-link", "1");
        document.head.append(link);
      }
    }
  }
  let style = document.getElementById("deck-fonts") as HTMLStyleElement | null;
  if (!style) {
    if (!css) return;
    style = document.createElement("style");
    style.id = "deck-fonts";
    document.head.append(style);
  }
  if (style.textContent !== css) style.textContent = css;
}

function canUseIframeFlatten(): boolean {
  try {
    // Inside an MCP host sandbox iframe (often opaque origin and strict `frame-src 'none'`),
    // appending a nested `<iframe srcdoc>` triggers CSP errors or yields an opaque document.
    // Use `flattenViaShadow` directly there.
    if (typeof window === "undefined") return false;
    if (window.self !== window.top) return false;
    if (window.origin === "null") return false;
    return true;
  } catch {
    return false;
  }
}

export async function flattenHtmlDocument(html: string): Promise<Deck> {
  const viaIframe = canUseIframeFlatten() ? await flattenViaIframe(html).catch(() => null) : null;
  const deck = viaIframe ?? (await flattenViaShadow(html));
  prepareDeckFonts(deck);
  ensureFontStyles(deck.fontCss);
  if (!deck.slides.length) deck.slides = [emptySlide("Slide 1")];
  return deck;
}

export function needsFlatten(deck: Deck): boolean {
  return deckHasUnmeasuredLayout(deck);
}

import { colorAlpha, cssColorValue, isTransparent, parseBorder } from "./color.ts";
import type { AnimationEffect, ArrowDash, ArrowHeads, ArrowStyle, BorderStyle, Deck, LayerAnimation, Slide, SlideComponent } from "./types.ts";
import {
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  clampComponent,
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
  "A",
  "BR",
  "WBR",
]);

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
function nodesTextRect(nodes: Node[]): DOMRect | null {
  let union: DOMRect | null = null;
  for (const node of nodes) {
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
      union = union
        ? new DOMRect(
            Math.min(union.x, rect.x),
            Math.min(union.y, rect.y),
            Math.max(union.right, rect.right) - Math.min(union.x, rect.x),
            Math.max(union.bottom, rect.bottom) - Math.min(union.y, rect.y),
          )
        : DOMRect.fromRect(rect);
    }
  }
  return union;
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
function isInlineFormattingElement(child: Element): boolean {
  const tag = child.tagName.toUpperCase();
  if (tag === "BR" || tag === "WBR") return true;
  if (!INLINE_FORMATTING_TAGS.has(tag)) return false;
  if (child.getAttribute("data-slot") || child.getAttribute("data-component")) return false;
  const style = computedStyleOf(child);
  if (style.display !== "inline") return false;
  if (style.position === "absolute" || style.position === "fixed") return false;
  if (style.float && style.float !== "none") return false;

  const hasBg = !isTransparent(style.backgroundColor) || (style.backgroundImage && style.backgroundImage !== "none");
  if (hasBg && tag !== "MARK" && tag !== "CODE") return false;

  const hasBorder =
    Boolean(style.borderStyle && style.borderStyle !== "none") &&
    Number.parseFloat(style.borderWidth) > 0 &&
    !isTransparent(style.borderColor);
  if (hasBorder) return false;
  if (style.boxShadow && style.boxShadow !== "none") return false;

  const padH = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
  const padV = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
  if ((padH > 4 || padV > 2) && tag !== "CODE" && tag !== "MARK") return false;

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
): { text: string; html?: string } {
  const preserveNewlines = /^pre/.test(parentStyle.whiteSpace);
  const parentWeight = Number.parseInt(parentStyle.fontWeight, 10) || 400;
  const parentFontStyle = parentStyle.fontStyle || "normal";
  const parentColor = cssColorValue(parentStyle.color);
  const parentSize = Number.parseFloat(parentStyle.fontSize) || 16;
  const parentDeco = parentStyle.textDecorationLine || parentStyle.textDecoration || "none";

  let hasRichMarkup = false;
  const textParts: string[] = [];
  const htmlParts: string[] = [];

  const walk = (node: Node, inheritedTransform: string) => {
    if (node.nodeType === 3) {
      const raw = node.textContent ?? "";
      const transformed = applyTextTransform(raw, inheritedTransform);
      textParts.push(transformed);
      htmlParts.push(escapeInlineHtmlText(transformed));
      return;
    }
    if (!isElementNode(node)) return;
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
    const color = cssColorValue(style.color);
    const fontSize = Number.parseFloat(style.fontSize) || parentSize;
    const deco = style.textDecorationLine || style.textDecoration || "none";

    const inlineStyles: string[] = [];
    if (weight !== parentWeight) inlineStyles.push(`font-weight:${weight}`);
    if (fontStyle !== parentFontStyle && (fontStyle === "italic" || fontStyle === "oblique")) {
      inlineStyles.push("font-style:italic");
    }
    if (color && color !== parentColor) inlineStyles.push(`color:${color}`);
    if (Math.abs(fontSize - parentSize) > 0.5) {
      inlineStyles.push(`font-size:${Math.round(fontSize * scale * 100) / 100}px`);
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
    if ((tag === "MARK" || tag === "CODE") && !isTransparent(style.backgroundColor)) {
      inlineStyles.push(`background-color:${cssColorValue(style.backgroundColor)}`);
      const radius = Number.parseFloat(style.borderRadius) || 0;
      if (radius > 0) inlineStyles.push(`border-radius:${Math.round(radius * scale)}px`);
      inlineStyles.push("padding:0 3px");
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
      const href = outTag === "a" ? node.getAttribute("href") ?? "" : "";
      const hrefAttr =
        outTag === "a" && /^(https?:|mailto:|tel:|#|\/)/i.test(href.trim())
          ? ` href="${escapeInlineHtmlText(href.trim())}"`
          : "";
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

/**
 * Serialise an inline <svg> with its computed colour, fill and stroke baked in
 * (they normally come from CSS/`currentColor`, which a data URI cannot see).
 */
function svgToDataUri(el: SVGSVGElement, style: CSSStyleDeclaration, rect: DOMRect): string {
  const clone = el.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(Math.round(rect.width)));
  clone.setAttribute("height", String(Math.round(rect.height)));
  if (!clone.getAttribute("viewBox")) clone.setAttribute("viewBox", `0 0 ${rect.width} ${rect.height}`);
  clone.removeAttribute("class");
  clone.setAttribute("color", style.color);
  if (!clone.hasAttribute("fill") && style.fill) clone.setAttribute("fill", style.fill);
  if (!clone.hasAttribute("stroke") && style.stroke && style.stroke !== "none") clone.setAttribute("stroke", style.stroke);
  if (!clone.hasAttribute("stroke-width") && style.strokeWidth) clone.setAttribute("stroke-width", style.strokeWidth);
  // Class-styled children lose their CSS in the data URI; bake computed paint in.
  const originals = el.querySelectorAll<SVGElement>("*");
  clone.querySelectorAll<SVGElement>("*").forEach((node, index) => {
    const source = originals[index];
    if (!source || node.tagName === "title" || node.tagName === "desc") return;
    node.removeAttribute("class");
    const computed = getComputedStyle(source);
    for (const prop of ["fill", "stroke", "stroke-width", "opacity", "fill-opacity", "stroke-opacity"] as const) {
      const value = computed.getPropertyValue(prop);
      if (value && !node.hasAttribute(prop)) node.setAttribute(prop, value);
    }
  });
  const markup = new XMLSerializer().serializeToString(clone).replaceAll("currentColor", style.color);
  if (markup.length > 200_000) return "";
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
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
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return;
    const r = el.getBoundingClientRect();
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

/**
 * Post-pass safety net: if two left-aligned text layers sit on the same
 * visual row and horizontally overlap (e.g. a narrow floated/flex label
 * whose measured box slightly intrudes into the adjacent value column),
 * nudge the right-hand layer to start cleanly after the left-hand layer.
 */
function resolveHorizontalTextOverlaps(components: SlideComponent[]) {
  const texts = components.filter(
    (c) => c.type === "text" && c.textAlign !== "center" && c.textAlign !== "right" && (c.text?.trim().length ?? 0) > 0,
  );
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i]!;
      const b = texts[j]!;
      const minH = Math.min(a.height, b.height);
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (overlapY < Math.min(10, minH * 0.45)) continue;
      const [left, right] = a.x <= b.x ? [a, b] : [b, a];
      const gap = right.x - left.x;
      // If both start at virtually the same x and one is a short label while the other is body text,
      // shift the body text past the label.
      const leftTextLen = (left.text ?? "").trim().length;
      const rightTextLen = (right.text ?? "").trim().length;
      if (gap < 4 && leftTextLen > 0 && rightTextLen > 0 && leftTextLen <= 28 && rightTextLen > leftTextLen) {
        const estimatedLeftW = Math.min(left.width, Math.ceil(leftTextLen * (left.fontSize ?? 16) * 0.62) + 12);
        const shift = left.x + estimatedLeftW - right.x;
        if (shift > 0) {
          right.x = Math.round((right.x + shift) * 100) / 100;
          right.width = Math.max(48, Math.round((right.width - shift) * 100) / 100);
        }
        continue;
      }
      // If left is a short single-line label/term whose actual text width is narrower than its box,
      // trim left.width first; if they still overlap, nudge right.x.
      if (left.x + left.width > right.x + 2) {
        const isShortLeft = !(left.text ?? "").includes("\n") && leftTextLen <= 36;
        if (isShortLeft && right.x > left.x + 16) {
          const naturalLeftW = Math.ceil(leftTextLen * (left.fontSize ?? 16) * 0.62) + 8;
          if (left.x + naturalLeftW <= right.x + 4) {
            left.width = Math.max(24, Math.round((right.x - left.x) * 100) / 100);
            continue;
          }
          const newRightX = left.x + Math.min(left.width, naturalLeftW) + 8;
          if (newRightX > right.x) {
            const delta = newRightX - right.x;
            right.x = Math.round(newRightX * 100) / 100;
            right.width = Math.max(48, Math.round((right.width - delta) * 100) / 100);
          }
        }
      }
    }
  }
}

function flattenSlideEl(root: Element, index: number, isSlideDeck = true): Slide {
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
    slide.width = natural.width;
    slide.height = natural.height;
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

  const steps = collectSteps(root);
  // Every layer made from the element being visited carries its entrance and group.
  let animation: LayerAnimation | undefined;
  let currentGroupId: string | undefined;
  const round = (value: number) => Math.round(value * 100) / 100;
  const add = (component: SlideComponent) => {
    const withGroup =
      currentGroupId && !component.groupId ? { ...component, groupId: currentGroupId } : component;
    const boxed = clampComponent(animation ? { ...withGroup, animation } : withGroup);
    const minW = boxed.type === "container" ? 1 : 8;
    const minH = boxed.type === "container" ? 1 : 4;
    if (boxed.width < minW || boxed.height < minH) return;
    slide.components.push(boxed);
  };

  const emitTextRun = (
    el: Element,
    runNodes: Node[],
    style: CSSStyleDeclaration,
    rect: DOMRect,
    opacity: number,
    hasNonInlineSiblings: boolean,
  ) => {
    const { text, html } = serializeInlineNodes(runNodes, style, scale);
    if (!text) return;

    const textRect = nodesTextRect(runNodes);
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

    const fontSize = Math.max(8, round((Number.parseFloat(style.fontSize) || 24) * scale));
    const lineHeight =
      Number.parseFloat(style.lineHeight) / Math.max(Number.parseFloat(style.fontSize) || 24, 1) || 1.25;
    const letterSpacing = Number.parseFloat(style.letterSpacing) * scale;
    const rawAlign = (style.textAlign || "").toLowerCase();
    const textAlign: NonNullable<SlideComponent["textAlign"]> =
      rawAlign === "center" ? "center" : rawAlign === "right" || rawAlign === "end" ? "right" : "left";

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
    if (textRect) {
      rawTop = textRect.top;
      rawHeight = Math.max(textRect.height, rawSingleLineH);
      const boundedRight = Math.min(contentRight, Math.max(rootRect.right, textRect.right));
      const isSingleLine = textRect.height <= rawSingleLineH * 1.65 && !text.includes("\n");
      if (!hasNonInlineSiblings && (textAlign === "center" || textAlign === "right")) {
        rawLeft = contentLeft;
        rawWidth = Math.max(boundedRight - contentLeft, textRect.width);
      } else if (isSingleLine && textAlign === "left") {
        rawLeft = hasNonInlineSiblings || textRect.left > contentLeft + 1.5 ? textRect.left : Math.max(contentLeft, textRect.left);
        const tightWidth = Math.ceil(textRect.width * 1.14 + Math.max(18, fontSize * 0.85));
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

    const mapped = mapRect(
      new DOMRect(rawLeft, rawTop, rawWidth, rawHeight),
      rootRect,
      scaleX,
      scaleY,
    );
    const singleLineH = fontSize * lineHeight;
    const isSingleLineOrHardBreak = mapped.height <= singleLineH * 1.65 || text.includes("\n");
    const widthSlack = isSingleLineOrHardBreak
      ? Math.max(8, Math.ceil(fontSize * 0.45))
      : 6;

    add({
      id: uid("text"),
      type: "text",
      name: el.getAttribute("data-slot") || layerName(text),
      x: round(mapped.x),
      y: round(mapped.y),
      width: Math.ceil(mapped.width) + widthSlack,
      height: Math.ceil(Math.max(mapped.height, singleLineH)) + 4,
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
    });
  };

  const visit = (el: Element, inheritedOpacity: number, inheritedGroupId?: string) => {
    const style = computedStyleOf(el);
    const ownOpacity = Number.parseFloat(style.opacity);
    const opacity = inheritedOpacity * (Number.isFinite(ownOpacity) ? ownOpacity : 1);
    if (style.display === "none" || style.visibility === "hidden" || opacity <= 0.01) {
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1 || (rect.width < 4 && rect.height < 4)) return;
    const box = mapRect(rect, rootRect, scaleX, scaleY);
    animation = detectAnimation(el, root, steps);
    const tagUpper = el.tagName.toUpperCase();
    const ownGroupId =
      el.getAttribute("data-group") ||
      (tagUpper === "TABLE" ? uid("grp-table") : undefined);
    const groupId = ownGroupId || inheritedGroupId;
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
      const src = svgToDataUri(el as unknown as SVGSVGElement, style, rect);
      if (src) {
        add({
          id: uid("image"),
          type: "image",
          name: el.getAttribute("aria-label") || el.querySelector("title")?.textContent?.trim() || "Icon",
          ...box,
          opacity: round(opacity),
          src,
          objectFit: "contain",
        });
      }
      return;
    }

    const elementChildrenForCell = [...el.children];
    const allChildrenInlineForCell =
      elementChildrenForCell.length === 0 ||
      elementChildrenForCell.every((child) => isInlineFormattingElement(child));

    if ((tagUpper === "TH" || tagUpper === "TD") && allChildrenInlineForCell) {
      const { text: cellText, html: cellHtml } = serializeInlineNodes([...el.childNodes], style, scale);
      const cellBg = paintedBackground(style);
      const btCell =
        style.borderTopStyle && style.borderTopStyle !== "none" && !isTransparent(style.borderTopColor)
          ? Number.parseFloat(style.borderTopWidth) || 0
          : 0;
      const bbCell =
        style.borderBottomStyle && style.borderBottomStyle !== "none" && !isTransparent(style.borderBottomColor)
          ? Number.parseFloat(style.borderBottomWidth) || 0
          : 0;
      const bColorCell =
        btCell > 0
          ? cssColorValue(style.borderTopColor)
          : bbCell > 0
            ? cssColorValue(style.borderBottomColor)
            : "rgba(148, 163, 184, 0.25)";
      const bWidthCell = Math.max(1, round((btCell || bbCell || 1) * scale));
      const fontSizeCell = Math.max(8, round((Number.parseFloat(style.fontSize) || 18) * scale));
      const lineHeightCell =
        Number.parseFloat(style.lineHeight) / Math.max(Number.parseFloat(style.fontSize) || 18, 1) || 1.25;
      const rawAlignCell = (style.textAlign || "").toLowerCase();
      const textAlignCell: NonNullable<SlideComponent["textAlign"]> =
        rawAlignCell === "center"
          ? "center"
          : rawAlignCell === "right" || rawAlignCell === "end"
            ? "right"
            : "left";
      const padCell = Math.max(
        6,
        round(
          (((Number.parseFloat(style.paddingTop) || 8) + (Number.parseFloat(style.paddingLeft) || 10)) / 2) *
            scale,
        ),
      );
      add({
        id: el.getAttribute("data-id") || uid("cell"),
        type: "text",
        name: el.getAttribute("data-slot") || layerName(cellText || (tagUpper === "TH" ? "Header" : "Cell")),
        x: round(box.x),
        y: round(box.y),
        width: Math.max(24, round(box.width)),
        height: Math.max(20, round(box.height)),
        opacity: round(opacity),
        text: cellText || "",
        html: cellHtml,
        fontSize: fontSizeCell,
        fontWeight: Number.parseInt(style.fontWeight, 10) || (tagUpper === "TH" ? 700 : 400),
        fontFamily: style.fontFamily,
        color: cssColorValue(style.color),
        background: cellBg && cellBg !== slide.background ? cellBg : "transparent",
        border: `${bWidthCell}px solid ${bColorCell}`,
        borderWidth: bWidthCell,
        borderStyle: "solid",
        borderColor: bColorCell,
        padding: padCell,
        textAlign: textAlignCell,
        lineHeight: round(lineHeightCell),
        groupId: groupId || uid("grp-table"),
      });
      return;
    }

    const bgImage = urlFromCss(style.backgroundImage);
    const background = paintedBackground(style);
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
    if (bgImage) {
      add({
        id: uid("image"),
        type: "image",
        name: "Background image",
        ...box,
        opacity: round(opacity),
        src: bgImage,
        objectFit: style.backgroundSize === "contain" ? "contain" : "cover",
      });
    } else if (
      el !== root &&
      ((background && background !== slide.background) ||
        hasBorder ||
        (style.boxShadow && style.boxShadow !== "none"))
    ) {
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
        borderRadius: round((Number.parseFloat(style.borderRadius) || 0) * scale),
        border: borderStr,
        borderWidth: bWidth,
        borderStyle: bStyle,
        borderColor: bColor,
        boxShadow: style.boxShadow && style.boxShadow !== "none" ? style.boxShadow : undefined,
      });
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
    }

    const elementChildren = [...el.children];
    const allChildrenInline =
      elementChildren.length === 0 ||
      elementChildren.every((child) => isInlineFormattingElement(child));

    if (allChildrenInline) {
      emitTextRun(el, [...el.childNodes], style, rect, opacity, false);
      return;
    }

    // Mixed children: group contiguous text nodes + inline formatting elements into single rich text runs,
    // and recursively visit non-inline children (such as badges, cards, or block children) in DOM order.
    let currentRun: Node[] = [];
    const flushRun = () => {
      if (!currentRun.length) return;
      emitTextRun(el, currentRun, style, rect, opacity, true);
      currentRun = [];
    };

    for (const node of [...el.childNodes]) {
      if (node.nodeType === 3) {
        currentRun.push(node);
      } else if (isElementNode(node)) {
        if (isInlineFormattingElement(node)) {
          currentRun.push(node);
        } else {
          flushRun();
          visit(node, opacity, groupId);
          currentGroupId = groupId;
        }
      }
    }
    flushRun();
  };

  const initialOpacity = 1;
  // Also handle direct text nodes on root if any
  const rootInlineNodes = [...root.childNodes].filter(
    (n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim(),
  );
  if (rootInlineNodes.length) {
    emitTextRun(root, rootInlineNodes, rootStyle, rootRect, initialOpacity, true);
  }
  for (const child of [...root.children]) visit(child, initialOpacity);

  resolveHorizontalTextOverlaps(slide.components);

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
  root.querySelectorAll(FRAGMENT_SELECTOR).forEach((el) => {
    el.classList.add(...FRAGMENT_STATE_CLASSES);
    el.removeAttribute("hidden");
    if (el.getAttribute("aria-hidden") === "true") el.setAttribute("aria-hidden", "false");
  });
  finishMotion(root);
  root.querySelectorAll<HTMLElement>("*").forEach((el) => {
    const style = getComputedStyle(el);
    if (style.display === "none") return;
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
  await withTimeout(
    Promise.all([
      ...[...scope.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')].map((link) => loaded(link, !!link.sheet)),
      ...[...scope.querySelectorAll("img")].map((img) => loaded(img, img.complete)),
    ]),
    2500,
  );
  // Fonts only start loading once text that uses them is laid out, and at this
  // point most slides are still `display:none` (only the active one shows), so
  // `fonts.ready` would resolve before the deck's webfont was even requested
  // and every hidden slide would be measured in the fallback font. Load each
  // declared face outright.
  await settle();
  await withTimeout(
    Promise.all([...doc.fonts].map((face) => face.load().catch(() => undefined))),
    4000,
  );
  await withTimeout(doc.fonts.ready, 2500);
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

const ALLOWED_FONT_HOSTS = new Set([
  "fonts.googleapis.com",
  "fonts.bunny.net",
  "use.typekit.net",
  "api.fontshare.com",
  "fonts.cdnfonts.com",
  "rsms.me",
]);

function isAllowedFontUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || /["'()<>\s;]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed, "https://fonts.googleapis.com");
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    if (ALLOWED_FONT_HOSTS.has(host)) return true;
    return (host === "cdn.jsdelivr.net" || host === "unpkg.com") && /@fontsource\//i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * The CSS the imported deck's typography depends on: webfont stylesheets and
 * `@font-face` rules. Everything else about the source layout is baked into
 * the flattened layers; this is the one part that has to travel with them.
 */
export function collectFontCss(doc: Document): string {
  const parts: string[] = [];
  doc.querySelectorAll('link[rel~="stylesheet"]').forEach((link) => {
    const href = (link.getAttribute("href") ?? "").trim();
    if (isAllowedFontUrl(href)) parts.push(`@import url("${href}");`);
  });
  doc.querySelectorAll("style").forEach((style) => {
    const css = (style.textContent ?? "").replace(/<\/style/gi, "");
    for (const match of css.matchAll(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)["']?\s*\)?[^;]*;/g)) {
      const url = match[1] ?? "";
      if (isAllowedFontUrl(url)) parts.push(`@import url("${url}");`);
    }
    for (const match of css.matchAll(/@font-face\s*\{[^}]*\}/g)) {
      parts.push(match[0].replace(/<\/style/gi, ""));
    }
  });
  return [...new Set(parts)].join("\n");
}

/**
 * Preferred path: a same-origin iframe gives true document semantics
 * (body styles, vw/vh against 1920×1080). Returns null when the host sandbox
 * makes the frame's document inaccessible.
 */
function detectInitialLayoutWidth(html: string): number {
  const explicitW = html.match(/(?:body|html|\.slide|\.page)[^{]*\{[^}]*?\bwidth\s*:\s*(\d{3,4})px/i)
    ?? html.match(/<(?:body|main|div)[^>]*style=["'][^"']*\bwidth\s*:\s*(\d{3,4})px/i);
  if (explicitW?.[1]) {
    const parsedW = Number(explicitW[1]);
    if (parsedW >= 640 && parsedW <= 2560) return parsedW;
  }
  if (/class=["'][^"']*\bslide\b|data-slide\b/i.test(html)) {
    return SLIDE_WIDTH;
  }
  return 1280;
}

async function flattenViaIframe(html: string): Promise<Deck | null> {
  const initialWidth = detectInitialLayoutWidth(html);
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-same-origin");
  iframe.style.cssText =
    `position:fixed;left:-10000px;top:0;width:${initialWidth}px;height:1080px;border:0;opacity:0;pointer-events:none`;
  document.body.append(iframe);
  try {
    await new Promise<void>((resolve) => {
      iframe.addEventListener("load", () => resolve(), { once: true });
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
    if (explicitSlides && initialWidth !== SLIDE_WIDTH) {
      iframe.style.width = `${SLIDE_WIDTH}px`;
      await settle();
    }
    const roots = explicitSlides ? collectSlideRoots(imported.body) : [imported.body];
    const deck = emptyDeck(imported.title || "Imported deck");
    deck.source = "user";
    deck.mode = explicitSlides ? "slide" : "free";
    deck.fontCss = collectFontCss(imported) || undefined;
    deck.slides = roots.map((root, index) => flattenSlideEl(root, index, explicitSlides));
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
function rewriteCss(css: string, layoutWidth = SLIDE_WIDTH): string {
  const vwUnit = layoutWidth / 100;
  return css
    .replace(/:root\b/g, ".__body")
    .replace(/(^|[\s,}>~+])(html|body)(?=[\s,{.:#[>~+])/g, "$1.__body")
    .replace(/(\d*\.?\d+)vw\b/g, (_, n: string) => `${(Number(n) * vwUnit).toFixed(2)}px`)
    .replace(/(\d*\.?\d+)vh\b/g, (_, n: string) => `${(Number(n) * 10.8).toFixed(2)}px`);
}

/** `rem` resolves against the page, not the wrapper; pin it to the deck's root size. */
function rewriteRem(css: string, rootPx: number): string {
  return css.replace(/(\d*\.?\d+)rem\b/g, (_, n: string) => `${(Number(n) * rootPx).toFixed(2)}px`);
}

/**
 * Fallback used inside MCP host sandboxes (no allow-same-origin, so nested
 * frames are opaque). Renders the import inside a shadow root of this
 * document: styles stay scoped, layout and computed styles still work.
 */
async function flattenViaShadow(html: string): Promise<Deck> {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  parsed.querySelectorAll("script, noscript, iframe").forEach((el) => el.remove());
  const layoutWidth = hasExplicitSlides(parsed.body) ? SLIDE_WIDTH : detectInitialLayoutWidth(html);

  const host = document.createElement("div");
  host.style.cssText =
    `position:fixed;left:-20000px;top:0;width:${layoutWidth}px;height:1080px;overflow:visible;pointer-events:none;`;
  document.body.append(host);
  try {
    const shadow = host.attachShadow({ mode: "open" });

    const reset = document.createElement("style");
    // The transform makes the wrapper the containing block for `position:
    // fixed` descendants (counters, logos), which would otherwise position
    // against the real viewport and land off-slide.
    reset.textContent =
      `:host{all:initial;display:block}.__body{position:relative;width:${layoutWidth}px;min-height:1080px;margin:0;transform:translateZ(0);font-family:Inter,system-ui,sans-serif}`;
    shadow.append(reset);

    parsed.querySelectorAll('link[rel~="stylesheet"]').forEach((link) => {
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
      clone.textContent = rewriteCss(style.textContent ?? "", layoutWidth);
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
    if (inlineRoot) wrapper.setAttribute("style", rewriteCss(inlineRoot, layoutWidth));
    wrapper.innerHTML = parsed.body.innerHTML;
    // Inline vw/vh on elements too.
    wrapper.querySelectorAll<HTMLElement>("[style]").forEach((el) => {
      const inline = el.getAttribute("style") ?? "";
      if (/\d(vw|vh)\b/.test(inline)) el.setAttribute("style", rewriteCss(inline, layoutWidth));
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
    deck.slides = roots.map((root, index) => flattenSlideEl(root, index, explicitSlides));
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
  if (!name || GENERIC_FONT.test(name) || isIsolatedFamily(name)) return name;
  const w = Number.isFinite(weight) ? Math.round(weight) : 400;
  return `${name}-${w}`;
}

/**
 * Rewrite each `@font-face` to its own family (`Name-400`, `Name-500`, …).
 * Idempotent: faces already renamed are left alone.
 */
export function isolateFontFacesByWeight(fontCss: string): string {
  if (!fontCss) return fontCss;
  return fontCss.replace(/@font-face\s*\{([\s\S]*?)\}/g, (full, body: string) => {
    const familyMatch = body.match(/font-family\s*:\s*([^;]+)/i);
    if (!familyMatch) return full;
    const family = unquoteFamily(familyMatch[1] ?? "");
    if (!family || GENERIC_FONT.test(family) || isIsolatedFamily(family)) return full;
    const weightMatch = body.match(/font-weight\s*:\s*(\d+)/i);
    const weight = Number(weightMatch?.[1] ?? 400);
    const isolated = isolatedFamilyName(family, weight);
    if (isolated === family) return full;
    const next = body.replace(
      /font-family\s*:\s*[^;]+/i,
      `font-family:${JSON.stringify(isolated)}`,
    );
    return `@font-face{${next}}`;
  });
}

/**
 * Point a text layer's stack at the weight-specific face produced by
 * `isolateFontFacesByWeight`, keeping the rest of the fallback stack.
 */
export function fontFamilyForWeight(
  fontFamily: string | undefined,
  weight: number | undefined,
): string | undefined {
  if (!fontFamily) return fontFamily;
  const parts = fontFamily.split(",").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return fontFamily;
  const primary = unquoteFamily(parts[0] ?? "");
  if (!primary || GENERIC_FONT.test(primary) || isIsolatedFamily(primary)) return fontFamily;
  const isolated = isolatedFamilyName(primary, weight ?? 400);
  const quoted = JSON.stringify(isolated);
  const rest = parts.slice(1);
  return rest.length ? `${quoted}, ${rest.join(", ")}` : `${quoted}, system-ui, sans-serif`;
}

/**
 * Stop subsetted multi-weight families from borrowing glyphs across weights.
 * Safe to call more than once.
 */
export function prepareDeckFonts(deck: Deck): void {
  if (deck.fontCss) deck.fontCss = isolateFontFacesByWeight(deck.fontCss);
  for (const slide of deck.slides) {
    for (const component of slide.components) {
      if (component.type !== "text") continue;
      component.fontFamily = fontFamilyForWeight(component.fontFamily, component.fontWeight);
    }
  }
}

/**
 * Make a deck's font CSS available in this document (idempotent). The editor
 * calls this for whatever deck it shows; the import calls it so measuring
 * and rendering use the same fonts.
 */
export function ensureFontStyles(fontCss: string | undefined) {
  const css = fontCss ?? "";
  let style = document.getElementById("deck-fonts") as HTMLStyleElement | null;
  if (!style) {
    if (!css) return;
    style = document.createElement("style");
    style.id = "deck-fonts";
    document.head.append(style);
  }
  if (style.textContent !== css) style.textContent = css;
}

export async function flattenHtmlDocument(html: string): Promise<Deck> {
  const viaIframe = await flattenViaIframe(html).catch(() => null);
  const deck = viaIframe ?? (await flattenViaShadow(html));
  prepareDeckFonts(deck);
  ensureFontStyles(deck.fontCss);
  if (!deck.slides.length) deck.slides = [emptySlide("Slide 1")];
  return deck;
}

export function needsFlatten(deck: Deck): boolean {
  return Boolean(deck.rawHtml) ||
    deck.slides.some(
      (slide) =>
        slide.components.length === 1 && slide.components[0]?.type === "html",
    );
}

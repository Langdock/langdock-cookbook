import { resolveComponentBorder } from "./color.ts";
import { ANIMATION_KEYFRAMES } from "./html.ts";
import type { SlideComponent } from "./types.ts";
import { renderArrowSvgMarkup, syncArrowBounds } from "./types.ts";

const SAFE_INLINE_TAGS = new Set([
  "STRONG",
  "B",
  "EM",
  "I",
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
  "SPAN",
]);

const SAFE_INLINE_STYLE_PROPS = new Set([
  "font-weight",
  "font-style",
  "font-size",
  "font-family",
  "color",
  "background",
  "background-color",
  "text-decoration",
  "text-decoration-line",
  "letter-spacing",
  "border-radius",
  "border-bottom",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
]);

function normalizeInlineComparableText(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripInlineHtmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function sanitizeInlineStyleAttr(rawStyle: string): string {
  const kept: string[] = [];
  for (const part of rawStyle.split(";")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (!SAFE_INLINE_STYLE_PROPS.has(prop)) continue;
    if (/url\s*\(|expression\s*\(|javascript:/i.test(val)) continue;
    kept.push(`${prop}:${val}`);
  }
  return kept.join(";");
}

function sanitizeInlineNode(node: Node, doc: Document): Node | null {
  if (node.nodeType === Node.TEXT_NODE) {
    return doc.createTextNode(node.textContent ?? "");
  }
  if (!(node instanceof Element)) return null;
  const tag = node.tagName.toUpperCase();
  if (tag === "SCRIPT" || tag === "STYLE") return null;
  if (tag === "BR" || tag === "WBR") {
    return doc.createElement(tag.toLowerCase());
  }
  const frag = doc.createDocumentFragment();
  if ((tag === "DIV" || tag === "P") && node.previousSibling) {
    frag.append(doc.createElement("br"));
  }
  for (const child of [...node.childNodes]) {
    const cleanChild = sanitizeInlineNode(child, doc);
    if (cleanChild) frag.append(cleanChild);
  }
  if (!SAFE_INLINE_TAGS.has(tag)) {
    return frag;
  }
  const el = doc.createElement(tag.toLowerCase());
  const rawStyle = node.getAttribute("style");
  if (rawStyle) {
    const cleanStyle = sanitizeInlineStyleAttr(rawStyle);
    if (cleanStyle) el.setAttribute("style", cleanStyle);
  }
  if (tag === "A") {
    const href = node.getAttribute("href") ?? "";
    if (/^(https?:|mailto:|tel:|#|\/)/i.test(href.trim())) {
      el.setAttribute("href", href.trim());
    }
  }
  el.append(frag);
  return el;
}

export function sanitizeInlineHtmlFragment(rawHtml: string): string | undefined {
  if (!rawHtml || !/<[a-z]/i.test(rawHtml)) return undefined;
  const template = document.createElement("template");
  template.innerHTML = rawHtml;
  const holder = document.createElement("div");
  for (const child of [...template.content.childNodes]) {
    const clean = sanitizeInlineNode(child, document);
    if (clean) holder.append(clean);
  }
  const cleaned = holder.innerHTML.trim();
  return /<(strong|b|em|i|u|s|mark|small|sub|sup|code|a|span|br)\b/i.test(cleaned) ? cleaned : undefined;
}

function canRenderInlineHtml(component: SlideComponent): boolean {
  if (!component.html || !/<[a-z]/i.test(component.html)) return false;
  if (!component.text) return true;
  return (
    normalizeInlineComparableText(stripInlineHtmlToText(component.html)) ===
    normalizeInlineComparableText(component.text)
  );
}

/**
 * DOM for one layer, shared by the editor canvas and the presenter so a slide
 * looks the same in both. Styling comes from `.el` in editor.css.
 *
 * With `fillable` (presenter mode) an input field is a real textarea the
 * presenter types into; in the editor it is plain text like any other layer,
 * so it can be selected, moved and pre-filled without stealing the pointer.
 */
export function componentNode(component: SlideComponent, fillable = false): HTMLElement {
  const normalized = component.type === "arrow" ? syncArrowBounds(component) : component;
  const el = document.createElement("div");
  el.className = "el";
  el.dataset.id = normalized.id;
  el.dataset.type = normalized.type;
  el.style.left = `${normalized.x}px`;
  el.style.top = `${normalized.y}px`;
  el.style.width = `${normalized.width}px`;
  el.style.height = `${normalized.height}px`;
  el.style.opacity = String(normalized.opacity);
  el.style.borderRadius = normalized.borderRadius != null ? `${normalized.borderRadius}px` : "";
  el.style.background = normalized.background ?? "";
  el.style.border = resolveComponentBorder(normalized);
  el.style.padding = normalized.padding != null ? `${normalized.padding}px` : "";
  el.style.margin = normalized.margin != null ? `${normalized.margin}px` : "";
  el.style.boxShadow = normalized.boxShadow ?? "";

  if (normalized.type === "text" || normalized.type === "input") {
    const isInput = normalized.type === "input";
    const text = document.createElement(isInput && fillable ? "textarea" : "div");
    text.className = "text";
    if (text instanceof HTMLTextAreaElement) {
      text.value = normalized.text ?? "";
      text.placeholder = normalized.placeholder ?? "";
      text.spellcheck = false;
      text.setAttribute("aria-label", normalized.name);
    } else if (!isInput && canRenderInlineHtml(normalized)) {
      const template = document.createElement("template");
      template.innerHTML = normalized.html!;
      for (const child of [...template.content.childNodes]) {
        const clean = sanitizeInlineNode(child, document);
        if (clean) text.append(clean);
      }
    } else {
      text.textContent = normalized.text ?? "";
      if (isInput) text.dataset.placeholder = normalized.placeholder ?? "";
    }
    text.style.fontSize = `${normalized.fontSize ?? 32}px`;
    text.style.fontWeight = String(normalized.fontWeight ?? 500);
    text.style.fontFamily = normalized.fontFamily ?? "Inter, system-ui, sans-serif";
    text.style.fontStyle = normalized.fontStyle ?? "normal";
    text.style.textDecoration = normalized.textDecoration ?? "none";
    text.style.color = normalized.color ?? "#111827";
    text.style.textAlign = normalized.textAlign ?? "left";
    text.style.lineHeight = String(normalized.lineHeight ?? 1.25);
    text.style.letterSpacing = normalized.letterSpacing != null ? `${normalized.letterSpacing}px` : "";
    if (normalized.whiteSpace) {
      text.style.whiteSpace = normalized.whiteSpace;
    }
    el.append(text);
  } else if (normalized.type === "arrow") {
    const { svg, midLocalX, midLocalY } = renderArrowSvgMarkup(normalized);
    el.innerHTML = svg;
    const label = document.createElement("div");
    label.className = "arrow-label text";
    const labelText = (normalized.text ?? "").trim();
    if (!labelText) label.dataset.empty = "true";
    label.style.left = `${Math.round(midLocalX * 10) / 10}px`;
    label.style.top = `${Math.round(midLocalY * 10) / 10}px`;
    const strokeCol = normalized.strokeColor || normalized.color || "#2563eb";
    label.style.color = normalized.color || strokeCol;
    label.style.borderColor = strokeCol;
    label.style.fontSize = `${normalized.fontSize ?? 15}px`;
    label.style.fontWeight = String(normalized.fontWeight ?? 600);
    label.style.fontFamily = normalized.fontFamily ?? "Inter, system-ui, sans-serif";
    label.style.fontStyle = normalized.fontStyle ?? "normal";
    label.style.textDecoration = normalized.textDecoration ?? "none";
    if (labelText && canRenderInlineHtml(normalized)) {
      const template = document.createElement("template");
      template.innerHTML = normalized.html!;
      for (const child of [...template.content.childNodes]) {
        const clean = sanitizeInlineNode(child, document);
        if (clean) label.append(clean);
      }
    } else {
      label.textContent = labelText;
    }
    el.append(label);
  } else if (normalized.type === "image") {
    if (normalized.src) {
      const img = document.createElement("img");
      img.src = normalized.src;
      img.alt = normalized.name;
      img.style.objectFit = normalized.objectFit ?? "cover";
      el.append(img);
    } else {
      const ph = document.createElement("div");
      ph.className = "image-ph";
      ph.textContent = "Drop an image";
      el.append(ph);
    }
  } else if (normalized.type === "html") {
    const template = document.createElement("template");
    template.innerHTML = normalized.html ?? "";
    const blockedTags = new Set(["SCRIPT", "IFRAME", "OBJECT", "EMBED", "APPLET", "BASE", "META", "LINK", "FORM"]);
    const walk = (root: ParentNode) => {
      for (const child of [...root.childNodes]) {
        if (child instanceof Element) {
          if (blockedTags.has(child.tagName.toUpperCase())) {
            child.remove();
            continue;
          }
          for (const attr of [...child.attributes]) {
            const name = attr.name.toLowerCase();
            const val = attr.value.trim();
            if (name.startsWith("on") || name === "srcdoc") {
              child.removeAttribute(attr.name);
            } else if (
              (name === "href" || name === "src" || name === "xlink:href" || name === "action" || name === "formaction") &&
              /^(?:javascript|vbscript|data\s*:\s*text\/html)/i.test(val.replace(/[\s\u0000-\u001f]+/g, ""))
            ) {
              child.removeAttribute(attr.name);
            }
          }
          walk(child);
        }
      }
    };
    walk(template.content);
    el.append(template.content);
  }
  return el;
}

/** The `ld-*` entrance keyframes, once per document. */
export function ensureAnimationKeyframes() {
  if (document.getElementById("ld-anim-keyframes")) return;
  const style = document.createElement("style");
  style.id = "ld-anim-keyframes";
  style.textContent = ANIMATION_KEYFRAMES;
  document.head.append(style);
}

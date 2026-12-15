import type { PresenterOptions } from "./presenter.ts";
import { resolveComponentBorder } from "./color.ts";
import { ANIMATION_KEYFRAMES, animationValue, bindActions, changePanel, controlMarkup } from "./html.ts";
import type { Deck, SlideComponent } from "./types.ts";
import { safeHref, slideSize, componentAction, renderArrowSvgMarkup, syncArrowBounds } from "./types.ts";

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
  "KBD",
  "ABBR",
  "CITE",
  "Q",
  "DEL",
  "INS",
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
  "box-shadow",
  "box-decoration-break",
  "-webkit-box-decoration-break",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "border",
  "border-top",
  "border-right",
  "border-left",
  "vertical-align",
  "text-decoration-color",
  "text-decoration-thickness",
  "text-underline-offset",
  "opacity",
  "background-image",
  "background-clip",
  "-webkit-background-clip",
  "-webkit-text-fill-color",
  "display",
  "white-space",
  "font-variant-numeric",
  "word-spacing",
]);

function normalizeInlineComparableText(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  mdash: "\u2014",
  ndash: "\u2013",
  rsquo: "\u2019",
  lsquo: "\u2018",
  rdquo: "\u201d",
  ldquo: "\u201c",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  times: "\u00d7",
  divide: "\u00f7",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  bull: "\u2022",
  middot: "\u00b7",
  rarr: "\u2192",
  larr: "\u2190",
  uarr: "\u2191",
  darr: "\u2193",
  harr: "\u2194",
  laquo: "\u00ab",
  raquo: "\u00bb",
  plusmn: "\u00b1",
  deg: "\u00b0",
  sect: "\u00a7",
  para: "\u00b6",
  minus: "\u2212",
  le: "\u2264",
  ge: "\u2265",
  ne: "\u2260",
  approx: "\u2248",
  infin: "\u221e",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
};

export function stripInlineHtmlToText(html: string): string {
  const withBreaks = html.replace(/<br\s*\/?>/gi, "\n");
  if (typeof document !== "undefined") {
    const template = document.createElement("template");
    template.innerHTML = withBreaks;
    return template.content.textContent ?? "";
  }
  return withBreaks
    .replace(/<[^>]+>/g, "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&([a-zA-Z]+);/g, (full, name) => NAMED_HTML_ENTITIES[name.toLowerCase()] ?? full);
}

export function sanitizeInlineStyleAttr(rawStyle: string): string {
  const kept: string[] = [];
  for (const part of rawStyle.split(";")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (!SAFE_INLINE_STYLE_PROPS.has(prop)) continue;
    if (/url\s*\(|expression\s*\(|javascript:/i.test(val)) continue;
    if (prop === "display" && !/^(inline|inline-block)$/i.test(val)) continue;
    if (prop === "background-image" && !/gradient\s*\(/i.test(val)) continue;
    if (prop === "white-space" && !/^(normal|nowrap|pre|pre-wrap)$/i.test(val)) continue;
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
    const href = safeHref(node.getAttribute("href"));
    if (href) {
      el.setAttribute("href", href);
      el.setAttribute("rel", "noopener noreferrer");
      el.setAttribute("target", node.getAttribute("target") === "_self" ? "_self" : "_blank");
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
  return /<(strong|b|em|i|u|s|mark|small|sub|sup|code|kbd|abbr|cite|q|del|ins|a|span|br)\b/i.test(cleaned) ? cleaned : undefined;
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
  const action = fillable ? componentAction(normalized) : undefined;
  const el = document.createElement(action?.kind === "link" && !/<a\s/i.test(normalized.html ?? "") ? "a" : "div");
  if (el instanceof HTMLAnchorElement && action?.kind === "link") {
    el.href = action.href;
    el.target = "_blank";
    el.rel = "noopener noreferrer";
    el.style.textDecoration = "none";
    el.style.color = "inherit";
  }
  el.className = "el";
  el.dataset.id = normalized.id;
  el.dataset.type = normalized.type;
  el.style.left = `${normalized.x}px`;
  el.style.top = `${normalized.y}px`;
  el.style.width = `${normalized.width}px`;
  el.style.height = `${normalized.height}px`;
  el.style.opacity = String(normalized.opacity);
  el.style.borderRadius = normalized.borderRadiusCss
    ? normalized.borderRadiusCss
    : normalized.borderRadius != null
      ? `${normalized.borderRadius}px`
      : "";
  el.style.background = normalized.background ?? "";
  el.style.border = resolveComponentBorder(normalized);
  const padFallback = normalized.padding ?? 0;
  if (
    normalized.paddingTop != null ||
    normalized.paddingRight != null ||
    normalized.paddingBottom != null ||
    normalized.paddingLeft != null
  ) {
    el.style.paddingTop = `${normalized.paddingTop ?? padFallback}px`;
    el.style.paddingRight = `${normalized.paddingRight ?? padFallback}px`;
    el.style.paddingBottom = `${normalized.paddingBottom ?? padFallback}px`;
    el.style.paddingLeft = `${normalized.paddingLeft ?? padFallback}px`;
  } else {
    el.style.padding = normalized.padding != null ? `${normalized.padding}px` : "";
  }
  el.style.margin = normalized.margin != null ? `${normalized.margin}px` : "";
  el.style.boxShadow = normalized.boxShadow ?? "";
  if (normalized.clipInset) {
    const trimmedClip = normalized.clipInset.trim();
    el.style.clipPath =
      /^(?:inset|polygon|circle|ellipse|path)\(/i.test(trimmedClip) || trimmedClip.toLowerCase() === "none"
        ? trimmedClip
        : `inset(${trimmedClip})`;
  }
  if (normalized.rotation && Math.abs(normalized.rotation) > 0.01) {
    el.style.transform = `rotate(${normalized.rotation}deg)`;
    el.style.transformOrigin = "center center";
  }
  if (normalized.backdropFilter) {
    el.style.backdropFilter = normalized.backdropFilter;
    (el.style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter = normalized.backdropFilter;
  }

  el.hidden = !!(normalized.hidden || (fillable && normalized.controlDecoration));
  if (fillable && normalized.controlMeta) {
    el.innerHTML = controlMarkup(normalized.controlMeta, normalized.name);
    return el;
  }
  if (fillable) {
    if (action) {
      el.dataset.click = action.kind;
      el.tabIndex = 0;
      el.setAttribute("role", action.kind === "tab" ? "tab" : action.kind === "link" ? "link" : "button");
      if (action.kind === "tab") el.setAttribute("aria-selected", String(!!action.active));
      if (action.kind === "toggle") el.setAttribute("aria-expanded", String(!!action.open));
    }
  } else {
    el.addEventListener("click", e => {
      if ((e.target as Element).closest("a")) e.preventDefault();
    });
  }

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
    if (normalized.wordSpacing != null) {
      text.style.wordSpacing = `${normalized.wordSpacing}px`;
    }
    if (normalized.fontVariantNumeric) {
      text.style.fontVariantNumeric = normalized.fontVariantNumeric;
    }
    if (normalized.wordBreak) {
      text.style.wordBreak = normalized.wordBreak;
      if (normalized.wordBreak === "break-word") {
        text.style.overflowWrap = "break-word";
      }
    }
    if (normalized.whiteSpace) {
      text.style.whiteSpace = normalized.whiteSpace;
    }
    if (normalized.textOverflow === "ellipsis") {
      el.dataset.ellipsis = "true";
      text.style.overflow = "hidden";
      text.style.textOverflow = "ellipsis";
    }
    if (
      !(text instanceof HTMLTextAreaElement) &&
      (normalized.verticalAlign === "middle" || normalized.verticalAlign === "bottom")
    ) {
      el.dataset.valign = normalized.verticalAlign;
      el.style.display = "flex";
      el.style.flexDirection = "column";
      el.style.justifyContent = normalized.verticalAlign === "middle" ? "center" : "flex-end";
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

/** A scrollable, sandbox-friendly viewer. Only editor-created fields persist;
 * imported controls live in the preview copy and are discarded on exit. */
export class InteractivePreview {
  private root = document.createElement("div");
  private viewport = document.createElement("div");
  private page = document.createElement("div");
  private index: number;
  private resize = new ResizeObserver(() => this.fit());
  private events = new AbortController();

  constructor(private options: PresenterOptions) {
    this.index = options.index;
    ensureAnimationKeyframes();
    this.root.className = "presenter interactive-preview";
    this.root.tabIndex = -1;
    this.root.setAttribute("role", "dialog");
    this.root.setAttribute("aria-label", "Preview");
    this.viewport.className = "preview-viewport";
    this.page.className = "presenter-slide";
    this.viewport.append(this.page);
    this.root.append(this.viewport);
    this.root.insertAdjacentHTML(
      "beforeend",
      `<div class="presenter-hud">
      <button type="button" data-action="prev" aria-label="Previous page">←</button>
      <span class="presenter-counter"></span>
      <button type="button" data-action="next" aria-label="Next page">→</button>
      <button type="button" data-action="fullscreen" aria-label="Full screen">⛶</button>
      <button type="button" data-action="exit" aria-label="Exit preview">✕</button></div>`,
    );
    document.body.append(this.root);
    this.show(this.index);
    this.resize.observe(this.viewport);
    this.root.focus();
    bindActions(
      this.page,
      options.deck.slides,
      () => this.index,
      (i) => this.show(i),
      changePanel,
      true,
    );
    this.page.addEventListener("input", (e) => {
      const field = e.target as HTMLInputElement;
      const slide = options.deck.slides[this.index];
      const c = slide.components.find((c) => c.id === field.closest<HTMLElement>(".el")?.dataset.id);
      if (c?.controlMeta) {
        if (field.type === "radio") {
          for (const peer of slide.components) {
            const meta = peer.controlMeta;
            if (meta?.controlKind === "radio" && meta.name === field.name) meta.checked = false;
          }
        }
        if (field.type === "checkbox" || field.type === "radio") c.controlMeta.checked = field.checked;
        else if (field.type !== "password") c.controlMeta.value = field.value;
      } else if (c?.type === "input") {
        c.text = field.value;
        options.onFill?.([{ slideId: slide.id, componentId: c.id, text: field.value }]);
      }
    });
    this.root.addEventListener("click", (e) => {
      const action = (e.target as HTMLElement).closest<HTMLElement>("[data-action]")?.dataset.action;
      if (action === "exit") this.close();
      else if (action === "fullscreen") this.fullscreen();
      else if (action === "prev") this.step(-1);
      else if (action === "next" || options.deck.mode === "slide") this.step(1);
    });
    window.addEventListener(
      "keydown",
      (e) => {
        e.stopPropagation();
        const target = e.target as HTMLElement;
        if (e.key === "Escape") return this.close();
        if (target.closest("input,textarea,select,button")) return;
        if (target.closest("a,[data-click]") && ["Enter", " "].includes(e.key)) {
          e.preventDefault();
          target.click();
        } else if (e.key === "ArrowLeft") this.step(-1);
        else if (["ArrowRight", "Enter", " "].includes(e.key)) {
          e.preventDefault();
          this.step(1);
        } else if (e.key === "f") this.fullscreen();
      },
      { capture: true, signal: this.events.signal },
    );
    if (options.deck.mode === "slide") this.fullscreen();
  }

  /** Replay only local preview choices that the incoming edit did not change. */
  refresh(next: Deck, previous: Deck) {
    const slides = this.options.deck.slides;
    const current = slides[this.index].id;
    const scroll = this.viewport.scrollTop;
    const focused = document.activeElement?.closest<HTMLElement>(".el");
    for (const slide of next.slides) {
      const old = previous.slides.find(s => s.id === slide.id);
      const preview = slides.find(s => s.id === slide.id);
      if (!old || !preview) continue;
      const baseline = new Map(old.components.map(c => [c.id, c]));
      const local = new Map(preview.components.map(c => [c.id, c]));
      for (const c of slide.components) {
        const before = baseline.get(c.id);
        const live = local.get(c.id);
        if (!before || !live) continue;
        const meta = c.controlMeta;
        if (meta && live.controlMeta && before.controlMeta?.controlKind === meta.controlKind) {
          if (meta.value === before.controlMeta.value) meta.value = live.controlMeta.value;
          if (meta.checked === before.controlMeta.checked) meta.checked = live.controlMeta.checked;
        }
        const a = c.interaction, b = before.interaction, l = live.interaction;
        if (a?.kind === "toggle" && b?.kind === "toggle" && l?.kind === "toggle" &&
            a.open === b.open && a.open !== l.open) changePanel(slide, c);
        if (a?.kind === "tab" && b?.kind === "tab" && l?.kind === "tab" && l.active && !a.active && !b.active &&
            !slide.components.some(peer => {
              const p = peer.interaction, prior = baseline.get(peer.id)?.interaction;
              return p?.kind === "tab" && p.tabGroup === a.tabGroup && p.active && !(prior?.kind === "tab" && prior.active);
            })) changePanel(slide, c);
      }
    }
    // bindActions captures the array; keep it alive rather than binding a second listener.
    slides.splice(0, slides.length, ...next.slides);
    Object.assign(this.options.deck, next, { slides });
    this.show(Math.max(0, slides.findIndex(s => s.id === current)));
    this.viewport.scrollTop = scroll;
    if (focused && this.root.isConnected) {
      [...this.page.querySelectorAll<HTMLElement>(".el")].find(el => el.dataset.id === focused.dataset.id)
        ?.querySelector<HTMLElement>("input,textarea,select")?.focus({ preventScroll: true });
    }
  }

  private fullscreen() {
    if (document.fullscreenElement === this.root) void document.exitFullscreen().catch(() => {});
    else if (document.fullscreenEnabled) void this.root.requestFullscreen().catch(() => {});
  }

  private step(direction: number) {
    const pending = [...this.page.querySelectorAll<HTMLElement>(".pending")];
    if (direction > 0 && pending.length) {
      const step = Math.min(...pending.map((e) => Number(e.dataset.step)));
      for (const el of pending) if (Number(el.dataset.step) === step) el.classList.remove("pending");
    } else this.show(this.index + direction);
  }

  private fit() {
    const { deck } = this.options;
    const { width, height } = slideSize(deck, deck.slides[this.index]);
    const scale = Math.min(
      this.viewport.clientWidth / width,
      deck.mode === "slide" ? this.viewport.clientHeight / height : 1,
    );
    this.page.style.zoom = String(scale);
    this.page.style.width = width + "px";
    this.page.style.height = height + "px";
    this.page.style.overflow = deck.mode === "slide" ? "hidden" : "visible";
  }

  private show(index: number) {
    const slides = this.options.deck.slides;
    const slide = slides[index];
    if (!slide) return;
    this.index = index;
    this.page.style.background = slide.background;
    this.page.replaceChildren(
      ...slide.components.map((c) => {
        const el = componentNode(c, true);
        if (c.animation?.step) {
          el.classList.add("pending");
          el.dataset.step = String(c.animation.step);
        }
        el.style.animation = animationValue(c, false);
        return el;
      }),
    );
    this.viewport.scrollTop = 0;
    this.root.querySelector(".presenter-counter")!.textContent = `${index + 1} / ${slides.length}`;
    this.fit();
  }

  close() {
    this.resize.disconnect();
    this.events.abort();
    this.root.remove();
    this.options.onClose(this.index);
  }
}

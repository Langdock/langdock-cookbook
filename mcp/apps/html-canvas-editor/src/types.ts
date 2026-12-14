export const SLIDE_WIDTH = 1920;
export const SLIDE_HEIGHT = 1080;

/** `input` is a field the audience-facing deck lets you type into (presenter mode and the exported file). */
export type ComponentType = "text" | "image" | "container" | "html" | "input" | "arrow";
export type TextAlign = "left" | "center" | "right" | "justify";
export type ObjectFit = "cover" | "contain" | "fill";
export type DeckSource = "sample" | "user" | "agent";
export type CanvasMode = "free" | "slide";
export type BorderStyle = "none" | "solid" | "dashed" | "dotted";
export type ArrowStyle = "straight" | "curved" | "elbow";
export type ArrowHeads = "end" | "both" | "none";
export type ArrowDash = "solid" | "dashed" | "dotted";

export type LinkTarget = "_blank" | "_self";
export type ComponentInteraction =
  | { kind: "link"; href: string; target?: LinkTarget }
  | { kind: "scroll"; targetAnchor: string }
  | { kind: "slide"; slideIndex: number }
  | { kind: "copy"; text: string; feedback?: string }
  | { kind: "toggle"; targetIds: string[]; open?: boolean; labelOpen?: string; labelClosed?: string }
  | { kind: "tab"; tabGroup: string; tabId: string; active?: boolean; panelIds?: string[] }
  | { kind: "button"; actionLabel?: string };

export type ControlMeta = {
  controlKind: "text" | "password" | "checkbox" | "radio" | "select" | "textarea" | "range" | "color";
  options?: string[];
  optionValues?: string[];
  value?: string;
  placeholder?: string;
  checked?: boolean;
  name?: string;
  disabled?: boolean;
  readOnly?: boolean;
  min?: string;
  max?: string;
  step?: string;
};

export type InteractiveFields = {
  anchorId?: string;
  anchorAliases?: string[];
  href?: string;
  linkTarget?: LinkTarget;
  interaction?: ComponentInteraction;
  /** Shared by the painted pieces of one clickable element. */
  interactionId?: string;
  disclosure?: { toggleId: string; hiddenWhenClosed?: boolean };
  tabPanel?: { tabGroup: string; tabId: string; active?: boolean };
  hidden?: boolean;
  /** Measured vertical space added to the document when opening a disclosure. */
  flow?: { height: number; top: number; frameIds?: string[] };
  controlMeta?: ControlMeta;
  controlDecoration?: boolean;
};

/** A single allowlist for imports, the editor and both export formats. */
export function safeHref(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  const href = raw.trim();
  if (/[\x00-\x1f\x7f]/.test(href)) return;
  if (/^#[^#]+$/.test(href)) return href;
  if (!/^(?:https?:\/\/|mailto:|tel:)\S/i.test(href)) return;
  try {
    new URL(href);
    return href;
  } catch {
    return;
  }
}

export function linkFields(raw: unknown, target?: string | null): InteractiveFields {
  const href = safeHref(raw);
  if (!href) return {};
  const linkTarget = target === "_self" ? "_self" : "_blank";
  return {
    href,
    linkTarget,
    interaction: href.startsWith("#")
      ? { kind: "scroll", targetAnchor: href.slice(1) }
      : { kind: "link", href, target: linkTarget },
  };
}

export function componentAction(layer: InteractiveFields): ComponentInteraction | undefined {
  const action = layer.interaction;
  if (action?.kind === "link") return linkFields(action.href, action.target ?? layer.linkTarget).interaction;
  return action ?? linkFields(layer.href, layer.linkTarget).interaction;
}

export type SlideComponent = InteractiveFields & {
  id: string;
  type: ComponentType;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  /** Text of a text layer; for an input field, what has been typed into it; for an arrow, its optional pill label. */
  text?: string;
  /** Input fields only: shown while the field is empty. */
  placeholder?: string;
  fontSize?: number;
  fontWeight?: number;
  fontFamily?: string;
  fontStyle?: "normal" | "italic";
  textDecoration?: "none" | "underline" | "line-through" | "underline line-through" | string;
  color?: string;
  textAlign?: TextAlign;
  lineHeight?: number;
  /** px */
  letterSpacing?: number;
  /** px */
  wordSpacing?: number;
  /** Optional numeric figure style (e.g. "tabular-nums"). */
  fontVariantNumeric?: string;
  /** Optional line-breaking rule. */
  wordBreak?: "normal" | "break-word" | "break-all";
  /** Optional vertical alignment inside the layer box. */
  verticalAlign?: "top" | "middle" | "bottom";
  /** Optional text overflow mode (e.g. "ellipsis" for clipped single-line controls). */
  textOverflow?: "clip" | "ellipsis";
  /** Optional text wrapping mode (e.g. "nowrap" for single-line buttons/pills). */
  whiteSpace?: "normal" | "pre-wrap" | "nowrap";
  /** Entrance animation, preserved from the imported deck and re-emitted on export. */
  animation?: LayerAnimation;
  src?: string;
  objectFit?: ObjectFit;
  background?: string;
  borderRadius?: number;
  /** Optional multi-corner CSS border-radius (e.g. "12px 12px 0px 0px"). */
  borderRadiusCss?: string;
  border?: string;
  borderWidth?: number;
  borderStyle?: BorderStyle;
  borderColor?: string;
  padding?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  margin?: number;
  boxShadow?: string;
  /** Optional CSS clip-path inset(...) derived from ancestor overflow clipping. */
  clipInset?: string;
  /** Optional 2D rotation in degrees around the layer center. */
  rotation?: number;
  /** Optional backdrop filter (e.g. "blur(12px)"). */
  backdropFilter?: string;
  html?: string;
  /** Optional group identifier so grouped items select and move together. */
  groupId?: string;
  /** Arrow endpoints in slide coordinates (`type === "arrow"`). */
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  arrowStyle?: ArrowStyle;
  arrowHeads?: ArrowHeads;
  arrowDash?: ArrowDash;
  /** Perpendicular curve offset in px for curved arrows. */
  arrowCurve?: number;
  strokeColor?: string;
  strokeWidth?: number;
};

/**
 * The small declarative model we keep of an animation. Deliberately not CSS:
 * a handful of entrance effects plus timing is what LLM-written decks use,
 * and it survives the round trip through the canvas. Anything richer
 * (custom keyframes, script-driven motion) is imported in its final state.
 */
export type AnimationEffect = "fade" | "fade-up" | "fade-down" | "fade-left" | "fade-right" | "scale";

export type LayerAnimation = {
  effect: AnimationEffect;
  /** ms after the slide (or the previous build step) starts */
  delay: number;
  /** ms */
  duration: number;
  /** 1-based build step when the source revealed this on click; undefined = with the slide */
  step?: number;
};

export const ANIMATION_EFFECTS: AnimationEffect[] = ["fade", "fade-up", "fade-down", "fade-left", "fade-right", "scale"];

export type Slide = {
  id: string;
  name: string;
  background: string;
  width?: number;
  height?: number;
  components: SlideComponent[];
};

export interface CompiledHtmlBlock {
  components: SlideComponent[];
  width: number;
  height: number;
  fontUrls?: string[];
  compiler: "chromium" | "fallback";
  warnings?: string[];
}

export type Deck = {
  /** Server-assigned. Every tool call and save is scoped to this id; there is
   *  no global "current deck", so sessions never see each other's work. */
  id?: string;
  title: string;
  width: number;
  height: number;
  /** `free` (default) allows unboxed, arbitrary HTML sizing and overflow; `slide` clips to slide bounds. */
  mode?: CanvasMode;
  /** Monotonically increasing revision number, incremented on each create or save. */
  revision?: number;
  slides: Slide[];
  source: DeckSource;
  updatedAt: string;
  rawHtml?: string;
  /**
   * Whether the layers on this canvas have been measured yet. `provisional`
   * means freshly imported HTML that still has to be laid out by the editor;
   * the outline of a provisional canvas is not trustworthy. Derived by the store.
   */
  layoutState?: "provisional" | "ready";
  /** `@import`/`@font-face` CSS the slides' text depends on. Carried along so
   *  the editor and the export wrap text exactly like the original did. */
  fontCss?: string;
  customFontUrls?: string[];
};

/** Pure check: does this deck still hold imported HTML that has not been laid out into layers? */
export function deckHasUnmeasuredLayout(deck: Pick<Deck, "rawHtml" | "slides">): boolean {
  return (
    Boolean(deck.rawHtml) ||
    deck.slides.some((slide) => slide.components.length === 1 && slide.components[0]?.type === "html")
  );
}

export function uid(prefix = "id"): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export type ArrowControlGeometry = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Quadratic control point in slide coords */
  cx: number;
  cy: number;
  /** Visual midpoint on the curve/line in slide coords (where the bend handle & label sit) */
  midX: number;
  midY: number;
  /** Unit normal perpendicular to start->end */
  nx: number;
  ny: number;
  curve: number;
};

export function arrowGeometry(comp: SlideComponent): ArrowControlGeometry {
  const x1 = Number.isFinite(comp.x1) ? comp.x1! : comp.x + 24;
  const y1 = Number.isFinite(comp.y1) ? comp.y1! : comp.y + Math.round(comp.height / 2);
  const x2 = Number.isFinite(comp.x2) ? comp.x2! : comp.x + Math.max(64, comp.width - 24);
  const y2 = Number.isFinite(comp.y2) ? comp.y2! : comp.y + Math.round(comp.height / 2);
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const style = comp.arrowStyle ?? "curved";
  const curve = style === "curved" ? (comp.arrowCurve ?? -28) : 0;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const cx = mx + nx * curve;
  const cy = my + ny * curve;
  const midX = style === "curved" ? mx + nx * curve * 0.5 : mx;
  const midY = style === "curved" ? my + ny * curve * 0.5 : my;
  return { x1, y1, x2, y2, cx, cy, midX, midY, nx, ny, curve };
}

/** Recomputes `x, y, width, height` from `x1, y1, x2, y2` and `arrowCurve` so arrowheads and curves never clip. */
export function syncArrowBounds(comp: SlideComponent): SlideComponent {
  if (comp.type !== "arrow") return comp;
  const g = arrowGeometry(comp);
  const sw = Math.max(1, comp.strokeWidth ?? 3);
  const pad = Math.max(24, sw * 4 + 16);
  const minX = Math.round(Math.min(g.x1, g.x2, g.cx, g.midX) - pad);
  const minY = Math.round(Math.min(g.y1, g.y2, g.cy, g.midY) - pad);
  const maxX = Math.round(Math.max(g.x1, g.x2, g.cx, g.midX) + pad);
  const maxY = Math.round(Math.max(g.y1, g.y2, g.cy, g.midY) + pad);
  return {
    ...comp,
    x1: Math.round(g.x1),
    y1: Math.round(g.y1),
    x2: Math.round(g.x2),
    y2: Math.round(g.y2),
    x: minX,
    y: minY,
    width: Math.max(48, maxX - minX),
    height: Math.max(48, maxY - minY),
  };
}

/** A single editable label and hit area, shared by the editor and both exports. */
export function buttonPreset(): SlideComponent {
  return {
    ...defaultComponent("text", 0, 0),
    name: "Button",
    text: "Learn more",
    width: 168,
    height: 52,
    fontSize: 20,
    fontWeight: 600,
    textAlign: "center",
    verticalAlign: "middle",
    whiteSpace: "nowrap",
    padding: 12,
    background: "#2563eb",
    color: "#ffffff",
    borderRadius: 26,
    boxShadow: "0 2px 5px rgba(15, 23, 42, 0.16)",
    interaction: { kind: "button" },
  };
}

export function defaultComponent(
  type: ComponentType,
  x: number,
  y: number,
): SlideComponent {
  const base = {
    id: uid(type),
    type,
    name: type[0].toUpperCase() + type.slice(1),
    x,
    y,
    opacity: 1,
  };

  if (type === "text") {
    return {
      ...base,
      width: 440,
      height: 64,
      text: "Double-click to edit",
      fontSize: 36,
      fontWeight: 600,
      fontFamily: "Inter, system-ui, sans-serif",
      color: "#111827",
      textAlign: "left",
      lineHeight: 1.25,
    };
  }

  if (type === "arrow") {
    const x1 = Math.round(x);
    const y1 = Math.round(y + 40);
    const x2 = Math.round(x + 220);
    const y2 = Math.round(y + 40);
    return syncArrowBounds({
      ...base,
      name: "Arrow",
      x,
      y,
      width: 268,
      height: 88,
      x1,
      y1,
      x2,
      y2,
      arrowStyle: "curved",
      arrowHeads: "end",
      arrowDash: "solid",
      arrowCurve: -28,
      strokeColor: "#2563eb",
      strokeWidth: 3,
      color: "#2563eb",
      fontSize: 16,
      fontWeight: 600,
      fontFamily: "Inter, system-ui, sans-serif",
    });
  }

  if (type === "input") {
    return {
      ...base,
      name: "Input field",
      width: 720,
      height: 200,
      text: "",
      placeholder: "Type here…",
      fontSize: 32,
      fontWeight: 500,
      fontFamily: "Inter, system-ui, sans-serif",
      color: "#111827",
      textAlign: "left",
      lineHeight: 1.3,
      background: "#ffffff",
      border: "2px solid #d1d5db",
      borderRadius: 12,
      padding: 20,
    };
  }

  if (type === "image") {
    return {
      ...base,
      width: 480,
      height: 320,
      src: "",
      objectFit: "cover",
      background: "#e5e7eb",
      borderRadius: 12,
    };
  }

  if (type === "html") {
    return {
      ...base,
      width: SLIDE_WIDTH,
      height: SLIDE_HEIGHT,
      x: 0,
      y: 0,
      html: "<div>Imported content</div>",
    };
  }

  return {
    ...base,
    width: 420,
    height: 260,
    background: "#ffffff",
    borderRadius: 16,
    border: "1px solid #e5e7eb",
  };
}

/** Layers that carry text and its typography: text layers and input fields. */
export function isTextual(component: SlideComponent | undefined): component is SlideComponent {
  return component?.type === "text" || component?.type === "input" || component?.type === "arrow";
}

export function emptySlide(name = "Slide"): Slide {
  return {
    id: uid("slide"),
    name,
    background: "#ffffff",
    components: [],
  };
}

export function emptyDeck(title = "Untitled deck"): Deck {
  return {
    title,
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    mode: "free",
    slides: [emptySlide("Slide 1")],
    source: "user",
    updatedAt: new Date().toISOString(),
  };
}

export function slideSize(deck: Deck, slide?: Slide): { width: number; height: number } {
  const width = Math.max(64, Math.round(slide?.width || deck.width || SLIDE_WIDTH));
  const height = Math.max(64, Math.round(slide?.height || deck.height || SLIDE_HEIGHT));
  return { width, height };
}

export function contentBounds(
  slide: Slide,
  baseWidth = SLIDE_WIDTH,
  baseHeight = SLIDE_HEIGHT,
): { x: number; y: number; width: number; height: number } {
  const w = Math.max(64, slide.width || baseWidth);
  const h = Math.max(64, slide.height || baseHeight);
  if (!slide.components.length) {
    return { x: 0, y: 0, width: w, height: h };
  }
  let minX = 0;
  let minY = 0;
  let maxX = w;
  let maxY = h;
  for (const c of slide.components) {
    minX = Math.min(minX, c.x);
    minY = Math.min(minY, c.y);
    maxX = Math.max(maxX, c.x + c.width);
    maxY = Math.max(maxY, c.y + c.height);
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(64, maxX - minX),
    height: Math.max(64, maxY - minY),
  };
}

export type ClampOptions = boolean | { boxed?: boolean; maxWidth?: number; maxHeight?: number };

/**
 * Normalizes a component's size and opacity.
 * By default (`boxed = false`), components are unboxed so arbitrary HTML layouts
 * and overflowing elements are never forcibly clipped into 1920×1080.
 * When `options === true` or `options.boxed === true`, coordinates and dimensions
 * are clamped to the slide bounds.
 */
export function clampComponent(component: SlideComponent, options?: ClampOptions): SlideComponent {
  const boxed = typeof options === "boolean" ? options : Boolean(options?.boxed);
  const maxWidth = (typeof options === "object" && options?.maxWidth) || SLIDE_WIDTH;
  const maxHeight = (typeof options === "object" && options?.maxHeight) || SLIDE_HEIGHT;
  const opacity = Math.max(0, Math.min(Number.isFinite(component.opacity) ? component.opacity : 1, 1));
  if (component.type === "arrow") {
    return syncArrowBounds({
      ...component,
      opacity,
    });
  }
  if (!boxed) {
    const minW = component.type === "container" ? 1 : 8;
    const minH = component.type === "container" ? 1 : 4;
    return {
      ...component,
      width: Math.max(minW, component.width),
      height: Math.max(minH, component.height),
      opacity,
    };
  }
  const width = Math.max(24, Math.min(component.width, maxWidth));
  const height = Math.max(24, Math.min(component.height, maxHeight));
  return {
    ...component,
    width,
    height,
    x: Math.max(0, Math.min(component.x, maxWidth - width)),
    y: Math.max(0, Math.min(component.y, maxHeight - height)),
    opacity,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function arrowHeadPath(px: number, py: number, ux: number, uy: number, sw: number): string {
  const headLen = Math.max(10, sw * 3.6);
  const headWidth = Math.max(6, sw * 2.2);
  const nx = -uy;
  const ny = ux;
  const bx = px - ux * headLen;
  const by = py - uy * headLen;
  const w1x = bx + nx * headWidth;
  const w1y = by + ny * headWidth;
  const w2x = bx - nx * headWidth;
  const w2y = by - ny * headWidth;
  return `M ${round1(w1x)} ${round1(w1y)} L ${round1(px)} ${round1(py)} L ${round1(w2x)} ${round1(w2y)}`;
}

export function renderArrowSvgMarkup(comp: SlideComponent): {
  svg: string;
  labelHtml: string;
  midLocalX: number;
  midLocalY: number;
} {
  const synced = syncArrowBounds(comp);
  const g = arrowGeometry(synced);
  const w = Math.max(48, synced.width);
  const h = Math.max(48, synced.height);
  const lx1 = g.x1 - synced.x;
  const ly1 = g.y1 - synced.y;
  const lx2 = g.x2 - synced.x;
  const ly2 = g.y2 - synced.y;
  const lcx = g.cx - synced.x;
  const lcy = g.cy - synced.y;
  const style = synced.arrowStyle ?? "curved";
  const heads = synced.arrowHeads ?? "end";
  const dash = synced.arrowDash ?? "solid";
  const color = synced.strokeColor || synced.color || "#2563eb";
  const sw = Math.max(1, synced.strokeWidth ?? 3);

  const dx = lx2 - lx1;
  const dy = ly2 - ly1;
  const len = Math.hypot(dx, dy) || 1;

  let shaftD = "";
  let uxEnd = dx / len;
  let uyEnd = dy / len;
  let uxStart = -dx / len;
  let uyStart = -dy / len;
  let midLocalX = (lx1 + lx2) / 2;
  let midLocalY = (ly1 + ly2) / 2;

  if (style === "straight") {
    shaftD = `M ${round1(lx1)} ${round1(ly1)} L ${round1(lx2)} ${round1(ly2)}`;
  } else if (style === "elbow") {
    if (Math.abs(dx) >= Math.abs(dy)) {
      const mx = (lx1 + lx2) / 2;
      const cr = Math.min(14, Math.abs(dx) / 4, Math.abs(dy) / 2);
      const sx = Math.sign(dx) || 1;
      const sy = Math.sign(dy) || 1;
      if (cr > 2) {
        shaftD = `M ${round1(lx1)} ${round1(ly1)} L ${round1(mx - sx * cr)} ${round1(ly1)} Q ${round1(mx)} ${round1(ly1)} ${round1(mx)} ${round1(ly1 + sy * cr)} L ${round1(mx)} ${round1(ly2 - sy * cr)} Q ${round1(mx)} ${round1(ly2)} ${round1(mx + sx * cr)} ${round1(ly2)} L ${round1(lx2)} ${round1(ly2)}`;
      } else {
        shaftD = `M ${round1(lx1)} ${round1(ly1)} L ${round1(mx)} ${round1(ly1)} L ${round1(mx)} ${round1(ly2)} L ${round1(lx2)} ${round1(ly2)}`;
      }
      uxEnd = sx;
      uyEnd = 0;
      uxStart = -sx;
      uyStart = 0;
      midLocalX = mx;
      midLocalY = (ly1 + ly2) / 2;
    } else {
      const my = (ly1 + ly2) / 2;
      const cr = Math.min(14, Math.abs(dy) / 4, Math.abs(dx) / 2);
      const sx = Math.sign(dx) || 1;
      const sy = Math.sign(dy) || 1;
      if (cr > 2) {
        shaftD = `M ${round1(lx1)} ${round1(ly1)} L ${round1(lx1)} ${round1(my - sy * cr)} Q ${round1(lx1)} ${round1(my)} ${round1(lx1 + sx * cr)} ${round1(my)} L ${round1(lx2 - sx * cr)} ${round1(my)} Q ${round1(lx2)} ${round1(my)} ${round1(lx2)} ${round1(my + sy * cr)} L ${round1(lx2)} ${round1(ly2)}`;
      } else {
        shaftD = `M ${round1(lx1)} ${round1(ly1)} L ${round1(lx1)} ${round1(my)} L ${round1(lx2)} ${round1(my)} L ${round1(lx2)} ${round1(ly2)}`;
      }
      uxEnd = 0;
      uyEnd = sy;
      uxStart = 0;
      uyStart = -sy;
      midLocalX = (lx1 + lx2) / 2;
      midLocalY = my;
    }
  } else {
    shaftD = `M ${round1(lx1)} ${round1(ly1)} Q ${round1(lcx)} ${round1(lcy)} ${round1(lx2)} ${round1(ly2)}`;
    const edx = lx2 - lcx;
    const edy = ly2 - lcy;
    const elen = Math.hypot(edx, edy) || 1;
    uxEnd = edx / elen;
    uyEnd = edy / elen;
    const sdx = lx1 - lcx;
    const sdy = ly1 - lcy;
    const slen = Math.hypot(sdx, sdy) || 1;
    uxStart = sdx / slen;
    uyStart = sdy / slen;
    midLocalX = g.midX - synced.x;
    midLocalY = g.midY - synced.y;
  }

  const dashAttr =
    dash === "dashed"
      ? ` stroke-dasharray="${round1(sw * 3.2)} ${round1(sw * 2.2)}"`
      : dash === "dotted"
        ? ` stroke-dasharray="${round1(sw * 0.6)} ${round1(sw * 2.4)}"`
        : "";

  const headPaths: string[] = [];
  if (heads === "end" || heads === "both") {
    headPaths.push(arrowHeadPath(lx2, ly2, uxEnd, uyEnd, sw));
  }
  if (heads === "both") {
    headPaths.push(arrowHeadPath(lx1, ly1, uxStart, uyStart, sw));
  }

  const svg = `<svg class="arrow-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" fill="none" style="overflow:visible;display:block;width:100%;height:100%"><path class="arrow-hit" d="${shaftD}" stroke="transparent" stroke-width="${Math.max(18, sw + 14)}" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path class="arrow-shaft" d="${shaftD}" stroke="${escapeXml(color)}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dashAttr} fill="none"/>${headPaths.map((d) => `<path class="arrow-head" d="${d}" stroke="${escapeXml(color)}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`).join("")}</svg>`;

  const labelText = (synced.text ?? "").trim();
  const labelCol = synced.color || color;
  const labelHtml = labelText
    ? `<div class="arrow-label text" style="left:${round1(midLocalX)}px;top:${round1(midLocalY)}px;color:${escapeXml(labelCol)};border-color:${escapeXml(color)};font-size:${synced.fontSize ?? 15}px;font-weight:${synced.fontWeight ?? 600};font-family:${escapeXml(synced.fontFamily ?? "Inter, system-ui, sans-serif")}${synced.fontStyle ? `;font-style:${escapeXml(synced.fontStyle)}` : ""}${synced.textDecoration ? `;text-decoration:${escapeXml(synced.textDecoration)}` : ""}">${escapeXml(labelText)}</div>`
    : "";

  return { svg, labelHtml, midLocalX, midLocalY };
}

/**
 * Return all higher-z-index layers spatially enclosed within `container`
 * (within `tolerance` px), plus any group siblings of enclosed atomic groups.
 * Used when dragging a container card/banner so its interior headings, body
 * text, images, and buttons move cleanly with it (unless Alt is held to detach).
 */
export function findEnclosedHigherZLayers(
  components: SlideComponent[],
  container: SlideComponent,
  tolerance = 8,
): SlideComponent[] {
  const containerIdx = components.findIndex((c) => c.id === container.id);
  if (containerIdx < 0) return [];
  const left = container.x - tolerance;
  const top = container.y - tolerance;
  const right = container.x + container.width + tolerance;
  const bottom = container.y + container.height + tolerance;

  const enclosedIds = new Set<string>();
  const enclosedGroups = new Set<string>();

  for (let i = containerIdx + 1; i < components.length; i++) {
    const c = components[i]!;
    if (c.id === container.id) continue;
    const cRight = c.x + c.width;
    const cBottom = c.y + c.height;
    let isEnclosed = c.x >= left && c.y >= top && cRight <= right && cBottom <= bottom;
    if (!isEnclosed && c.type === "text" && c.width > 0 && c.height > 0) {
      const cx = c.x + c.width / 2;
      const cy = c.y + c.height / 2;
      if (cx >= left && cx <= right && cy >= top && cy <= bottom) {
        const ix = Math.max(0, Math.min(cRight, right) - Math.max(c.x, left));
        const iy = Math.max(0, Math.min(cBottom, bottom) - Math.max(c.y, top));
        const overlapRatio = (ix * iy) / (c.width * c.height);
        if (overlapRatio >= 0.85) isEnclosed = true;
      }
    }
    if (isEnclosed) {
      enclosedIds.add(c.id);
      if (c.groupId) enclosedGroups.add(c.groupId);
    }
  }

  if (enclosedGroups.size > 0) {
    for (let i = containerIdx + 1; i < components.length; i++) {
      const c = components[i]!;
      if (c.groupId && enclosedGroups.has(c.groupId)) {
        enclosedIds.add(c.id);
      }
    }
  }

  return components.filter((c) => enclosedIds.has(c.id));
}

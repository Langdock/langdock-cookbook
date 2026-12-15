import { hasRole } from "./canvas-outline.ts";
import { stripInlineTags } from "./html.ts";
import { SLIDE_HEIGHT, SLIDE_WIDTH, type Slide, type SlideComponent } from "./types.ts";

export type Bounds = Pick<SlideComponent, "x" | "y" | "width" | "height">;
type Point = Pick<Bounds, "x" | "y">;
export interface PlaceSpec {
  relativeTo: string | string[];
  position: "right_of" | "left_of" | "below" | "above" | "inside_top" | "inside_bottom" | "replace";
  align?: "start" | "center" | "end";
  gap?: number;
  avoidOverlap?: boolean;
  autoShiftBelow?: boolean;
  /** With position "replace": remove the anchor layer(s) once the new content sits in their place. */
  replaceTarget?: boolean;
}
/** How a requested spatial relationship was honoured. */
export interface PlacementReport {
  requested: PlaceSpec["position"];
  actual: string;
  fallback: boolean;
  reason?: string;
}
export interface ElementSelector {
  text?: string;
  exactText?: string;
  kind?: string;
  role?: string;
  groupId?: string;
  region?: Bounds;
  slideIndex?: number;
}
export interface OverlapWarning {
  id: string;
  overlapsWith: Array<Bounds & { id: string; text: string; overlapArea: number }>;
  suggestedPosition?: Point;
}

const right = (b: Bounds) => b.x + b.width;
const bottom = (b: Bounds) => b.y + b.height;
const area = (b: Bounds) => b.width * b.height;
const rect = ({ x, y, width, height }: Bounds) => ({ x, y, width, height });
const contains = (a: Bounds, b: Bounds) => a.x <= b.x && a.y <= b.y && right(a) >= right(b) && bottom(a) >= bottom(b);
export function overlapArea(a: Bounds, b: Bounds) {
  return Math.max(0, Math.min(right(a), right(b)) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y));
}
export function bounds(items: Bounds[]): Bounds {
  if (!items.length) throw new Error("Cannot measure an empty selection");
  let x = Infinity, y = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of items) {
    x = Math.min(x, c.x); y = Math.min(y, c.y);
    maxX = Math.max(maxX, right(c)); maxY = Math.max(maxY, bottom(c));
  }
  return { x, y, width: maxX - x, height: maxY - y };
}
export function hiddenByInteraction(c: SlideComponent) {
  return c.hidden || c.opacity === 0 || c.tabPanel?.active === false || Reflect.get(c, "hiddenByInteraction") === true;
}
export function layerText(c: SlideComponent & { richHtml?: string }) {
  return c.text ?? stripInlineTags(c.html ?? c.richHtml ?? "");
}
export function describeLayer(c: SlideComponent) {
  return { id: c.id, kind: c.type, text: layerText(c).slice(0, 100), ...rect(c), groupId: c.groupId };
}
export class TargetError extends Error {
  candidates: ReturnType<typeof describeLayer>[];
  opIndex = 0;
  constructor(message: string, readonly matches: SlideComponent[], readonly query = "", readonly matchCount?: number) {
    const candidates = matches.slice(0, 8).map(describeLayer);
    super(`${message} Candidates: ${JSON.stringify(candidates)}`);
    this.candidates = candidates;
  }
}

const comparable = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
export function resolveSelector(slides: Slide[], selector: ElementSelector, id?: string): SlideComponent {
  if (!id && !Object.values(selector).some(v => v !== undefined)) throw new TargetError("Supply an id or selector.", []);
  const matches = slides.flatMap((s, i) => selector.slideIndex != null && i !== selector.slideIndex ? [] : s.components.filter(c => {
    if (id && c.id !== id || selector.groupId && selector.groupId !== c.groupId) return false;
    if (selector.region && !overlapArea(c, selector.region)) return false;
    const kind = selector.kind === "box" ? "container" : selector.kind;
    if (kind && c.type !== kind && !(["button", "table"].includes(kind) && hasRole(c, kind))) return false;
    if (selector.role && !hasRole(c, selector.role)) return false;
    const text = comparable(layerText(c));
    return (!selector.text || text.includes(comparable(selector.text)))
      && (selector.exactText === undefined || text === comparable(selector.exactText));
  }));
  if (matches.length !== 1) throw new TargetError(`Found ${matches.length} layers. Check the id or narrow by slideIndex, groupId or region.`, matches, id ?? selector.exactText ?? selector.text ?? selector.groupId);
  return matches[0];
}

export function move(c: SlideComponent, dx: number, dy: number) {
  c.x += dx; c.y += dy;
  if (c.flow) c.flow.top += dy;
  if (c.x1 != null) c.x1 += dx;
  if (c.x2 != null) c.x2 += dx;
  if (c.y1 != null) c.y1 += dy;
  if (c.y2 != null) c.y2 += dy;
  if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) throw new Error("Position out of range");
}

/** Visible foreground defines the local origin; keep all other layers in register. */
export function normalizeBlockOrigin(components: SlideComponent[]) {
  const visible = components.filter(c => !hiddenByInteraction(c));
  const ink = visible.filter(c => c.type !== "container");
  const content = ink.length ? bounds(ink) : undefined;
  const foreground = content ? visible.filter(c => !isFrame(c, content)) : visible;
  const box = bounds(foreground.length ? foreground : components);
  for (const c of components) move(c, -box.x, -box.y);
  return { ...box, x: 0, y: 0 };
}

/** A structural unit is everything that must travel together: explicit groups,
 * painted actions (pill + label), disclosure summaries with their panels, tab bars
 * with their panels, and exclusive flow frames. Walk all edges transitively. */
export function peerSets(items: SlideComponent[]): SlideComponent[][] {
  const known = new Set(items.map(c => c.id));
  const links = new Map<string, SlideComponent[]>();
  const keys = (c: SlideComponent) => {
    const list: string[] = [`i:${c.id}`];
    if (c.groupId) list.push(`g:${c.groupId}`);
    if (c.interactionId) list.push(`a:${c.interactionId}`);
    if (c.disclosure?.toggleId) list.push(`a:${c.disclosure.toggleId}`);
    const a = c.interaction;
    if (a?.kind === "toggle") for (const t of a.targetIds) if (known.has(t)) list.push(`i:${t}`);
    if (a?.kind === "tab") {
      list.push(`t:${a.tabGroup}`);
      for (const p of a.panelIds ?? []) if (known.has(p)) list.push(`i:${p}`);
    }
    if (c.tabPanel) list.push(`t:${c.tabPanel.tabGroup}`);
    return list;
  };
  for (const c of items) for (const k of keys(c)) {
    const list = links.get(k) ?? [];
    list.push(c); links.set(k, list);
  }
  const seen = new Set<SlideComponent>();
  let groups: SlideComponent[][] = [];
  for (const c of items) {
    if (seen.has(c)) continue;
    const group = [c]; seen.add(c);
    for (const member of group) for (const k of keys(member)) {
      for (const peer of links.get(k) ?? []) if (!seen.has(peer)) {
        group.push(peer); seen.add(peer);
      }
      links.delete(k);
    }
    groups.push(group);
  }
  // Absorb enclosing frames (declared by the browser flattener or inferred around a widget) that hold only this widget.
  const owner = new Map<SlideComponent, SlideComponent[]>();
  for (const g of groups) for (const c of g) owner.set(c, g);
  const byId = new Map(items.map(c => [c.id, c]));
  const widget = (c: SlideComponent) => c.disclosure || c.tabPanel || c.interaction?.kind === "toggle" || c.interaction?.kind === "tab";
  const lone = (c: SlideComponent) => c.type === "container" && !c.interaction && !c.href && owner.get(c)?.length === 1;
  for (const g of [...groups]) {
    if (!groups.includes(g) || !g.some(widget)) continue;
    const declared = g.flatMap(c => c.flow?.frameIds ?? []).map(id => byId.get(id));
    const span = bounds(g);
    const frames = new Set([...declared, ...items.filter(c => lone(c) && contains(c, span))].filter((c): c is SlideComponent => !!c && lone(c)));
    const members = new Set(g);
    for (const frame of frames) {
      if (items.some(o => o !== frame && !members.has(o) && !frames.has(o) && contains(frame, o))) continue;
      const own = owner.get(frame)!;
      g.push(frame); owner.set(frame, g);
      groups = groups.filter(x => x !== own);
    }
  }
  return groups;
}

function isFrame(c: SlideComponent, child: Bounds) {
  return c.type === "container" && !c.interaction && !c.href && contains(c, child) && area(c) > 4 * area(child);
}
export interface ShiftSpec {
  fromY: number; toY?: number; dy: number; dx?: number; xRange?: [number, number]; excludeIds?: string[];
  /** Shift every structural unit below the line, whatever its horizontal position. */
  fullWidth?: boolean;
  /** Also shift multi-layer units (tables, groups, widgets) and text that straddle the line, instead of leaving them covered. */
  straddle?: boolean;
  /** Layers/groups that anchor the edit; a unit holding one of these is never treated as a straddler. */
  anchorIds?: string[];
  /** Grow (or shrink) frames that straddle the line even when none of their content moves. */
  growFrames?: boolean;
}
export function shiftRegion(slide: Slide, spec: ShiftSpec): string[] {
  const { fromY, toY = Infinity, dy, dx = 0, xRange = [-Infinity, Infinity] } = spec;
  if (toY < fromY || xRange[0] > xRange[1]) throw new Error("Invalid shift range; use minimum then maximum");
  const excluded = new Set(spec.excludeIds);
  const anchors = new Set(spec.anchorIds);
  const eligible = peerSets(slide.components).filter(group => !group.some(c => excluded.has(c.id)));
  const inRange = (group: SlideComponent[]) => spec.fullWidth || group.some(c => right(c) > xRange[0] && c.x < xRange[1]);
  let from = fromY;
  if (spec.straddle) for (const group of eligible) {
    const ink = group.filter(c => c.type !== "container" && !hiddenByInteraction(c));
    if (!ink.length || !inRange(group)) continue;
    if (group.some(c => anchors.has(c.id) || (c.groupId && anchors.has(c.groupId)))) continue;
    const box = bounds(group.filter(c => !hiddenByInteraction(c)));
    if (box.y < fromY - 1 && bottom(box) > fromY + 1) from = Math.min(from, box.y);
  }
  // Units that began above the line must clear the new content, too.
  const delta = dy + (fromY - from);
  const moved = new Set<SlideComponent>();
  const movedGroups = new Set<SlideComponent[]>();
  for (const group of eligible) {
    const box = bounds(group);
    if (box.y >= from && box.y <= toY && inRange(group)) { movedGroups.add(group); group.forEach(c => moved.add(c)); }
  }
  // A moved background carries everything painted on it, including the other column.
  for (let grew = true; grew;) {
    grew = false;
    for (const frame of [...moved].filter(c => c.type === "container" && !hiddenByInteraction(c))) {
      for (const group of eligible) {
        if (movedGroups.has(group) || !group.some(c => !hiddenByInteraction(c))) continue;
        if (contains(frame, bounds(group.filter(c => !hiddenByInteraction(c))))) {
          movedGroups.add(group); group.forEach(c => moved.add(c)); grew = true;
        }
      }
    }
  }
  // Measure containment before translating any children, including nested frames.
  const frames = slide.components.filter(c => !moved.has(c) && !excluded.has(c.id) && c.type === "container" && !c.interaction && !c.href && c.y < from);
  const changed = new Set(moved);
  const live = slide.components.filter(c => !hiddenByInteraction(c));
  const resize = new Map<SlideComponent, number>();
  for (const frame of frames.sort((a, b) => area(b) - area(a))) {
    const inside = live.filter(c => c !== frame && contains(frame, c));
    const movers = inside.filter(c => moved.has(c));
    const lowest = Math.max(frame.y, ...inside.map(bottom));
    const padding = Math.max(0, bottom(frame) - lowest);
    let edge: number | undefined;
    if (movers.length && delta !== 0) {
      edge = Math.max(...inside.map(c => bottom(c) + (moved.has(c) ? delta : 0))) + padding;
      if (delta > 0) edge = Math.max(edge, bottom(frame));
    } else if (spec.growFrames && delta !== 0 && bottom(frame) > fromY + 1 && inRange([frame])) {
      edge = bottom(frame) + delta;
    }
    if (edge !== undefined && edge - frame.y >= 1 && edge !== bottom(frame)) resize.set(frame, edge - frame.y);
  }
  for (const [frame, height] of resize) { frame.height = height; changed.add(frame); }
  for (const c of moved) move(c, dx, delta);
  return [...changed].map(c => c.id);
}

function obstacles(slide: Slide, ignored: Set<string>, anchor: Bounds, box: Bounds) {
  const page = { x: 0, y: 0, width: slide.width ?? SLIDE_WIDTH, height: slide.height ?? SLIDE_HEIGHT };
  return slide.components.filter(c => !ignored.has(c.id) && !hiddenByInteraction(c)
    && !((c.type === "container" || c.type === "image") && contains(c, page))
    && !(c.type === "container" && !c.interaction && !c.href && contains(c, anchor) && area(c) > 4 * area(box)));
}

type Position = PlaceSpec["position"];
const EDGE = 0.5;
/** Does `b` sit on the requested side of `anchor`? */
export function satisfiesPosition(position: Position, anchor: Bounds, b: Bounds) {
  switch (position) {
    case "right_of": return b.x >= right(anchor) - EDGE;
    case "left_of": return right(b) <= anchor.x + EDGE;
    case "below": return b.y >= bottom(anchor) - EDGE;
    case "above": return bottom(b) <= anchor.y + EDGE;
    case "inside_top":
    case "inside_bottom": return contains(anchor, b);
    default: return true;
  }
}
/** Name the side of `anchor` a box really landed on. */
export function describeDirection(anchor: Bounds, b: Bounds): string {
  for (const position of ["right_of", "left_of", "below", "above"] as const) {
    if (satisfiesPosition(position, anchor, b)) return position;
  }
  return contains(anchor, b) ? "inside" : "overlapping";
}
const paintedFrame = (c: SlideComponent, b: Bounds) =>
  c.type === "container" && !c.interaction && !c.href && contains(c, b) && area(c) > 4 * area(b);

/** Prefer the requested side first (nearest slot in its band), then fall back to
 * the nearest slot anywhere. Bound the search even for thousands of text runs. */
function clearSlot(slide: Slide, anchor: Bounds, box: Bounds, blockers: SlideComponent[], gap: number, inside?: Bounds, maxY = Infinity, position?: Position) {
  const valid = (b: Bounds) => b.x >= 0 && b.y >= 0 && bottom(b) <= maxY && right(b) <= (slide.width ?? SLIDE_WIDTH)
    && (!inside || contains(inside, b)) && !blockers.some(c => overlapArea(c, b) && !paintedFrame(c, b));
  if (valid(box)) return { slot: box, fallback: false };
  const distance = (b: Bounds) => Math.abs(b.x - box.x) + Math.abs(b.y - box.y);
  const nearby = [...blockers].sort((a, b) => distance(a) - distance(b)).slice(0, 32);
  const options: Bounds[] = [];
  for (const c of [anchor, ...nearby]) for (const g of new Set([gap, Math.min(4, gap)])) {
    for (const x of [right(c) + g, c.x - box.width - g]) {
      for (const y of [box.y, c.y, bottom(c) - box.height, anchor.y]) options.push({ ...box, x, y });
    }
    for (const y of [bottom(c) + g, c.y - box.height - g]) {
      for (const x of [box.x, anchor.x, right(anchor) - box.width]) options.push({ ...box, x, y });
    }
    // Empty room inside a card, panel or the anchor's own section.
    if ((c as Partial<SlideComponent>).type === "container" || (c === anchor && position?.startsWith("inside_"))) {
      for (const x of [c.x + g, right(c) - box.width - g]) {
        for (const y of [box.y, anchor.y, c.y + g, bottom(c) - box.height - g]) options.push({ ...box, x, y });
      }
      for (const y of [c.y + g, bottom(c) - box.height - g]) options.push({ ...box, y });
    }
  }
  const ok = options.filter(valid);
  const byDistance = (a: Bounds, b: Bounds) => distance(a) - distance(b);
  if (position && position !== "replace") {
    const horizontal = position === "right_of" || position === "left_of";
    const band = (b: Bounds) => horizontal
      ? Number(!(b.y < bottom(anchor) && bottom(b) > anchor.y)) : Number(!(b.x < right(anchor) && right(b) > anchor.x));
    const honest = ok.filter(b => satisfiesPosition(position, anchor, b))
      .sort((a, b) => band(a) - band(b) || byDistance(a, b))[0];
    if (honest) return { slot: honest, fallback: false };
  }
  const slot = ok.sort(byDistance)[0];
  return slot && { slot, fallback: !!position && position !== "replace" && !satisfiesPosition(position, anchor, slot) };
}

export function resolvePlacement(slide: Slide, size: Pick<Bounds, "width" | "height">, place: PlaceSpec, excludeIds: string[] = [], maxY = Infinity,
  report?: (placement: PlacementReport) => void) {
  const { relativeTo, position, align = "start", gap = 12 } = place;
  const refs = (Array.isArray(relativeTo) ? relativeTo : [relativeTo]).flatMap(key => {
    const matches = slide.components.filter(c => c.id === key || c.groupId === key);
    if (!matches.length) throw new TargetError(`Unknown anchor '${key}'. Check the layer or group id on this slide.`, [], key);
    return matches;
  });
  const anchor = bounds(refs);
  const inside = position.startsWith("inside_");
  const factor = align === "center" ? 0.5 : align === "end" ? 1 : 0;
  const inset = inside ? gap : 0;
  let x = anchor.x + inset + (anchor.width - size.width - 2 * inset) * factor;
  let y = anchor.y + (anchor.height - size.height) * factor;
  switch (position) {
    case "right_of": x = right(anchor) + gap; break;
    case "left_of": x = anchor.x - size.width - gap; break;
    case "below": y = bottom(anchor) + gap; break;
    case "above": y = anchor.y - size.height - gap; break;
    case "inside_top": y = anchor.y + gap; break;
    case "inside_bottom": y = bottom(anchor) - size.height - gap; break;
  }
  const box = { ...size, x, y };
  const honest = () => report?.({ requested: position, actual: position, fallback: false });
  if (place.avoidOverlap === false || position === "replace" || (place.autoShiftBelow && (inside || position === "below"))) {
    honest();
    return box;
  }
  const ignored = new Set(excludeIds);
  if (inside) for (const c of refs) if (c.type === "container") ignored.add(c.id);
  const blockers = obstacles(slide, ignored, anchor, box);
  const frame = inside ? anchor : slide.components.filter(c => isFrame(c, anchor) && !ignored.has(c.id) && !hiddenByInteraction(c)
    && !(c.x <= 0 && c.y <= 0 && right(c) >= (slide.width ?? SLIDE_WIDTH) && bottom(c) >= (slide.height ?? SLIDE_HEIGHT)))
    .sort((a, b) => area(a) - area(b))[0];
  const found = clearSlot(slide, anchor, box, blockers, gap, frame, maxY, position);
  if (found) {
    const actual = found.fallback ? describeDirection(anchor, found.slot) : position;
    report?.({ requested: position, actual, fallback: found.fallback, ...(found.fallback ? {
      reason: `No free room ${position.replace("_", " ")} the anchor, so the layer was placed ${actual.replace("_", " ")} it instead. Make room, resize or choose another position if that is wrong.` } : {}) });
    return found.slot;
  }
  const suggestion = clearSlot(slide, anchor, box, blockers, gap, undefined, maxY, position)?.slot;
  throw new TargetError(`No clear slot. ${suggestion ? `Try x=${suggestion.x}, y=${suggestion.y}.` : "Reduce the size or set avoidOverlap:false to allow overlaps."}`,
    blockers.filter(c => overlapArea(c, box)));
}

export function detectOverlaps(slide: Slide, changedIds: Iterable<string>): OverlapWarning[] {
  const changed = new Set(changedIds);
  const warnings: OverlapWarning[] = [];
  for (const group of peerSets(slide.components)) {
    const ignored = new Set(group.map(c => c.id));
    for (const c of group) {
      if (!changed.has(c.id) || hiddenByInteraction(c)) continue;
      const blockers = obstacles(slide, ignored, c, c).filter(other => !isFrame(c, other));
      const collisions = blockers.filter(other => overlapArea(c, other) > 0);
      if (!collisions.length) continue;
      const slot = clearSlot(slide, c, rect(c), blockers, 12)?.slot;
      warnings.push({ id: c.id, overlapsWith: collisions.slice(0, 5).map(other => ({
        id: other.id, text: layerText(other).slice(0, 80), ...rect(other), overlapArea: overlapArea(c, other),
      })), suggestedPosition: slot && { x: slot.x, y: slot.y } });
      if (warnings.length >= 12) return warnings;
    }
  }
  return warnings;
}

// ── Visual-quality diagnostics (deterministic, no browser) ─────────────────
type Rgba = { r: number; g: number; b: number; a: number };
const NAMED: Record<string, string> = {
  white: "#ffffff", black: "#000000", red: "#ff0000", blue: "#0000ff", green: "#008000", yellow: "#ffff00", orange: "#ffa500",
  purple: "#800080", pink: "#ffc0cb", gray: "#808080", grey: "#808080", navy: "#000080", teal: "#008080", cyan: "#00ffff",
  silver: "#c0c0c0", maroon: "#800000", lime: "#00ff00", aqua: "#00ffff", fuchsia: "#ff00ff", olive: "#808000",
  transparent: "#00000000", whitesmoke: "#f5f5f5", lightgray: "#d3d3d3", lightgrey: "#d3d3d3", darkgray: "#a9a9a9", gold: "#ffd700",
};
/** Parse #rgb, #rrggbb(aa), rgb()/rgba() and basic names. Anything else is unknown. */
export function parseColor(value: string | undefined | null): Rgba | undefined {
  const v = (value ?? "").trim().toLowerCase();
  if (!v) return undefined;
  const named = NAMED[v];
  const text = named ?? v;
  let m = text.match(/^#([0-9a-f]{3,8})$/);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map(ch => ch + ch).join("");
    if (h.length !== 6 && h.length !== 8) return undefined;
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1 };
  }
  m = text.match(/^rgba?\(\s*([\d.]+)\s*[ ,]\s*([\d.]+)\s*[ ,]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/);
  if (m) {
    const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return { r: +m[1], g: +m[2], b: +m[3], a };
  }
  return undefined;
}
function luminance({ r, g, b }: Rgba) {
  const lin = (n: number) => { const c = n / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
export function contrastRatio(a: Rgba, b: Rgba) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
const solid = (value?: string | null) => {
  const c = parseColor(value);
  return c && c.a >= 0.6 ? c : undefined;
};

/** Own fill, else the topmost painted layer underneath, else the page background. Unknown paint (gradients, photos) yields undefined. */
export function backdropColor(slide: Slide, c: SlideComponent): Rgba | undefined {
  const own = c.background ? parseColor(c.background) : undefined;
  if (own && own.a >= 0.6) return own;
  if (c.background && !own) return undefined;
  const cx = c.x + c.width / 2, cy = c.y + c.height / 2;
  const index = slide.components.indexOf(c);
  for (let i = (index < 0 ? slide.components.length : index) - 1; i >= 0; i--) {
    const under = slide.components[i];
    if (hiddenByInteraction(under) || (under.type !== "container" && under.type !== "image" && under.type !== "text")) continue;
    if (cx < under.x || cx > right(under) || cy < under.y || cy > bottom(under)) continue;
    if (under.type === "image") return undefined;
    if (!under.background) continue;
    const paint = solid(under.background);
    if (paint) return paint;
    if (!parseColor(under.background)) return undefined;
  }
  return solid(slide.background) ?? (slide.background ? undefined : { r: 255, g: 255, b: 255, a: 1 });
}
export interface TextWarning { id: string; kind: "contrast" | "overflow"; message: string }
/** Estimated wrapped height/width for plain text (no font metrics: ~0.52em per glyph). */
export function estimateTextBox(c: SlideComponent) {
  const text = layerText(c);
  const font = c.fontSize ?? 16;
  const factor = (c.fontWeight ?? 400) >= 600 ? 0.56 : 0.52;
  const lineHeight = (c.lineHeight && c.lineHeight < 5 ? c.lineHeight * font : c.lineHeight) ?? font * 1.25;
  const padX = (c.paddingLeft ?? c.padding ?? 0) + (c.paddingRight ?? c.padding ?? 0);
  const padY = (c.paddingTop ?? c.padding ?? 0) + (c.paddingBottom ?? c.padding ?? 0);
  const avail = Math.max(1, c.width - padX);
  const glyph = font * factor + (c.letterSpacing ?? 0);
  let lines = 0, widest = 0;
  for (const paragraph of text.split("\n")) {
    const width = Array.from(paragraph).length * glyph;
    widest = Math.max(widest, width);
    if (c.whiteSpace === "nowrap") { lines++; continue; }
    let used = 0, count = 1;
    for (const word of paragraph.split(/\s+/)) {
      const w = Array.from(word).length * glyph;
      if (used && used + glyph + w > avail) { count++; used = 0; }
      if (w > avail) { count += Math.floor(w / avail); used = w % avail; } else used += (used ? glyph : 0) + w;
    }
    lines += count;
  }
  return { height: lines * lineHeight + padY, width: widest + padX, lines, lineHeight };
}
/**
 * WCAG AA minimum contrast: 3:1 for large text (>= 24px, or >= 18.66px and bold),
 * 4.5:1 for everything else.
 */
export function requiredContrast(fontSizePx: number, fontWeight: number | string = 400): 3 | 4.5 {
  const weight = typeof fontWeight === "string" ? (fontWeight === "bold" ? 700 : Number(fontWeight) || 400) : fontWeight;
  return fontSizePx >= 24 || (fontSizePx >= 18.66 && weight >= 700) ? 3 : 4.5;
}
export function textQualityWarnings(slide: Slide, c: SlideComponent): TextWarning[] {
  const out: TextWarning[] = [];
  if (hiddenByInteraction(c) || (c.type !== "text" && c.type !== "html" && c.type !== "input")) return out;
  const text = layerText(c).trim();
  if (!text) return out;
  const fg = solid(c.color);
  const bg = fg && backdropColor(slide, c);
  if (fg && bg) {
    const ratio = contrastRatio(fg, bg);
    const required = requiredContrast(c.fontSize ?? 16, c.fontWeight ?? 400);
    if (ratio < required) {
      out.push({ id: c.id, kind: "contrast", message: `Low contrast: "${c.id}" (${JSON.stringify(text.slice(0, 40))}) is ${c.color} text on ${rgbHex(bg)} — ratio ${ratio.toFixed(2)}:1, below ${required}:1 (WCAG AA for ${required === 3 ? "large" : "normal"} text). Change the text colour or the fill behind it.` });
    }
  }
  if (c.type === "text") {
    const est = estimateTextBox(c);
    const font = c.fontSize ?? 16;
    if (est.height > c.height * 1.15 || (est.lines === 1 && font > c.height)) {
      out.push({ id: c.id, kind: "overflow", message: `Text may overflow: "${c.id}" needs about ${Math.round(est.height)}px of height (${est.lines} line${est.lines === 1 ? "" : "s"} at ${font}px) but is ${Math.round(c.height)}px tall. Increase height, widen the box or reduce fontSize.` });
    } else if (c.whiteSpace === "nowrap" && est.width > c.width * 1.15) {
      out.push({ id: c.id, kind: "overflow", message: `Text may be clipped: "${c.id}" needs about ${Math.round(est.width)}px of width on one line but is ${Math.round(c.width)}px wide. Widen the box or reduce fontSize.` });
    }
  }
  return out;
}
const rgbHex = (c: Rgba) => `#${[c.r, c.g, c.b].map(n => Math.round(n).toString(16).padStart(2, "0")).join("")}`;

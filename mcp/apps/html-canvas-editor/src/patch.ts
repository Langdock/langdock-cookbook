import { z } from "zod/v4";
import { analyzeTableMembers, reconcileInlineHtmlStyle } from "./editor-helpers.ts";
import { ensureDeckFontImports, normalizeFontCssOrder } from "./fonts.ts";
import { changePanel, decodeHtmlEntities, htmlToDeck, stripInlineTags } from "./html.ts";
import {
  ANIMATION_EFFECTS, arrowGeometry, buttonPreset, defaultComponent, emptySlide, linkFields, safeHref, slideSize, syncArrowBounds, uid,
  type CompiledHtmlBlock, type Deck, type Slide, type SlideComponent,
} from "./types.ts";

import {
  bounds, describeLayer, detectOverlaps, hiddenByInteraction, move, normalizeBlockOrigin, overlapArea,
  peerSets, resolvePlacement, resolveSelector, shiftRegion, TargetError, textQualityWarnings,
  type Bounds, type OverlapWarning, type PlaceSpec, type PlacementReport, type ShiftSpec,
} from "./patch-layout.ts";

const id = z.string().min(1);
const ids = z.array(id).min(1);
const index = z.int().nonnegative();
const num = z.number();
const size = z.number().positive();
const str = z.string();
const opt = str.nullish();
const groupId = id.optional();
const page = { slideIndex: index.optional() };
const pageProps = { name: id.optional(), background: str.optional(), width: size.optional(), height: size.optional() };
const cellValue = z.union([str, num, z.boolean()]);
const matrix = z.array(z.array(cellValue).min(1)).min(1).describe("Rectangular rows of native table cell values");
const cell = { row: index, col: index, value: cellValue };
const types = z.array(id).min(1).optional();
export const regionSchema = z.strictObject({
  minX: num.optional(), maxX: num.optional(), minY: num.optional(), maxY: num.optional(),
}).refine(r => Object.keys(r).length > 0 && (r.minX ?? -Infinity) <= (r.maxX ?? Infinity)
  && (r.minY ?? -Infinity) <= (r.maxY ?? Infinity), "Supply at least one bound, with min <= max");
const region = regionSchema.optional().describe("Inclusive bounds; matches layers intersecting this area");
const whereSchema = z.strictObject({
  ids: ids.optional(), types, query: id.optional(), region, groupId, color: str.optional(),
  background: str.optional(), fontFamily: str.optional(), minFontSize: num.optional(), maxFontSize: num.optional(),
});
const delta = z.strictObject({ dx: num.optional(), dy: num.optional(), dw: num.optional(), dh: num.optional() }).optional();

const href = str.refine(value => !!safeHref(value), "Use http:, https:, mailto:, tel: or #anchor links only");
const target = z.enum(["_blank", "_self"]);
const active = z.boolean().optional();
const tab = { tabGroup: id, tabId: id, active };
const interaction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("link"), href, target: target.optional() }),
  z.strictObject({ kind: z.literal("scroll"), targetAnchor: id }),
  z.strictObject({ kind: z.literal("slide"), slideIndex: index }),
  z.strictObject({ kind: z.literal("copy"), text: str, feedback: str.optional() }),
  z.strictObject({ kind: z.literal("toggle"), targetIds: z.array(id), open: z.boolean().optional(),
    labelOpen: str.optional(), labelClosed: str.optional() }),
  z.strictObject({ kind: z.literal("tab"), ...tab, panelIds: z.array(id).optional() }),
  z.strictObject({ kind: z.literal("button"), actionLabel: str.optional() }),
]);
const controlMeta = z.strictObject({
  controlKind: z.enum(["text", "password", "checkbox", "radio", "select", "textarea", "range", "color"]),
  options: z.array(str).optional(), optionValues: z.array(str).optional(), value: str.optional(),
  placeholder: str.optional(), checked: z.boolean().optional(), name: str.optional(), disabled: z.boolean().optional(),
  readOnly: z.boolean().optional(), min: str.optional(), max: str.optional(), step: str.optional(),
});

// Keep the writable surface explicit. Never let a misspelled filter silently become a bulk edit.
const props = {
  name: str.optional(), x: num.optional(), y: num.optional(), width: size.optional(), height: size.optional(),
  opacity: z.number().min(0).max(1).optional(), text: opt, html: opt, richHtml: opt, placeholder: opt,
  fontSize: size.nullish(), fontWeight: num.nullish(), fontFamily: opt, fontStyle: z.enum(["normal", "italic"]).nullish(),
  textDecoration: opt, color: opt, textAlign: z.enum(["left", "center", "right", "justify"]).nullish(),
  lineHeight: size.nullish(), letterSpacing: num.nullish(), wordSpacing: num.nullish(), fontVariantNumeric: opt,
  wordBreak: z.enum(["normal", "break-word", "break-all"]).nullish(), verticalAlign: z.enum(["top", "middle", "bottom"]).nullish(),
  textOverflow: z.enum(["clip", "ellipsis"]).nullish(), whiteSpace: z.enum(["normal", "pre-wrap", "nowrap"]).nullish(),
  animation: z.strictObject({ effect: z.enum(ANIMATION_EFFECTS), delay: num, duration: num, step: index.optional() }).nullish(),
  src: opt, alt: opt, objectFit: z.enum(["cover", "contain", "fill"]).nullish(), background: opt,
  borderRadius: num.nullish(), borderRadiusCss: opt, border: opt, borderWidth: num.nullish(),
  borderStyle: z.enum(["none", "solid", "dashed", "dotted"]).nullish(), borderColor: opt,
  padding: num.nullish(), paddingTop: num.nullish(), paddingBottom: num.nullish(), paddingLeft: num.nullish(),
  paddingRight: num.nullish(), margin: num.nullish(), boxShadow: opt, shadow: opt, clipInset: opt,
  rotation: num.nullish(), backdropFilter: opt, groupId: id.nullish(),
  x1: num.nullish(), x2: num.nullish(), y1: num.nullish(), y2: num.nullish(),
  arrowStyle: z.enum(["straight", "curved", "elbow"]).nullish(), arrowHeads: z.enum(["end", "both", "none"]).nullish(),
  arrowDash: z.enum(["solid", "dashed", "dotted"]).nullish(), arrowCurve: num.nullish(), strokeColor: opt, strokeWidth: size.nullish(),
  href: href.nullish(), linkTarget: target.nullish(), anchorId: id.nullish(), anchorAliases: z.array(id).nullish(),
  interaction: interaction.nullish(), interactionId: id.nullish(), hidden: z.boolean().nullish(),
  disclosure: z.strictObject({ toggleId: id, hiddenWhenClosed: z.boolean().optional() }).nullish(),
  tabPanel: z.strictObject(tab).nullish(), controlMeta: controlMeta.nullish(), controlDecoration: z.boolean().nullish(),
  flow: z.strictObject({ top: num, height: num.nonnegative(), frameIds: z.array(id).optional() }).nullish(),
  table: matrix.optional(),
};
const dimensions = { w: size.optional(), h: size.optional(), width: size.optional(), height: size.optional() };
const set = z.strictObject({ ...props, ...dimensions }).optional().describe("Properties to change. null clears optional fields. Use preserveFormatting or replaceText to retain inline styles.");
const rectangle = z.strictObject({ x: num, y: num, width: size, height: size });
const selector = z.strictObject({ text: id.optional(), exactText: id.optional(), kind: id.optional(), role: id.optional(),
  groupId, region: rectangle.optional(), ...page }).optional();
const place = z.strictObject({ relativeTo: z.union([id, ids]),
  position: z.enum(["right_of", "left_of", "below", "above", "inside_top", "inside_bottom", "replace"]),
  align: z.enum(["start", "center", "end"]).optional(), gap: num.nonnegative().optional(),
  avoidOverlap: z.boolean().optional(), autoShiftBelow: z.boolean().optional(),
  replaceTarget: z.boolean().optional().describe("With position 'replace': remove the anchor once the new layer is in its place"),
}).optional();
const reflowMode = z.enum(["auto", "full_width", "column"]).optional()
  .describe("How layers below an insertion make room: full_width shifts everything below across the page, column only the inserted block's columns, auto picks full_width for blocks at least 55% of the page width");
const xRange = z.tuple([num, num]).optional();
const position = { x: num.optional(), y: num.optional(), place };
const motion = { ...position, dx: num.optional(), dy: num.optional(), includeGroup: z.boolean().optional() };
const substitution = { find: id, replace: str, caseSensitive: z.boolean().optional() };
const style = z.strictObject({
  fontSize: props.fontSize, fontWeight: props.fontWeight, fontFamily: opt, fontStyle: props.fontStyle, color: opt,
  fill: opt, textColor: opt, background: opt, textAlign: props.textAlign, verticalAlign: props.verticalAlign,
  lineHeight: props.lineHeight, letterSpacing: props.letterSpacing, textDecoration: opt, whiteSpace: props.whiteSpace,
  border: opt, borderWidth: props.borderWidth, borderStyle: props.borderStyle, borderColor: opt,
  borderRadius: props.borderRadius, borderRadiusCss: opt, padding: props.padding, paddingTop: props.paddingTop,
  paddingLeft: props.paddingLeft, paddingBottom: props.paddingBottom, paddingRight: props.paddingRight,
  boxShadow: opt, opacity: props.opacity,
}).optional();
const actionSchema = z.union([interaction, href]).nullish();
const aliases = { ...dimensions, text: opt, html: opt, style, action: actionSchema };
const kind = z.enum(["text", "container", "box", "image", "arrow", "table", "input", "html", "button"]);
const addProps = { ...props, ...aliases, id: id.optional(), kind: kind.optional(), matchStyleFrom: id.optional(), place, reflowMode };
const element = z.strictObject({ ...addProps, type: kind.optional() });
// Even precompiled layers go through the normal writable-field and URL checks.
const compiledLayer = z.object({ ...props, id, name: str, type: z.enum(["text", "container", "image", "arrow", "input", "html"]),
  x: num, y: num, width: size, height: size, opacity: props.opacity.unwrap(), table: z.never().optional(),
}).refine(c => !Object.values(c).includes(null), "Omit unset compiled properties");
const compiledBlock = z.strictObject({ components: z.array(compiledLayer).min(1), width: size, height: size,
  fontUrls: z.array(z.url({ protocol: /^https?$/ })).optional(), compiler: z.enum(["chromium", "fallback"]),
  warnings: z.array(str).optional(),
}) as z.ZodType<CompiledHtmlBlock, CompiledHtmlBlock>;
const operation = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("update_element"), ...page, id: id.optional(), selector, set, delta, ...motion, ...aliases,
    replaceText: z.strictObject(substitution).optional(), preserveFormatting: z.boolean().optional() }),
  z.strictObject({ op: z.literal("move_element"), ...page, id: id.optional(), selector, groupId, ...motion }),
  z.strictObject({ op: z.literal("align_elements"), ...page, ids: ids.optional(), groupId,
    alignment: z.enum(["left", "center", "right", "top", "middle", "bottom"]) }),
  z.strictObject({ op: z.literal("distribute_elements"), ...page, ids, axis: z.enum(["horizontal", "vertical"]), gap: num.optional() }),
  z.strictObject({ op: z.literal("bulk_update"), ...page, where: whereSchema, set, delta }),
  z.strictObject({ op: z.literal("find_replace"), ...page, ...substitution, regex: z.boolean().optional(), wholeWord: z.boolean().optional(),
    componentIds: ids.optional(), groupId, region: rectangle.optional(), visibleOnly: z.boolean().optional(),
    expectedMatches: index.optional(), maxMatches: index.optional(), all: z.boolean().optional().describe("Allow multiple matching components"),
    preserveFormatting: z.boolean().optional() }),
  z.strictObject({ op: z.literal("add_element"), ...page, ...addProps, element: element.optional(), index: index.optional() }),
  z.strictObject({
    op: z.literal("insert_html_block"), ...page, html: str.min(1).optional(), compiledBlock: compiledBlock.optional(),
    ...position, width: size.optional(), maxWidth: size.optional(), height: size.optional(), xRange, autoShiftBelow: z.boolean().optional(),
    shiftBelow: z.boolean().optional(), gap: z.number().nonnegative().optional(), groupId, reflowMode,
  }),
  z.strictObject({
    op: z.literal("insert_section"), ...page, html: str.min(1).optional(), compiledBlock: compiledBlock.optional(),
    y: num.optional(), below: id.optional().describe("Section, group or layer id to insert after"),
    above: id.optional().describe("Section, group or layer id to insert before"), gap: z.number().nonnegative().optional(),
    width: size.optional(), height: size.optional(), groupId,
  }),
  z.strictObject({
    op: z.literal("replace_section"), ...page, html: str.min(1).optional(), compiledBlock: compiledBlock.optional(),
    yStart: num.optional(), yEnd: num.optional(), groupId, componentIds: ids.optional(),
    width: size.optional(), height: size.optional(), newGroupId: id.optional(),
  }),
  z.strictObject({ op: z.literal("delete_elements"), ...page, ids: ids.optional(), groupId, region }),
  z.strictObject({ op: z.literal("duplicate_elements"), ...page, ids, set, dx: num.optional(), dy: num.optional(), targetSlideIndex: index.optional() }),
  z.strictObject({ op: z.literal("reorder_elements"), ...page, ids, action: z.enum(["bring_forward", "send_backward", "bring_to_front", "send_to_back", "move_to"]), index: index.optional() }),
  z.strictObject({ op: z.literal("group_elements"), ...page, ids, groupId }),
  z.strictObject({ op: z.literal("ungroup_elements"), ...page, ids: ids.optional(), groupId }),
  z.strictObject({ op: z.literal("shift_region"), ...page, xRange, fromY: num, toY: num.optional(), dx: num.optional(), dy: num, excludeIds: ids.optional(), adjustPageHeight: z.boolean().optional() }),
  z.strictObject({
    op: z.literal("update_table"), ...page, id: id.describe("Table group ID or member layer ID"),
    action: z.enum(["set_cell", "set_cells", "add_row", "remove_row", "add_col", "remove_col"]),
    row: index.optional(), col: index.optional(), value: cellValue.optional(),
    values: z.array(cellValue).optional(), cells: z.array(z.strictObject(cell)).min(1).optional(), index: index.optional(),
  }),
  z.strictObject({ op: z.literal("update_slide"), ...page, ...pageProps }),
  z.strictObject({ op: z.literal("add_slide"), ...pageProps, index: index.optional() }),
  z.strictObject({ op: z.literal("duplicate_slide"), ...page, index: index.optional(), name: id.optional() }),
  z.strictObject({ op: z.literal("delete_slide"), slideIndex: index }),
  z.strictObject({ op: z.literal("reorder_slides"), order: z.array(index).min(1).describe("All current zero-based slide indices in the new order") }),
  z.strictObject({ op: z.literal("update_deck"), title: id.optional(), mode: z.enum(["free", "slide"]).optional() }),
]);
export const patchOpsSchema = z.array(operation).min(1).max(100);
export type PatchOp = z.infer<typeof operation>;
type Op<T extends PatchOp["op"]> = Extract<PatchOp, { op: T }>;
type Changes = z.infer<typeof set>;
export type Replacement = { id: string; before: string; after: string; x: number; y: number };
export interface PlacementTelemetry { id: string; requested: string; actual: string; fallback: boolean; reason?: string }
export interface PatchResult {
  deck: Deck;
  results: PatchSummary[];
  /** Newly created and directly targeted layers first, incidental auto-shifted layers last. */
  elements: Array<ReturnType<typeof describeLayer> & { slideIndex: number }>;
  overlaps: OverlapWarning[];
  matches: Replacement[];
  replacements?: Replacement[];
  /** Actionable, deterministic diagnostics: placement fallbacks, out-of-bounds, low contrast, overflow. */
  warnings: string[];
  /** One entry per `place`, showing whether the requested direction was honoured. */
  placements?: PlacementTelemetry[];
  /** True when the patch was evaluated on a clone only; the caller must not save `deck`. */
  dryRun: boolean;
  /** True when the patch changed nothing (e.g. find_replace with 0 matches). Do not save or bump the revision. */
  noOp: boolean;
  /** Revision of the deck the patch was applied to; never changed by this function. */
  revision?: number;
  /** Layer ids created or updated by any op (not only text replacements). */
  editedLayerIds: string[];
  deletedLayerIds: string[];
  /** editedLayerIds + deletedLayerIds. */
  affectedCount: number;
  /** Every layer that was created, targeted, deleted-from-view or moved, before `elements` was capped. */
  totalAffectedElements: number;
  /** True only when `elements` omits some affected layers. */
  truncated: boolean;
}
export interface ApplyPatchOptions {
  /** Run the full patch, layout and diagnostics on a clone and flag the result as a preview. */
  dryRun?: boolean;
}
type Filter = z.infer<typeof whereSchema>;
// Metadata from richer clients is retained even when the current editor doesn't render it.
export type Layer = SlideComponent & { richHtml?: string };
export type PatchSummary = {
  op: PatchOp["op"]; created?: string[]; updated?: string[]; deleted?: string[];
  matches?: number; groupId?: string; blockHeight?: number;
};

// Per-transaction scratch space. applyCanvasPatch is synchronous, so a module slot is safe.
interface Context { warnings: string[]; placements: PlacementTelemetry[]; incidental: Set<string>; measured: Set<string>; deleted: string[] }
let context: Context | undefined;
const scratch = (): Context => context ??= { warnings: [], placements: [], incidental: new Set(), measured: new Set(), deleted: [] };
const takeDeleted = () => { const list = scratch().deleted; scratch().deleted = []; return list; };

export function matchesLayer(c: Layer, f: Filter): boolean {
  if (f.ids && !f.ids.includes(c.id)) return false;
  if (f.groupId && f.groupId !== c.groupId) return false;
  if (f.types && !f.types.includes(c.type) && !(c.type === "container" && f.types.includes("box"))
    && !(f.types.includes("table") && c.groupId?.startsWith("grp-table"))) return false;
  if (f.query && ![c.id, c.name, c.text, c.richHtml, c.html, c.href, c.groupId, c.anchorId, ...(c.anchorAliases ?? []),
    c.interactionId, c.interaction?.kind, c.controlMeta?.controlKind, c.controlMeta?.name, c.tabPanel?.tabId,
    c.tabPanel?.tabGroup, c.disclosure?.toggleId, c.interaction && JSON.stringify(c.interaction)].some(s => s?.toLowerCase().includes(f.query!.toLowerCase()))) return false;
  const r = f.region;
  if (r && (c.x + c.width < (r.minX ?? -Infinity) || c.x > (r.maxX ?? Infinity)
    || c.y + c.height < (r.minY ?? -Infinity) || c.y > (r.maxY ?? Infinity))) return false;
  for (const k of ["color", "background", "fontFamily"] as const) {
    if (f[k] !== undefined && f[k].toLowerCase() !== c[k]?.toLowerCase()) return false;
  }
  return (f.minFontSize === undefined || (c.fontSize ?? -Infinity) >= f.minFontSize)
    && (f.maxFontSize === undefined || (c.fontSize ?? Infinity) <= f.maxFontSize);
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function at(deck: Deck, i = 0): Slide {
  const slide = deck.slides[i];
  check(slide, `Unknown slideIndex ${i}; use 0 to ${deck.slides.length - 1}`);
  return slide;
}
function insert<T>(list: T[], items: T[], i = list.length) {
  check(i <= list.length, `Index ${i} exceeds ${list.length}`);
  list.splice(i, 0, ...items);
}
function requireIds(layers: SlideComponent[], requested?: string[]) {
  if (!requested) return;
  const available = new Set(layers.map(c => c.id));
  for (const key of requested) {
    if (!available.has(key)) throw new TargetError(`Unknown or repeated layer id '${key}'. Check slideIndex.`, [], key);
    available.delete(key);
  }
}
function withoutScripts(html: string, inspectActions = false): string {
  const clean = html.replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, "");
  check(!/<\s*\/?\s*script\b/i.test(clean), "Malformed script tag; provide script-free HTML");
  // The inert fragment parser can infer known actions from literal onclick
  // values. Other markup edits have no such step and must discard them here.
  return clean.replace(/<[a-z][\w:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag => {
    const stripped = tag.replace(/(?:\s|\/)(on[\w:-]+|srcdoc)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
      (attr, key) => inspectActions && key.toLowerCase() === "onclick" && !/^<svg\b/i.test(tag) ? attr : "");
    return stripped.replace(/(\s(?:href|data-href|formaction))\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
      (attr, _, d, s, u) => safeHref(decodeHtmlEntities(d ?? s ?? u)) ? attr : "");
  });
}
function dimensionsOf<T extends { w?: number; h?: number; width?: number; height?: number }>(input: T) {
  const { w, h, ...rest } = input;
  if (w !== undefined) rest.width ??= w;
  if (h !== undefined) rest.height ??= h;
  return rest;
}
function styles(input: z.infer<typeof style>, action: z.infer<typeof actionSchema>) {
  const { fill, textColor, ...result } = input ?? {};
  if (fill !== undefined) result.background = fill;
  if (textColor !== undefined) result.color = textColor;
  return { ...result, ...(typeof action === "string" ? { href: action } : action !== undefined ? { interaction: action } : {}) };
}

function edit(c: Layer, changes: Changes, d: z.infer<typeof delta> = {}) {
  const { table, ...p } = dimensionsOf(structuredClone(changes ?? {}));
  // A layer has one click action. Keep both representations in sync when a
  // client sets just href, just interaction, or clears either side of a link.
  const a = p.interaction;
  if (a !== undefined || p.href !== undefined || (p.linkTarget !== undefined && (c.href || c.interaction?.kind === "link"))) {
    const url = a?.kind === "link" ? a.href : a?.kind === "scroll" ? `#${a.targetAnchor}`
      : a ? null : p.href !== undefined ? p.href : a === null ? null : c.href ?? (c.interaction?.kind === "link" ? c.interaction.href : null);
    if (url) {
      const fields = linkFields(url, a?.kind === "link" && a.target ? a.target : p.linkTarget === undefined ? c.linkTarget : p.linkTarget);
      check(fields.href, "Invalid link or section");
      Object.assign(p, fields);
      if (p.interaction?.kind === "scroll" || changes?.linkTarget === null) {
        p.linkTarget = null;
        if (p.interaction?.kind === "link") delete p.interaction.target;
      }
    } else {
      p.href = p.linkTarget = null;
      if (a === undefined && (c.interaction?.kind === "link" || c.interaction?.kind === "scroll")) p.interaction = null;
    }
    if (p.interaction === null && p.interactionId === undefined) p.interactionId = null;
    if (p.interaction !== undefined && p.interaction?.kind !== "toggle" && p.interaction?.kind !== "tab" && !p.flow) p.flow = null;
  }
  check(!table, "Use update_table or set.table on a single table");
  if (p.shadow !== undefined) p.boxShadow = p.shadow;
  if (p.boxShadow !== undefined && changes?.shadow === undefined) p.shadow = null;
  if (p.text !== undefined && c.type !== "html") {
    p.richHtml ??= null;
    p.html ??= null;
  }
  if (p.richHtml !== undefined && changes?.html === undefined && c.type !== "html") p.html = p.richHtml;
  if (p.html !== undefined && changes?.richHtml === undefined) p.richHtml = null;
  if (p.richHtml) p.richHtml = withoutScripts(p.richHtml);
  if (p.html) {
    p.html = withoutScripts(p.html);
    if (c.type === "text" && p.text === undefined) p.text = stripInlineTags(p.html);
  } else if (p.html === undefined && c.type === "text" && c.html) {
    const style = { fontSize: p.fontSize ?? undefined, fontFamily: p.fontFamily ?? undefined, color: p.color ?? undefined };
    p.html = reconcileInlineHtmlStyle(c.html, style, c.fontSize ?? 32, c.text?.length ?? 0);
    if (c.richHtml && p.html !== c.html) p.richHtml = p.html;
  }
  if (p.padding !== undefined) {
    for (const k of ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const) p[k] ??= null;
  }
  if (p.borderRadius !== undefined) p.borderRadiusCss ??= null;
  if (p.border !== undefined) {
    p.borderColor ??= null;
    p.borderWidth ??= null;
    p.borderStyle ??= null;
  }
  const old = { ...c };
  for (const [key, value] of Object.entries(p)) {
    if (value === null) Reflect.deleteProperty(c, key);
    else if (value !== undefined) Reflect.set(c, key, value);
  }
  if (c.flow && p.flow === undefined) c.flow.top += c.y - old.y;
  c.width += d.dw ?? 0;
  c.height += d.dh ?? 0;
  check(c.width > 0 && c.height > 0 && Number.isFinite(c.width + c.height), `Invalid size for ${c.id}`);
  if (c.type === "arrow") {
    const g = arrowGeometry(old);
    for (const k of ["x1", "x2"] as const) if (p[k] === undefined) c[k] = c.x + (g[k] - old.x) * c.width / old.width;
    for (const k of ["y1", "y2"] as const) if (p[k] === undefined) c[k] = c.y + (g[k] - old.y) * c.height / old.height;
    if ([p.x1, p.x2, p.y1, p.y2, p.strokeWidth, p.arrowStyle, p.arrowCurve, p.width, p.height, d.dw, d.dh].some(v => v !== undefined)) {
      Object.assign(c, syncArrowBounds(c));
    }
  }
  move(c, d.dx ?? 0, d.dy ?? 0);
}

// Tags may contain quoted `>` characters. Keep markup, comments and style blocks
// byte-for-byte intact and escape only edited text runs.
const tokens = /<!--[\s\S]*?-->|<(?:script|style)\b[\s\S]*?<\/(?:script|style)\s*>|<(?:[^"'<>]|"[^"]*"|'[^']*')*>|[^<]+/gi;
const escapeText = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function visibleText(markup: string) {
  return markup.replace(tokens, t => /^<br\b/i.test(t) ? "\n" : t.startsWith("<") ? "" : decodeHtmlEntities(t));
}

/** Map unchanged prefix/suffix back to the same runs. For a full rewrite,
 * preserve line breaks and divide the edited part at nearby word boundaries. */
function rewriteMarkup(markup: string, replacement: string) {
  const old = visibleText(markup);
  const value = replacement.replace(/\r\n/g, "\n");
  let start = 0, tail = 0;
  while (start < old.length && old[start] === value[start]) start++;
  while (tail < Math.min(old.length, value.length) - start && old.at(-tail - 1) === value.at(-tail - 1)) tail++;
  let offset = 0, cursor = 0;
  return markup.replace(tokens, token => {
    if (/^<br\b/i.test(token)) {
      offset++;
      if (/\s/.test(value[cursor] ?? "")) cursor++;
      return token;
    }
    if (token.startsWith("<")) return token;
    const part = decodeHtmlEntities(token);
    offset += part.length;
    let end = offset;
    if (offset >= old.length - tail) end += value.length - old.length;
    else if (offset > start) {
      const ratio = (offset - start) / (old.length - tail - start);
      end = start + Math.round(ratio * (value.length - tail - start));
      const breakAt = value.indexOf("\n", cursor);
      if (old[offset] === "\n" && breakAt >= 0) end = breakAt;
      else if (old[offset] === "\n" || /\s/.test(old[offset - 1])) {
        const prev = value.lastIndexOf(" ", end), next = value.indexOf(" ", end);
        if (prev <= cursor && next === -1) end = value.length - tail;
        else end = prev > cursor && (next < 0 || end - prev <= next - end) ? prev : next;
        if (old[offset] !== "\n" && value[end] === " ") end++;
      }
    }
    end = Math.max(cursor, end);
    const text = value.slice(cursor, end);
    cursor = end;
    return text === part ? token : escapeText(text);
  });
}

const isBreak = (t: string) => /^<br\b/i.test(t);
/** Like rewriteMarkup, but the visible text of the result ALWAYS equals the requested text. When the
 * replacement has fewer lines or runs than the original, the first run of each line keeps its formatting
 * and obsolete runs and <br> tags are dropped; extra lines are appended as <br>-separated text. */
function exactRewrite(markup: string, replacement: string) {
  const value = replacement.replace(/\r\n/g, "\n");
  const attempt = rewriteMarkup(markup, value);
  const lines = value.split("\n");
  const breaks = (html: string) => (html.match(tokens) ?? []).filter(isBreak).length;
  if (visibleText(attempt) === value && breaks(attempt) === (value.includes("\n") ? lines.length - 1 : breaks(attempt))) return attempt;
  const parts = markup.match(tokens) ?? [];
  const segments = parts.filter(isBreak).length + 1;
  let segment = 0, filled = -1;
  const out = parts.map(token => {
    if (isBreak(token)) return segment++ < lines.length - 1 ? token : "";
    if (token.startsWith("<") || !/\S/.test(decodeHtmlEntities(token)) || filled === segment) return token.startsWith("<") ? token : "";
    filled = segment;
    const mine = segment === segments - 1 ? lines.slice(segment) : lines.slice(segment, segment + 1);
    return mine.length ? mine.map(escapeText).join("<br>") : "";
  }).join("");
  return visibleText(out) === value ? out : lines.map(escapeText).join("<br>");
}

function replaceText(layers: Layer[], op: Op<"find_replace">, replacements: Replacement[]) {
  requireIds(layers, op.componentIds);
  const pattern = op.regex ? op.find : op.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = "[\\p{L}\\p{N}_]";
  const re = new RegExp(op.wholeWord ? `(?<!${word})(?:${pattern})(?!${word})` : pattern, op.caseSensitive ? "gu" : "giu");
  const changes = [];
  let matches = 0;
  for (const c of layers) {
    if (op.visibleOnly !== false && hiddenByInteraction(c) || op.componentIds && !op.componentIds.includes(c.id)
      || op.groupId && op.groupId !== c.groupId || op.region && !overlapArea(c, op.region)) continue;
    const markup = c.html ?? c.richHtml;
    if (!markup && c.text == null) continue;
    const before = markup ? visibleText(markup) : c.text!;
    const replace = (text: string) => op.regex ? text.replace(re, op.replace) : text.replace(re, () => op.replace);
    let hits = 0;
    for (const _ of before.matchAll(re)) hits++;
    if (!hits) continue;
    matches += hits;
    const after = replace(before);
    // Prefer independent node edits. If a match crosses inline tags, map the
    // replacement onto the original runs rather than dropping their styles.
    let html = markup?.replace(tokens, t => {
      if (t.startsWith("<")) return t;
      const original = decodeHtmlEntities(t), result = replace(original);
      return original === result ? t : escapeText(result);
    });
    if (markup && html && visibleText(html) !== after) html = exactRewrite(markup, after);
    changes.push({ c, before, after, html });
  }
  const ambiguous = !op.all && op.expectedMatches === undefined && op.maxMatches === undefined && changes.length > 1;
  if (ambiguous || op.expectedMatches !== undefined && matches !== op.expectedMatches || op.maxMatches !== undefined && matches > op.maxMatches) {
    throw new TargetError(`Found ${matches} matches across ${changes.length} layers. Narrow componentIds, groupId or region, check expectedMatches/maxMatches or pass all:true.`, changes.map(change => change.c), op.find, matches);
  }
  for (const { c, before, after, html } of changes) {
    if (op.preserveFormatting === false && c.type === "text") edit(c, { text: after });
    else {
      if (html !== undefined) {
        if (c.richHtml !== undefined) c.richHtml = html;
        c.html = html;
      }
      if (c.type !== "html" || !html) c.text = html ? visibleText(html) : after;
    }
    replacements.push({ id: c.id, before, after: html && c.html ? visibleText(c.html) : after, x: c.x, y: c.y });
  }
  return { matches, updated: keys(changes.map(change => change.c)) };
}

function copies(layers: SlideComponent[], dx = 0, dy = 0) {
  // Remap references within this copy only: links to outside layers stay live.
  const ids = new Map(layers.map(c => [c.id, uid(c.type)]));
  const groups = new Map<string, string>();
  const actions = new Map<string, string>();
  const tabs = new Map<string, string>();
  for (const c of layers) {
    if (c.groupId && !groups.has(c.groupId)) groups.set(c.groupId, uid(c.groupId.match(/^grp-(table|ctrl|disclosure|tabs?)\b/)?.[0] ?? "grp"));
    if (c.interactionId && !actions.has(c.interactionId)) actions.set(c.interactionId, uid("action"));
    if (c.tabPanel && !tabs.has(c.tabPanel.tabGroup)) tabs.set(c.tabPanel.tabGroup, uid("tabs"));
  }
  const remap = (key: string) => ids.get(key) ?? key;
  return layers.map(layer => {
    const c = structuredClone(layer);
    c.id = remap(c.id);
    if (c.groupId) c.groupId = groups.get(c.groupId);
    if (c.interactionId) c.interactionId = actions.get(c.interactionId);
    if (c.disclosure) c.disclosure.toggleId = actions.get(c.disclosure.toggleId) ?? remap(c.disclosure.toggleId);
    if (c.flow?.frameIds) c.flow.frameIds = c.flow.frameIds.map(remap);
    const a = c.interaction;
    if (a?.kind === "toggle") a.targetIds = a.targetIds.map(remap);
    if (a?.kind === "tab") {
      a.tabGroup = tabs.get(a.tabGroup) ?? a.tabGroup;
      if (a.panelIds) a.panelIds = a.panelIds.map(remap);
    }
    if (c.tabPanel) c.tabPanel.tabGroup = tabs.get(c.tabPanel.tabGroup)!;
    move(c, dx, dy);
    return c;
  });
}
const keys = (layers: { id: string }[]) => layers.map(c => c.id);

// There is no standalone table type in the editor: a table is a group of editable
// text cells, optionally inside a background container. Do not store a second,
// soon-stale matrix alongside the cells the user edits.
function newTable(key: string, props: NonNullable<Changes>) {
  const { table = [["A", "B"], ["", ""]], x = 0, y = 0, width = 180 * table[0].length,
    height = 54 * table.length, name = "Table", groupId = uid("grp-table"), ...style } = props;
  const cols = table[0].length;
  check(groupId && table.every(r => r.length === cols), "A table needs a group and rectangular rows");
  const w = width / cols, h = height / table.length;
  const cells = table.flatMap((row, r) => row.map((value, col) => {
    const c = defaultComponent("text", x + col * w, y + r * h);
    edit(c, { name: `Cell R${r + 1}C${col + 1}`, width: w, height: h, fontSize: 18, fontWeight: r ? 400 : 700,
      padding: 8, background: r ? "#ffffff" : "#f1f5f9", border: "1px solid #cbd5e1", ...style, groupId, text: String(value) });
    return c;
  }));
  return [{ ...defaultComponent("container", x, y), id: key, width, height, name, groupId, borderRadius: 0 }, ...cells];
}

function tableInfo(slide: Slide, key: string) {
  const group = slide.components.find(c => c.id === key)?.groupId ?? key;
  const members = slide.components.filter(c => c.groupId === group);
  if (!members.length) throw new TargetError(`Unknown table '${key}'; use its groupId or a cell id`, [], key);
  const cells = members.filter(c => c.type === "text" || c.type === "input");
  const info = analyzeTableMembers(cells);
  check(info && (group.startsWith("grp-table") || members.some(c => /^Table\b/.test(c.name))
    || (info.rows.length >= 2 && info.cols.length >= 2)), `Unknown table '${key}'; use its groupId or a cell id`);
  check(info.rows.every(row => row.length === info.cols.length) && info.cells.length === cells.length,
    "Irregular or merged table. Use update_element on individual cell IDs instead.");
  return { ...info, group, members };
}

function updateTable(slide: Slide, op: Op<"update_table">) {
  const { rows, cols, members, cells } = tableInfo(slide, op.id);
  if (op.action === "set_cell" || op.action === "set_cells") {
    const changes = op.action === "set_cell" ? [op] : op.cells;
    check(changes?.length, "set_cells needs cells: [{row,col,value}]");
    const changed = new Set<string>();
    for (const { row, col, value } of changes) {
      check(row != null && col != null && value !== undefined, "Supply row, col and value");
      const c = rows[row]?.[col];
      check(c, `Cell (${row},${col}) outside ${rows.length}×${cols.length} table`);
      edit(c, { text: String(value) });
      changed.add(c.id);
    }
    return { updated: [...changed] };
  }
  const add = op.action.startsWith("add");
  const vertical = op.action.endsWith("row");
  const lines = vertical ? rows : cols;
  const axis = vertical ? "y" : "x";
  const dimension = vertical ? "height" : "width";
  const i = op.index ?? (vertical ? op.row : op.col) ?? lines.length - (add ? 0 : 1);
  check(i < lines.length + Number(add), `Invalid ${op.action} index ${i}`);
  check(add || lines.length > 1, "Cannot remove the last row or column");
  const template = lines[Math.min(i, lines.length - 1)];
  check(!op.values || op.values.length <= template.length, "Too many cell values for this row or column");
  const stride = lines[i + 1] ? lines[i + 1][0][axis] - template[0][axis] : Math.max(...template.map(c => c[dimension]));
  const offset = add ? stride : -stride;
  const changed = lines.slice(add ? i : i + 1).flat();
  const created: SlideComponent[] = [];
  const deleted: SlideComponent[] = [];
  const extras = members.filter(c => !cells.includes(c));
  // Carry cell borders/badges along with their owning cell, not with the frame.
  const children = new Map<SlideComponent, SlideComponent[]>();
  for (const item of extras) {
    const owner = cells.find(c => item.x >= c.x - 1 && item.y >= c.y - 1 && item.x + item.width <= c.x + c.width + 1
      && item.y + item.height <= c.y + c.height + 1 && !/^Table\b/.test(item.name));
    if (owner) {
      const list = children.get(owner) ?? [];
      list.push(item);
      children.set(owner, list);
    } else if (item.type === "container") {
      item[dimension] += offset;
      check(item[dimension] > 0, `Cannot resize table layer ${item.id}`);
    }
  }
  template.forEach((c, j) => {
    const parts = [c, ...(children.get(c) ?? [])];
    if (!add) deleted.push(...parts);
    else {
      const additions = structuredClone(parts);
      for (const part of additions) {
        part.id = uid(part.type);
        if (i === lines.length) part[axis] += stride;
      }
      edit(additions[0], { text: String(op.values?.[j] ?? ""), name: "Cell" });
      created.push(...additions);
    }
  });
  for (const c of changed) {
    c[axis] += offset;
    for (const part of children.get(c) ?? []) part[axis] += offset;
  }
  slide.components = slide.components.filter(c => !deleted.includes(c));
  slide.components.push(...created);
  return { updated: keys([...changed, ...extras.filter(c => !deleted.includes(c))]), created: keys(created), deleted: keys(deleted) };
}

function shift(deck: Deck, slide: Slide, op: ShiftSpec & { adjustPageHeight?: boolean }) {
  requireIds(slide.components, op.excludeIds);
  const updated = shiftRegion(slide, op);
  if (op.adjustPageHeight !== false && deck.mode !== "slide") {
    const bottom = slide.components.reduce((max, c) => Math.max(max, c.y + c.height), 64);
    slide.height = Math.max(bottom, slideSize(deck, slide).height + op.dy);
  }
  return updated;
}

type PlaceOptions = {
  place?: PlaceSpec; x?: number; y?: number; shiftBelow?: boolean; autoShiftBelow?: boolean; gap?: number; xRange?: [number, number];
  reflowMode?: "auto" | "full_width" | "column"; anchorIds?: string[]; ownerId?: string;
};
function placeLayers(deck: Deck, slide: Slide, items: SlideComponent[], origin: Bounds, spec: PlaceOptions) {
  const { width, height } = origin;
  const place = spec.place;
  const auto = spec.autoShiftBelow ?? place?.autoShiftBelow;
  const reflow = spec.shiftBelow || auto && (!place || ["below", "inside_top", "inside_bottom"].includes(place.position));
  const existing = new Set(slide.components);
  const excluded = keys(items.filter(c => existing.has(c)));
  const size = slideSize(deck, slide);
  const report = (r: PlacementReport) => {
    const id = spec.ownerId ?? items[0]?.id ?? "?";
    scratch().placements.push({ id, ...r });
    if (r.fallback) scratch().warnings.push(`Placement fallback for ${id}: requested ${r.requested} but landed ${r.actual}. ${r.reason ?? ""}`.trim());
  };
  const { x, y } = place ? resolvePlacement({ ...slide, ...size }, { width, height },
    { ...place, autoShiftBelow: reflow }, excluded, deck.mode === "slide" ? size.height : Infinity, report)
    : { x: spec.x ?? origin.x, y: spec.y ?? origin.y };
  const gap = spec.gap ?? place?.gap ?? (spec.shiftBelow ? 24 : 12);
  const mode = spec.reflowMode ?? "auto";
  const fullWidth = mode === "full_width" || mode === "auto" && width >= 0.55 * size.width;
  const anchors = spec.anchorIds ?? (place ? (Array.isArray(place.relativeTo) ? place.relativeTo : [place.relativeTo]) : []);
  const updated = reflow ? shift(deck, slide, { fromY: place?.position === "below" ? y - (place.gap ?? 12) : y,
    dy: height + gap, xRange: fullWidth ? undefined : spec.xRange ?? [x, x + width], fullWidth, straddle: true, growFrames: true,
    anchorIds: anchors, excludeIds: excluded }) : [];
  for (const id of updated) scratch().incidental.add(id);
  if (place?.position === "replace" && place.replaceTarget) {
    const mine = new Set(items);
    const refs = new Set(slide.components.filter(c => !mine.has(c) && anchors.some(key => c.id === key || c.groupId === key)));
    for (const unit of peerSets(slide.components)) if (unit.some(c => refs.has(c))) unit.forEach(c => { if (!mine.has(c)) refs.add(c); });
    slide.components = slide.components.filter(c => !refs.has(c));
    scratch().deleted.push(...keys([...refs]));
  }
  for (const c of items) move(c, x - origin.x, y - origin.y);
  if (deck.mode !== "slide" && y + height > size.height) slide.height = y + height;
  if (place && ["right_of", "left_of", "below", "above"].includes(place.position)) {
    surfaceCheck(slide, items, anchors, spec.ownerId ?? items[0]?.id ?? "?", place.position);
  }
  return updated;
}

const transparentPaint = /^(transparent|none|rgba\([^)]*,\s*0(\.0+)?\)|hsla\([^)]*,\s*0(\.0+)?\))$/i;
/**
 * A directional place can be geometrically honoured yet land on a different
 * painted panel than its anchor (e.g. a button "right of" Start that ends up
 * on the neighbouring card). Overlap detection ignores backgrounds, so report
 * it explicitly instead of silently hiding a visual collision.
 */
function surfaceCheck(slide: Slide, items: SlideComponent[], anchors: string[], id: string, position: string) {
  const mine = new Set(items);
  const refs = slide.components.filter(c => !mine.has(c) && anchors.some(key => c.id === key || c.groupId === key));
  const shown = items.filter(c => !hiddenByInteraction(c));
  if (!refs.length || !shown.length) return;
  const anchorBox = bounds(refs), box = bounds(shown);
  const area = box.width * box.height;
  const painted = slide.components.filter(c => !mine.has(c) && !refs.includes(c) && !hiddenByInteraction(c) && c.type === "container"
    && ((c.background && !transparentPaint.test(c.background.trim())) || c.border || c.borderWidth || c.boxShadow));
  for (const panel of painted) {
    const under = overlapArea(panel, box);
    if (!under || overlapArea(panel, anchorBox) > 0) continue;
    const how = under >= area - 1 ? "landed on top of" : "straddles the edge of";
    const reason = `${how} the "${panel.id}" panel (${Math.round(panel.x)},${Math.round(panel.y)} ${Math.round(panel.width)}×${Math.round(panel.height)}), which its anchor is not on`;
    const entry = [...scratch().placements].reverse().find(p => p.id === id);
    if (entry) entry.reason = reason;
    scratch().warnings.push(`Placement surface for ${id}: ${position} was honoured but it ${reason}. Check it with snapshot_canvas, or choose another position, a smaller size or below with autoShiftBelow.`);
    return;
  }
}

function remapAnchors(slide: Slide, layers: SlideComponent[]) {
  const names = (c: SlideComponent) => [...(c.anchorId ? [c.anchorId] : []), ...(c.anchorAliases ?? [])];
  const taken = new Set(slide.components.flatMap(names));
  const local = new Set(layers.flatMap(names));
  const renamed = new Map<string, string>();
  for (const name of local) if (taken.has(name)) {
    let i = 2;
    while (taken.has(`${name}-${i}`) || local.has(`${name}-${i}`)) i++;
    renamed.set(name, `${name}-${i}`);
    taken.add(`${name}-${i}`);
  }
  const remap = (name: string) => renamed.get(name) ?? name;
  const link = (href: string) => href.startsWith("#") ? `#${remap(href.slice(1))}` : href;
  for (const c of layers) {
    if (c.anchorId) c.anchorId = remap(c.anchorId);
    if (c.anchorAliases) c.anchorAliases = c.anchorAliases.map(remap);
    if (c.href) c.href = link(c.href);
    if (c.interaction?.kind === "scroll") c.interaction.targetAnchor = remap(c.interaction.targetAnchor);
    if (c.interaction?.kind === "link") c.interaction.href = link(c.interaction.href);
    if (c.html) c.html = c.html.replace(/(\bhref\s*=\s*["'])#([^"']+)(["'])/gi, (_, prefix, name, quote) => `${prefix}#${remap(name)}${quote}`);
  }
}

type BlockSource = { html?: string; compiledBlock?: CompiledHtmlBlock; width?: number; maxWidth?: number; height?: number; groupId?: string };
/** Parse (or take the precompiled) block and return its layers, local origin and size. Nothing is placed yet. */
function buildBlock(deck: Deck, slide: Slide, op: BlockSource) {
  const compiled = op.compiledBlock;
  let parsed: Deck | undefined;
  if (!compiled) {
    const html = withoutScripts(op.html ?? "", true).trim();
    check(html, "Supply a nonempty script-free block or compiledBlock");
    const width = op.width ?? slideSize(deck, slide).width;
    parsed = htmlToDeck(`<body style="width:${width}px"><div style="position:absolute;left:0;top:0;width:${width}px;${op.height ? `height:${op.height}px` : ""}">${html}</div></body>`);
    check(parsed.slides.length === 1, "Insert one HTML fragment, not multiple slides");
  }
  const layers = copies(compiled?.components ?? parsed!.slides[0].components);
  check(layers.length, "Block has no visible content");
  for (const c of layers) {
    if (c.html) c.html = withoutScripts(c.html);
    if (op.groupId && !c.groupId) c.groupId = op.groupId;
  }
  remapAnchors(slide, layers);
  // Browser output includes painted frames and hidden panels in its origin.
  // Do not rebase it a second time against just the foreground text.
  const box = compiled ? bounds(layers) : normalizeBlockOrigin(layers);
  if (compiled) {
    box.width = compiled.width;
    box.height = compiled.height;
  }
  box.height = Math.max(box.height, op.height ?? 0);
  box.width = Math.max(box.width, Math.min(op.width ?? 0, op.maxWidth ?? Infinity));
  for (const c of layers) scratch().measured.add(c.id);
  return { layers, box, parsed, compiled };
}
function commitBlock(deck: Deck, { parsed, compiled }: ReturnType<typeof buildBlock>) {
  if (parsed?.fontCss && !deck.fontCss?.includes(parsed.fontCss)) {
    deck.fontCss = normalizeFontCssOrder([deck.fontCss, parsed.fontCss].filter(Boolean).join("\n"));
  }
  if (compiled?.fontUrls?.length) deck.customFontUrls = [...new Set([...(deck.customFontUrls ?? []), ...compiled.fontUrls])];
}

function insertBlock(deck: Deck, slide: Slide, op: Omit<Op<"insert_html_block">, "op">, extra: Pick<PlaceOptions, "anchorIds"> = {}) {
  const built = buildBlock(deck, slide, op);
  const { layers, box } = built;
  const updated = placeLayers(deck, slide, layers, box, { ...op, ...extra, ownerId: layers[0].id });
  slide.components.push(...layers);
  commitBlock(deck, built);
  const deleted = takeDeleted();
  return { created: keys(layers), updated, ...(deleted.length ? { deleted } : {}), blockHeight: box.height };
}

/** Find the anchor section: a layer id, a group id, or the whole structural unit(s) they belong to. */
function sectionBounds(slide: Slide, key: string) {
  const refs = slide.components.filter(c => c.id === key || c.groupId === key);
  if (!refs.length) throw new TargetError(`Unknown section anchor '${key}'. Use a layer id or groupId on this slide.`, [], key);
  const units = peerSets(slide.components).filter(g => g.some(c => refs.includes(c)));
  return bounds(units.flat().filter(c => !hiddenByInteraction(c)).concat(refs.filter(c => !hiddenByInteraction(c))));
}

function insertSection(deck: Deck, slide: Slide, op: Op<"insert_section">) {
  check(op.html || op.compiledBlock, "Supply html or compiledBlock");
  check([op.y, op.below, op.above].filter(v => v !== undefined).length <= 1, "Supply at most one of y, below or above");
  const size = slideSize(deck, slide);
  const key = op.below ?? op.above;
  let y: number;
  if (op.y !== undefined) y = op.y;
  else if (key) {
    const box = sectionBounds(slide, key);
    y = op.below ? box.y + box.height : box.y;
  } else y = slide.components.reduce((n, c) => hiddenByInteraction(c) ? n : Math.max(n, c.y + c.height), 0);
  const { op: _, slideIndex, below, above, ...block } = op;
  return insertBlock(deck, slide, { ...block, x: 0, y, width: op.width ?? size.width, shiftBelow: true, gap: op.gap ?? 0,
    reflowMode: "full_width" }, { anchorIds: key ? [key] : [] });
}

function replaceSection(deck: Deck, slide: Slide, op: Op<"replace_section">) {
  check(op.html || op.compiledBlock, "Supply html or compiledBlock");
  const size = slideSize(deck, slide);
  const live = slide.components;
  let section: SlideComponent[], top: number, base: number, x: number, width: number, groupId = op.newGroupId ?? op.groupId;
  const unitsOf = (picked: SlideComponent[]) => peerSets(live).filter(g => g.some(c => picked.includes(c))).flat();
  if (op.componentIds || op.groupId) {
    check(!(op.componentIds && op.groupId), "Supply only one of componentIds or groupId");
    requireIds(live, op.componentIds);
    const picked = live.filter(c => op.componentIds ? op.componentIds.includes(c.id) : c.groupId === op.groupId);
    check(picked.length, `Unknown groupId '${op.groupId}'`);
    section = unitsOf(picked);
    const box = bounds(section.filter(c => !hiddenByInteraction(c)).concat(picked));
    ({ y: top, x, width } = box);
    base = box.y + box.height;
  } else {
    check(op.yStart !== undefined && op.yEnd !== undefined && op.yEnd > op.yStart, "Supply componentIds, groupId or yStart < yEnd");
    section = peerSets(live).filter(g => g.every(c => c.y >= op.yStart! - 1 && c.y + c.height <= op.yEnd! + 1)).flat();
    check(section.length, `No complete layers between y=${op.yStart} and y=${op.yEnd}`);
    ({ yStart: top, yEnd: base } = op as { yStart: number; yEnd: number });
    x = 0; width = size.width;
  }
  const index = Math.min(...section.map(c => live.indexOf(c)));
  const gone = new Set(section);
  slide.components = live.filter(c => !gone.has(c));
  const built = buildBlock(deck, slide, { ...op, groupId, width: op.width ?? width });
  const { layers, box } = built;
  const delta = box.height - (base - top);
  const updated = delta === 0 ? [] : shift(deck, slide, { fromY: base - 2, dy: delta, fullWidth: true, growFrames: true });
  for (const id of updated) scratch().incidental.add(id);
  for (const c of layers) move(c, x - box.x, top - box.y);
  if (deck.mode !== "slide" && top + box.height > slideSize(deck, slide).height) slide.height = top + box.height;
  insert(slide.components, layers, Math.min(index, slide.components.length));
  commitBlock(deck, built);
  return { created: keys(layers), deleted: keys(section), updated, blockHeight: box.height, ...(groupId ? { groupId } : {}) };
}

/** Composite sources (a label on a pill) lend the pill's paint and the label's type. */
function styleSource(deck: Deck, key: string) {
  const source = resolveSelector(deck.slides, {}, key);
  const slide = deck.slides.find(s => s.components.includes(source))!;
  if (source.background) return { source };
  const unit = peerSets(slide.components).find(g => g.includes(source)) ?? [source];
  const cx = source.x + source.width / 2, cy = source.y + source.height / 2;
  const sourceArea = source.width * source.height;
  const pill = [...unit, ...slide.components].filter((o, i, all) => all.indexOf(o) === i && o !== source && !hiddenByInteraction(o)
    && (o.background || o.border || o.borderWidth) && o.x <= cx && o.y <= cy && o.x + o.width >= cx && o.y + o.height >= cy
    && (unit.includes(o) || (o.type === "container" && o.width * o.height <= 8 * sourceArea)))
    .sort((a, b) => a.width * a.height - b.width * b.height)[0];
  return { source, pill };
}
const PILL_KEYS = ["background", "border", "borderWidth", "borderStyle", "borderColor", "borderRadius", "borderRadiusCss", "boxShadow"];

function addElement(deck: Deck, slide: Slide, op: Op<"add_element">) {
  const { op: _, slideIndex, element, index, ...top } = op;
  const { type, kind, id, style: look, action, matchStyleFrom, place, reflowMode: reflow, ...input } = { ...element, ...top };
  const tag = kind ?? type;
  check(tag, "Supply kind or element.type");
  check(!id || !deck.slides.some(s => s.components.some(c => c.id === id)), `Layer id '${id}' already exists`);
  const c = tag === "button" ? buttonPreset() : defaultComponent(tag === "box" || tag === "table" ? "container" : tag, 0, 0);
  if (id) c.id = id;
  const inherited: NonNullable<Changes> = {};
  if (matchStyleFrom) {
    const { source, pill } = styleSource(deck, matchStyleFrom);
    for (const k of Object.keys(style.unwrap().shape)) {
      if (tag === "button" && ["textAlign", "verticalAlign", "whiteSpace"].includes(k)) continue;
      if (Object.hasOwn(source, k) && !(pill && PILL_KEYS.includes(k) && Reflect.get(source, k) == null)) Reflect.set(inherited, k, Reflect.get(source, k));
      else if (pill && PILL_KEYS.includes(k) && Object.hasOwn(pill, k)) Reflect.set(inherited, k, Reflect.get(pill, k));
    }
  }
  const props = { ...inherited, ...dimensionsOf(input), ...styles(look, action) };
  const added = tag === "table" ? newTable(c.id, props) : [c];
  if (tag !== "table") edit(c, props);
  if (tag === "button") {
    const font = c.fontSize ?? 20, pad = c.padding ?? 12;
    c.width = props.width ?? Math.ceil(Math.max(72, Array.from(c.text ?? "").length * font * 0.62 + (c.paddingLeft ?? pad) + (c.paddingRight ?? pad) + 12));
    c.height = props.height ?? Math.ceil(font * 1.4 + (c.paddingTop ?? pad) + (c.paddingBottom ?? pad));
    if (props.borderRadius === undefined) c.borderRadius = c.height / 2;
  }
  const updated = place ? placeLayers(deck, slide, added, bounds(added), { place, reflowMode: reflow, ownerId: c.id }) : [];
  insert(slide.components, added, index);
  const deleted = takeDeleted();
  return { created: keys(added), groupId: added[0].groupId, ...(updated.length ? { updated } : {}), ...(deleted.length ? { deleted } : {}) };
}

/** Align and distribute whole structural units (tables, buttons, widgets, groups), never their cells. */
function arrange(slide: Slide, op: Op<"align_elements" | "distribute_elements">) {
  requireIds(slide.components, op.ids);
  const items = slide.components.filter(c => op.ids ? op.ids.includes(c.id) : op.op === "align_elements" && op.groupId && c.groupId === op.groupId);
  check(items.length >= 2 || (items.length === 1 && peerSets(slide.components).some(g => g.includes(items[0]) && g.length > 1)),
    "Supply at least two layer ids or a group containing two or more layers");
  const align = op.op === "align_elements" ? op.alignment : undefined;
  const horizontal = op.op === "distribute_elements" ? op.axis === "horizontal" : ["left", "right", "center"].includes(op.alignment);
  const axis = horizontal ? "x" : "y", dimension = horizontal ? "width" : "height";
  const picked = new Set(items);
  let units = peerSets(slide.components).filter(g => g.some(c => picked.has(c)));
  if (units.length === 1) {
    const [unit] = units;
    const cells = unit.filter(c => c.type === "text" || c.type === "input");
    const grid = analyzeTableMembers(cells);
    const structural = (grid && grid.rows.length >= 2 && grid.cols.length >= 2 && grid.cells.length === cells.length
      && grid.rows.every(row => row.length === grid.cols.length))
      || unit.some(c => c.interactionId || c.disclosure || c.tabPanel || c.interaction?.kind === "toggle" || c.interaction?.kind === "tab");
    if (structural) {
      scratch().warnings.push(`${op.op}: the selection is a single table, button or widget (${unit.length} layers), so it was left as it is. Select two or more separate items, or move it with move_element.`);
      return { updated: [] as string[] };
    }
    units = items.map(c => [c]);
  }
  const live = (g: SlideComponent[]) => bounds(g.filter(c => !hiddenByInteraction(c)).length ? g.filter(c => !hiddenByInteraction(c)) : g);
  const boxes = units.map(g => ({ g, b: live(g) })).sort((a, b) => a.b[axis] - b.b[axis]);
  const box = bounds(boxes.map(u => u.b));
  const gap = op.op === "distribute_elements" ? op.gap ?? (box[dimension] - boxes.reduce((n, u) => n + u.b[dimension], 0)) / (boxes.length - 1) : 0;
  const factor = align === "center" || align === "middle" ? 0.5 : align === "right" || align === "bottom" ? 1 : 0;
  let cursor = box[axis];
  for (const { g, b } of boxes) {
    const offset = (align ? box[axis] + factor * (box[dimension] - b[dimension]) : cursor) - b[axis];
    for (const c of g) move(c, horizontal ? offset : 0, horizontal ? 0 : offset);
    cursor += b[dimension] + gap;
  }
  return { updated: keys(units.flat()) };
}

const isWidgetPart = (c: SlideComponent) => !!(c.disclosure || c.tabPanel || c.interaction?.kind === "toggle" || c.interaction?.kind === "tab");
/** Add the summary/panels/tab bar and exclusive flow frame that belong to any selected widget layer. */
function withWidgetParts(layers: SlideComponent[], selection: SlideComponent[]) {
  const picked = new Set(selection);
  if (!selection.some(isWidgetPart)) return selection;
  for (const unit of peerSets(layers)) {
    if (!unit.some(c => picked.has(c) && isWidgetPart(c))) continue;
    const frames = new Set(unit.flatMap(c => c.flow?.frameIds ?? []));
    for (const c of unit) if (isWidgetPart(c) || c.interactionId || frames.has(c.id) || (c.type === "container" && !c.groupId)) picked.add(c);
  }
  return layers.filter(c => picked.has(c));
}

function reorder(slide: Slide, selection: SlideComponent[], op: Op<"reorder_elements">) {
  const list = slide.components;
  const chosen = new Set(selection);
  if (op.action === "bring_forward" || op.action === "send_backward") {
    const step = op.action === "bring_forward" ? 1 : -1;
    for (let i = step === 1 ? list.length - 2 : 1; i >= 0 && i < list.length; i -= step) {
      if (chosen.has(list[i]) && !chosen.has(list[i + step])) [list[i], list[i + step]] = [list[i + step], list[i]];
    }
  } else {
    const rest = list.filter(c => !chosen.has(c));
    const i = op.action === "move_to" ? op.index : op.action === "send_to_back" ? 0 : rest.length;
    check(i !== undefined, "move_to requires index");
    insert(rest, selection, i);
    slide.components = rest;
  }
}

function singleTarget(deck: Deck, op: Op<"move_element" | "update_element">) {
  check(op.id || op.selector, "Supply id or selector");
  check(op.slideIndex == null || op.selector?.slideIndex == null || op.slideIndex === op.selector.slideIndex, "Conflicting slideIndex values");
  const c = resolveSelector(deck.slides, { ...op.selector, slideIndex: op.slideIndex ?? op.selector?.slideIndex }, op.id);
  const slide = deck.slides.find(s => s.components.includes(c))!;
  const peers = op.includeGroup === false ? [c] : peerSets(slide.components).find(group => group.includes(c))!;
  return { c, slide, peers };
}

function moveElement(deck: Deck, op: Op<"move_element">) {
  check(op.place || [op.x, op.y, op.dx, op.dy].some(n => n !== undefined), "Supply x/y, dx/dy or place");
  let slide: Slide, peers: SlideComponent[], origin: Bounds, singleOwner: string | undefined;
  if (op.groupId) {
    check(!op.selector && !op.id, "Supply only one of groupId, selector or id");
    const pages = deck.slides.filter((s, i) => (op.slideIndex == null || i === op.slideIndex) && s.components.some(c => c.groupId === op.groupId));
    if (pages.length !== 1) throw new TargetError("Unknown or ambiguous groupId; check slideIndex", [], op.groupId);
    slide = pages[0];
    peers = peerSets(slide.components).find(group => group.some(c => c.groupId === op.groupId))!;
    origin = bounds(peers);
  } else {
    const target = singleTarget(deck, op);
    ({ slide, peers } = target);
    singleOwner = target.c.id;
    origin = op.place ? bounds(peers) : target.c;
  }
  const dx = (op.x ?? origin.x) - origin.x + (op.dx ?? 0);
  const dy = (op.y ?? origin.y) - origin.y + (op.dy ?? 0);
  const owner = op.id ?? (op.groupId ? undefined : singleOwner);
  const shifted = op.place ? placeLayers(deck, slide, peers, origin, { ...op, ownerId: owner }) : [];
  if (!op.place) for (const c of peers) move(c, dx, dy);
  const deleted = takeDeleted();
  return { updated: [...keys(peers), ...shifted], ...(deleted.length ? { deleted } : {}) };
}

function updateProps(op: Op<"update_element">, c: Layer) {
  const { op: _, slideIndex, id, selector, place, includeGroup, dx, dy, delta, style, action, set,
    replaceText, preserveFormatting, ...aliases } = op;
  const changes: NonNullable<Changes> = { ...dimensionsOf(set ?? {}), ...dimensionsOf(aliases), ...styles(style, action) };
  const d = { ...delta, dx: dx ?? delta?.dx, dy: dy ?? delta?.dy };
  check(place || replaceText || Object.keys(changes).length || Object.values(d).some(n => n !== undefined), "Provide set, delta or an edit");
  if (preserveFormatting && typeof changes.text === "string" && changes.html === undefined && changes.richHtml === undefined && (c.html || c.richHtml)) {
    changes.html = exactRewrite(c.html ?? c.richHtml!, changes.text);
    changes.text = visibleText(changes.html);
    if (c.richHtml !== undefined) changes.richHtml = changes.html;
  }
  return { changes, d };
}

function applyOne(deck: Deck, op: PatchOp, replacements: Replacement[]): Omit<PatchSummary, "op"> {
  const pageIndex = "slideIndex" in op ? op.slideIndex : undefined;
  const slide = at(deck, pageIndex);
  const layers = slide.components;
  const scope = () => pageIndex === undefined ? deck.slides.flatMap(s => s.components) : layers;
  switch (op.op) {
    case "update_deck":
      check(op.title !== undefined || op.mode, "Supply title or mode");
      if (op.title) deck.title = op.title;
      if (op.mode) deck.mode = op.mode;
      return { updated: deck.id ? [deck.id] : [] };
    case "add_slide": {
      const { op: _, index, ...props } = op;
      const newPage = { ...emptySlide(`Slide ${(index ?? deck.slides.length) + 1}`), ...props };
      insert(deck.slides, [newPage], index);
      return { created: [newPage.id] };
    }
    case "update_slide": {
      const { op: _, slideIndex, ...props } = op;
      check(Object.keys(props).length, "Supply name, background, width or height");
      Object.assign(slide, props);
      return { updated: [slide.id] };
    }
    case "delete_slide":
      check(deck.slides.length > 1, "Cannot delete the last slide");
      deck.slides.splice(op.slideIndex, 1);
      return { deleted: [slide.id, ...keys(layers)] };
    case "duplicate_slide": {
      const copy = { ...structuredClone(slide), id: uid("slide"), name: op.name ?? `${slide.name} copy`, components: copies(layers) };
      insert(deck.slides, [copy], op.index ?? (pageIndex ?? 0) + 1);
      return { created: [copy.id, ...keys(copy.components)] };
    }
    case "reorder_slides":
      check(op.order.length === deck.slides.length && new Set(op.order).size === op.order.length, "Supply every slide index exactly once");
      deck.slides = op.order.map(i => at(deck, i));
      return { updated: keys(deck.slides) };
    case "add_element": return addElement(deck, slide, op);
    case "move_element": return moveElement(deck, op);
    case "align_elements":
    case "distribute_elements": return arrange(slide, op);
    case "insert_html_block": return insertBlock(deck, slide, op);
    case "insert_section": return insertSection(deck, slide, op);
    case "replace_section": return replaceSection(deck, slide, op);
    case "shift_region": return { updated: shift(deck, slide, op) };
    case "find_replace": return replaceText(scope(), op, replacements);
    case "update_table": return updateTable(slide, op);
    case "update_element":
    case "bulk_update": {
      const single = op.op === "update_element" ? singleTarget(deck, op) : undefined;
      const all = single?.slide.components ?? scope();
      const where: Filter = op.op === "bulk_update" ? op.where : { ids: [single!.c.id] };
      requireIds(all, where.ids);
      if (where.groupId) check(all.some(c => c.groupId === where.groupId), `Unknown groupId '${where.groupId}'`);
      const chosen = all.filter(c => matchesLayer(c, where));
      const { changes, d } = op.op === "update_element" ? updateProps(op, chosen[0]) : { changes: op.set ?? {}, d: op.delta };
      if (op.op === "bulk_update") check(Object.keys(changes).length || Object.keys(d ?? {}).length, "Provide set or delta");
      const { table, ...props } = changes;
      const updated = new Set<string>();
      let matches: number | undefined;
      if (op.op === "update_element" && op.replaceText) {
        matches = replaceText(chosen, { op: "find_replace", ...op.replaceText, visibleOnly: false }, replacements).matches;
        check(matches, "replaceText found no text on the selected layer");
      }
      if (table) {
        check(op.op === "update_element", "Use update_table on one table at a time");
        const target = deck.slides.find(s => s.components.includes(chosen[0]))!;
        const info = tableInfo(target, chosen[0].id);
        check(table.length === info.rows.length && table.every(r => r.length === info.cols.length), "Use update_table for row/column changes");
        table.forEach((row, r) => row.forEach((v, col) => {
          const cell = info.rows[r][col];
          if (cell.text !== String(v)) {
            edit(cell, { text: String(v) });
            updated.add(cell.id);
          }
        }));
      }
      // A painted button can span a frame, label and icon. Apply only its
      // click behavior to peers; never copy the label or geometry onto them.
      const { href, linkTarget, interaction } = props;
      if (props.interactionId === undefined && (href !== undefined || linkTarget !== undefined || interaction !== undefined)) {
        const shared = new Set(chosen.map(c => c.interactionId).filter(Boolean));
        const direct = new Set(chosen);
        for (const c of all) if (shared.has(c.interactionId) && !direct.has(c)) {
          edit(c, { href, linkTarget, interaction });
          updated.add(c.id);
        }
      }
      for (const c of chosen) {
        const prior = c.interaction;
        if ((interaction?.kind === "toggle" && prior?.kind === "toggle" && interaction.open !== undefined && interaction.open !== prior.open) ||
            (interaction?.kind === "tab" && prior?.kind === "tab" && interaction.active && !prior.active)) {
          changePanel(deck.slides.find(s => s.components.includes(c))!, c);
        }
        const { x, y } = c;
        edit(c, props, d);
        updated.add(c.id);
        if (single && (c.x !== x || c.y !== y)) for (const peer of single.peers) if (peer !== c) {
          move(peer, c.x - x, c.y - y);
          updated.add(peer.id);
        }
      }
      if (single && op.op === "update_element" && op.place) {
        const shifted = placeLayers(deck, single.slide, single.peers, bounds(single.peers), { ...op, ownerId: single.c.id });
        for (const id of [...shifted, ...keys(single.peers)]) updated.add(id);
      }
      const deleted = takeDeleted();
      return { updated: [...updated], ...(deleted.length ? { deleted } : {}), ...(matches === undefined ? {} : { matches }) };
    }
    case "delete_elements":
    case "duplicate_elements":
    case "reorder_elements":
    case "group_elements":
    case "ungroup_elements": {
      requireIds(layers, op.ids);
      const filter = op.op === "delete_elements" || op.op === "ungroup_elements" ? op : { ids: op.ids };
      check(op.ids || ("groupId" in op && op.groupId) || ("region" in op && op.region), "Supply ids, groupId or region");
      let selection = layers.filter(c => matchesLayer(c, filter));
      check(selection.length, "No matching layers on this slide; check ids, groupId or region");
      // A disclosure or tab bar is one thing: never orphan its panels, or leave an empty frame behind.
      if (op.op === "delete_elements" || op.op === "duplicate_elements") selection = withWidgetParts(layers, selection);
      if (op.op === "delete_elements") {
        slide.components = layers.filter(c => !selection.includes(c));
        return { deleted: keys(selection) };
      }
      if (op.op === "duplicate_elements") {
        const added = copies(selection, op.dx ?? 24, op.dy ?? 24);
        if (op.set) for (const c of added) edit(c, op.set);
        at(deck, op.targetSlideIndex ?? pageIndex).components.push(...added);
        return { created: keys(added) };
      }
      if (op.op === "reorder_elements") reorder(slide, selection, op);
      else if (op.op === "group_elements") {
        const groupId = op.groupId ?? uid("grp");
        for (const c of selection) c.groupId = groupId;
        return { updated: keys(selection), groupId };
      } else for (const c of selection) delete c.groupId;
      return { updated: keys(selection) };
    }
  }
}

export class PatchOperationError extends Error {
  constructor(message: string, readonly opIndex: number) { super(message); }
}

const MAX_ELEMENTS = 40;
const MAX_WARNINGS = 30;

/** Pure transaction: the caller saves once, only after every operation succeeds.
 * The input deck is never mutated, and `revision` is never touched. */
export function applyCanvasPatch(deck: Deck, ops: PatchOp[], options: ApplyPatchOptions = {}): PatchResult {
  const replacements: Replacement[] = [];
  const validated = patchOpsSchema.parse(ops);
  const patched = structuredClone(deck);
  const outer = context;
  const run: Context = context = { warnings: [], placements: [], incidental: new Set(), measured: new Set(), deleted: [] };
  let results: PatchSummary[];
  try {
    results = validated.map((op, i) => {
      try {
        const summary = applyOne(patched, op, replacements);
        if (op.op === "find_replace" && !summary.matches) run.warnings.push(`ops[${i}] find_replace matched nothing for ${JSON.stringify(op.find)}; no text was changed.`);
        return { op: op.op, ...summary };
      } catch (e) {
        const msg = `ops[${i}] ${op.op}: ${e instanceof Error ? e.message : String(e)}`;
        if (e instanceof TargetError) { e.message = msg; e.opIndex = i; throw e; }
        throw new PatchOperationError(msg, i);
      }
    });
  } finally {
    context = outer;
  }
  const dryRun = options.dryRun === true;
  const base = { dryRun, revision: deck.revision, placements: run.placements };
  const slidesBefore = JSON.stringify(deck.slides);
  const slidesChanged = JSON.stringify(patched.slides) !== slidesBefore;
  if (!slidesChanged && JSON.stringify(patched) === JSON.stringify(deck)) {
    return { ...base, deck: patched, results, elements: [], overlaps: [], matches: replacements, warnings: [...run.warnings, "No changes were made."],
      noOp: true, editedLayerIds: [], deletedLayerIds: [], affectedCount: 0, totalAffectedElements: 0, truncated: false };
  }
  if (validated.some(op => ("set" in op && op.set?.fontFamily) || (op.op === "add_element" || op.op === "insert_html_block" || op.op === "insert_section" || op.op === "replace_section" || op.op === "update_element" && op.style?.fontFamily))) {
    ensureDeckFontImports(patched);
  }
  // Metadata-only edits (title, mode) keep the richer browser-flattenable source.
  if (slidesChanged) delete patched.rawHtml;
  // Describe final positions once, after later operations (including slide
  // reorder, panel reflow and deletes) have settled.
  const before = new Map(deck.slides.flatMap(s => s.components.map(c => [c.id, c] as const)));
  const after = new Set(patched.slides.flatMap(s => s.components.map(c => c.id)));
  const created = new Set(results.flatMap(r => r.created ?? []).filter(key => after.has(key)));
  const touched = new Set(results.flatMap(r => [...(r.created ?? []), ...(r.updated ?? [])]).filter(key => after.has(key)));
  const deletedIds = [...new Set(results.flatMap(r => r.deleted ?? []).filter(key => before.has(key) && !after.has(key)))];
  const direct = new Set([...touched].filter(key => !run.incidental.has(key) || created.has(key)));
  const ranked: Array<{ c: SlideComponent; slideIndex: number; rank: number }> = [];
  const overlaps: OverlapWarning[] = [], warnings = [...run.warnings];
  const outOfBounds: string[] = [];
  patched.slides.forEach((slide, slideIndex) => {
    const moved: string[] = [];
    const size = slideSize(patched, slide);
    for (const c of slide.components) {
      const prior = before.get(c.id);
      const changed = !prior || c.x !== prior.x || c.y !== prior.y || c.width !== prior.width || c.height !== prior.height;
      if (changed) moved.push(c.id);
      if (changed || touched.has(c.id) || c.hidden !== prior?.hidden) {
        ranked.push({ c, slideIndex, rank: created.has(c.id) || direct.has(c.id) ? 0 : 1 });
      }
      if ((changed || touched.has(c.id)) && !hiddenByInteraction(c)) {
        const side = c.x < -0.5 ? `left edge ${Math.round(c.x)} < 0` : c.x + c.width > size.width + 0.5 ? `right edge ${Math.round(c.x + c.width)} > page width ${size.width}` : "";
        const vertical = patched.mode === "slide" ? (c.y < -0.5 ? `top edge ${Math.round(c.y)} < 0` : c.y + c.height > size.height + 0.5 ? `bottom edge ${Math.round(c.y + c.height)} > slide height ${size.height}` : "") : "";
        if (side || vertical) outOfBounds.push(`Out of bounds: "${c.id}" on slide ${slideIndex} — ${[side, vertical].filter(Boolean).join(", ")}.`);
      }
      if (direct.has(c.id)) for (const w of textQualityWarnings({ ...slide, ...size }, c)) {
        if (w.kind === "overflow" && run.measured.has(c.id)) continue;
        warnings.push(w.message);
      }
    }
    if (moved.length && overlaps.length < 12) overlaps.push(...detectOverlaps({ ...slide, ...size }, moved).slice(0, 12 - overlaps.length));
  });
  warnings.push(...outOfBounds.slice(0, 8));
  if (outOfBounds.length > 8) warnings.push(`…and ${outOfBounds.length - 8} more out-of-bounds layers.`);
  ranked.sort((a, b) => a.rank - b.rank);
  const elements = ranked.slice(0, MAX_ELEMENTS).map(({ c, slideIndex }) => ({ ...describeLayer(c), slideIndex }));
  const editedLayerIds = [...touched];
  return { ...base, deck: patched, results, elements, overlaps, matches: replacements, ...(replacements.length ? { replacements } : {}),
    warnings: warnings.slice(0, MAX_WARNINGS), noOp: false, editedLayerIds, deletedLayerIds: deletedIds,
    affectedCount: editedLayerIds.length + deletedIds.length, totalAffectedElements: ranked.length, truncated: ranked.length > elements.length };
}

export const applyPatch = applyCanvasPatch;

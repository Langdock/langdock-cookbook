import { z } from "zod/v4";
import { analyzeTableMembers, reconcileInlineHtmlStyle } from "./editor-helpers.ts";
import { ensureDeckFontImports, normalizeFontCssOrder } from "./fonts.ts";
import { changePanel, decodeHtmlEntities, htmlToDeck, stripInlineTags } from "./html.ts";
import {
  ANIMATION_EFFECTS, arrowGeometry, defaultComponent, emptySlide, linkFields, safeHref, slideSize, syncArrowBounds, uid,
  type Deck, type Slide, type SlideComponent,
} from "./types.ts";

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
const set = z.strictObject(props).optional().describe("Properties to change. null clears optional fields; text replaces inline formatting. Use boxShadow and arrowHeads.");
const element = z.strictObject({ ...props, id: id.optional(), type: z.enum(["text", "container", "box", "image", "arrow", "table", "input", "html"]) });
const operation = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("update_element"), ...page, id, set, delta }),
  z.strictObject({ op: z.literal("bulk_update"), ...page, where: whereSchema, set, delta }),
  z.strictObject({ op: z.literal("find_replace"), ...page, find: id, replace: str, caseSensitive: z.boolean().optional(), regex: z.boolean().optional(), wholeWord: z.boolean().optional() }),
  z.strictObject({ op: z.literal("add_element"), ...page, element, index: index.optional() }),
  z.strictObject({
    op: z.literal("insert_html_block"), ...page, html: str.min(1), x: num, y: num, width: size, height: size.optional(),
    shiftBelow: z.boolean().optional(), gap: z.number().nonnegative().optional(), groupId,
  }),
  z.strictObject({ op: z.literal("delete_elements"), ...page, ids: ids.optional(), groupId, region }),
  z.strictObject({ op: z.literal("duplicate_elements"), ...page, ids, set, dx: num.optional(), dy: num.optional(), targetSlideIndex: index.optional() }),
  z.strictObject({ op: z.literal("reorder_elements"), ...page, ids, action: z.enum(["bring_forward", "send_backward", "bring_to_front", "send_to_back", "move_to"]), index: index.optional() }),
  z.strictObject({ op: z.literal("group_elements"), ...page, ids, groupId }),
  z.strictObject({ op: z.literal("ungroup_elements"), ...page, ids: ids.optional(), groupId }),
  z.strictObject({ op: z.literal("shift_region"), ...page, fromY: num, toY: num.optional(), dx: num.optional(), dy: num, excludeIds: ids.optional(), adjustPageHeight: z.boolean().optional() }),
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
type Filter = z.infer<typeof whereSchema>;
// Metadata from richer clients is retained even when the current editor doesn't render it.
export type Layer = SlideComponent & { richHtml?: string };
export type PatchSummary = {
  op: PatchOp["op"]; created?: string[]; updated?: string[]; deleted?: string[];
  matches?: number; groupId?: string; blockHeight?: number;
};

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
    check(available.has(key), `Unknown or repeated layer id '${key}'. Check slideIndex and read_canvas first.`);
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
function move(c: SlideComponent, dx: number, dy: number) {
  c.x += dx;
  c.y += dy;
  if (c.flow) c.flow.top += dy;
  if (c.type === "arrow") {
    if (c.x1 != null) c.x1 += dx;
    if (c.x2 != null) c.x2 += dx;
    if (c.y1 != null) c.y1 += dy;
    if (c.y2 != null) c.y2 += dy;
  }
  check(Number.isFinite(c.x) && Number.isFinite(c.y), "Position out of range");
}

function edit(c: Layer, changes: Changes, d: z.infer<typeof delta> = {}) {
  const { table, ...p } = structuredClone(changes ?? {});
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

function replaceText(layers: Layer[], op: Op<"find_replace">) {
  const pattern = op.regex ? op.find : op.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = "[\\p{L}\\p{N}_]";
  const re = new RegExp(op.wholeWord ? `(?<!${word})(?:${pattern})(?!${word})` : pattern, op.caseSensitive ? "gu" : "giu");
  const updated: string[] = [];
  let matches = 0;
  for (const c of layers) {
    // Plain text and inline HTML are two representations of the same visible matches.
    // Keep tags (including quoted '>' characters), comments and style blocks verbatim.
    let hits = 0;
    const replace = (text: string) => {
      let count = 0;
      for (const _ of text.matchAll(re)) count++;
      hits += count;
      if (!count) return text;
      return op.regex ? text.replace(re, op.replace) : text.replace(re, () => op.replace);
    };
    const markup = c.html ?? c.richHtml;
    if (markup) {
      const tokens = /<!--[\s\S]*?-->|<(?:script|style)\b[\s\S]*?<\/(?:script|style)\s*>|<(?:[^"'<>]|"[^"]*"|'[^']*')*>|[^<]+/gi;
      const result = markup.replace(tokens, token => {
        if (token.startsWith("<")) return token;
        const before = decodeHtmlEntities(token);
        const after = replace(before);
        return before === after ? token : after.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      });
      if (hits) {
        if (c.richHtml !== undefined) c.richHtml = result;
        c.html = result;
        if (c.type !== "html") {
          const htmlHits = hits;
          hits = 0;
          const plain = replace(c.text ?? "");
          c.text = hits === htmlHits ? plain : stripInlineTags(result);
          hits = htmlHits;
        }
      }
    } else if (c.text != null) c.text = replace(c.text);
    if (hits) {
      matches += hits;
      updated.push(c.id);
    }
  }
  return { matches, updated };
}

function copies(layers: SlideComponent[], dx = 0, dy = 0) {
  // Remap references within this copy only: links to outside layers stay live.
  const ids = new Map(layers.map(c => [c.id, uid(c.type)]));
  const groups = new Map<string, string>();
  const actions = new Map<string, string>();
  const tabs = new Map<string, string>();
  for (const c of layers) {
    if (c.groupId) groups.set(c.groupId, uid(c.groupId.startsWith("grp-table") ? "grp-table" : "grp"));
    if (c.interactionId) actions.set(c.interactionId, uid("action"));
    if (c.tabPanel) tabs.set(c.tabPanel.tabGroup, uid("tabs"));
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

function shift(deck: Deck, slide: Slide, from: number, dy: number, dx = 0, to = Infinity, exclude: string[] = [], adjust = true) {
  check(to >= from, "toY cannot precede fromY");
  requireIds(slide.components, exclude);
  const layers = slide.components.filter(c => c.y >= from && c.y <= to && !exclude.includes(c.id));
  for (const c of layers) move(c, dx, dy);
  if (adjust && deck.mode !== "slide") {
    const bottom = slide.components.reduce((max, c) => Math.max(max, c.y + c.height), 64);
    slide.height = Math.max(bottom, slideSize(deck, slide).height + dy);
  }
  return keys(layers);
}

function insertBlock(deck: Deck, slide: Slide, op: Op<"insert_html_block">) {
  const html = withoutScripts(op.html, true).trim();
  check(html, "Supply a nonempty script-free block");
  // An absolute wrapper removes the document parser's default page margins and
  // establishes a local containing block for percentages and positioned children.
  const parsed = htmlToDeck(`<body style="width:${op.width}px"><div style="position:absolute;left:0;top:0;width:${op.width}px;${op.height ? `height:${op.height}px` : ""}">${html}</div></body>`);
  check(parsed.slides.length === 1, "Insert one HTML fragment, not multiple slides");
  const layers = copies(parsed.slides[0].components, op.x, op.y);
  for (const c of layers) if (c.html) c.html = withoutScripts(c.html);
  check(layers.length, "Block has no visible content");
  if (op.groupId) for (const c of layers) c.groupId = op.groupId;
  const blockHeight = layers.filter(c => !c.hidden).reduce((max, c) => Math.max(max, c.y + c.height - op.y), op.height ?? 0);
  const updated = op.shiftBelow ? shift(deck, slide, op.y, blockHeight + (op.gap ?? 24)) : [];
  if (deck.mode !== "slide") slide.height = Math.max(slideSize(deck, slide).height, op.y + blockHeight);
  slide.components.push(...layers);
  if (parsed.fontCss && !deck.fontCss?.includes(parsed.fontCss)) {
    deck.fontCss = normalizeFontCssOrder([deck.fontCss, parsed.fontCss].filter(Boolean).join("\n"));
  }
  return { created: keys(layers), updated, blockHeight };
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

function applyOne(deck: Deck, op: PatchOp): Omit<PatchSummary, "op"> {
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
    case "add_element": {
      const { type, id, ...props } = op.element;
      check(!id || !deck.slides.some(s => s.components.some(c => c.id === id)), `Layer id '${id}' already exists`);
      const c = defaultComponent(type === "box" || type === "table" ? "container" : type, 0, 0);
      if (id) c.id = id;
      const added = type === "table" ? newTable(c.id, props) : [c];
      if (type !== "table") edit(c, props);
      insert(layers, added, op.index);
      return { created: keys(added), groupId: added[0].groupId };
    }
    case "insert_html_block": return insertBlock(deck, slide, op);
    case "shift_region": return { updated: shift(deck, slide, op.fromY, op.dy, op.dx, op.toY, op.excludeIds, op.adjustPageHeight) };
    case "find_replace": return replaceText(scope(), op);
    case "update_table": return updateTable(slide, op);
    case "update_element":
    case "bulk_update": {
      check(Object.keys(op.set ?? {}).length || Object.keys(op.delta ?? {}).length, "Provide set or delta");
      const all = scope();
      const where = op.op === "bulk_update" ? op.where : { ids: [op.id] };
      requireIds(all, where.ids);
      if (where.groupId) check(all.some(c => c.groupId === where.groupId), `Unknown groupId '${where.groupId}'`);
      const chosen = all.filter(c => matchesLayer(c, where));
      if (op.op === "update_element") check(chosen.length === 1, "Ambiguous id; specify slideIndex");
      const { table, ...props } = op.set ?? {};
      const updated = new Set<string>();
      if (table) {
        check(op.op === "update_element", "Use update_table on one table at a time");
        const target = deck.slides.find(s => s.components.includes(chosen[0]))!;
        const info = tableInfo(target, op.id);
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
        edit(c, props, op.delta);
        updated.add(c.id);
      }
      return { updated: [...updated] };
    }
    case "delete_elements":
    case "duplicate_elements":
    case "reorder_elements":
    case "group_elements":
    case "ungroup_elements": {
      requireIds(layers, op.ids);
      const filter = op.op === "delete_elements" || op.op === "ungroup_elements" ? op : { ids: op.ids };
      check(op.ids || ("groupId" in op && op.groupId) || ("region" in op && op.region), "Supply ids, groupId or region");
      const selection = layers.filter(c => matchesLayer(c, filter));
      check(selection.length, "No matching layers on this slide; check ids, groupId or region");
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

/** Pure transaction: the caller saves once, only after every operation succeeds. */
export function applyCanvasPatch(deck: Deck, ops: PatchOp[]) {
  const validated = patchOpsSchema.parse(ops);
  const patched = structuredClone(deck);
  const hadLayers = deck.slides.some(s => s.components.length);
  const results: PatchSummary[] = validated.map((op, i) => {
    try {
      return { op: op.op, ...applyOne(patched, op) };
    } catch (e) {
      throw new Error(`ops[${i}] ${op.op}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  if (validated.some(op => ("set" in op && op.set?.fontFamily) || (op.op === "add_element" && op.element.fontFamily))) {
    ensureDeckFontImports(patched);
  }
  if (hadLayers || patched.slides.some(s => s.components.length)) delete patched.rawHtml;
  return { deck: patched, results };
}

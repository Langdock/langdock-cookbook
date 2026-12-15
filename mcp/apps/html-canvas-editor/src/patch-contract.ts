import { compileHtmlBlockWithBrowser, type InheritedBlockStyle } from "./block-compiler.ts";
import { z } from "zod/v4";
import { OP_EXAMPLES, PROVISIONAL_LAYOUT_GUIDANCE } from "./model-guides.ts";
import { PatchOperationError, patchOpsSchema, type PatchOp, type PatchResult } from "./patch.ts";
import { TargetError, hiddenByInteraction, layerText } from "./patch-layout.ts";
import { extractDesignTokens, landmark } from "./canvas-outline.ts";
import { slideSize, type Deck, type SlideComponent } from "./types.ts";

export const directPatch = `Always pass deckId. When live context gives deckId, revision and target IDs/bounds, call patch_canvas directly in one call with expectedRevision=revision. Use read_canvas only for missing/off-screen targets, full copy or stale state. ${PROVISIONAL_LAYOUT_GUIDANCE}`;
export const readDescription = `${directPatch} Inspect a paginated index with exact bounds and section bands, e.g. {"deckId":"…","nearComponentId":"cta","role":"heading"} or {"deckId":"…","region":{"minY":300,"maxY":600}}. Use {"componentIds":["title"]} for full properties. includeDeck is for editor recovery only.`;
export const patchDescription = [
  directPatch, "Apply 1–100 ordered ops atomically; deckId and expectedRevision are required (expectedRevision is optional only with dryRun:true). Examples of ops:",
  '{"op":"move_element","id":"cta","x":40,"y":200} (peers move together); update_element accepts x,y,w,h directly or under set.',
  '{"op":"update_element","id":"title","text":"Welcome to the team","preserveFormatting":true}',
  '{"op":"add_element","kind":"button","text":"Read the guide ↗","href":"https://example.com/guide","matchStyleFrom":"cta","place":{"relativeTo":"cta","position":"right_of","gap":12}}',
  '{"op":"find_replace","componentIds":["title"],"find":"Basic","replace":"Plus","expectedMatches":1}',
  '{"op":"insert_html_block","width":520,"html":"<details><summary>FAQ</summary><p>Answer</p></details>","place":{"relativeTo":"intro","position":"below","autoShiftBelow":true}} (script-free, browser layout).',
  '{"op":"insert_section","below":"hero","html":"<section>…</section>"} / {"op":"replace_section","groupId":"pricing","html":"<section>…</section>"} for full-width page bands.',
  "Set dryRun:true (plus preview:true for a picture) to try complex multi-op refactors without saving. Undo with undo_canvas; inspect the render with snapshot_canvas.",
  "Indices are zero-based. Specify slideIndex outside page 0; omitted update_element, bulk_update and find_replace search all pages. Check elements, overlaps, placements and warnings in the result.",
].join(" ");

// ── Published discovery schema ───────────────────────────────────────────────
// The strict per-operation Zod union in patch.ts is the source of truth for
// validation, but its JSON Schema is ~73 KB (21 copies of style/frame/place
// objects). Hosts and strict provider validators need a small, flat schema:
// only portable keywords (type, properties, items, enum, required,
// additionalProperties, description) without $ref, oneOf/anyOf/allOf, const or
// tuple items.
//
// Strictness contract: every published object (the top level, each op item and
// each nested map: place, selector, where, region, style, set, delta,
// replaceText, interaction, cells) sets `additionalProperties: false` and lists
// typed properties. Property types are derived from the Zod source so they can
// never drift. A few advanced editor fields (animation, controlMeta,
// tabPanel, disclosure, flow, table matrices on `set`, margin and similar
// import-only styling) are still accepted by the server but intentionally not
// published, to keep the schema under ~10 000 characters; use insert_html_block
// for interactive widgets. The forgiving handler accepts aliases for hosts
// that do not validate client-side.
const operationUnion = patchOpsSchema.element as unknown as { options: Array<{ shape: Record<string, unknown> & { op: { value: string } } }> };
const OP_FIELDS = new Map<string, Set<string>>(operationUnion.options.map(o => [o.shape.op.value, new Set(Object.keys(o.shape))]));
export const OP_NAMES = [...OP_FIELDS.keys()];
const updateShape = operationUnion.options.find(o => o.shape.op.value === "update_element")!.shape as unknown as { set: { unwrap(): { shape: Record<string, z.ZodType> } } };
const LAYER_SHAPE = updateShape.set.unwrap().shape;
const SET_FIELDS = Object.keys(LAYER_SHAPE);

const SET_ONLY_FIELDS_LIST = ["richHtml", "placeholder", "alt", "linkTarget", "interactionId", "arrowHeads", "arrowDash", "arrowCurve"];
/** Accepted by the server but not published (see strictness contract above). */
export const UNPUBLISHED_OP_FIELDS = new Set([
  "compiledBlock", "element", "animation", "controlMeta", "controlDecoration", "tabPanel", "disclosure", "flow", "table",
  "margin", "wordSpacing", "fontVariantNumeric", "wordBreak", "textOverflow", "borderRadiusCss", "shadow", "clipInset",
  "backdropFilter", "anchorAliases", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight",
  "delta", "maxMatches", "visibleOnly", "adjustPageHeight", ...SET_ONLY_FIELDS_LIST,
  "fontStyle", "verticalAlign", "textDecoration", "whiteSpace", "borderWidth", "borderStyle", "borderColor", "objectFit",
]);

type Json = Record<string, unknown>;
/** Zod type → compact portable JSON Schema: nullable collapses to its base type, bounds are left to the server. */
function typed(field: z.ZodType, enums = true): Json {
  const compact = (node: Json): Json => {
    const options = (node.anyOf ?? node.oneOf) as Json[] | undefined;
    if (options) {
      const rest = options.filter(o => o.type !== "null");
      return rest.length === 1 ? compact(rest[0]!) : { type: "string" };
    }
    const out: Json = {};
    if (node.type) out.type = node.type;
    if (node.enum && enums) out.enum = node.enum;
    if (node.type === "array" && node.items) out.items = compact(node.items as Json);
    return out;
  };
  return compact(z.toJSONSchema(field, { io: "input", unrepresentable: "any", target: "draft-7" }) as Json);
}
/** `enums: false` keeps repeated copies small; the one `style` map keeps its enums and the server validates the rest. */
const pick = (names: string[], enums = false) => Object.fromEntries(names.map(n => [n, typed(LAYER_SHAPE[n]!, enums)]));

const str = (description?: string, extra: Record<string, unknown> = {}) => ({ type: "string", ...(description ? { description } : {}), ...extra });
const num = (description?: string) => ({ type: "number", ...(description ? { description } : {}) });
const int = (description?: string) => ({ type: "integer", minimum: 0, ...(description ? { description } : {}) });
const bool = (description?: string) => ({ type: "boolean", ...(description ? { description } : {}) });
const list = (items: Record<string, unknown>, description?: string) => ({ type: "array", items, ...(description ? { description } : {}) });
/** Objects with known properties are always closed: unknown keys are rejected. */
const obj = (description: string, properties: Record<string, unknown>, required?: string[]) =>
  ({ type: "object", ...(description ? { description } : {}), properties, additionalProperties: false, ...(required ? { required } : {}) });
const ids = (description: string) => list({ type: "string" }, description);

const STYLE_FIELDS = ["fontSize", "fontWeight", "fontFamily", "fontStyle", "color", "textAlign", "verticalAlign", "lineHeight",
  "letterSpacing", "textDecoration", "whiteSpace", "background", "border", "borderWidth", "borderStyle", "borderColor",
  "borderRadius", "padding", "boxShadow", "opacity", "rotation", "objectFit"];
const LAYER_FIELDS = ["name", "x", "y", "width", "height", "text", "html", "src", "hidden", "href", "groupId", "anchorId",
  "x1", "y1", "x2", "y2", "arrowStyle", "strokeColor", "strokeWidth"];
/** Valid inside `set` only (still accepted directly on an op by the server). */
const SET_ONLY_FIELDS = SET_ONLY_FIELDS_LIST;
const STYLE_SHORTCUT_FIELDS = ["fontSize", "fontWeight", "fontFamily", "color", "textAlign", "lineHeight", "letterSpacing",
  "background", "border", "borderRadius", "padding", "boxShadow", "opacity"];
const styleProps = () => pick(STYLE_SHORTCUT_FIELDS);
const layerProps = () => ({ ...pick(STYLE_FIELDS), ...pick(LAYER_FIELDS), ...pick(SET_ONLY_FIELDS), w: num(), h: num() });
// Directly on an op only the common look fields are published; the rest live in `set`.
const DIRECT_STYLE_FIELDS = [...STYLE_SHORTCUT_FIELDS, "rotation"];
const opProps = () => ({ ...pick(DIRECT_STYLE_FIELDS), ...pick(LAYER_FIELDS), w: num(), h: num() });
// Tab and button actions are accepted by the server but not published: build tabs with insert_html_block.
const interactionProps = () => ({
  kind: str("link needs href; scroll needs targetAnchor; slide needs slideIndex; copy needs text; toggle needs targetIds",
    { enum: ["link", "scroll", "slide", "copy", "toggle"] }),
  href: str(), target: str(undefined, { enum: ["_blank", "_self"] }), targetAnchor: str(), slideIndex: int(), text: str(), feedback: str(),
  targetIds: ids("Layer ids"), open: bool(), labelOpen: str(), labelClosed: str(),
});

const regionProps = { minX: num(), maxX: num(), minY: num(), maxY: num(), x: num(), y: num(), width: num(), height: num() };
export const PATCH_OP_ITEM_SCHEMA = obj("One operation; send only the fields its op uses. Full recipes: canvas://guide/editing.", {
  op: { type: "string", enum: OP_NAMES },
  slideIndex: int(),
  id: str("Target layer id"),
  ids: ids("Layer ids"),
  groupId: str(),
  componentIds: ids("Limit to these layer ids"),
  selector: obj("Target without an id", {
    text: str("Contains text"), exactText: str(), kind: str("Layer type"), role: str("heading, button, card, link…"),
    groupId: str(), slideIndex: int(),
  }),
  html: str("Script-free HTML fragment"),
  kind: str(undefined, { enum: ["text", "container", "box", "image", "arrow", "table", "input", "html", "button"] }),
  dx: num(), dy: num(),
  set: obj("Properties to change; null clears", layerProps()),
  style: obj("Look shortcut", styleProps()),
  place: obj("Place next to a layer", {
    relativeTo: str("Anchor layer or group id"),
    position: str("Side", { enum: ["right_of", "left_of", "below", "above", "inside_top", "inside_bottom", "replace"] }),
    align: str("Cross-axis alignment", { enum: ["start", "center", "end"] }),
    gap: num(), autoShiftBelow: bool("Push content below down"), avoidOverlap: bool(), replaceTarget: bool(),
  }, ["relativeTo", "position"]),
  ...opProps(),
  matchStyleFrom: str("Copy the look of this layer"),
  preserveFormatting: bool("Keep bold, italics, line breaks"),
  replaceText: obj("Change one phrase", { find: str(), replace: str(), caseSensitive: bool() }, ["find", "replace"]),
  find: str(), replace: str(),
  expectedMatches: int("Mismatch aborts safely"),
  all: bool(), caseSensitive: bool(), regex: bool(), wholeWord: bool(),
  where: obj("bulk_update filter", { ids: ids("Layer ids"), types: ids("Layer types"), query: str(),
    groupId: str(), color: str(), background: str(), fontFamily: str(), minFontSize: num(), maxFontSize: num(), region: obj("", regionProps) }),
  alignment: str(undefined, { enum: ["left", "center", "right", "top", "middle", "bottom"] }),
  axis: str(undefined, { enum: ["horizontal", "vertical"] }),
  gap: num(),
  action: str("reorder: bring_forward|send_backward|bring_to_front|send_to_back|move_to; table: set_cell|set_cells|add_row|remove_row|add_col|remove_col"),
  index: int(), row: int(), col: int(), value: str("Cell text"), values: list({ type: "string" }, "Row or column cell text"),
  cells: list(obj("", { row: int(), col: int(), value: str() }, ["row", "col", "value"])),
  below: str("insert_section: id to insert after"), above: str("insert_section: id to insert before"),
  yStart: num(), yEnd: num(), newGroupId: str(),
  fromY: num(), toY: num(), xRange: list({ type: "number" }, "[minX, maxX]"), excludeIds: ids("Layers to keep in place"),
  region: obj("x,y,width,height or minX,maxX,minY,maxY", regionProps),
  shiftBelow: bool(), autoShiftBelow: bool(), maxWidth: num(), includeGroup: bool(),
  reflowMode: str(undefined, { enum: ["auto", "full_width", "column"] }),
  order: list({ type: "integer", minimum: 0 }, "Every page index once"),
  background: str(),
  title: str(), mode: str(undefined, { enum: ["free", "slide"] }),
  interaction: obj("Advanced action", interactionProps(), ["kind"]),
  targetSlideIndex: int(),
}, ["op"]);

export const PATCH_INPUT_JSON_SCHEMA = {
  deckId: str("Required. deckId of the open canvas (live context or open_slide_canvas result)"),
  expectedRevision: int("Required unless dryRun. Revision from live context or read_canvas"),
  slideIndex: int("Default page for ops that omit slideIndex"),
  dryRun: bool("Simulate and report without saving"),
  preview: bool("Also return a picture of the result"),
  summary: str("Short note for the user describing the change"),
  ops: { type: "array", minItems: 1, maxItems: 100, items: PATCH_OP_ITEM_SCHEMA },
} as const;

/**
 * Loose on the wire so the handler (not the SDK) can return actionable,
 * self-healing errors; the published JSON Schema stays strict and compact.
 */
export const patchInputSchema = z.looseObject(Object.fromEntries(Object.entries(PATCH_INPUT_JSON_SCHEMA)
  .map(([key, schema]) => [key, z.unknown().meta(schema as Record<string, unknown>)])))
  .meta({ required: ["deckId", "ops"], additionalProperties: false });

// ── Forgiving normalization + strict validation ─────────────────────────────
export interface PatchRequest {
  deckId?: string;
  expectedRevision?: number;
  slideIndex?: number;
  dryRun: boolean;
  preview: boolean;
  summary?: string;
  ops: unknown;
}
export type InputIssue = { field: string; message: string; hint: string; example?: unknown };

const TOP_KEYS = Object.keys(PATCH_INPUT_JSON_SCHEMA);
const TOP_ALIASES: Record<string, string> = {
  operations: "ops", operation: "ops", patches: "ops", patch: "ops", edits: "ops", changes: "ops", actions: "ops",
  deck_id: "deckId", deckID: "deckId", canvasId: "deckId", canvas_id: "deckId", documentId: "deckId",
  revision: "expectedRevision", baseRevision: "expectedRevision", expected_revision: "expectedRevision", currentRevision: "expectedRevision",
  dry_run: "dryRun", dryrun: "dryRun", validateOnly: "dryRun", simulate: "dryRun",
  slide_index: "slideIndex", slide: "slideIndex", page: "slideIndex", pageIndex: "slideIndex",
  previewImage: "preview", snapshot: "preview", message: "summary", description: "summary",
};
const OP_ALIASES: Record<string, string> = {
  update: "update_element", edit: "update_element", update_component: "update_element", update_layer: "update_element", set: "update_element",
  move: "move_element", add: "add_element", insert: "add_element", create_element: "add_element", add_component: "add_element",
  delete: "delete_elements", remove: "delete_elements", delete_element: "delete_elements", remove_elements: "delete_elements",
  find_and_replace: "find_replace", replace_text: "find_replace", insert_html: "insert_html_block", add_html: "insert_html_block",
  insert_block: "insert_html_block", add_section: "insert_section", duplicate_element: "duplicate_elements",
  align: "align_elements", distribute: "distribute_elements", group: "group_elements", ungroup: "ungroup_elements",
};
const FIELD_ALIASES: Record<string, string[]> = {
  id: ["componentId", "component_id", "elementId", "element_id", "layerId", "layer_id", "targetId", "target"],
  ids: ["componentIds", "elementIds", "layerIds"],
  componentIds: ["ids", "elementIds", "layerIds"],
  text: ["content", "newText", "new_text", "label", "value"],
  style: ["styles", "css"],
  set: ["properties", "props", "changes", "updates", "attributes"],
  slideIndex: ["slide", "page", "pageIndex", "slide_index"],
  html: ["markup", "fragment", "htmlBlock"],
  find: ["search", "from", "pattern"],
  replace: ["replacement", "with", "to"],
};

const fieldsOf = (op: string) => OP_FIELDS.get(op);
const asBool = (v: unknown) => v === true || v === "true" ? true : v === false || v === "false" ? false : undefined;
const asInt = (v: unknown) => {
  const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : undefined;
};

function normalizeRegion(value: unknown, to: "rectangle" | "bounds"): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { x, y, width, height, minX, maxX, minY, maxY } = value as Record<string, unknown>;
  // Convert only a complete alternate shape; leave partial, mixed or invalid input
  // to the strict validator so an invalid filter cannot broaden an edit.
  if (Object.keys(value).length !== 4) return value;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
  if (to === "rectangle" && finite(minX) && finite(maxX) && finite(minY) && finite(maxY)) {
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }
  if (to === "bounds" && finite(x) && finite(y) && finite(width) && finite(height) && width > 0 && height > 0) {
    return { minX: x, maxX: x + width, minY: y, maxY: y + height };
  }
  return value;
}

function normalizeOp(raw: unknown, index: number, notes: string[], defaultSlide?: number): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const op: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (op.op === undefined) {
    for (const key of ["operation", "action", "type"]) {
      const value = op[key];
      if (typeof value === "string" && (OP_FIELDS.has(value) || OP_ALIASES[value])) {
        op.op = value; delete op[key]; notes.push(`ops[${index}].${key} → op`); break;
      }
    }
  }
  if (typeof op.op === "string" && !OP_FIELDS.has(op.op) && OP_ALIASES[op.op]) {
    notes.push(`ops[${index}].op "${op.op}" → "${OP_ALIASES[op.op]}"`);
    op.op = OP_ALIASES[op.op];
  }
  const fields = typeof op.op === "string" ? fieldsOf(op.op) : undefined;
  if (!fields) return op;
  for (const [canonical, aliases] of Object.entries(FIELD_ALIASES)) {
    if (!fields.has(canonical) || op[canonical] !== undefined) continue;
    for (const alias of aliases) {
      if (op[alias] === undefined || fields.has(alias)) continue;
      if (alias === "value" && op.op === "update_table") continue;
      op[canonical] = op[alias];
      delete op[alias];
      notes.push(`ops[${index}].${alias} → ${canonical}`);
      break;
    }
  }
  if (op.op === "find_replace" && op.region !== undefined) op.region = normalizeRegion(op.region, "rectangle");
  if (op.op === "delete_elements" && op.region !== undefined) op.region = normalizeRegion(op.region, "bounds");
  if (op.where && typeof op.where === "object" && !Array.isArray(op.where) && "region" in op.where) {
    op.where = { ...op.where, region: normalizeRegion(op.where.region, "bounds") };
  }
  if (typeof op.slideIndex === "string") op.slideIndex = asInt(op.slideIndex) ?? op.slideIndex;
  if (defaultSlide !== undefined && op.slideIndex === undefined && fields.has("slideIndex") && op.op !== "delete_slide") {
    op.slideIndex = defaultSlide;
  }
  return op;
}

/** Map common model aliases to the canonical request; reject unknown top-level parameters. */
export function normalizePatchInput(raw: unknown): { request: PatchRequest; notes: string[] } | { issue: InputIssue } {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
  const notes: string[] = [];
  for (const [alias, canonical] of Object.entries(TOP_ALIASES)) {
    if (input[alias] === undefined || alias in PATCH_INPUT_JSON_SCHEMA) continue;
    if (input[canonical] === undefined) { input[canonical] = input[alias]; notes.push(`${alias} → ${canonical}`); }
    delete input[alias];
  }
  const unknown = Object.keys(input).filter(key => !TOP_KEYS.includes(key));
  if (unknown.length) {
    const suggestion = closestName(unknown[0], TOP_KEYS);
    return { issue: { field: unknown[0], message: `Unknown patch_canvas parameter${unknown.length > 1 ? "s" : ""} ${unknown.map(k => `"${k}"`).join(", ")}.`,
      hint: `${suggestion ? `Did you mean "${suggestion}"? ` : ""}Allowed parameters: ${TOP_KEYS.join(", ")}. Put per-operation fields inside ops[].`,
      example: { deckId: "deck-12345", expectedRevision: 4, ops: [OP_EXAMPLES[0]] } } };
  }
  const issue = (field: string, message: string, hint: string, example?: unknown) => ({ issue: { field, message, hint, example } });
  if (input.deckId !== undefined && (typeof input.deckId !== "string" || !input.deckId.trim())) {
    return issue("deckId", "deckId must be a nonempty string.", "Pass the deckId from live canvas context or the open_slide_canvas result.");
  }
  const revision = input.expectedRevision === undefined ? undefined : asInt(input.expectedRevision);
  if (input.expectedRevision !== undefined && revision === undefined) {
    return issue("expectedRevision", "expectedRevision must be a whole number of 0 or more.", "Use the revision number from live context or read_canvas.", { expectedRevision: 4 });
  }
  const slideIndex = input.slideIndex === undefined ? undefined : asInt(input.slideIndex);
  if (input.slideIndex !== undefined && slideIndex === undefined) {
    return issue("slideIndex", "slideIndex must be a zero-based whole number.", "Use 0 for the first page.", { slideIndex: 0 });
  }
  const flags: Record<string, boolean> = {};
  for (const key of ["dryRun", "preview"] as const) {
    const value = input[key] === undefined ? false : asBool(input[key]);
    if (value === undefined) return issue(key, `${key} must be true or false.`, `Pass ${key}: true or omit it.`);
    flags[key] = value;
  }
  if (input.summary !== undefined && typeof input.summary !== "string") {
    return issue("summary", "summary must be a short string.", "Describe the change in one sentence or omit summary.");
  }
  let ops = input.ops;
  if (typeof ops === "string") {
    try { ops = JSON.parse(ops); notes.push("ops parsed from a JSON string"); } catch {
      return issue("ops", "ops must be an array of operation objects, not a string.", "Send ops as a JSON array.", [OP_EXAMPLES[0]]);
    }
  }
  if (ops && typeof ops === "object" && !Array.isArray(ops)) { ops = [ops]; notes.push("single op wrapped in ops[]"); }
  if (ops === undefined) return issue("ops", "ops is required.", "Send 1–100 operations in ops[].", [OP_EXAMPLES[0]]);
  if (Array.isArray(ops)) ops = ops.map((op, i) => normalizeOp(op, i, notes, slideIndex));
  return { request: { deckId: input.deckId as string | undefined, expectedRevision: revision, slideIndex,
    dryRun: flags.dryRun, preview: flags.preview, summary: (input.summary as string | undefined)?.slice(0, 500), ops }, notes };
}

function closestName(query: string, names: Iterable<string>) {
  const pairs = (s: string) => { const l = s.toLowerCase(); return new Set(Array.from(l, (_, i) => l.slice(i, i + 2))); };
  const wanted = pairs(query);
  let best: string | undefined, bestScore = 0.34;
  for (const name of names) {
    const tokens = pairs(name);
    let common = 0;
    for (const t of tokens) if (wanted.has(t)) common++;
    const score = 2 * common / (wanted.size + tokens.size) + (name.toLowerCase().includes(query.toLowerCase()) ? 0.3 : 0);
    if (score > bestScore) { best = name; bestScore = score; }
  }
  return best;
}

// ── HTML block compilation ───────────────────────────────────────────────────
export interface CompilerReport { opIndex: number; op: string; compiler: "chromium" | "fallback"; elapsedMs: number; warnings?: string[] }
type BlockOp = Extract<PatchOp, { op: "insert_html_block" | "insert_section" | "replace_section" }>;
const BLOCK_OPS = new Set(["insert_html_block", "insert_section", "replace_section"]);
export const needsCompilation = (ops: PatchOp[]) => ops.some(op => BLOCK_OPS.has(op.op) && !(op as BlockOp).compiledBlock);

const SAFE_VAR = /^--[a-zA-Z0-9_-]{1,40}$/;
const safeValue = (v: string | undefined) => v && v.length <= 80 && !/[<>{};\\]|url\s*\(|expression|javascript:|@import/i.test(v) ? v.trim() : undefined;

/** Theme the fragment like its destination page: body font, text colour, backdrop and CSS variables. */
export function inheritedStyleFor(deck: Deck, slideIndex: number): InheritedBlockStyle {
  const slide = deck.slides[slideIndex] ?? deck.slides[0];
  if (!slide) return {};
  const tokens = extractDesignTokens(deck, slide);
  const cssVariables: Record<string, string> = {};
  for (const [name, value] of Object.entries(tokens.cssVars ?? {})) {
    const safe = safeValue(value);
    if (SAFE_VAR.test(name) && safe && !/^--canvas-font-/.test(name)) cssVariables[name] = safe;
  }
  const font = tokens.bodyFont?.family ?? tokens.headingFont?.family;
  const background = /^(#[0-9a-f]{3,8}|rgba?\([^()]*\)|hsla?\([^()]*\)|[a-z]+)$/i.test(slide.background?.trim() ?? "") ? slide.background : tokens.backgrounds[0];
  return {
    ...(safeValue(font) ? { fontFamily: safeValue(font) } : {}),
    ...(safeValue(tokens.textColors[0]) ? { color: safeValue(tokens.textColors[0]) } : {}),
    ...(safeValue(background) ? { backgroundColor: safeValue(background) } : {}),
    ...(Object.keys(cssVariables).length ? { cssVariables } : {}),
  };
}

function sectionWidth(deck: Deck, op: Extract<PatchOp, { op: "replace_section" }>, fallback: number) {
  const layers = deck.slides.flatMap(s => s.components).filter(c =>
    op.componentIds ? op.componentIds.includes(c.id) : op.groupId ? c.groupId === op.groupId : false);
  if (!layers.length) return fallback;
  const left = Math.min(...layers.map(c => c.x)), right = Math.max(...layers.map(c => c.x + c.width));
  return Math.max(40, Math.round(right - left));
}

/**
 * Pre-compile every HTML block op in a real (script-free) browser layout.
 * Page sizes are projected through earlier slide ops; the stored deck is never mutated.
 * `elapsedMs` stays in the report, outside the strict compiledBlock payload.
 */
export async function prepareBlocks(deck: Deck, ops: PatchOp[], compile = compileHtmlBlockWithBrowser): Promise<CompilerReport[]> {
  let sizes = deck.slides.map(slide => slideSize(deck, slide));
  let origin = deck.slides.map((_, i) => i);
  const reports: CompilerReport[] = [];
  for (const [opIndex, op] of ops.entries()) {
    const i = "slideIndex" in op ? op.slideIndex ?? 0 : 0;
    switch (op.op) {
      case "add_slide": sizes.splice(op.index ?? sizes.length, 0, { width: op.width ?? deck.width, height: op.height ?? deck.height });
        origin.splice(op.index ?? origin.length, 0, -1); break;
      case "update_slide":
        if (sizes[i]) sizes[i] = { width: op.width ?? sizes[i].width, height: op.height ?? sizes[i].height };
        break;
      case "delete_slide": sizes.splice(i, 1); origin.splice(i, 1); break;
      case "duplicate_slide": sizes.splice(op.index ?? i + 1, 0, sizes[i]); origin.splice(op.index ?? i + 1, 0, origin[i]); break;
      case "reorder_slides": sizes = op.order.map(n => sizes[n]); origin = op.order.map(n => origin[n]); break;
      case "insert_html_block": case "insert_section": case "replace_section": {
        if (op.compiledBlock) break;
        if (!op.html?.trim() || !sizes[i]) throw new PatchOperationError(`ops[${opIndex}] ${op.op}: provide a nonempty html fragment and a valid slideIndex (received ${i}).`, opIndex);
        const { width, height } = sizes[i];
        let target: number | undefined, maxWidth: number;
        if (op.op === "insert_html_block") {
          maxWidth = Math.min(op.maxWidth ?? width, width);
          if (op.width) op.width = Math.min(op.width, maxWidth);
          target = op.width;
        } else {
          maxWidth = width;
          target = Math.min(op.width ?? (op.op === "replace_section" ? sectionWidth(deck, op, width) : width), width);
        }
        const { elapsedMs, ...block } = await compile({ html: op.html, width: target, maxWidth,
          pageWidth: Math.round(width), pageHeight: Math.round(height), fontUrls: deck.customFontUrls,
          inheritedStyle: inheritedStyleFor(deck, origin[i] >= 0 ? origin[i] : 0) });
        const { warnings: blockWarnings, ...rest } = block;
        op.compiledBlock = blockWarnings?.length ? { ...rest, warnings: blockWarnings } : rest;
        reports.push({ opIndex, op: op.op, compiler: block.compiler, elapsedMs: Math.round(elapsedMs),
          ...(block.warnings?.length ? { warnings: block.warnings.slice(0, 4) } : {}) });
        break;
      }
    }
  }
  return reports;
}

// ── Results ──────────────────────────────────────────────────────────────────
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export interface PatchExtras { compiler?: CompilerReport[]; notes?: string[]; summary?: string; savedRevision?: number }

export function patchResult(deck: Deck, patch: PatchResult, extras: PatchExtras = {}) {
  const { results, elements, overlaps, matches, replacements = [], warnings = [], placements = [] } = patch;
  let truncated = patch.truncated;
  // Budget actual escaped UTF-8 bytes, including repeated before/after text.
  function take<T>(items: T[], budget: number) {
    const out: T[] = [];
    for (const item of items) {
      budget -= bytes(item) + 1;
      if (budget < 0) { truncated = true; break; }
      out.push(item);
    }
    return out;
  }
  const compact = results.map(r => ({ op: r.op, createdCount: r.created?.length, updatedCount: r.updated?.length,
    deletedCount: r.deleted?.length, matches: r.matches }));
  const costs = results.map(bytes);
  const large = costs.reduce((sum, n) => sum + n + 1, 2) > 8_000;
  let room = (large ? 5_000 : 8_000) - bytes(compact);
  const ops = results.map((r, i) => {
    const extra = costs[i] - bytes(compact[i]);
    if (extra > room) { truncated = true; return compact[i]; }
    room -= extra;
    return r;
  });
  const dryRun = patch.dryRun;
  const compiler = extras.compiler ?? [];
  const structuredContent = {
    deckId: deck.id, revision: deck.revision ?? 1, dryRun, noOp: patch.noOp,
    ...(extras.summary ? { summary: extras.summary } : {}),
    affectedCount: patch.affectedCount, totalAffectedElements: patch.totalAffectedElements,
    editedLayerIds: take(patch.editedLayerIds, large ? 500 : 2400), deletedLayerIds: take(patch.deletedLayerIds, large ? 250 : 1200),
    results: ops, elements: take(elements, large ? 2200 : 9000), overlaps: take(overlaps, large ? 900 : 6000),
    placements: take(placements, large ? 400 : 2000), warnings: take(warnings, large ? 700 : 4000),
    matches: take(matches, 3000), replacements: take(replacements, 3000),
    ...(compiler.length ? { compiler } : {}), ...(extras.notes?.length ? { normalized: extras.notes.slice(0, 20) } : {}),
    truncated,
  };
  const first = structuredContent.overlaps[0];
  const suggestion = first?.suggestedPosition;
  const positions = structuredContent.elements.slice(0, 3).map(({ id, x, y, width, height }) =>
    `${id.slice(0, 64)} (${x},${y}) ${width}×${height}`).join("; ");
  const matchCount = results.reduce((n, op) => n + (op.matches ?? 0), 0);
  const fallbacks = compiler.filter(c => c.compiler === "fallback");
  const head = dryRun
    ? `DRY RUN — nothing was saved. deckId: ${deck.id} · revision stays ${deck.revision ?? 1}. Would apply ${ops.length} operations to ${patch.affectedCount} layers.`
    : patch.noOp
      ? `No changes were made; revision stays ${deck.revision ?? 1}. deckId: ${deck.id}.`
      : `deckId: ${deck.id} · revision: ${deck.revision}. Applied ${ops.length} operations to ${patch.affectedCount} layers; ${matchCount} text matches in ${replacements.length} edited layers.`;
  const text = [head,
    positions && `Final bounds: ${positions}.`, `Overlaps: ${overlaps.length}.`,
    first && (suggestion ? `Try moving ${first.id.slice(0, 80)} to (${suggestion.x}, ${suggestion.y}).` : "Make room with shift_region."),
    warnings.length && `Warnings (${warnings.length}): ${warnings.slice(0, 3).map(w => w.slice(0, 220)).join(" | ")}`,
    compiler.length && `HTML layout: ${compiler.map(c => `ops[${c.opIndex}] ${c.compiler}`).join(", ")}.`,
    fallbacks.length && `Approximate layout used (browser unavailable); check with snapshot_canvas.`,
    extras.notes?.length && `Normalized: ${extras.notes.slice(0, 6).join("; ")}.`,
    dryRun ? `To apply, resend without dryRun using expectedRevision=${deck.revision ?? 1}.` : `Next call: expectedRevision=${deck.revision ?? 1}.`,
    truncated && "Large lists shortened; inspect individual layers with read_canvas."].filter(Boolean).join(" ");
  return { content: [{ type: "text" as const, text }], structuredContent };
}

// ── Self-healing failures ────────────────────────────────────────────────────
export function failure(deck: Pick<Deck, "id" | "revision"> | undefined, code: string, message: string, retryHint: string, extra: Record<string, unknown> = {}) {
  const structuredContent = { code, ...(deck ? { deckId: deck.id, currentRevision: deck.revision ?? 1 } : {}),
    message: message.slice(0, 600), retryHint, ...extra };
  // Text-only hosts also need enough information to correct the request.
  return { isError: true, structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }] };
}

export function revisionConflict(deck: Deck, expected?: number, tool = "patch_canvas") {
  return failure(deck, "revision_conflict", `Revision conflict: current revision ${deck.revision}, expected ${expected}.`,
    `The canvas changed (possibly a user edit). Check changed targets with read_canvas, reconcile, then retry ${tool} with deckId=${deck.id} and expectedRevision=${deck.revision}.`,
    { expectedRevision: expected });
}

export function missingRevision(deck: Deck, tool = "patch_canvas") {
  return failure(deck, "missing_expected_revision", `${tool} changes the canvas, so expectedRevision is required.`,
    `Pass expectedRevision from live canvas context or read_canvas (currently ${deck.revision ?? 1}) so a concurrent user edit is never overwritten.${tool === "patch_canvas" ? " Or set dryRun:true to simulate without saving." : ""}`,
    { field: "expectedRevision", example: { deckId: deck.id, expectedRevision: deck.revision ?? 1 } });
}

export function inputFailure(deck: Deck | undefined, issue: InputIssue) {
  return failure(deck, "invalid_input", issue.message, issue.hint, { field: issue.field, ...(issue.example ? { example: issue.example } : {}) });
}

function invalidOperation(deck: Deck, index: number, name: unknown, message: string, extra: Record<string, unknown> = {}) {
  const example = OP_EXAMPLES.find(op => op.op === name) ?? OP_EXAMPLES[0];
  return failure(deck, "invalid_operation", message, `Correct ops[${index}] using the example and real IDs. Retry the full batch.`,
    { opIndex: index, example, ...extra });
}

type Issue = z.core.$ZodIssue;
function describeIssue(raw: unknown, issue: Issue) {
  const path = issue.path.map(p => typeof p === "number" ? `[${p}]` : `.${String(p)}`).join("");
  const field = `ops${path}`;
  const index = typeof issue.path[0] === "number" ? issue.path[0] : 0;
  const op = Array.isArray(raw) ? (raw[index] as Record<string, unknown> | undefined) : undefined;
  const name = typeof op?.op === "string" ? op.op : undefined;
  const fields = name ? OP_FIELDS.get(name) : undefined;
  if (!Array.isArray(raw)) return { index: 0, name, field: "ops", message: "ops must be an array of 1–100 operation objects." };
  if (issue.code === "unrecognized_keys") {
    const valid = issue.path.length === 1 && fields ? [...fields].filter(k => k !== "op" && k !== "compiledBlock") : undefined;
    const hints = issue.keys.map(k => {
      const near = valid && closestName(k, valid);
      if (near) return `"${k}" (did you mean "${near}"?)`;
      const prop = valid?.includes("set") && closestName(k, SET_FIELDS);
      return prop ? `"${k}" (did you mean "${prop}"? put it inside set, e.g. "set":{"${prop}":…})` : `"${k}"`;
    });
    return { index, name, field: `${field}.${issue.keys[0]}`, message: `${field} has unknown field${issue.keys.length > 1 ? "s" : ""} ${hints.join(", ")}${name ? ` for ${name}` : ""}.`,
      validFields: valid?.slice(0, 40) };
  }
  if (issue.path.length === 2 && issue.path[1] === "op" || (issue.path.length === 1 && issue.code === "invalid_union")) {
    const near = name ? closestName(name, OP_NAMES) : undefined;
    return { index, name, field: `ops[${index}].op`, message: `ops[${index}].op ${name ? `"${name}" is not a known operation` : "is missing"}.${near ? ` Did you mean "${near}"?` : ""} Valid: ${OP_NAMES.join(", ")}.` };
  }
  if (issue.code === "invalid_value" && "values" in issue) {
    return { index, name, field, message: `${field} must be one of ${issue.values.map(v => JSON.stringify(v)).join(", ")}.` };
  }
  return { index, name, field, message: `${field}: ${issue.message}` };
}

export function parseOperations(deck: Deck, raw: unknown) {
  const parsed = patchOpsSchema.safeParse(raw);
  if (parsed.success) return { ops: parsed.data };
  const { index, name, field, message, ...rest } = describeIssue(raw, parsed.error.issues[0]);
  return { error: invalidOperation(deck, index, name, message, { field, ...rest }) };
}

// Bounded bigram similarity handles typos in IDs as well as partial labels.
function closest(layers: SlideComponent[], query: string) {
  const normalize = (s: string) => s.slice(0, 120).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const pairs = (s: string) => new Set(Array.from(s, (_, i) => s.slice(i, i + 2)));
  const key = normalize(query);
  if (!key) return layers.slice(0, 5);
  const wanted = pairs(key);
  const score = (value = "") => {
    const text = normalize(value);
    if (text === key) return 2;
    if (text.includes(key)) return 1 + key.length / text.length;
    const tokens = pairs(text);
    let common = 0;
    for (const token of tokens) if (wanted.has(token)) common++;
    return 2 * common / (wanted.size + tokens.size);
  };
  return layers.map(c => ({ c, score: Math.max(score(c.id), score(c.groupId), score(c.anchorId), score(c.name), score(c.text)) }))
    .sort((a, b) => b.score - a.score).slice(0, 5).map(item => item.c);
}

function candidate(c: SlideComponent, slideIndex: number) {
  const { id, kind, label, groupId, x, y, w, h } = landmark(c);
  return { id, kind, label, groupId, slideIndex, bounds: { x, y, w, h }, visible: !hiddenByInteraction(c) };
}

export function patchFailure(deck: Deck, ops: PatchOp[], error: unknown, requestSlideIndex?: number) {
  const index = error instanceof TargetError || error instanceof PatchOperationError ? error.opIndex : 0;
  const op = ops[index] ?? ops[0];
  const message = error instanceof Error ? error.message.split(" Candidates: ")[0] : String(error);
  if (!(error instanceof TargetError)) return invalidOperation(deck, index, op?.op, message);
  // TargetError layers come from the patched clone: key pages by id, not object identity.
  const pageById = new Map(deck.slides.flatMap((s, i) => s.components.map(c => [c.id, i] as const)));
  const pageOf = { get: (c: SlideComponent) => pageById.get(c.id) };
  if (error.matchCount !== undefined) {
    const matches = [];
    let room = 14_000;
    for (const layer of error.matches) {
      const text = layerText(layer);
      const offset = Math.max(0, text.toLowerCase().indexOf(error.query.toLowerCase()) - 25);
      const match = { ...candidate(layer, pageOf.get(layer) ?? 0), snippet: text.slice(offset, offset + 96) };
      room -= bytes(match) + 1;
      if (room < 0) break;
      matches.push(match);
    }
    return failure(deck, "match_count_mismatch", message,
      "Scope componentIds to the intended matches. Correct expectedMatches or remove count limits and set all:true only if every match is intended.",
      { opIndex: index, matchCount: error.matchCount, matches, truncated: matches.length < error.matches.length });
  }
  // Page-aware: the op's page first, then the request default, then wherever the near-matches live.
  const explicit = ("slideIndex" in op ? op.slideIndex : undefined) ?? ("selector" in op ? op.selector?.slideIndex : undefined) ?? requestSlideIndex;
  const matchPages = error.matches.map(c => pageOf.get(c)).filter((n): n is number => n !== undefined);
  const slideIndex = explicit ?? (matchPages.length ? matchPages.sort((a, b) =>
    matchPages.filter(n => n === b).length - matchPages.filter(n => n === a).length)[0] : 0);
  const local = deck.slides[slideIndex]?.components ?? [];
  const localIds = new Set(error.matches.filter(c => pageOf.get(c) === slideIndex).map(c => c.id));
  const localMatches = local.filter(c => localIds.has(c.id));
  const picked = closest(localMatches.length ? localMatches : local, error.query);
  if (!localMatches.length && picked.length < 5 && explicit === undefined) {
    const others = deck.slides.flatMap((s, i) => i === slideIndex ? [] : s.components);
    picked.push(...closest(others, error.query).slice(0, 5 - picked.length));
  }
  const candidates = picked.map(c => candidate(c, pageOf.get(c) ?? slideIndex));
  if (message.includes("No clear slot")) {
    return failure(deck, "placement_conflict", message,
      "Use the suggested position, reduce the size, or place below the anchor with autoShiftBelow:true.",
      { opIndex: index, slideIndex, candidates });
  }
  return failure(deck, "target_error", message,
    `Choose the intended candidate by label and bounds (page ${slideIndex} first). Use its exact ID for the target, matchStyleFrom or place.relativeTo, and set slideIndex to the candidate's page.`,
    { opIndex: index, slideIndex, field: `ops[${index}]`, candidates });
}

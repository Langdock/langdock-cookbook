import { z } from "zod/v4";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { assetOpSchema, textStyleSchema } from "./asset/op-schema.ts";
import type { AssetOp } from "./asset/types.ts";
import { BARCODE_FORMATS } from "./barcode.ts";
import { OP_EXAMPLES } from "./model-guides.ts";
import { pdfEditOpSchema } from "./touchup-ops.ts";

/**
 * Compact, portable MCP contract for apply_asset_edits (Design) and apply_pdf_edits (Touch-Up).
 *
 * The strict per-operation Zod unions (src/asset/op-schema.ts, src/touchup-ops.ts) stay the source of
 * truth for validation. Their JSON Schema is large (discriminated unions become anyOf/const), so the tool
 * list publishes a flat, closed schema instead: only portable keywords (type, properties, items, enum,
 * required, additionalProperties, description), no $ref/oneOf/anyOf/allOf/const.
 *
 * Strictness contract: every published object with known properties sets `additionalProperties: false`
 * (open maps such as table column styles and form values are the only exceptions, and attached-file
 * objects stay open so the host can add metadata). The handler first normalizes common aliases, then
 * validates strictly: unknown keys are never dropped silently. A few rarely-needed table sub-styles
 * (per-side borders and paddings) are accepted by the server but intentionally not published.
 */
export type EditMode = "design" | "touchup";
type Json = Record<string, unknown>;
export type InputIssue = {
  field: string;
  message: string;
  hint: string;
  suggestion?: string;
  opIndex?: number;
  validValues?: string[];
  example?: unknown;
};

// ── Published schema building blocks ────────────────────────────────────────
const str = (description?: string, extra: Json = {}): Json => ({ type: "string", ...(description ? { description } : {}), ...extra });
const enumOf = (values: readonly (string | number)[], description?: string): Json => ({
  type: typeof values[0] === "number" ? "integer" : "string",
  enum: [...values],
  ...(description ? { description } : {}),
});
const num = (description?: string): Json => ({ type: "number", ...(description ? { description } : {}) });
const int = (description?: string): Json => ({ type: "integer", ...(description ? { description } : {}) });
const bool = (description?: string): Json => ({ type: "boolean", ...(description ? { description } : {}) });
const list = (items: Json, description?: string): Json => ({ type: "array", items, ...(description ? { description } : {}) });
const obj = (description: string | undefined, properties: Record<string, Json>, required?: string[]): Json => ({
  type: "object",
  ...(description ? { description } : {}),
  properties,
  additionalProperties: false,
  ...(required ? { required } : {}),
});
const map = (value: Json, description?: string): Json => ({ type: "object", additionalProperties: value, ...(description ? { description } : {}) });
const align = ["left", "center", "right", "justify"] as const;
const valign = ["top", "middle", "bottom"] as const;

const STYLE = obj("Colours #rrggbb; pt, radius mm", {
  fontName: str(),
  fontSize: num(),
  fontColor: str(),
  lineHeight: num(),
  rotate: num(),
  characterSpacing: num(),
  alignment: enumOf(align),
  verticalAlignment: enumOf(valign),
  opacity: num(),
  color: str(),
  backgroundColor: str(),
  borderColor: str(),
  borderWidth: num(),
  radius: num(),
});
const CELL_STYLE = {
  alignment: enumOf(align),
  fontSize: num(),
  fontColor: str(),
  backgroundColor: str(),
};
const TABLE = obj(undefined, {
  head: list(str()),
  body: list(list(str())),
  showHead: bool(),
  repeatHead: bool(),
  headWidthPercentages: list(num()),
  tableStyles: obj(undefined, { borderColor: str(), borderWidth: num() }),
  headStyles: obj(undefined, CELL_STYLE),
  bodyStyles: obj(undefined, { ...CELL_STYLE, alternateBackgroundColor: str() }),
});
const PLACE = obj(undefined, {
  relativeTo: str(),
  position: enumOf(["below", "above", "left_of", "right_of"]),
  gapMm: num(),
  align: enumOf(["start", "center", "end", "left", "right", "top", "bottom"]),
}, ["relativeTo", "position"]);
const BLOCK_TYPES = ["text", "image", "rectangle", "ellipse", "line", "qrcode", "code128", "ean13", "code39", "upca", "pdf417", "table", "checkbox", "radioGroup", "date", "time", "svg"];

const opNames = (schema: { options: readonly unknown[] }) =>
  schema.options.map((o) => ((o as { shape: { op: { value: string } } }).shape.op.value));
const opFields = (schema: { options: readonly unknown[] }) =>
  new Map(
    schema.options.map((o) => {
      const shape = (o as { shape: Record<string, unknown> & { op: { value: string } } }).shape;
      return [shape.op.value, new Set(Object.keys(shape))] as const;
    }),
  );
const DESIGN_FIELDS = opFields(assetOpSchema);
const TOUCHUP_FIELDS = opFields(pdfEditOpSchema);
export const DESIGN_OP_NAMES = opNames(assetOpSchema);
export const TOUCHUP_OP_NAMES = opNames(pdfEditOpSchema);

export const DESIGN_OP_ITEM_SCHEMA = obj("Only fields for this op", {
  op: enumOf(DESIGN_OP_NAMES),
  block: str("From get_asset"),
  blocks: list(str()),
  page: int("1-based"),
  find: str(),
  replace: str(),
  regex: bool(),
  all: bool(),
  autoFit: enumOf(["none", "expand_height", "shrink_font"]),
  row: int("1-based"),
  column: int("1-based"),
  value: str(),
  values: list(str()),
  name: str(),
  targetPage: int(),
  dx: num(),
  dy: num(),
  x: num(),
  y: num(),
  width: num(),
  height: num(),
  text: str(),
  image: int("0-based in images"),
  link: str("Empty removes"),
  type: enumOf(BLOCK_TYPES),
  group: str(),
  format: str(),
  style: STYLE,
  table: TABLE,
  place: PLACE,
  afterPage: int("0 = first"),
  toPage: int(),
  alignment: enumOf(["left", "center", "right", "top", "middle", "bottom"]),
  axis: enumOf(["horizontal", "vertical"]),
  order: enumOf(["front", "back", "forward", "backward"]),
}, ["op"]);

const POINT = obj(undefined, { x: num(), y: num() });
export const TOUCHUP_OP_ITEM_SCHEMA = obj("Only fields for this op", {
  op: enumOf(TOUCHUP_OP_NAMES),
  page: int("1-based"),
  id: str("Component id"),
  query: str("Text to find"),
  regex: bool(),
  occurrence: int("Default 1"),
  all: bool(),
  text: str(),
  link: str("Empty removes"),
  clear: bool("Remove watermark/metadata/header/crop"),
  dx: num(),
  dy: num(),
  targetPage: int(),
  order: enumOf(["front", "back", "forward", "backward"]),
  type: enumOf(["text", "image", "rect", "arrow", "pen", "barcode", "highlight", "whiteout", "stamp"]),
  x: num(),
  y: num(),
  width: num(),
  height: num(),
  name: str(),
  fontSize: num(),
  fontWeight: num(),
  lineHeight: num(),
  fontFamily: str(),
  color: str("#rrggbb"),
  textAlign: enumOf(["left", "center", "right"]),
  background: str(),
  border: str(),
  borderRadius: num(),
  padding: num(),
  blend: enumOf(["multiply"]),
  opacity: num(),
  role: enumOf(["whiteout", "highlight", "signature", "stamp"]),
  image: int("0-based in images"),
  objectFit: enumOf(["cover", "contain", "fill"]),
  points: list(POINT),
  x2: num(),
  y2: num(),
  strokeWidth: num(),
  arrowhead: bool(),
  barcodeFormat: enumOf(BARCODE_FORMATS),
  barcodeValue: str(),
  includeText: bool(),
  replaces: str(),
  coverFor: str(),
  redact: bool("Make text unrecoverable"),
  watermark: obj(undefined, { text: str(), opacity: num(), fontSize: num(), color: str(), angle: num() }),
  metadata: obj(undefined, { title: str(), author: str(), subject: str(), keywords: str() }),
  headerFooter: obj(undefined, {
    headerLeft: str(), headerCenter: str(), headerRight: str(), footerLeft: str(), footerCenter: str(), footerRight: str(),
    pageNumbers: bool(), startPage: int(), fontSize: num(), color: str(),
  }),
  values: { type: "object", patternProperties: { "^.+$": { type: ["string", "boolean", "null"] } }, additionalProperties: false },
  flatten: bool(),
  by: enumOf([90, -90, 180, 270]),
  cropBox: obj(undefined, { x: num(), y: num(), width: num(), height: num() }),
  afterPage: int("0 = first"),
  toPage: int(),
}, ["op"]);

const FILE_ITEM = {
  type: "object",
  format: "file",
  additionalProperties: false,
  properties: { fileName: str(), mimeType: str(), base64: str(), size: num() },
};
const common = {
  viewerDocId: str(),
  baseVersion: int("Required unless dryRun"),
  dryRun: bool("Validate without saving"),
  atomic: bool("Default true"),
  preview: bool(),
  previewPage: int(),
  images: list(FILE_ITEM),
};
export const DESIGN_INPUT_JSON_SCHEMA = {
  docId: str(),
  ...common,
  ops: { type: "array", minItems: 1, items: DESIGN_OP_ITEM_SCHEMA },
};
export const TOUCHUP_INPUT_JSON_SCHEMA = {
  docId: str(),
  ...common,
  ops: { type: "array", minItems: 1, items: TOUCHUP_OP_ITEM_SCHEMA },
};

/** Loose on the wire so the handler (not the SDK) returns actionable errors; the published schema stays closed. */
function publishedInput(properties: Record<string, unknown>) {
  return z
    .looseObject(Object.fromEntries(Object.entries(properties).map(([key, schema]) => [key, z.unknown().meta(schema as Json)])))
    .meta({ required: ["docId", "ops"], additionalProperties: false });
}
export const designEditInputSchema = publishedInput(DESIGN_INPUT_JSON_SCHEMA);
export const touchupEditInputSchema = publishedInput(TOUCHUP_INPUT_JSON_SCHEMA);
export const undoInputSchema = z
  .looseObject({
    docId: z.unknown().meta(str()),
    baseVersion: z.unknown().meta(int("Current version")),
    steps: z.unknown().meta(int("Default 1")),
    targetVersion: z.unknown().meta(int()),
  })
  .meta({ required: ["docId"], additionalProperties: false });

// ── Normalization ───────────────────────────────────────────────────────────
type TopSpec = { keys: string[]; aliases: Record<string, string> };
const VERSION_ALIASES = {
  version: "baseVersion", expectedVersion: "baseVersion", expectedRevision: "baseVersion", baseRevision: "baseVersion",
  revision: "baseVersion", currentVersion: "baseVersion", base_version: "baseVersion", expected_version: "baseVersion",
  expected_revision: "baseVersion",
};
const DOC_ALIASES = { doc_id: "docId", documentId: "docId", document_id: "docId", assetId: "docId", asset_id: "docId", id: "docId", docID: "docId" };
const EDIT_TOP: TopSpec = {
  keys: ["docId", "viewerDocId", "baseVersion", "dryRun", "atomic", "preview", "previewPage", "images", "ops"],
  aliases: {
    ...VERSION_ALIASES, ...DOC_ALIASES,
    operations: "ops", edits: "ops", changes: "ops", actions: "ops", patches: "ops", operation: "ops", edit: "ops",
    dry_run: "dryRun", dryrun: "dryRun", validateOnly: "dryRun", simulate: "dryRun",
    preview_page: "previewPage", previewImage: "preview", files: "images",
  },
};
const UNDO_TOP: TopSpec = {
  keys: ["docId", "baseVersion", "steps", "targetVersion"],
  aliases: { ...VERSION_ALIASES, ...DOC_ALIASES, toVersion: "targetVersion", restoreVersion: "targetVersion", target_version: "targetVersion", back: "steps" },
};

/** Levenshtein distance (bounded rows; inputs are short identifiers). */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return prev[b.length]!;
}
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Closest candidate within a typo-sized distance, or undefined. */
export function closestName(query: string, names: Iterable<string>): string | undefined {
  const q = query.toLowerCase();
  let best: string | undefined;
  let bestScore = Infinity;
  for (const name of names) {
    const n = name.toLowerCase();
    let d = levenshtein(q, n);
    if (squash(query) === squash(name)) d = 0;
    else if (n.includes(q) || q.includes(n)) d = Math.min(d, 1.5);
    if (d < bestScore) { best = name; bestScore = d; }
  }
  return best !== undefined && bestScore <= Math.max(2, Math.floor(query.length / 3)) ? best : undefined;
}
const camelToSnake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();

const issueOf = (field: string, message: string, hint: string, extra: Partial<InputIssue> = {}): { issue: InputIssue } => ({
  issue: { field, message, hint, ...extra },
});

const asBool = (v: unknown) => (v === true || v === "true" ? true : v === false || v === "false" ? false : undefined);
const asNumber = (v: unknown) => {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
};

/** Map known aliases and reject unknown top-level keys, with a "Did you mean" suggestion. */
function normalizeTop(raw: unknown, spec: TopSpec, notes: string[]): { input: Json } | { issue: InputIssue } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return issueOf("", "Arguments must be an object.", "Send an object such as " + JSON.stringify({ docId: "…" }) + ".");
  }
  const input: Json = {};
  const source = raw as Json;
  for (const [key, value] of Object.entries(source)) {
    if (spec.keys.includes(key)) { input[key] = value; continue; }
    const canonical = spec.aliases[key] ?? spec.aliases[key.toLowerCase()];
    if (canonical) {
      if (source[canonical] === undefined) { input[canonical] = value; notes.push(`${key} → ${canonical}`); }
      continue;
    }
    const suggestion = closestName(key, [...spec.keys, ...Object.keys(spec.aliases)]);
    const target = suggestion ? (spec.aliases[suggestion] ?? suggestion) : undefined;
    return issueOf(key, `Unknown argument '${key}'.${target ? ` Did you mean '${target}'?` : ""}`,
      `Valid arguments: ${spec.keys.join(", ")}. Nothing was changed.`, { ...(target ? { suggestion: target } : {}), validValues: spec.keys });
  }
  return { input };
}

function coerceTop(input: Json): InputIssue | undefined {
  if (input.viewerDocId !== undefined && typeof input.viewerDocId !== "string")
    return { field: "viewerDocId", message: "Expected a document ID.", hint: "Use the docId from the editor context." };
  for (const key of ["dryRun", "atomic", "preview"]) {
    if (input[key] === undefined) continue;
    const b = asBool(input[key]);
    if (b === undefined) return { field: key, message: `${key} must be true or false.`, hint: `Send ${key}: true or false.` };
    input[key] = b;
  }
  for (const key of ["baseVersion", "previewPage", "steps", "targetVersion"]) {
    if (input[key] === undefined) continue;
    const n = asNumber(input[key]);
    if (n === undefined || !Number.isInteger(n)) return { field: key, message: `${key} must be a whole number.`, hint: `Send ${key} as an integer.` };
    input[key] = n;
  }
  return undefined;
}

// Op-name and field aliases. Matching is case-insensitive and treats camelCase / kebab-case alike.
const DESIGN_OP_ALIASES: Record<string, string> = {
  edit_text: "set_text", update_text: "set_text", set_content: "set_text", change_text: "set_text",
  find_replace: "replace_text", find_and_replace: "replace_text", search_replace: "replace_text", replace: "replace_text",
  style: "set_style", update_style: "set_style", set_font: "set_style",
  link: "set_link", add_link: "set_link",
  add: "add_block", create_block: "add_block", insert_block: "add_block", new_block: "add_block", add_element: "add_block",
  delete: "delete_block", remove: "delete_block", remove_block: "delete_block", delete_element: "delete_block",
  move_block: "move", reposition: "move", resize_block: "resize",
  reorder: "reorder_block", z_order: "reorder_block", set_z_order: "reorder_block",
  duplicate: "duplicate_block", copy_block: "duplicate_block", clone_block: "duplicate_block",
  set_cell: "update_table_cell", update_cell: "update_table_cell", edit_cell: "update_table_cell",
  add_row: "add_table_row", insert_row: "add_table_row", delete_row: "delete_table_row", remove_row: "delete_table_row",
  update_table: "set_table", edit_table: "set_table",
  new_page: "add_page", insert_page: "add_page", remove_page: "delete_page", copy_page: "duplicate_page", reorder_page: "move_page",
  replace_image: "set_image", swap_image: "set_image", align_blocks: "align", distribute_blocks: "distribute",
};
const TOUCHUP_OP_ALIASES: Record<string, string> = {
  find_replace: "rewrite_text", replace_text: "rewrite_text", edit_text: "rewrite_text", rewrite: "rewrite_text", change_text: "rewrite_text",
  highlight: "highlight_text", redact: "redact_text", link: "link_text", add_link: "link_text",
  add: "add_component", create: "add_component", create_component: "add_component", add_annotation: "add_component",
  update: "update_component", edit: "update_component", modify: "update_component", edit_component: "update_component",
  delete: "delete_component", remove: "delete_component", remove_component: "delete_component",
  duplicate: "duplicate_component", copy: "duplicate_component", reorder: "reorder_component", z_order: "reorder_component",
  watermark: "set_watermark", metadata: "set_metadata", header_footer: "set_header_footer", headerfooter: "set_header_footer",
  fill_form: "set_form_values", form_values: "set_form_values", set_form: "set_form_values", fill_fields: "set_form_values",
  flatten: "set_flatten_forms", flatten_forms: "set_flatten_forms",
  rotate: "rotate_page", crop: "crop_page", new_page: "add_page", insert_page: "add_page", remove_page: "delete_page", reorder_page: "move_page",
};
const ALIAS_LOOKUP = {
  design: new Map(Object.entries(DESIGN_OP_ALIASES)),
  touchup: new Map(Object.entries(TOUCHUP_OP_ALIASES)),
};
const WRAPPERS = ["component", "props", "properties", "changes", "updates", "set", "attributes"];
const PAGE_ALIASES = ["pageNumber", "page_number", "pageNo", "page_no", "pageIndex"];
const FIELD_ALIASES: Record<EditMode, Record<string, string[]>> = {
  design: {
    block: ["blockName", "block_name", "blockId", "block_id", "blockname", "target"],
    blocks: ["blockNames", "block_names", "blockIds"],
    page: PAGE_ALIASES,
    find: ["search", "from", "pattern", "match", "query", "old", "oldText"],
    replace: ["replacement", "replace_with", "replaceWith", "with", "to", "new", "newText", "new_text"],
    text: ["content", "newText", "new_text", "label", "string"],
    link: ["url", "href", "uri"],
    column: ["col", "columnIndex", "column_index"],
    image: ["imageIndex", "image_index"],
    toPage: ["to_page", "destination", "targetIndex"],
    afterPage: ["after_page", "after"],
    targetPage: ["target_page"],
    width: ["w"], height: ["h"], x: ["left"], y: ["top"],
    style: ["styles"], row: ["rowIndex", "row_index"],
    alignment: ["align"], order: ["zOrder", "z_order", "direction"],
    values: ["cells", "row_values", "rowValues"],
    name: ["newName", "new_name"],
  },
  touchup: {
    id: ["componentId", "component_id", "compId", "elementId", "element_id", "target"],
    page: PAGE_ALIASES,
    query: ["search", "find", "pattern", "match", "textToFind", "text_to_find", "target_text"],
    text: ["replacement", "replace", "replace_with", "replaceWith", "with", "newText", "new_text", "content", "label", "value"],
    link: ["url", "href", "uri"],
    color: ["colour", "highlightColor", "highlight_color", "fontColor", "font_color", "textColor", "text_color"],
    background: ["bg", "backgroundColor", "background_color", "fill", "bgColor"],
    fontFamily: ["font", "fontName", "font_family"],
    fontSize: ["size", "font_size"],
    fontWeight: ["weight", "font_weight"],
    textAlign: ["align", "alignment", "text_align"],
    barcodeValue: ["barcode_value", "data", "payload"],
    barcodeFormat: ["barcode_format"],
    x2: ["endX", "end_x"], y2: ["endY", "end_y"],
    width: ["w"], height: ["h"], x: ["left"], y: ["top"],
    by: ["rotation", "degrees", "angle"],
    values: ["fields", "formValues", "form_values", "fieldValues", "field_values"],
    flatten: ["enabled", "flattenForms"],
    toPage: ["to_page", "destination"],
    afterPage: ["after_page", "after"],
    targetPage: ["target_page"],
    watermark: ["watermarkConfig"],
    headerFooter: ["header_footer", "headerfooter"],
    cropBox: ["crop_box", "crop", "bbox", "rect", "box", "area"],
    strokeWidth: ["stroke_width", "lineWidth", "line_width"],
  },
};
const RECT_ALIASES = ["bbox", "rect", "box", "frame", "bounds", "rectangle"];
const STYLE_ALIASES: Record<EditMode, Record<string, string>> = {
  design: {
    colour: "color", bg: "backgroundColor", background: "backgroundColor", background_color: "backgroundColor", bgColor: "backgroundColor",
    font: "fontName", fontFamily: "fontName", font_family: "fontName", size: "fontSize", font_size: "fontSize",
    fontColour: "fontColor", font_color: "fontColor", align: "alignment", textAlign: "alignment", text_align: "alignment",
    valign: "verticalAlignment", verticalAlign: "verticalAlignment", letterSpacing: "characterSpacing", border_color: "borderColor",
    border_width: "borderWidth", borderRadius: "radius", cornerRadius: "radius",
  },
  touchup: {},
};
const STYLE_KEYS = new Set(Object.keys(textStyleSchema.shape));

/** Accepts {x,y,width,height}, {x,y,w,h}, {left,top,width,height} or {x0,y0,x1,y1}/{left,top,right,bottom}. */
function rectOf(value: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const r = value as Json;
  const pick = (...keys: string[]) => keys.map((k) => asNumber(r[k])).find((n) => n !== undefined);
  const x = pick("x", "left", "x0", "minX"), y = pick("y", "top", "y0", "minY");
  let width = pick("width", "w"), height = pick("height", "h");
  const right = pick("right", "x1", "maxX"), bottom = pick("bottom", "y1", "maxY");
  if (width === undefined && right !== undefined && x !== undefined) width = right - x;
  if (height === undefined && bottom !== undefined && y !== undefined) height = bottom - y;
  return x !== undefined && y !== undefined && width !== undefined && height !== undefined ? { x, y, width, height } : undefined;
}

function normalizeStyle(style: unknown, mode: EditMode, path: string, notes: string[]) {
  if (!style || typeof style !== "object" || Array.isArray(style)) return style;
  const out: Json = {};
  for (const [key, value] of Object.entries(style as Json)) {
    const canonical = STYLE_ALIASES[mode][key];
    if (canonical && !STYLE_KEYS.has(key) && (style as Json)[canonical] === undefined) {
      out[canonical] = value;
      notes.push(`${path}.${key} → ${canonical}`);
    } else out[key] = value;
  }
  return out;
}

function normalizeOp(mode: EditMode, raw: unknown, index: number, notes: string[]): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const fieldsByOp = mode === "design" ? DESIGN_FIELDS : TOUCHUP_FIELDS;
  const path = `ops[${index}]`;
  let op: Json = { ...(raw as Json) };
  // 1. operation name
  if (op.op === undefined) {
    for (const key of ["operation", "action", "kind", "type"]) {
      const value = op[key];
      if (typeof value !== "string") continue;
      const name = camelToSnake(value);
      if (fieldsByOp.has(value) || fieldsByOp.has(name) || ALIAS_LOOKUP[mode].has(name)) {
        op.op = value;
        delete op[key];
        notes.push(`${path}.${key} → op`);
        break;
      }
    }
  }
  if (typeof op.op === "string" && !fieldsByOp.has(op.op)) {
    const name = camelToSnake(op.op);
    const mapped = fieldsByOp.has(name) ? name : ALIAS_LOOKUP[mode].get(name);
    if (mapped) {
      notes.push(`${path}.op "${op.op}" → "${mapped}"`);
      op.op = mapped;
    }
  }
  const fields = typeof op.op === "string" ? fieldsByOp.get(op.op) : undefined;
  if (!fields) return op;
  const name = op.op as string;
  const move = (alias: string, canonical: string, value: unknown) => {
    op[canonical] = value;
    delete op[alias];
    notes.push(`${path}.${alias} → ${canonical}`);
  };
  // 2. nested wrappers such as { component: { … } } become flat fields
  for (const wrapper of WRAPPERS) {
    const value = op[wrapper];
    if (fields.has(wrapper) || !value || typeof value !== "object" || Array.isArray(value)) continue;
    delete op[wrapper];
    for (const [key, v] of Object.entries(value as Json)) if (op[key] === undefined) op[key] = v;
    notes.push(`${path}.${wrapper}{…} → flat fields`);
  }
  if (mode === "design" && op.block && typeof op.block === "object" && !Array.isArray(op.block)) {
    const nested = op.block as Json;
    delete op.block;
    for (const [key, v] of Object.entries(nested)) {
      const target = key === "block" ? "block" : key;
      if (op[target] === undefined) op[target] = v;
    }
    notes.push(`${path}.block{…} → flat fields`);
  }
  // 3. rectangles → x, y, width, height (or cropBox)
  const rectKeys = [...RECT_ALIASES, ...(name === "crop_page" ? ["crop", "cropRect", "crop_box"] : [])];
  for (const key of rectKeys) {
    if (fields.has(key) || op[key] === undefined) continue;
    const rect = rectOf(op[key]);
    if (!rect) continue;
    if (name === "crop_page" && op.cropBox === undefined) {
      op.cropBox = rect;
    } else if (fields.has("x") && fields.has("width")) {
      for (const [k, v] of Object.entries(rect)) if (op[k] === undefined) op[k] = v;
    } else continue;
    delete op[key];
    notes.push(`${path}.${key} → ${name === "crop_page" ? "cropBox" : "x, y, width, height"}`);
  }
  if (name === "crop_page" && op.cropBox && typeof op.cropBox === "object") op.cropBox = rectOf(op.cropBox) ?? op.cropBox;
  for (const key of ["position", "pos", "origin"]) {
    const value = op[key];
    if (fields.has(key) || !value || typeof value !== "object" || Array.isArray(value) || !fields.has("x")) continue;
    const { x, y } = value as Json;
    if (asNumber(x) !== undefined && asNumber(y) !== undefined && op.x === undefined && op.y === undefined) {
      op.x = x; op.y = y; delete op[key];
      notes.push(`${path}.${key} → x, y`);
    }
  }
  for (const key of ["size", "dimensions"]) {
    const value = op[key];
    if (fields.has(key) || !value || typeof value !== "object" || Array.isArray(value) || !fields.has("width")) continue;
    const { width, height, w, h } = value as Json;
    if (op.width === undefined && op.height === undefined) {
      op.width = width ?? w; op.height = height ?? h; delete op[key];
      notes.push(`${path}.${key} → width, height`);
    }
  }
  // 4. field aliases (only where the alias is not itself a field of this op)
  for (const [canonical, aliases] of Object.entries(FIELD_ALIASES[mode])) {
    if (!fields.has(canonical) || op[canonical] !== undefined) continue;
    if (mode === "touchup" && canonical === "text" && !["rewrite_text", "add_component", "update_component"].includes(name)) continue;
    for (const alias of aliases) {
      if (op[alias] === undefined || fields.has(alias)) continue;
      if (mode === "design" && canonical === "text" && !["set_text", "add_block"].includes(name)) continue;
      if (mode === "design" && canonical === "values" && alias === "cells" && name !== "add_table_row") continue;
      if (mode === "design" && canonical === "link" && !["set_link", "add_block"].includes(name)) continue;
      if (mode === "design" && canonical === "name" && name !== "add_block" && name !== "duplicate_block") continue;
      if (mode === "design" && canonical === "style" && !["set_style", "add_block"].includes(name)) continue;
      move(alias, canonical, op[alias]);
      break;
    }
  }
  if (mode === "touchup" && name === "rotate_page" && typeof op.by === "string") op.by = asNumber(op.by) ?? op.by;
  if (mode === "touchup" && op.type === "rectangle") { op.type = "rect"; notes.push(`${path}.type "rectangle" → "rect"`); }
  if (mode === "touchup" && op.type === "textbox") { op.type = "text"; notes.push(`${path}.type "textbox" → "text"`); }
  // 5. `clear: true` removes a nullable setting
  if (mode === "touchup" && op.clear === true) {
    const target: Record<string, string> = { set_watermark: "watermark", set_metadata: "metadata", set_header_footer: "headerFooter", crop_page: "cropBox" };
    if (target[name]) { op[target[name]!] = null; delete op.clear; notes.push(`${path}.clear → ${target[name]}: null`); }
  } else if (mode === "touchup" && fields.has("watermark") && op.watermark === undefined && typeof op.text === "string" && name === "set_watermark") {
    // set_watermark with a bare `text` is the common shorthand
    op.watermark = { text: op.text }; delete op.text;
    notes.push(`${path}.text → watermark.text`);
  }
  if (mode === "touchup" && name === "set_form_values" && op.values === undefined) {
    // { field: value } pairs at the top level are accepted as values
    const extra = Object.keys(op).filter((k) => k !== "op" && !fields.has(k));
    if (extra.length && extra.every((k) => ["string", "boolean"].includes(typeof op[k]) || op[k] === null)) {
      op.values = Object.fromEntries(extra.map((k) => [k, op[k]]));
      for (const k of extra) delete op[k];
      notes.push(`${path}: loose fields → values`);
    }
  }
  // 6. design style: alias keys inside `style`, and hoist loose style keys into `style`
  if (mode === "design") {
    if (op.style !== undefined) op.style = normalizeStyle(op.style, mode, `${path}.style`, notes);
    if (name === "set_style" || name === "add_block") {
      for (const key of Object.keys(op)) {
        if (key === "op" || fields.has(key)) continue;
        const canonical = STYLE_KEYS.has(key) ? key : STYLE_ALIASES.design[key];
        if (!canonical || !STYLE_KEYS.has(canonical)) continue;
        const style: Json = op.style && typeof op.style === "object" && !Array.isArray(op.style) ? { ...(op.style as Json) } : {};
        if (op.style !== undefined && (typeof op.style !== "object" || Array.isArray(op.style))) continue;
        if (style[canonical] === undefined) style[canonical] = op[key];
        op.style = style;
        delete op[key];
        notes.push(`${path}.${key} → style.${canonical}`);
      }
    }
    if (name === "set_table" && op.table && typeof op.table === "object" && !Array.isArray(op.table)) {
      const table = op.table as Json;
      delete op.table;
      for (const [k, v] of Object.entries(table)) if (op[k] === undefined) op[k] = v;
    }
    if (name === "add_block") {
      const tableKeys = ["head", "body", "showHead", "repeatHead", "headWidthPercentages", "tableStyles", "headStyles", "bodyStyles", "columnStyles"];
      const loose = tableKeys.filter((k) => op[k] !== undefined);
      if (loose.length) {
        const table: Json = op.table && typeof op.table === "object" && !Array.isArray(op.table) ? { ...(op.table as Json) } : {};
        for (const k of loose) { table[k] = op[k]; delete op[k]; }
        op.table = table;
        notes.push(`${path}: table fields → table`);
      }
    }
    if (op.place && typeof op.place === "object" && !Array.isArray(op.place)) op.place = normalizePlace(op.place as Json, path, notes);
  }
  return op;
}

function normalizePlace(place: Json, path: string, notes: string[]): Json {
  const out: Json = {};
  const names: Record<string, string> = { relative_to: "relativeTo", anchor: "relativeTo", target: "relativeTo", block: "relativeTo", gap: "gapMm", gap_mm: "gapMm", side: "position", direction: "position" };
  const positions: Record<string, string> = { left: "left_of", right: "right_of", under: "below", over: "above", before: "above", after: "below" };
  for (const [key, value] of Object.entries(place)) {
    const canonical = names[key];
    if (canonical && place[canonical] === undefined) { out[canonical] = value; notes.push(`${path}.place.${key} → ${canonical}`); } else out[key] = value;
  }
  if (typeof out.position === "string" && positions[out.position]) {
    notes.push(`${path}.place.position "${out.position}" → "${positions[out.position]}"`);
    out.position = positions[out.position];
  }
  return out;
}

// ── Light coercion by published type ───────────────────────────────────────
function coerce(value: unknown, schema: Json | undefined): unknown {
  if (!schema) return value;
  if ((schema.type === "number" || schema.type === "integer") && typeof value === "string") return asNumber(value) ?? value;
  if (schema.type === "boolean" && typeof value === "string") return asBool(value) ?? value;
  if (schema.type === "string" && !schema.enum && (typeof value === "number" || typeof value === "boolean")) return String(value);
  if (schema.type === "array" && Array.isArray(value)) return value.map((v) => coerce(v, schema.items as Json));
  if (schema.type === "object" && schema.properties && value && typeof value === "object" && !Array.isArray(value)) {
    const props = schema.properties as Record<string, Json>;
    return Object.fromEntries(Object.entries(value as Json).map(([k, v]) => [k, coerce(v, props[k])]));
  }
  return value;
}

// ── Validation → structured errors ─────────────────────────────────────────
type ZDef = { type?: string; innerType?: z.ZodType; shape?: Record<string, z.ZodType>; element?: z.ZodType; options?: z.ZodType[]; in?: z.ZodType };
const defOf = (s: z.ZodType) => (s as unknown as { _zod: { def: ZDef } })._zod.def;
function unwrap(schema: z.ZodType | undefined): z.ZodType | undefined {
  let s = schema;
  for (let i = 0; s && i < 6; i++) {
    const def = defOf(s);
    if (def.innerType) s = def.innerType;
    else if (def.type === "pipe" && def.in) s = def.in;
    else break;
  }
  return s;
}
function shapeAt(root: z.ZodType, path: PropertyKey[]): string[] | undefined {
  let s: z.ZodType | undefined = root;
  for (const key of path) {
    s = unwrap(s);
    if (!s) return undefined;
    const def = defOf(s);
    if (def.type === "union") s = def.options?.map((o) => unwrap(o)).find((o) => o && defOf(o).type === "object");
    s = unwrap(s);
    if (!s) return undefined;
    const d = defOf(s);
    if (typeof key === "number") s = d.element;
    else s = d.shape?.[String(key)];
  }
  s = unwrap(s);
  if (s && defOf(s).type === "union") s = defOf(s).options?.map((o) => unwrap(o)).find((o) => o && defOf(o).type === "object");
  const shape = s && defOf(s).shape;
  return shape ? Object.keys(shape) : undefined;
}
const optionOf = (schema: { options: readonly unknown[] }, name: string) =>
  schema.options.find((o) => (o as { shape: { op: { value: string } } }).shape.op.value === name) as z.ZodType;

const exampleFor = (mode: EditMode, op: string) => (mode === "design" ? OP_EXAMPLES.design : OP_EXAMPLES.touchup).find((e) => e.op === op);

function validateOp(mode: EditMode, op: unknown, index: number): { op: unknown } | { issue: InputIssue } {
  const names = mode === "design" ? DESIGN_OP_NAMES : TOUCHUP_OP_NAMES;
  const fieldsByOp = mode === "design" ? DESIGN_FIELDS : TOUCHUP_FIELDS;
  const path = `ops[${index}]`;
  if (!op || typeof op !== "object" || Array.isArray(op)) {
    return issueOf(path, `${path} must be an object with an "op" field.`, `Example: ${JSON.stringify(OP_EXAMPLES[mode][0])}`, { opIndex: index, example: OP_EXAMPLES[mode][0] });
  }
  const name = (op as Json).op;
  if (typeof name !== "string" || !fieldsByOp.has(name)) {
    const near = typeof name === "string" ? closestName(camelToSnake(name), names) : undefined;
    return {
      issue: {
        field: `${path}.op`, opIndex: index, ...(near ? { suggestion: near } : {}), validValues: names,
        message: name === undefined ? `${path}.op is missing.` : `${path}.op '${String(name)}' is not a known operation.${near ? ` Did you mean '${near}'?` : ""}`,
        hint: `Valid ops: ${names.join(", ")}. Nothing was changed.`,
        ...(near ? { example: exampleFor(mode, near) } : {}),
      },
    };
  }
  const schema = mode === "design" ? assetOpSchema : pdfEditOpSchema;
  const parsed = schema.safeParse(op);
  if (parsed.success) return { op: parsed.data };
  // Unknown keys first: they carry the "Did you mean" hint and usually explain any missing-field error.
  const issue = parsed.error.issues.find((i) => i.code === "unrecognized_keys") ?? parsed.error.issues[0]!;
  const rel = issue.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("");
  const field = `${path}${rel}`;
  const root = optionOf(mode === "design" ? assetOpSchema : pdfEditOpSchema, name);
  const example = exampleFor(mode, name);
  const base = { opIndex: index, ...(example ? { example } : {}) };
  if (issue.code === "unrecognized_keys") {
    const key = issue.keys[0]!;
    const valid = shapeAt(root, issue.path)?.filter((k) => k !== "op");
    const near = valid && closestName(key, valid);
    const owners = !issue.path.length ? [...fieldsByOp].filter(([, f]) => f.has(key)).map(([n]) => n) : [];
    return {
      issue: {
        ...base, field: `${field}.${key}`,
        ...(near ? { suggestion: near } : {}), ...(valid ? { validValues: valid } : {}),
        message: `Unknown field '${key}' for ${name}${issue.path.length ? ` at ${field}` : ""}.${near ? ` Did you mean '${near}'?` : ""}`,
        hint: `${valid ? `${name} accepts: ${valid.join(", ")}. ` : ""}${owners.length ? `'${key}' belongs to ${owners.slice(0, 4).join(", ")}. ` : ""}Remove or rename it and resend the whole batch; nothing was changed.`,
      },
    };
  }
  if (issue.code === "invalid_value") {
    const values = (issue as { values: unknown[] }).values.map(String);
    const given = (() => { let cur: unknown = op; for (const k of issue.path) cur = (cur as Json | undefined)?.[k as string]; return cur; })();
    const near = typeof given === "string" ? closestName(given, values) : undefined;
    return { issue: { ...base, field, ...(near ? { suggestion: near } : {}), validValues: values,
      message: `${field} must be one of: ${values.join(", ")}.${near ? ` Did you mean '${near}'?` : ""}`, hint: "Fix the value and resend the whole batch; nothing was changed." } };
  }
  const missing = issue.code === "invalid_type" && /received undefined/.test(issue.message);
  return { issue: { ...base, field, message: `${field}: ${issue.message}`,
    hint: `${missing ? `${name} requires '${issue.path[issue.path.length - 1] as string}'. ` : ""}Fix this field and resend the whole batch; nothing was changed.` } };
}

export interface ImageFile { fileName: string; mimeType: string; base64: string; size?: number }
const imageFileSchema = z.looseObject({ fileName: z.string(), mimeType: z.string(), base64: z.string(), size: z.number().optional() });
export interface EditRequest<Op> {
  docId: string;
  baseVersion?: number;
  viewerDocId?: string;
  dryRun?: boolean;
  atomic?: boolean;
  preview?: boolean;
  previewPage?: number;
  images?: ImageFile[];
  ops: Op[];
}
export type DesignEditRequest = EditRequest<AssetOp>;
export type TouchupEditRequest = EditRequest<z.infer<typeof pdfEditOpSchema>>;

const MAX_OPS = 200;
function normalizeEdit<Op>(mode: EditMode, raw: unknown): { request: EditRequest<Op>; notes: string[] } | { issue: InputIssue } {
  const notes: string[] = [];
  const top = normalizeTop(raw, EDIT_TOP, notes);
  if ("issue" in top) return top;
  const input = top.input;
  const bad = coerceTop(input);
  if (bad) return { issue: bad };
  if (typeof input.docId !== "string" || !input.docId) {
    return issueOf("docId", "docId is required.", `Pass the docId from ${mode === "design" ? "open_asset_editor" : "open_pdf_editor"}.`, { example: { docId: "…", baseVersion: 1, ops: [OP_EXAMPLES[mode][0]] } });
  }
  let ops = input.ops;
  if (typeof ops === "string") {
    try { ops = JSON.parse(ops); notes.push("ops parsed from a JSON string"); } catch {
      return issueOf("ops", "ops must be an array of operation objects, not a string.", "Send ops as a JSON array.", { example: [OP_EXAMPLES[mode][0]] });
    }
  }
  if (ops && typeof ops === "object" && !Array.isArray(ops)) { ops = [ops]; notes.push("single op wrapped in ops[]"); }
  if (!Array.isArray(ops) || !ops.length) {
    return issueOf("ops", ops === undefined ? "ops is required." : "ops must be a non-empty array.", `Send 1–${MAX_OPS} operations in ops[].`, { example: [OP_EXAMPLES[mode][0]] });
  }
  if (ops.length > MAX_OPS) return issueOf("ops", `Too many operations (${ops.length}, limit ${MAX_OPS}).`, "Split the batch.");
  const published = mode === "design" ? DESIGN_OP_ITEM_SCHEMA : TOUCHUP_OP_ITEM_SCHEMA;
  const valid: unknown[] = [];
  for (const [i, rawOp] of ops.entries()) {
    const normalized = normalizeOp(mode, rawOp, i, notes);
    const coerced = normalized && typeof normalized === "object" && !Array.isArray(normalized)
      ? Object.fromEntries(Object.entries(normalized as Json).map(([k, v]) => [k, coerce(v, (published.properties as Record<string, Json>)[k])]))
      : normalized;
    const checked = validateOp(mode, coerced, i);
    if ("issue" in checked) return checked;
    valid.push(checked.op);
  }
  let images: ImageFile[] | undefined;
  if (input.images !== undefined) {
    const parsed = z.array(imageFileSchema).safeParse(input.images);
    if (!parsed.success) return issueOf("images", "images must be an array of attached image files.", "Reference attached JPEG/PNG files and use their 0-based index in ops.");
    images = parsed.data as ImageFile[];
  }
  return {
    request: {
      docId: input.docId,
      ...(typeof input.viewerDocId === "string" ? { viewerDocId: input.viewerDocId } : {}),
      ...(input.baseVersion !== undefined ? { baseVersion: input.baseVersion as number } : {}),
      ...(input.dryRun !== undefined ? { dryRun: input.dryRun as boolean } : {}),
      ...(input.atomic !== undefined ? { atomic: input.atomic as boolean } : {}),
      ...(input.preview !== undefined ? { preview: input.preview as boolean } : {}),
      ...(input.previewPage !== undefined ? { previewPage: input.previewPage as number } : {}),
      ...(images ? { images } : {}),
      ops: valid as Op[],
    },
    notes,
  };
}

export const normalizeDesignInput = (raw: unknown) => normalizeEdit<AssetOp>("design", raw);
export const normalizeTouchupInput = (raw: unknown) => normalizeEdit<z.infer<typeof pdfEditOpSchema>>("touchup", raw);

export function normalizeUndoInput(raw: unknown): { request: { docId: string; baseVersion?: number; steps?: number; targetVersion?: number }; notes: string[] } | { issue: InputIssue } {
  const notes: string[] = [];
  const top = normalizeTop(raw, UNDO_TOP, notes);
  if ("issue" in top) return top;
  const bad = coerceTop(top.input);
  if (bad) return { issue: bad };
  if (typeof top.input.docId !== "string" || !top.input.docId) return issueOf("docId", "docId is required.", "Pass the docId of the document to roll back.");
  const { steps, targetVersion, baseVersion } = top.input;
  if (typeof steps === "number" && steps < 1) return issueOf("steps", "Use at least 1 step.", "Send steps: 1 to undo the last edit.");
  if (typeof targetVersion === "number" && (targetVersion < 1 || (typeof baseVersion === "number" && targetVersion >= baseVersion)))
    return issueOf("targetVersion", "Choose a positive targetVersion earlier than baseVersion.", "Read the current version, then choose an earlier version.");
  return { request: top.input as { docId: string; baseVersion?: number; steps?: number; targetVersion?: number }, notes };
}

/** Self-healing failure: `{ code: "invalid_args", field, suggestion, hint }` in structuredContent and as JSON text. */
export function invalidArgs(issue: InputIssue): CallToolResult {
  const structuredContent = { code: "invalid_args", ...issue };
  return { isError: true, structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }] };
}

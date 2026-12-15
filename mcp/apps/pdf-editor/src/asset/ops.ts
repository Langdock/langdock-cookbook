import { RE2JS } from "re2js";
import { fitText } from "./diagnostics.ts";
import type {
  Alignment,
  AssetOp,
  AssetPage,
  BarcodeType,
  Block,
  BlockAlignment,
  BlockOrder,
  CheckboxBlock,
  DateBlock,
  DistributeAxis,
  EllipseBlock,
  ImageBlock,
  LineBlock,
  LinearBarcodeBlock,
  LinearBarcodeType,
  OpImage,
  OpResult,
  QrcodeBlock,
  RadioGroupBlock,
  RectangleBlock,
  SvgBlock,
  TableBlock,
  TableBoxDimension,
  TableCellStyle,
  TableColumnStyles,
  TablePatch,
  TextBlock,
  TextStyle,
  TimeBlock,
  VerticalAlignment,
} from "./types.ts";
import {
  MAX_TEXT_CONTENT_LENGTH,
  validateBarcodeContent,
  validateDateContent,
  validateImageDataUrl,
  validateLinkUrl,
  validateSvgContent,
  validateTableContent,
  validateTimeContent,
} from "./validate.ts";

export interface OpsFontLookup {
  resolve?(name: string): { fontKey: string; exact: boolean };
  has(key: string): boolean;
  fallbackKey?: string;
  entries?: ReadonlyArray<{ key: string }>;
}

/** Max decoded bytes per image passed to apply_asset_edits (10 MB). */
export const MAX_OP_IMAGE_BYTES = 10 * 1024 * 1024;
/** Max number of images accepted in a single apply_asset_edits call. */
export const MAX_OP_IMAGES_PER_CALL = 20;
/** Max total decoded bytes across all images in a single apply_asset_edits call (40 MB). */
export const MAX_OP_IMAGES_TOTAL_BYTES = 40 * 1024 * 1024;

/** An OpImage that may carry a pre-validation error from sharp decoding. */
export type DecodedOpImage = OpImage & { error?: string };

/** Background PDF page source plan produced alongside `pages` by `applyOpsWithPlan`. */
export type BgPageSource =
  | { kind: "existing"; index: number }
  | { kind: "blank"; width: number; height: number };

const ALIGNMENTS = new Set<Alignment>(["left", "center", "right", "justify"]);
const VERTICAL_ALIGNMENTS = new Set<VerticalAlignment>(["top", "middle", "bottom"]);
const BLOCK_ALIGNMENTS = new Set<BlockAlignment>(["left", "center", "right", "top", "middle", "bottom"]);
const DISTRIBUTE_AXES = new Set<DistributeAxis>(["horizontal", "vertical"]);
const BLOCK_ORDERS = new Set<BlockOrder>(["front", "back", "forward", "backward"]);
const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const DEFAULT_FONT_KEY = "NotoSans-Regular";
const MAX_LISTED_BLOCKS = 20;

const LINEAR_BARCODE_TYPES = new Set<LinearBarcodeType>(["code128", "ean13", "code39", "upca", "pdf417"]);
const BARCODE_TYPES = new Set<BarcodeType>(["qrcode", ...LINEAR_BARCODE_TYPES]);

const DEFAULT_BARCODE_CONTENT: Record<BarcodeType, string> = {
  qrcode: "https://pdfme.com/",
  code128: "This is Code 128!",
  ean13: "2112345678900",
  code39: "THIS IS CODE 39",
  upca: "416000336108",
  pdf417: "This is PDF417!",
};

const DEFAULT_SVG_CONTENT =
  '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><rect width="100" height="100" fill="#000000"/></svg>';

export function normalizeHexColor(value: string): string | null {
  const match = HEX_COLOR_RE.exec(value);
  if (!match) return null;
  const hex = match[1]!.toLowerCase();
  if (hex.length === 3) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return `#${hex}`;
}

/** Validate an OpImage as JPEG or PNG, enforcing caps and surfacing any decode error. */
export function validateOpImage(
  index: number,
  images: ReadonlyArray<DecodedOpImage>,
): { ok: true; dataUrl: string } | { ok: false; message: string } {
  if (images.length > MAX_OP_IMAGES_PER_CALL) {
    return {
      ok: false,
      message: `Too many images (${images.length}, limit ${MAX_OP_IMAGES_PER_CALL} per call).`,
    };
  }
  if (!Number.isInteger(index) || index < 0 || index >= images.length) {
    return {
      ok: false,
      message:
        images.length === 0
          ? `Image index ${index} out of range (no images provided).`
          : `Image index ${index} out of range (valid: 0-${images.length - 1}).`,
    };
  }
  const entry = images[index];
  if (entry?.error) {
    return { ok: false, message: entry.error };
  }
  const checked = validateImageDataUrl(entry?.dataUrl ?? "", `Image ${index}`, MAX_OP_IMAGE_BYTES);
  if (!checked.ok) {
    return { ok: false, message: checked.message };
  }
  return { ok: true, dataUrl: checked.dataUrl };
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** True when the box overlaps the page at all (partial edge overlap is allowed). */
function overlapsPage(x: number, y: number, width: number, height: number, page: AssetPage): boolean {
  return x + width > 0 && x < page.width && y + height > 0 && y < page.height;
}

function findBlock(pages: AssetPage[], name: string): { pageIndex: number; blockIndex: number; page: AssetPage; block: Block } | null {
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex]!;
    for (let blockIndex = 0; blockIndex < page.blocks.length; blockIndex++) {
      const block = page.blocks[blockIndex]!;
      if (block.name === name) {
        return { pageIndex, blockIndex, page, block };
      }
    }
  }
  return null;
}

function allBlockNames(pages: AssetPage[]): string[] {
  const names: string[] = [];
  for (const page of pages) {
    for (const block of page.blocks) {
      names.push(block.name);
    }
  }
  return names;
}

function unknownBlockMessage(name: string, pages: AssetPage[]): string {
  const names = allBlockNames(pages);
  const pageCount = `${pages.length} page${pages.length === 1 ? "" : "s"}`;
  if (names.length === 0) {
    return `Unknown block "${name}" (document has 0 blocks across ${pageCount}).`;
  }
  const listed =
    names.length <= MAX_LISTED_BLOCKS
      ? names.join(", ")
      : `${names.slice(0, MAX_LISTED_BLOCKS).join(", ")}, ... (${names.length} total)`;
  return `Unknown block "${name}" (${pageCount}; valid blocks: ${listed}).`;
}

function fontListHint(fonts: OpsFontLookup): string {
  if (fonts.entries?.length) {
    return ` (available: ${fonts.entries.map((entry) => entry.key).join(", ")})`;
  }
  return "";
}

function defaultFontKey(fonts: OpsFontLookup): string {
  if (fonts.fallbackKey && fonts.has(fonts.fallbackKey)) return fonts.fallbackKey;
  if (fonts.entries?.length && fonts.has(fonts.entries[0]!.key)) return fonts.entries[0]!.key;
  return DEFAULT_FONT_KEY;
}

function uniqueBlockName(baseName: string, used: Set<string>): string {
  const trimmed = baseName.trim() || "block";
  let candidate = `${trimmed}-copy`;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${trimmed}-copy${n++}`;
  }
  used.add(candidate);
  return candidate;
}

const ALLOWED_STYLE_KEYS: Record<Block["type"], ReadonlySet<keyof TextStyle>> = {
  text: new Set([
    "fontName",
    "fontSize",
    "fontColor",
    "lineHeight",
    "alignment",
    "verticalAlignment",
    "characterSpacing",
    "opacity",
    "backgroundColor",
    "link",
  ]),
  image: new Set(["opacity", "link"]),
  rectangle: new Set(["borderWidth", "borderColor", "color", "radius", "opacity", "link"]),
  ellipse: new Set(["borderWidth", "borderColor", "color", "radius", "opacity", "link"]),
  line: new Set(["color", "opacity", "link"]),
  qrcode: new Set(["backgroundColor", "barColor", "opacity", "link"]),
  code128: new Set(["backgroundColor", "barColor", "textColor", "includetext", "opacity", "link"]),
  ean13: new Set(["backgroundColor", "barColor", "textColor", "includetext", "opacity", "link"]),
  code39: new Set(["backgroundColor", "barColor", "textColor", "includetext", "opacity", "link"]),
  upca: new Set(["backgroundColor", "barColor", "textColor", "includetext", "opacity", "link"]),
  pdf417: new Set(["backgroundColor", "barColor", "opacity", "link"]),
  table: new Set(["opacity", "link"]),
  checkbox: new Set(["color", "opacity", "link"]),
  radioGroup: new Set(["color", "group", "opacity", "link"]),
  date: new Set([
    "fontName",
    "fontSize",
    "fontColor",
    "alignment",
    "characterSpacing",
    "backgroundColor",
    "format",
    "locale",
    "opacity",
    "link",
  ]),
  time: new Set([
    "fontName",
    "fontSize",
    "fontColor",
    "alignment",
    "characterSpacing",
    "backgroundColor",
    "format",
    "locale",
    "opacity",
    "link",
  ]),
  svg: new Set(["opacity", "link"]),
};

function validateStyle(
  style: TextStyle,
  fonts: OpsFontLookup,
  blockType: Block["type"],
  requireNonEmpty: boolean,
): { ok: true; patch: TextStyle } | { ok: false; message: string } {
  if (!style || typeof style !== "object" || Array.isArray(style)) {
    return { ok: false, message: "style must be an object." };
  }
  const allowed = ALLOWED_STYLE_KEYS[blockType];
  for (const [key, value] of Object.entries(style)) {
    if (value !== undefined && key !== "rotate" && !allowed.has(key as keyof TextStyle)) {
      return { ok: false, message: `Style property "${key}" does not apply to ${blockType} blocks.` };
    }
  }

  const patch: TextStyle = {};
  let count = 0;

  if (style.rotate !== undefined) {
    if (!isFiniteNum(style.rotate)) return { ok: false, message: "rotate must be a finite angle." };
    patch.rotate = style.rotate;
    count++;
  }
  if (style.fontName !== undefined) {
    if (typeof style.fontName === "string" && !fonts.has(style.fontName)) {
      const normalized = (key: string) =>
        key
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "")
          .replace(/regular$/, "");
      const match = fonts.entries?.find((e) => normalized(e.key) === normalized(style.fontName!));
      const resolved = fonts.resolve?.(match?.key ?? style.fontName);
      if (match || resolved?.exact || (resolved && resolved.fontKey !== fonts.fallbackKey))
        style = { ...style, fontName: match?.key ?? resolved!.fontKey };
    }
    if (typeof style.fontName !== "string" || !fonts.has(style.fontName)) {
      return { ok: false, message: `Unknown fontName "${String(style.fontName)}"${fontListHint(fonts)}.` };
    }
    patch.fontName = style.fontName;
    count++;
  }
  if (style.fontSize !== undefined) {
    if (!isFiniteNum(style.fontSize) || style.fontSize < 1 || style.fontSize > 400) {
      return { ok: false, message: `fontSize must be between 1 and 400 pt (got ${String(style.fontSize)}).` };
    }
    patch.fontSize = style.fontSize;
    count++;
  }
  if (style.fontColor !== undefined) {
    const normalized = typeof style.fontColor === "string" ? normalizeHexColor(style.fontColor) : null;
    if (!normalized) {
      return { ok: false, message: `fontColor must be #rrggbb or #rgb (got "${String(style.fontColor)}").` };
    }
    patch.fontColor = normalized;
    count++;
  }
  if (style.lineHeight !== undefined) {
    if (!isFiniteNum(style.lineHeight) || style.lineHeight <= 0 || style.lineHeight > 10) {
      return { ok: false, message: `lineHeight must be > 0 and <= 10 (got ${String(style.lineHeight)}).` };
    }
    patch.lineHeight = style.lineHeight;
    count++;
  }
  if (style.alignment !== undefined) {
    if (!ALIGNMENTS.has(style.alignment)) {
      return { ok: false, message: `alignment must be one of left, center, right, justify (got "${String(style.alignment)}").` };
    }
    patch.alignment = style.alignment;
    count++;
  }
  if (style.verticalAlignment !== undefined) {
    if (!VERTICAL_ALIGNMENTS.has(style.verticalAlignment)) {
      return {
        ok: false,
        message: `verticalAlignment must be one of top, middle, bottom (got "${String(style.verticalAlignment)}").`,
      };
    }
    patch.verticalAlignment = style.verticalAlignment;
    count++;
  }
  if (style.characterSpacing !== undefined) {
    if (!isFiniteNum(style.characterSpacing)) {
      return { ok: false, message: `characterSpacing must be a finite number (got ${String(style.characterSpacing)}).` };
    }
    patch.characterSpacing = style.characterSpacing;
    count++;
  }
  if (style.opacity !== undefined) {
    if (!isFiniteNum(style.opacity) || style.opacity < 0 || style.opacity > 1) {
      return { ok: false, message: `opacity must be between 0 and 1 (got ${String(style.opacity)}).` };
    }
    patch.opacity = style.opacity;
    count++;
  }
  if (style.borderWidth !== undefined) {
    if (!isFiniteNum(style.borderWidth) || style.borderWidth < 0) {
      return { ok: false, message: `borderWidth must be >= 0 mm (got ${String(style.borderWidth)}).` };
    }
    patch.borderWidth = style.borderWidth;
    count++;
  }
  if (style.borderColor !== undefined) {
    if (style.borderColor === "") {
      patch.borderColor = "";
    } else {
      const normalized = typeof style.borderColor === "string" ? normalizeHexColor(style.borderColor) : null;
      if (!normalized) {
        return { ok: false, message: `borderColor must be #rrggbb, #rgb, or "" (got "${String(style.borderColor)}").` };
      }
      patch.borderColor = normalized;
    }
    count++;
  }
  if (style.color !== undefined) {
    if (style.color === "" && (blockType === "rectangle" || blockType === "ellipse")) {
      patch.color = "";
    } else {
      const normalized = typeof style.color === "string" ? normalizeHexColor(style.color) : null;
      if (!normalized) {
        return {
          ok: false,
          message:
            blockType === "rectangle" || blockType === "ellipse"
              ? `color must be #rrggbb, #rgb, or "" (got "${String(style.color)}").`
              : `color must be #rrggbb or #rgb (got "${String(style.color)}").`,
        };
      }
      patch.color = normalized;
    }
    count++;
  }
  if (style.radius !== undefined) {
    if (!isFiniteNum(style.radius) || style.radius < 0) {
      return { ok: false, message: `radius must be >= 0 mm (got ${String(style.radius)}).` };
    }
    patch.radius = style.radius;
    count++;
  }
  if (style.backgroundColor !== undefined) {
    const allowEmpty = blockType === "text" || blockType === "date" || blockType === "time";
    if (style.backgroundColor === "" && allowEmpty) {
      patch.backgroundColor = "";
    } else {
      const normalized = typeof style.backgroundColor === "string" ? normalizeHexColor(style.backgroundColor) : null;
      if (!normalized) {
        return {
          ok: false,
          message: allowEmpty
            ? `backgroundColor must be #rrggbb, #rgb, or "" (got "${String(style.backgroundColor)}").`
            : `backgroundColor must be #rrggbb or #rgb (got "${String(style.backgroundColor)}").`,
        };
      }
      patch.backgroundColor = normalized;
    }
    count++;
  }
  if (style.barColor !== undefined) {
    const normalized = typeof style.barColor === "string" ? normalizeHexColor(style.barColor) : null;
    if (!normalized) {
      return { ok: false, message: `barColor must be #rrggbb or #rgb (got "${String(style.barColor)}").` };
    }
    patch.barColor = normalized;
    count++;
  }
  if (style.textColor !== undefined) {
    const normalized = typeof style.textColor === "string" ? normalizeHexColor(style.textColor) : null;
    if (!normalized) {
      return { ok: false, message: `textColor must be #rrggbb or #rgb (got "${String(style.textColor)}").` };
    }
    patch.textColor = normalized;
    count++;
  }
  if (style.includetext !== undefined) {
    if (typeof style.includetext !== "boolean") {
      return { ok: false, message: `includetext must be a boolean (got ${String(style.includetext)}).` };
    }
    patch.includetext = style.includetext;
    count++;
  }
  if (style.group !== undefined) {
    if (typeof style.group !== "string" || !style.group.trim()) {
      return { ok: false, message: "group must be a non-empty string." };
    }
    patch.group = style.group.trim();
    count++;
  }
  if (style.format !== undefined) {
    if (typeof style.format !== "string" || !style.format.trim()) {
      return { ok: false, message: "format must be a non-empty string." };
    }
    patch.format = style.format.trim();
    count++;
  }
  if (style.locale !== undefined) {
    if (typeof style.locale !== "string") {
      return { ok: false, message: "locale must be a string." };
    }
    patch.locale = style.locale.trim();
    count++;
  }
  if (style.link !== undefined) {
    const linkCheck = validateLinkUrl(style.link);
    if (!linkCheck.ok) {
      return { ok: false, message: linkCheck.message };
    }
    patch.link = linkCheck.link;
    count++;
  }

  if (requireNonEmpty && count === 0) {
    return { ok: false, message: "style must set at least one property." };
  }
  return { ok: true, patch };
}

function applyStylePatchToBlock(block: Block, patch: TextStyle): void {
  const { link, locale, ...rest } = patch;
  Object.assign(block, rest);
  if (locale !== undefined) {
    if (locale === "") {
      delete (block as unknown as Record<string, unknown>).locale;
    } else {
      (block as unknown as Record<string, unknown>).locale = locale;
    }
  }
  if (link !== undefined) {
    if (link === "") {
      delete block.link;
    } else {
      block.link = link;
    }
  }
}

function defaultBox(val: number): TableBoxDimension {
  return { top: val, right: val, bottom: val, left: val };
}

function createDefaultTableBlock(
  name: string,
  x: number,
  y: number,
  width: number,
  height: number,
  fallbackFont: string,
): TableBlock {
  return {
    name,
    type: "table",
    position: { x, y },
    width,
    height,
    content: "[]",
    showHead: true,
    repeatHead: false,
    head: ["Column 1", "Column 2", "Column 3"],
    headWidthPercentages: [33.33, 33.33, 33.34],
    tableStyles: {
      borderColor: "#000000",
      borderWidth: 0.3,
    },
    headStyles: {
      fontName: fallbackFont,
      alignment: "left",
      verticalAlignment: "middle",
      fontSize: 13,
      lineHeight: 1,
      characterSpacing: 0,
      fontColor: "#ffffff",
      backgroundColor: "#2980ba",
      borderColor: "",
      borderWidth: defaultBox(0),
      padding: defaultBox(5),
    },
    bodyStyles: {
      fontName: fallbackFont,
      alignment: "left",
      verticalAlignment: "middle",
      fontSize: 13,
      lineHeight: 1,
      characterSpacing: 0,
      fontColor: "#000000",
      backgroundColor: "",
      borderColor: "#888888",
      borderWidth: defaultBox(0.1),
      padding: defaultBox(5),
      alternateBackgroundColor: "#f5f5f5",
    },
    columnStyles: {},
  };
}

function patchBoxDimension(
  current: TableBoxDimension,
  patch: Partial<TableBoxDimension> | number,
  label: string,
): { ok: true; value: TableBoxDimension } | { ok: false; message: string } {
  if (typeof patch === "number") {
    if (!Number.isFinite(patch) || patch < 0) {
      return { ok: false, message: `${label} must be >= 0.` };
    }
    return { ok: true, value: defaultBox(patch) };
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, message: `${label} must be a number or { top, right, bottom, left }.` };
  }
  const next: TableBoxDimension = { ...current };
  for (const side of ["top", "right", "bottom", "left"] as const) {
    if (patch[side] !== undefined) {
      if (!isFiniteNum(patch[side]) || patch[side]! < 0) {
        return { ok: false, message: `${label}.${side} must be a non-negative finite number.` };
      }
      next[side] = patch[side]!;
    }
  }
  return { ok: true, value: next };
}

function patchTableCellStyle<T extends TableCellStyle>(
  current: T,
  patch: Record<string, unknown>,
  label: string,
  fonts: OpsFontLookup,
  allowAlternateBg: boolean,
): { ok: true; value: T } | { ok: false; message: string } {
  const next = { ...current } as Record<string, unknown>;
  if (patch.fontName !== undefined) {
    if (patch.fontName === "") {
      next.fontName = "";
    } else if (typeof patch.fontName !== "string" || !fonts.has(patch.fontName)) {
      return { ok: false, message: `${label}.fontName uses unknown font "${String(patch.fontName)}"${fontListHint(fonts)}.` };
    } else {
      next.fontName = patch.fontName;
    }
  }
  if (patch.alignment !== undefined) {
    if (!ALIGNMENTS.has(patch.alignment as Alignment)) {
      return { ok: false, message: `${label}.alignment must be left, center, right, or justify.` };
    }
    next.alignment = patch.alignment;
  }
  if (patch.verticalAlignment !== undefined) {
    if (!VERTICAL_ALIGNMENTS.has(patch.verticalAlignment as VerticalAlignment)) {
      return { ok: false, message: `${label}.verticalAlignment must be top, middle, or bottom.` };
    }
    next.verticalAlignment = patch.verticalAlignment;
  }
  if (patch.fontSize !== undefined) {
    if (!isFiniteNum(patch.fontSize) || patch.fontSize < 1 || patch.fontSize > 400) {
      return { ok: false, message: `${label}.fontSize must be between 1 and 400.` };
    }
    next.fontSize = patch.fontSize;
  }
  if (patch.lineHeight !== undefined) {
    if (!isFiniteNum(patch.lineHeight) || patch.lineHeight <= 0 || patch.lineHeight > 10) {
      return { ok: false, message: `${label}.lineHeight must be > 0 and <= 10.` };
    }
    next.lineHeight = patch.lineHeight;
  }
  if (patch.characterSpacing !== undefined) {
    if (!isFiniteNum(patch.characterSpacing)) {
      return { ok: false, message: `${label}.characterSpacing must be a finite number.` };
    }
    next.characterSpacing = patch.characterSpacing;
  }
  if (patch.fontColor !== undefined) {
    const norm = typeof patch.fontColor === "string" ? normalizeHexColor(patch.fontColor) : null;
    if (!norm) {
      return { ok: false, message: `${label}.fontColor must be #rrggbb or #rgb.` };
    }
    next.fontColor = norm;
  }
  for (const colorKey of ["backgroundColor", "borderColor"] as const) {
    const raw = patch[colorKey];
    if (raw !== undefined) {
      if (raw === "") {
        next[colorKey] = "";
      } else {
        const norm = typeof raw === "string" ? normalizeHexColor(raw) : null;
        if (!norm) {
          return { ok: false, message: `${label}.${colorKey} must be #rrggbb, #rgb, or "".` };
        }
        next[colorKey] = norm;
      }
    }
  }
  if (allowAlternateBg && patch.alternateBackgroundColor !== undefined) {
    if (patch.alternateBackgroundColor === "") {
      next.alternateBackgroundColor = "";
    } else {
      const norm =
        typeof patch.alternateBackgroundColor === "string" ? normalizeHexColor(patch.alternateBackgroundColor) : null;
      if (!norm) {
        return { ok: false, message: `${label}.alternateBackgroundColor must be #rrggbb, #rgb, or "".` };
      }
      next.alternateBackgroundColor = norm;
    }
  }
  if (patch.borderWidth !== undefined) {
    const checked = patchBoxDimension(
      current.borderWidth,
      patch.borderWidth as Partial<TableBoxDimension> | number,
      `${label}.borderWidth`,
    );
    if (!checked.ok) return checked;
    next.borderWidth = checked.value;
  }
  if (patch.padding !== undefined) {
    const checked = patchBoxDimension(
      current.padding,
      patch.padding as Partial<TableBoxDimension> | number,
      `${label}.padding`,
    );
    if (!checked.ok) return checked;
    next.padding = checked.value;
  }
  return { ok: true, value: next as T };
}

function validateAndMergeColumnStyles(
  current: TableColumnStyles,
  patch: TableColumnStyles,
  numCols: number,
): { ok: true; value: TableColumnStyles } | { ok: false; message: string } {
  const next: TableColumnStyles = structuredClone(current);
  const checkIndex = (key: string) => {
    const n = Number(key);
    return Number.isInteger(n) && n >= 0 && n < numCols;
  };
  if (patch.alignment) {
    next.alignment = { ...(next.alignment ?? {}) };
    for (const [col, val] of Object.entries(patch.alignment)) {
      if (!checkIndex(col) || !ALIGNMENTS.has(val)) {
        return { ok: false, message: `columnStyles.alignment has invalid entry (${col}: ${String(val)}).` };
      }
      next.alignment[Number(col)] = val;
    }
  }
  if (patch.verticalAlignment) {
    next.verticalAlignment = { ...(next.verticalAlignment ?? {}) };
    for (const [col, val] of Object.entries(patch.verticalAlignment)) {
      if (!checkIndex(col) || !VERTICAL_ALIGNMENTS.has(val)) {
        return { ok: false, message: `columnStyles.verticalAlignment has invalid entry (${col}: ${String(val)}).` };
      }
      next.verticalAlignment[Number(col)] = val;
    }
  }
  if (patch.cellType) {
    next.cellType = { ...(next.cellType ?? {}) };
    for (const [col, val] of Object.entries(patch.cellType)) {
      if (!checkIndex(col) || (val !== "text" && val !== "image")) {
        return { ok: false, message: `columnStyles.cellType has invalid entry (${col}: ${String(val)}).` };
      }
      next.cellType[Number(col)] = val;
    }
  }
  if (patch.imageHeightMode) {
    next.imageHeightMode = { ...(next.imageHeightMode ?? {}) };
    for (const [col, val] of Object.entries(patch.imageHeightMode)) {
      if (!checkIndex(col) || (val !== "fixed" && val !== "auto")) {
        return { ok: false, message: `columnStyles.imageHeightMode has invalid entry (${col}: ${String(val)}).` };
      }
      next.imageHeightMode[Number(col)] = val;
    }
  }
  if (patch.imageHeight) {
    next.imageHeight = { ...(next.imageHeight ?? {}) };
    for (const [col, val] of Object.entries(patch.imageHeight)) {
      if (!checkIndex(col) || !isFiniteNum(val) || val <= 0) {
        return { ok: false, message: `columnStyles.imageHeight has invalid entry (${col}: ${String(val)}).` };
      }
      next.imageHeight[Number(col)] = val;
    }
  }
  return { ok: true, value: next };
}

function applyTablePatch(
  block: TableBlock,
  patch: TablePatch,
  fonts: OpsFontLookup,
  requireNonEmpty: boolean,
): { ok: true; next: TableBlock } | { ok: false; message: string } {
  const next = structuredClone(block);
  let touched = 0;

  if (patch.head !== undefined) {
    if (!Array.isArray(patch.head) || patch.head.length === 0 || !patch.head.every((h) => typeof h === "string")) {
      return { ok: false, message: "head must be a non-empty array of strings." };
    }
    next.head = [...patch.head];
    touched++;
  }

  let bodyRows: string[][];
  if (patch.body !== undefined) {
    if (!Array.isArray(patch.body)) {
      return { ok: false, message: "body must be an array of string arrays." };
    }
    for (let r = 0; r < patch.body.length; r++) {
      const row = patch.body[r];
      if (!Array.isArray(row) || !row.every((c) => typeof c === "string")) {
        return { ok: false, message: `body row ${r + 1} must be an array of strings.` };
      }
    }
    bodyRows = patch.body.map((r) => [...r]);
    next.content = JSON.stringify(bodyRows);
    touched++;
  } else {
    const parsed = validateTableContent(next.content);
    bodyRows = parsed.ok ? parsed.rows : [];
  }

  for (let r = 0; r < bodyRows.length; r++) {
    if (bodyRows[r]!.length !== next.head.length) {
      return {
        ok: false,
        message: `Table row ${r + 1} has ${bodyRows[r]!.length} column(s), expected ${next.head.length} to match head.`,
      };
    }
  }

  if (patch.headWidthPercentages !== undefined) {
    if (
      !Array.isArray(patch.headWidthPercentages) ||
      patch.headWidthPercentages.length !== next.head.length ||
      !patch.headWidthPercentages.every((w) => isFiniteNum(w) && w > 0)
    ) {
      return {
        ok: false,
        message: `headWidthPercentages must be ${next.head.length} positive numbers matching head length.`,
      };
    }
    next.headWidthPercentages = [...patch.headWidthPercentages];
    touched++;
  } else if (patch.head !== undefined && next.headWidthPercentages.length !== next.head.length) {
    const n = next.head.length;
    const even = Math.floor((100 / n) * 100) / 100;
    const widths = Array.from({ length: n }, () => even);
    widths[n - 1] = Math.round((100 - even * (n - 1)) * 100) / 100;
    next.headWidthPercentages = widths;
  }

  if (patch.showHead !== undefined) {
    if (typeof patch.showHead !== "boolean") {
      return { ok: false, message: "showHead must be a boolean." };
    }
    next.showHead = patch.showHead;
    touched++;
  }
  if (patch.repeatHead !== undefined) {
    if (typeof patch.repeatHead !== "boolean") {
      return { ok: false, message: "repeatHead must be a boolean." };
    }
    next.repeatHead = patch.repeatHead;
    touched++;
  }
  if (patch.tableStyles !== undefined) {
    if (!patch.tableStyles || typeof patch.tableStyles !== "object" || Array.isArray(patch.tableStyles)) {
      return { ok: false, message: "tableStyles must be an object." };
    }
    if (patch.tableStyles.borderColor !== undefined) {
      if (patch.tableStyles.borderColor === "") {
        next.tableStyles.borderColor = "";
      } else {
        const norm =
          typeof patch.tableStyles.borderColor === "string" ? normalizeHexColor(patch.tableStyles.borderColor) : null;
        if (!norm) {
          return { ok: false, message: "tableStyles.borderColor must be #rrggbb, #rgb, or \"\"." };
        }
        next.tableStyles.borderColor = norm;
      }
      touched++;
    }
    if (patch.tableStyles.borderWidth !== undefined) {
      if (!isFiniteNum(patch.tableStyles.borderWidth) || patch.tableStyles.borderWidth < 0) {
        return { ok: false, message: "tableStyles.borderWidth must be >= 0." };
      }
      next.tableStyles.borderWidth = patch.tableStyles.borderWidth;
      touched++;
    }
  }
  if (patch.headStyles !== undefined) {
    if (!patch.headStyles || typeof patch.headStyles !== "object" || Array.isArray(patch.headStyles)) {
      return { ok: false, message: "headStyles must be an object." };
    }
    const checked = patchTableCellStyle(next.headStyles, patch.headStyles as Record<string, unknown>, "headStyles", fonts, false);
    if (!checked.ok) return checked;
    next.headStyles = checked.value;
    touched++;
  }
  if (patch.bodyStyles !== undefined) {
    if (!patch.bodyStyles || typeof patch.bodyStyles !== "object" || Array.isArray(patch.bodyStyles)) {
      return { ok: false, message: "bodyStyles must be an object." };
    }
    const checked = patchTableCellStyle(next.bodyStyles, patch.bodyStyles as Record<string, unknown>, "bodyStyles", fonts, true);
    if (!checked.ok) return checked;
    next.bodyStyles = checked.value;
    touched++;
  }
  if (patch.columnStyles !== undefined) {
    if (!patch.columnStyles || typeof patch.columnStyles !== "object" || Array.isArray(patch.columnStyles)) {
      return { ok: false, message: "columnStyles must be an object." };
    }
    const checked = validateAndMergeColumnStyles(next.columnStyles, patch.columnStyles, next.head.length);
    if (!checked.ok) return checked;
    next.columnStyles = checked.value;
    touched++;
  }

  if (requireNonEmpty && touched === 0) {
    return { ok: false, message: "set_table must provide at least one table field to update." };
  }
  return { ok: true, next };
}

const BLOCK_PREFIX: Record<Block["type"], string> = {
  text: "t",
  image: "img",
  rectangle: "rect",
  ellipse: "ell",
  line: "line",
  qrcode: "qr",
  code128: "bc",
  ean13: "bc",
  code39: "bc",
  upca: "bc",
  pdf417: "bc",
  table: "tbl",
  checkbox: "cb",
  radioGroup: "rg",
  date: "date",
  time: "time",
  svg: "svg",
};

function nextBlockName(pages: AssetPage[], pageNumber: number, type: Block["type"]): string {
  const used = new Set(allBlockNames(pages));
  const prefix = `p${pageNumber}-${BLOCK_PREFIX[type]}`;
  let n = 1;
  while (used.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

function applySingleOp(
  pages: AssetPage[],
  bgPlan: BgPageSource[],
  op: AssetOp,
  index: number,
  images: ReadonlyArray<DecodedOpImage>,
  fonts: OpsFontLookup,
  allowPageOps: boolean,
): OpResult {
  const fail = (message: string): OpResult => ({ index, op: op.op, ok: false, message });
  let placeText: ((size: TextBlock) => { x: number; y: number }) | undefined;
  if ((op.op === "move" || op.op === "add_block") && op.place) {
    const { relativeTo, position, gapMm: gap = 2, align } = op.place;
    const anchor = findBlock(pages, relativeTo);
    const target = op.op === "move" ? findBlock(pages, op.block) : null;
    if (
      !anchor ||
      (op.op === "move" ? !target || target.page !== anchor.page || op.block === relativeTo : op.page !== anchor.pageIndex + 1)
    )
      return fail("Placement needs a different anchor on the same page.");
    const ref = anchor.block;
    const ratio = align === "center" ? 0.5 : ["end", "right", "bottom"].includes(align ?? "") ? 1 : 0;
    const place = (size: { width: number; height: number }) => ({
      x: ref.position.x +
        (position === "left_of" ? -size.width - gap : position === "right_of" ? ref.width + gap : (ref.width - size.width) * ratio),
      y: ref.position.y +
        (position === "above" ? -size.height - gap : position === "below" ? ref.height + gap : (ref.height - size.height) * ratio),
    });
    if (op.op === "add_block" && op.type === "text") {
      placeText = place;
      op = { ...op, x: 0, y: 0 }; // apply placement after fitting
    } else op = { ...op, ...place(op.op === "move" ? target!.block : op) };
  }
  switch (op.op) {
    case "invalid":
      return fail(op.message);
    case "replace_text": {
      if (!op.find || op.find.length > 512) return fail("Provide find (1–512 characters).");
      if (op.page !== undefined && !pages[op.page - 1]) return fail("Page out of range.");
      const re = op.regex ? RE2JS.compile(op.find) : null;
      const updates: { block: TextBlock; next: TextBlock }[] = [];
      search: for (const [i, p] of pages.entries()) {
        if (op.page !== undefined && op.page !== i + 1) continue;
        for (const block of p.blocks) {
          if (block.type !== "text" || (op.block !== undefined && block.name !== op.block)) continue;
          if (!(re ? re.test(block.content) : block.content.includes(op.find))) continue;
          if (op.all && op.replace.length > 1) {
            const maxMatches = Math.floor(MAX_TEXT_CONTENT_LENGTH / op.replace.length);
            if (re) {
              const m = re.matcher(block.content);
              let count = 0;
              while (m.find()) if (++count > maxMatches) return fail("Replacement exceeds the text limit.");
            } else if (block.content.split(op.find).length - 1 > maxMatches) return fail("Replacement exceeds the text limit.");
          }
          const content = re
            ? op.all
              ? re.matcher(block.content).replaceAll(op.replace)
              : re.matcher(block.content).replaceFirst(op.replace)
            : op.all
              ? block.content.replaceAll(op.find, () => op.replace)
              : block.content.replace(op.find, () => op.replace);
          if (content.length > MAX_TEXT_CONTENT_LENGTH) return fail("Replacement exceeds the text limit.");
          const next = { ...block, content };
          fitText(next, op.autoFit);
          updates.push({ block, next });
          if (!op.all) break search;
        }
      }
      if (!updates.length) return fail("No matching text; check get_asset for the page, block and exact words.");
      for (const { block, next } of updates) Object.assign(block, next);
      return { index, op: op.op, ok: true, block: updates[0].block.name };
    }
    case "duplicate_block": {
      const from = findBlock(pages, op.block);
      if (!from) return fail(unknownBlockMessage(op.block, pages));
      const dest = op.targetPage ?? from.pageIndex + 1;
      const page = pages[dest - 1];
      if (!page) return fail("Target page out of range.");
      const copy = structuredClone(from.block);
      delete copy.groupId;
      copy.name = op.name ?? uniqueBlockName(copy.name, new Set(allBlockNames(pages)));
      if (!copy.name.trim() || findBlock(pages, copy.name)) return fail("Choose a new, unique block name.");
      copy.position.x += op.dx ?? 0;
      copy.position.y += op.dy ?? 0;
      if (!overlapsPage(copy.position.x, copy.position.y, copy.width, copy.height, page)) return fail("Copy is outside the page.");
      page.blocks.push(copy);
      return { index, op: op.op, block: copy.name, ok: true, page: dest };
    }
    case "update_table_cell":
    case "add_table_row":
    case "delete_table_row": {
      const found = findBlock(pages, op.block);
      if (!found || found.block.type !== "table") return fail("Choose a table block from get_asset.");
      const body: string[][] = JSON.parse(found.block.content);
      const row = (op.row ?? body.length + 1) - 1;
      if (row < 0 || row > body.length || (row === body.length && op.op !== "add_table_row"))
        return fail("Row out of range (1-based, excluding header).");
      if (op.op === "add_table_row") body.splice(row, 0, op.values);
      else if (op.op === "delete_table_row") body.splice(row, 1);
      else {
        if (op.column < 1 || op.column > body[row].length) return fail("Column out of range (1-based).");
        body[row][op.column - 1] = op.value;
      }
      const checked = applyTablePatch(found.block, { body }, fonts, true);
      if (!checked.ok) return fail(checked.message);
      found.page.blocks[found.blockIndex] = checked.next;
      return { index, op: op.op, block: op.block, ok: true };
    }
    case "set_text": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      const block = found.block;
      if (block.type === "text") {
        if (typeof op.text !== "string") {
          return { index, op: op.op, block: op.block, ok: false, message: "text must be a string." };
        }
        const next = { ...block, content: op.text };
        fitText(next, op.autoFit);
        Object.assign(block, next);
        return { index, op: op.op, block: op.block, ok: true };
      }
      if (BARCODE_TYPES.has(block.type as BarcodeType)) {
        const bcCheck = validateBarcodeContent(block.type as BarcodeType, op.text);
        if (!bcCheck.ok) return { index, op: op.op, block: op.block, ok: false, message: bcCheck.message };
        block.content = bcCheck.content;
        return { index, op: op.op, block: op.block, ok: true };
      }
      if (block.type === "checkbox" || block.type === "radioGroup") {
        if (op.text !== "true" && op.text !== "false") {
          return {
            index,
            op: op.op,
            block: op.block,
            ok: false,
            message: `${block.type} content must be "true" or "false" (got ${JSON.stringify(op.text)}).`,
          };
        }
        block.content = op.text;
        return { index, op: op.op, block: op.block, ok: true };
      }
      if (block.type === "date") {
        const dtCheck = validateDateContent(op.text);
        if (!dtCheck.ok) return { index, op: op.op, block: op.block, ok: false, message: dtCheck.message };
        block.content = dtCheck.content;
        return { index, op: op.op, block: op.block, ok: true };
      }
      if (block.type === "time") {
        const tmCheck = validateTimeContent(op.text);
        if (!tmCheck.ok) return { index, op: op.op, block: op.block, ok: false, message: tmCheck.message };
        block.content = tmCheck.content;
        return { index, op: op.op, block: op.block, ok: true };
      }
      if (block.type === "svg") {
        const svgCheck = validateSvgContent(op.text);
        if (!svgCheck.ok) return { index, op: op.op, block: op.block, ok: false, message: svgCheck.message };
        block.content = svgCheck.content;
        return { index, op: op.op, block: op.block, ok: true };
      }
      const label = block.type === "image" ? "an image" : `a ${block.type}`;
      return {
        index,
        op: op.op,
        block: op.block,
        ok: false,
        message:
          block.type === "table"
            ? `Block "${op.block}" is a table block; use set_table instead of set_text.`
            : `Block "${op.block}" is ${label} block; set_text does not apply to ${block.type} blocks.`,
      };
    }

    case "set_image": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      if (found.block.type !== "image") {
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `Block "${op.block}" is a ${found.block.type} block; set_image only applies to image blocks.`,
        };
      }
      const checked = validateOpImage(op.image, images);
      if (!checked.ok) return { index, op: op.op, block: op.block, ok: false, message: checked.message };
      found.block.content = checked.dataUrl;
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "set_style": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      const checked = validateStyle(op.style, fonts, found.block.type, true);
      if (!checked.ok) return { index, op: op.op, block: op.block, ok: false, message: checked.message };
      applyStylePatchToBlock(found.block, checked.patch);
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "set_table": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      if (found.block.type !== "table") {
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `Block "${op.block}" is a ${found.block.type} block; set_table only applies to table blocks.`,
        };
      }
      const { op: _op, block: _blockName, ...patch } = op;
      const checked = applyTablePatch(found.block, patch, fonts, true);
      if (!checked.ok) return { index, op: op.op, block: op.block, ok: false, message: checked.message };
      found.page.blocks[found.blockIndex] = checked.next;
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "set_link": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      const checked = validateLinkUrl(op.link);
      if (!checked.ok) return { index, op: op.op, block: op.block, ok: false, message: checked.message };
      if (checked.link === "") {
        delete found.block.link;
      } else {
        found.block.link = checked.link;
      }
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "move": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      if (op.x === undefined && op.y === undefined && op.dx === undefined && op.dy === undefined) {
        return { index, op: op.op, block: op.block, ok: false, message: "move requires at least one of x, y, dx, dy (in mm)." };
      }
      if (
        (op.x !== undefined && !isFiniteNum(op.x)) ||
        (op.y !== undefined && !isFiniteNum(op.y)) ||
        (op.dx !== undefined && !isFiniteNum(op.dx)) ||
        (op.dy !== undefined && !isFiniteNum(op.dy))
      ) {
        return { index, op: op.op, block: op.block, ok: false, message: "move coordinates must be finite numbers." };
      }
      const newX = (op.x ?? found.block.position.x) + (op.dx ?? 0);
      const newY = (op.y ?? found.block.position.y) + (op.dy ?? 0);
      if (!overlapsPage(newX, newY, found.block.width, found.block.height, found.page)) {
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `Position (${newX.toFixed(1)}, ${newY.toFixed(1)}) puts block "${op.block}" completely outside page ${found.pageIndex + 1} (${found.page.width.toFixed(1)}×${found.page.height.toFixed(1)} mm).`,
        };
      }
      found.block.position = { x: newX, y: newY };
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "resize": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      if (op.width === undefined && op.height === undefined) {
        return { index, op: op.op, block: op.block, ok: false, message: "resize requires at least one of width or height (in mm)." };
      }
      if (op.width !== undefined && (!isFiniteNum(op.width) || op.width <= 0)) {
        return { index, op: op.op, block: op.block, ok: false, message: `width must be > 0 mm (got ${String(op.width)}).` };
      }
      if (op.height !== undefined && (!isFiniteNum(op.height) || op.height <= 0)) {
        return { index, op: op.op, block: op.block, ok: false, message: `height must be > 0 mm (got ${String(op.height)}).` };
      }
      const newWidth = op.width ?? found.block.width;
      const newHeight = op.height ?? found.block.height;
      if (!overlapsPage(found.block.position.x, found.block.position.y, newWidth, newHeight, found.page)) {
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `Size ${newWidth.toFixed(1)}×${newHeight.toFixed(1)} mm leaves block "${op.block}" completely outside page ${found.pageIndex + 1}.`,
        };
      }
      found.block.width = newWidth;
      found.block.height = newHeight;
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "add_block": {
      if (!Number.isInteger(op.page) || op.page < 1 || op.page > pages.length) {
        return {
          index,
          op: op.op,
          block: op.name,
          ok: false,
          message: `Page ${String(op.page)} is out of range (valid: 1-${pages.length}).`,
        };
      }
      if (!BLOCK_PREFIX[op.type]) {
        return {
          index,
          op: op.op,
          block: op.name,
          ok: false,
          message: `Unsupported block type "${String(op.type)}".`,
        };
      }
      const page = pages[op.page - 1]!;
      if (!isFiniteNum(op.x) || !isFiniteNum(op.y)) {
        return { index, op: op.op, block: op.name, ok: false, message: "x and y must be finite numbers (in mm)." };
      }
      if (!isFiniteNum(op.width) || op.width <= 0 || !isFiniteNum(op.height) || op.height <= 0) {
        return { index, op: op.op, block: op.name, ok: false, message: "width and height must be > 0 mm." };
      }
      if (op.type !== "text" && !overlapsPage(op.x, op.y, op.width, op.height, page)) {
        return {
          index,
          op: op.op,
          block: op.name,
          ok: false,
          message: `Block at (${op.x.toFixed(1)}, ${op.y.toFixed(1)}) ${op.width.toFixed(1)}×${op.height.toFixed(1)} mm is completely outside page ${op.page} (${page.width.toFixed(1)}×${page.height.toFixed(1)} mm).`,
        };
      }

      let name: string;
      if (op.name !== undefined) {
        const trimmed = op.name.trim();
        if (!trimmed) {
          return { index, op: op.op, block: op.name, ok: false, message: "Block name must not be empty." };
        }
        if (findBlock(pages, trimmed)) {
          return { index, op: op.op, block: trimmed, ok: false, message: `Block name "${trimmed}" is already in use.` };
        }
        name = trimmed;
      } else {
        name = nextBlockName(pages, op.page, op.type);
      }

      let stylePatch: TextStyle = {};
      if (op.style) {
        const checked = validateStyle(op.style, fonts, op.type, false);
        if (!checked.ok) return { index, op: op.op, block: name, ok: false, message: checked.message };
        stylePatch = checked.patch;
      }

      let resolvedLink = stylePatch.link;
      if (op.link !== undefined) {
        const linkCheck = validateLinkUrl(op.link);
        if (!linkCheck.ok) return { index, op: op.op, block: name, ok: false, message: linkCheck.message };
        resolvedLink = linkCheck.link;
      }
      const linkProp = resolvedLink ? { link: resolvedLink } : {};

      if (op.type === "text") {
        const block: TextBlock = {
          name,
          type: "text",
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          content: op.text ?? "",
          fontName: stylePatch.fontName ?? defaultFontKey(fonts),
          fontSize: stylePatch.fontSize ?? 11,
          fontColor: stylePatch.fontColor ?? "#000000",
          lineHeight: stylePatch.lineHeight ?? 1.2,
          alignment: stylePatch.alignment ?? "left",
          verticalAlignment: stylePatch.verticalAlignment ?? "top",
          ...(stylePatch.characterSpacing !== undefined ? { characterSpacing: stylePatch.characterSpacing } : {}),
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...(stylePatch.backgroundColor !== undefined ? { backgroundColor: stylePatch.backgroundColor } : {}),
          ...linkProp,
        };
        if (stylePatch.rotate !== undefined) block.rotate = stylePatch.rotate;
        fitText(block, op.autoFit);
        if (placeText) block.position = placeText(block);
        if (!overlapsPage(block.position.x, block.position.y, block.width, block.height, page))
          return fail(`Block is completely outside page ${op.page}. Move it closer to the page.`);
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "rectangle" || op.type === "ellipse") {
        const block: RectangleBlock | EllipseBlock = {
          name,
          type: op.type,
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          borderWidth: stylePatch.borderWidth ?? 1,
          borderColor: stylePatch.borderColor ?? "#000000",
          color: stylePatch.color ?? "",
          radius: stylePatch.radius ?? 0,
          readOnly: true,
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...linkProp,
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "line") {
        const block: LineBlock = {
          name,
          type: "line",
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          color: stylePatch.color ?? "#000000",
          readOnly: true,
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...linkProp,
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "qrcode") {
        const rawContent = op.text ?? DEFAULT_BARCODE_CONTENT.qrcode;
        const bcCheck = validateBarcodeContent("qrcode", rawContent);
        if (!bcCheck.ok) return { index, op: op.op, block: name, ok: false, message: bcCheck.message };
        const block: QrcodeBlock = {
          name,
          type: "qrcode",
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          content: bcCheck.content,
          backgroundColor: stylePatch.backgroundColor ?? "#ffffff",
          barColor: stylePatch.barColor ?? "#000000",
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...linkProp,
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (LINEAR_BARCODE_TYPES.has(op.type as LinearBarcodeType)) {
        const bcType = op.type as LinearBarcodeType;
        const rawContent = op.text ?? DEFAULT_BARCODE_CONTENT[bcType];
        const bcCheck = validateBarcodeContent(bcType, rawContent);
        if (!bcCheck.ok) return { index, op: op.op, block: name, ok: false, message: bcCheck.message };
        const block: LinearBarcodeBlock = {
          name,
          type: bcType,
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          content: bcCheck.content,
          backgroundColor: stylePatch.backgroundColor ?? "#ffffff",
          barColor: stylePatch.barColor ?? "#000000",
          ...(bcType !== "pdf417"
            ? {
                textColor: stylePatch.textColor ?? "#000000",
                includetext: stylePatch.includetext ?? true,
              }
            : {}),
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...linkProp,
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "checkbox") {
        const content = op.text ?? "false";
        if (content !== "true" && content !== "false") {
          return {
            index,
            op: op.op,
            block: name,
            ok: false,
            message: `checkbox content must be "true" or "false" (got ${JSON.stringify(content)}).`,
          };
        }
        const block: CheckboxBlock = {
          name,
          type: "checkbox",
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          content,
          color: stylePatch.color ?? "#000000",
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...linkProp,
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "radioGroup") {
        const content = op.text ?? "false";
        if (content !== "true" && content !== "false") {
          return {
            index,
            op: op.op,
            block: name,
            ok: false,
            message: `radioGroup content must be "true" or "false" (got ${JSON.stringify(content)}).`,
          };
        }
        const group = (op.group ?? stylePatch.group ?? "Group1").trim();
        if (!group) {
          return { index, op: op.op, block: name, ok: false, message: "radioGroup group must be a non-empty string." };
        }
        const block: RadioGroupBlock = {
          name,
          type: "radioGroup",
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          content,
          group,
          color: stylePatch.color ?? "#000000",
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...linkProp,
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "date" || op.type === "time") {
        const rawFormat = op.format ?? stylePatch.format ?? (op.type === "date" ? "yyyy/MM/dd" : "HH:mm");
        if (typeof rawFormat !== "string" || !rawFormat.trim()) {
          return { index, op: op.op, block: name, ok: false, message: `${op.type} format must be a non-empty string.` };
        }
        const rawContent = op.text ?? (op.type === "date" ? "2026/12/08" : "12:00");
        const checked = op.type === "date" ? validateDateContent(rawContent) : validateTimeContent(rawContent);
        if (!checked.ok) return { index, op: op.op, block: name, ok: false, message: checked.message };
        const block: DateBlock | TimeBlock = {
          name,
          type: op.type,
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          content: checked.content,
          format: rawFormat.trim(),
          fontName: stylePatch.fontName ?? defaultFontKey(fonts),
          alignment: stylePatch.alignment ?? "left",
          fontSize: stylePatch.fontSize ?? 13,
          characterSpacing: stylePatch.characterSpacing ?? 0,
          fontColor: stylePatch.fontColor ?? "#000000",
          backgroundColor: stylePatch.backgroundColor ?? "",
          ...(stylePatch.locale ? { locale: stylePatch.locale } : {}),
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...linkProp,
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "svg") {
        const rawSvg = op.text ?? DEFAULT_SVG_CONTENT;
        const svgCheck = validateSvgContent(rawSvg);
        if (!svgCheck.ok) return { index, op: op.op, block: name, ok: false, message: svgCheck.message };
        const block: SvgBlock = {
          name,
          type: "svg",
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          content: svgCheck.content,
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...linkProp,
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "table") {
        let base = createDefaultTableBlock(name, op.x, op.y, op.width, op.height, defaultFontKey(fonts));
        const patch: TablePatch = op.table ? structuredClone(op.table) : {};
        if (op.text !== undefined && patch.body === undefined) {
          const parsed = validateTableContent(op.text);
          if (!parsed.ok) return { index, op: op.op, block: name, ok: false, message: parsed.message };
          patch.body = parsed.rows;
        }
        if (Object.keys(patch).length > 0) {
          const checked = applyTablePatch(base, patch, fonts, false);
          if (!checked.ok) return { index, op: op.op, block: name, ok: false, message: checked.message };
          base = checked.next;
        }
        if (stylePatch.opacity !== undefined) base.opacity = stylePatch.opacity;
        if (resolvedLink) base.link = resolvedLink;
        page.blocks.push(base);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.image === undefined) {
        return { index, op: op.op, block: name, ok: false, message: 'add_block with type "image" requires an image index.' };
      }
      const checked = validateOpImage(op.image, images);
      if (!checked.ok) return { index, op: op.op, block: name, ok: false, message: checked.message };
      const block: ImageBlock = {
        name,
        type: "image",
        position: { x: op.x, y: op.y },
        width: op.width,
        height: op.height,
        content: checked.dataUrl,
        ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
        ...linkProp,
      };
      page.blocks.push(block);
      return { index, op: op.op, block: name, ok: true };
    }

    case "delete_block": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      found.page.blocks.splice(found.blockIndex, 1);
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "align": {
      if (!BLOCK_ALIGNMENTS.has(op.alignment)) {
        return {
          index,
          op: op.op,
          ok: false,
          message: `alignment must be one of left, center, right, top, middle, bottom (got "${String(op.alignment)}").`,
        };
      }
      if (!Array.isArray(op.blocks) || op.blocks.length < 2) {
        return { index, op: op.op, ok: false, message: "align requires at least 2 block names." };
      }
      const uniqueNames = new Set(op.blocks);
      if (uniqueNames.size < 2 || uniqueNames.size !== op.blocks.length) {
        return { index, op: op.op, ok: false, message: "align requires at least 2 distinct block names." };
      }
      const resolved = op.blocks.map((name) => ({ name, found: findBlock(pages, name) }));
      const missing = resolved.find((r) => !r.found);
      if (missing) {
        return { index, op: op.op, block: missing.name, ok: false, message: unknownBlockMessage(missing.name, pages) };
      }
      const pageIndices = new Set(resolved.map((r) => r.found!.pageIndex));
      if (pageIndices.size !== 1) {
        return { index, op: op.op, ok: false, message: "align requires all blocks to be on the same page." };
      }
      const targetPageIndex = resolved[0]!.found!.pageIndex;
      const targetPage = resolved[0]!.found!.page;
      const blocks = resolved.map((r) => r.found!.block);

      const minX = Math.min(...blocks.map((b) => b.position.x));
      const maxX = Math.max(...blocks.map((b) => b.position.x + b.width));
      const minY = Math.min(...blocks.map((b) => b.position.y));
      const maxY = Math.max(...blocks.map((b) => b.position.y + b.height));
      const centerX = (minX + maxX) / 2;
      const middleY = (minY + maxY) / 2;

      const nextPositions = blocks.map((b) => {
        let nx = b.position.x;
        let ny = b.position.y;
        switch (op.alignment) {
          case "left":
            nx = minX;
            break;
          case "center":
            nx = centerX - b.width / 2;
            break;
          case "right":
            nx = maxX - b.width;
            break;
          case "top":
            ny = minY;
            break;
          case "middle":
            ny = middleY - b.height / 2;
            break;
          case "bottom":
            ny = maxY - b.height;
            break;
        }
        return { block: b, x: nx, y: ny };
      });

      for (const nextPos of nextPositions) {
        if (!overlapsPage(nextPos.x, nextPos.y, nextPos.block.width, nextPos.block.height, targetPage)) {
          return {
            index,
            op: op.op,
            block: nextPos.block.name,
            page: targetPageIndex + 1,
            ok: false,
            message: `Aligning "${nextPos.block.name}" ${op.alignment} puts it completely outside page ${targetPageIndex + 1}.`,
          };
        }
      }
      for (const nextPos of nextPositions) {
        nextPos.block.position = { x: nextPos.x, y: nextPos.y };
      }
      return { index, op: op.op, block: op.blocks.join(", "), page: targetPageIndex + 1, ok: true };
    }

    case "distribute": {
      if (!DISTRIBUTE_AXES.has(op.axis)) {
        return {
          index,
          op: op.op,
          ok: false,
          message: `axis must be "horizontal" or "vertical" (got "${String(op.axis)}").`,
        };
      }
      if (!Array.isArray(op.blocks) || op.blocks.length < 3) {
        return { index, op: op.op, ok: false, message: "distribute requires at least 3 block names." };
      }
      const uniqueNames = new Set(op.blocks);
      if (uniqueNames.size < 3 || uniqueNames.size !== op.blocks.length) {
        return { index, op: op.op, ok: false, message: "distribute requires at least 3 distinct block names." };
      }
      const resolved = op.blocks.map((name) => ({ name, found: findBlock(pages, name) }));
      const missing = resolved.find((r) => !r.found);
      if (missing) {
        return { index, op: op.op, block: missing.name, ok: false, message: unknownBlockMessage(missing.name, pages) };
      }
      const pageIndices = new Set(resolved.map((r) => r.found!.pageIndex));
      if (pageIndices.size !== 1) {
        return { index, op: op.op, ok: false, message: "distribute requires all blocks to be on the same page." };
      }
      const targetPageIndex = resolved[0]!.found!.pageIndex;
      const targetPage = resolved[0]!.found!.page;
      const blocks = resolved.map((r) => r.found!.block);

      const sorted = [...blocks].sort((a, b) =>
        op.axis === "horizontal" ? a.position.x - b.position.x : a.position.y - b.position.y,
      );

      const nextPositions: Array<{ block: Block; x: number; y: number }> = [];
      if (op.axis === "horizontal") {
        const first = sorted[0]!;
        const last = sorted[sorted.length - 1]!;
        const totalSpan = last.position.x + last.width - first.position.x;
        const totalWidths = sorted.reduce((sum, b) => sum + b.width, 0);
        const gap = (totalSpan - totalWidths) / (sorted.length - 1);
        let cursor = first.position.x;
        for (let i = 0; i < sorted.length; i++) {
          const b = sorted[i]!;
          const nx = i === 0 ? first.position.x : i === sorted.length - 1 ? last.position.x : cursor;
          nextPositions.push({ block: b, x: nx, y: b.position.y });
          cursor = nx + b.width + gap;
        }
      } else {
        const first = sorted[0]!;
        const last = sorted[sorted.length - 1]!;
        const totalSpan = last.position.y + last.height - first.position.y;
        const totalHeights = sorted.reduce((sum, b) => sum + b.height, 0);
        const gap = (totalSpan - totalHeights) / (sorted.length - 1);
        let cursor = first.position.y;
        for (let i = 0; i < sorted.length; i++) {
          const b = sorted[i]!;
          const ny = i === 0 ? first.position.y : i === sorted.length - 1 ? last.position.y : cursor;
          nextPositions.push({ block: b, x: b.position.x, y: ny });
          cursor = ny + b.height + gap;
        }
      }

      for (const nextPos of nextPositions) {
        if (!overlapsPage(nextPos.x, nextPos.y, nextPos.block.width, nextPos.block.height, targetPage)) {
          return {
            index,
            op: op.op,
            block: nextPos.block.name,
            page: targetPageIndex + 1,
            ok: false,
            message: `Distributing "${nextPos.block.name}" puts it completely outside page ${targetPageIndex + 1}.`,
          };
        }
      }
      for (const nextPos of nextPositions) {
        nextPos.block.position = { x: nextPos.x, y: nextPos.y };
      }
      return { index, op: op.op, block: op.blocks.join(", "), page: targetPageIndex + 1, ok: true };
    }

    case "reorder_block": {
      if (!BLOCK_ORDERS.has(op.order)) {
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `order must be one of front, back, forward, backward (got "${String(op.order)}").`,
        };
      }
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      const list = found.page.blocks;
      const i = found.blockIndex;
      if (op.order === "front" && i < list.length - 1) {
        const [item] = list.splice(i, 1);
        list.push(item!);
      } else if (op.order === "back" && i > 0) {
        const [item] = list.splice(i, 1);
        list.unshift(item!);
      } else if (op.order === "forward" && i < list.length - 1) {
        [list[i], list[i + 1]] = [list[i + 1]!, list[i]!];
      } else if (op.order === "backward" && i > 0) {
        [list[i - 1], list[i]] = [list[i]!, list[i - 1]!];
      }
      return { index, op: op.op, block: op.block, page: found.pageIndex + 1, ok: true };
    }

    case "add_page": {
      if (!allowPageOps) {
        return {
          index,
          op: op.op,
          ok: false,
          message: 'Page operation "add_page" requires applyEdits (cannot run via applyOps).',
        };
      }
      if (op.afterPage !== undefined && (!Number.isInteger(op.afterPage) || op.afterPage < 0 || op.afterPage > pages.length)) {
        return {
          index,
          op: op.op,
          ok: false,
          message: `afterPage ${String(op.afterPage)} is out of range (valid: 0-${pages.length}).`,
        };
      }
      if (op.width !== undefined && (!isFiniteNum(op.width) || op.width <= 0)) {
        return { index, op: op.op, ok: false, message: `width must be > 0 mm (got ${String(op.width)}).` };
      }
      if (op.height !== undefined && (!isFiniteNum(op.height) || op.height <= 0)) {
        return { index, op: op.op, ok: false, message: `height must be > 0 mm (got ${String(op.height)}).` };
      }
      const insertIndex = op.afterPage !== undefined ? op.afterPage : pages.length;
      const refPage =
        op.afterPage !== undefined && op.afterPage >= 1
          ? pages[op.afterPage - 1]
          : pages[pages.length - 1];
      const width = op.width ?? refPage?.width ?? 210;
      const height = op.height ?? refPage?.height ?? 297;
      pages.splice(insertIndex, 0, { width, height, blocks: [] });
      bgPlan.splice(insertIndex, 0, { kind: "blank", width, height });
      return { index, op: op.op, page: insertIndex + 1, ok: true };
    }

    case "duplicate_page": {
      if (!allowPageOps) {
        return {
          index,
          op: op.op,
          page: op.page,
          ok: false,
          message: 'Page operation "duplicate_page" requires applyEdits (cannot run via applyOps).',
        };
      }
      if (!Number.isInteger(op.page) || op.page < 1 || op.page > pages.length) {
        return {
          index,
          op: op.op,
          page: op.page,
          ok: false,
          message: `Page ${String(op.page)} is out of range (valid: 1-${pages.length}).`,
        };
      }
      const idx = op.page - 1;
      const usedNames = new Set(allBlockNames(pages));
      const clonedPage = structuredClone(pages[idx]!);
      for (const block of clonedPage.blocks) {
        block.name = uniqueBlockName(block.name, usedNames);
      }
      const insertIndex = idx + 1;
      pages.splice(insertIndex, 0, clonedPage);
      bgPlan.splice(insertIndex, 0, structuredClone(bgPlan[idx]!));
      return { index, op: op.op, page: insertIndex + 1, ok: true };
    }

    case "delete_page": {
      if (!allowPageOps) {
        return {
          index,
          op: op.op,
          page: op.page,
          ok: false,
          message: 'Page operation "delete_page" requires applyEdits (cannot run via applyOps).',
        };
      }
      if (pages.length <= 1) {
        return { index, op: op.op, page: op.page, ok: false, message: "Cannot delete the only remaining page." };
      }
      if (!Number.isInteger(op.page) || op.page < 1 || op.page > pages.length) {
        return {
          index,
          op: op.op,
          page: op.page,
          ok: false,
          message: `Page ${String(op.page)} is out of range (valid: 1-${pages.length}).`,
        };
      }
      const idx = op.page - 1;
      pages.splice(idx, 1);
      bgPlan.splice(idx, 1);
      return { index, op: op.op, page: op.page, ok: true };
    }

    case "move_page": {
      if (!allowPageOps) {
        return {
          index,
          op: op.op,
          page: op.page,
          ok: false,
          message: 'Page operation "move_page" requires applyEdits (cannot run via applyOps).',
        };
      }
      if (!Number.isInteger(op.page) || op.page < 1 || op.page > pages.length) {
        return {
          index,
          op: op.op,
          page: op.page,
          ok: false,
          message: `Page ${String(op.page)} is out of range (valid: 1-${pages.length}).`,
        };
      }
      if (!Number.isInteger(op.toPage) || op.toPage < 1 || op.toPage > pages.length) {
        return {
          index,
          op: op.op,
          page: op.toPage,
          ok: false,
          message: `Target page ${String(op.toPage)} is out of range (valid: 1-${pages.length}).`,
        };
      }
      const fromIdx = op.page - 1;
      const toIdx = op.toPage - 1;
      if (fromIdx !== toIdx) {
        const [movedPage] = pages.splice(fromIdx, 1);
        pages.splice(toIdx, 0, movedPage!);
        const [movedBg] = bgPlan.splice(fromIdx, 1);
        bgPlan.splice(toIdx, 0, movedBg!);
      }
      return { index, op: op.op, page: op.toPage, ok: true };
    }
  }
}

export function applyOpsWithPlan(
  pages: AssetPage[],
  ops: AssetOp[],
  images: ReadonlyArray<DecodedOpImage>,
  fonts: OpsFontLookup,
  options?: { allowPageOps?: boolean },
): { pages: AssetPage[]; results: OpResult[]; bgPlan: BgPageSource[] } {
  const nextPages = structuredClone(pages);
  const bgPlan: BgPageSource[] = nextPages.map((_, index) => ({ kind: "existing", index }));
  const allowPageOps = options?.allowPageOps ?? false;
  const results: OpResult[] = [];
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]!;
    try {
      const result = applySingleOp(nextPages, bgPlan, op, index, images, fonts, allowPageOps);
      if (result.ok && op.op === "add_block" && op.style?.rotate !== undefined)
        findBlock(nextPages, result.block!)!.block.rotate = op.style.rotate;
      results.push(result);
    } catch (error) {
      results.push({ index, op: op.op, ok: false, message: String(error) });
    }
  }
  return { pages: nextPages, results, bgPlan };
}

export function applyOps(
  pages: AssetPage[],
  ops: AssetOp[],
  images: ReadonlyArray<DecodedOpImage>,
  fonts: OpsFontLookup,
): { pages: AssetPage[]; results: OpResult[] } {
  const { pages: nextPages, results } = applyOpsWithPlan(pages, ops, images, fonts, { allowPageOps: false });
  return { pages: nextPages, results };
}

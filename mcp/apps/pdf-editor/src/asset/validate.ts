import { validGroupId } from "../grouping.ts";
import type { BarcodeType } from "./types.ts";

const IMAGE_DATA_URL_RE = /^data:(image\/(?:jpeg|jpg|png));base64,([A-Za-z0-9+/=\r\n]+)$/i;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;

const CODE39_RE = /^(\d|[A-Z]|[-.$/+%]|\s)+$/;
const CODE128_DISALLOWED_RE =
  /([\u30a0-\u30ff\u3040-\u309f\u3005-\u3006\u30e0-\u9fcf]|[Ａ-Ｚａ-ｚ０-９！＂＃＄％＆＇（）＊＋，－．／：；＜＝＞？＠［＼］＾＿｀｛｜｝〜　])+/;
const EAN13_RE = /^\d{12}$|^\d{13}$/;
const UPCA_RE = /^\d{11}$|^\d{12}$/;
const FULL_DATE_TIME_RE = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/;
const SVG_START_RE = /^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|>|\/)/i;
const SVG_DOCTYPE_OR_ENTITY_RE = /<!(?:DOCTYPE|ENTITY)\b/i;
const SVG_DISALLOWED_TAG_RE =
  /<(?:script|foreignObject|iframe|object|embed|audio|video|animate|animateTransform|animateMotion|set)\b/i;
const SVG_EVENT_HANDLER_RE = /<[^>]*(?:[\s/])on[a-z]+\s*=/i;
const SVG_DANGEROUS_URI_RE = /(?:\b(?:javascript|vbscript)\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml))/i;
const SVG_EXTERNAL_REF_RE =
  /(?:\b(?:xlink:href|href|src)\s*=\s*["']?\s*(?:https?:|file:|ftp:|\/\/)|url\(\s*["']?\s*(?:https?:|file:|ftp:|\/\/)|@import\b)/i;

/** Tolerance in mm when comparing submitted page sizes against stored/background page sizes. */
export const PAGE_SIZE_TOLERANCE_MM = 0.5;
/** Max byte length of an SVG block string (2 MB). */
export const MAX_SVG_BYTES = 2 * 1024 * 1024;
export const MAX_ASSET_PAGES = 200;
export const MAX_BLOCKS_PER_PAGE = 500;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_DOC_IMAGE_BYTES = 40 * 1024 * 1024;
export const MAX_BLOCK_NAME_LENGTH = 256;
export const MAX_TEXT_CONTENT_LENGTH = 100_000;
export const MAX_LINK_LENGTH = 2048;
export const MAX_TABLE_ROWS = 500;
export const MAX_TABLE_COLS = 50;
export const MAX_TABLE_CELL_LENGTH = 10_000;

export interface ValidatePagesExpect {
  pageSizes: ReadonlyArray<{ width: number; height: number }>;
  fonts: { has(key: string): boolean };
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasMagicBytes(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

/** Exact decoded byte count for a whitespace-stripped base64 string. */
export function base64DecodedLength(cleanBase64: string): number {
  if (!cleanBase64.length) return 0;
  let padding = 0;
  if (cleanBase64.endsWith("==")) padding = 2;
  else if (cleanBase64.endsWith("=")) padding = 1;
  return Math.floor((cleanBase64.length * 3) / 4) - padding;
}

/**
 * Validate a PNG or JPEG base64 data URL (header, non-empty payload, optional size cap,
 * and PNG/JPEG magic bytes). Returns the canonicalised data URL on success.
 */
export function validateImageDataUrl(
  raw: string,
  label = "Image",
  maxBytes?: number,
): { ok: true; dataUrl: string; byteLength: number } | { ok: false; message: string } {
  const match = IMAGE_DATA_URL_RE.exec(raw);
  if (!match) {
    return {
      ok: false,
      message: `${label} must be a base64 data URL of type image/jpeg or image/png.`,
    };
  }
  const rawMime = match[1]!.toLowerCase();
  const payload = match[2]!.replace(/\s+/g, "");
  if (!payload) {
    return { ok: false, message: `${label} has empty image data.` };
  }
  const byteLength = base64DecodedLength(payload);
  if (byteLength <= 0) {
    return { ok: false, message: `${label} has empty image data.` };
  }
  if (maxBytes !== undefined && byteLength > maxBytes) {
    const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    const actualMb = Math.round((byteLength / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      message: `${label} is too large (${actualMb} MB, limit ${limitMb} MB).`,
    };
  }
  // Decode only the header bytes needed to verify PNG (8 B) or JPEG (3 B) magic.
  const headerBytes = new Uint8Array(Buffer.from(payload.slice(0, 16), "base64"));
  const mime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  if (mime === "image/png" && !hasMagicBytes(headerBytes, PNG_MAGIC)) {
    return { ok: false, message: `${label} claims image/png but does not have valid PNG bytes.` };
  }
  if (mime === "image/jpeg" && !hasMagicBytes(headerBytes, JPEG_MAGIC)) {
    return { ok: false, message: `${label} claims image/jpeg but does not have valid JPEG bytes.` };
  }
  return { ok: true, dataUrl: `data:${mime};base64,${payload}`, byteLength };
}

/**
 * Validate a clickable block link URL. Empty string clears the link; otherwise
 * only http:, https:, and mailto: URLs are allowed.
 */
export function validateLinkUrl(raw: unknown): { ok: true; link: string } | { ok: false; message: string } {
  if (typeof raw !== "string") {
    return { ok: false, message: "link must be a string." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, link: "" };
  }
  if (trimmed.length > MAX_LINK_LENGTH) {
    return { ok: false, message: `link exceeds maximum length of ${MAX_LINK_LENGTH} characters.` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: `link "${trimmed}" must be a valid http:, https:, or mailto: URL.` };
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (!parsed.hostname) {
      return { ok: false, message: `link "${trimmed}" must include a hostname.` };
    }
    return { ok: true, link: trimmed };
  }
  if (parsed.protocol === "mailto:") {
    if (!parsed.pathname.trim()) {
      return { ok: false, message: `mailto link "${trimmed}" must include a recipient address.` };
    }
    return { ok: true, link: trimmed };
  }
  return {
    ok: false,
    message: `link protocol "${parsed.protocol}" is not allowed (use http:, https:, or mailto:).`,
  };
}

/** Validate inline SVG markup before passing it to pdf-lib `drawSvg`. */
export function validateSvgContent(raw: unknown): { ok: true; content: string } | { ok: false; message: string } {
  if (typeof raw !== "string") {
    return { ok: false, message: "SVG content must be a string." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: "SVG content must not be empty." };
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_SVG_BYTES) {
    return { ok: false, message: "SVG content exceeds maximum size of 2 MB." };
  }
  if (SVG_DOCTYPE_OR_ENTITY_RE.test(trimmed)) {
    return { ok: false, message: "SVG content must not contain DOCTYPE or ENTITY declarations." };
  }
  if (!SVG_START_RE.test(trimmed)) {
    return { ok: false, message: "SVG content must start with an <svg> root element." };
  }
  const lower = trimmed.toLowerCase();
  if (!lower.includes("</svg>") && !/<svg\b[^>]*\/>/i.test(trimmed)) {
    return { ok: false, message: "SVG content must include a closing </svg> tag." };
  }
  if (SVG_DISALLOWED_TAG_RE.test(trimmed)) {
    return { ok: false, message: "SVG content contains disallowed active or embedded elements." };
  }
  if (SVG_EVENT_HANDLER_RE.test(trimmed)) {
    return { ok: false, message: "SVG content must not contain inline event handlers." };
  }
  if (SVG_DANGEROUS_URI_RE.test(trimmed)) {
    return { ok: false, message: "SVG content contains a disallowed URI scheme." };
  }
  if (SVG_EXTERNAL_REF_RE.test(trimmed)) {
    return { ok: false, message: "SVG content must not reference external URLs." };
  }
  return { ok: true, content: raw };
}

function validateCheckDigit(input: string, checkDigitPos: number): boolean {
  if (input.length !== checkDigitPos) return true;
  const ds = input.slice(0, -1).replace(/[^0-9]/g, "");
  let sum = 0;
  let odd = 1;
  for (let i = ds.length - 1; i >= 0; i--) {
    sum += Number(ds[i]) * (odd ? 3 : 1);
    odd ^= 1;
    if (sum > 0xffffffffffff) sum %= 10;
  }
  return String(10 - (sum % 10)).slice(-1) === input.slice(-1);
}

/** Validate barcode content using `@pdfme/schemas` rules. */
export function validateBarcodeContent(
  type: BarcodeType,
  raw: unknown,
): { ok: true; content: string } | { ok: false; message: string } {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, message: `${type} content must be a non-empty string.` };
  }
  switch (type) {
    case "qrcode":
      if (raw.length >= 500) {
        return { ok: false, message: `qrcode content must be shorter than 500 characters (got ${raw.length}).` };
      }
      return { ok: true, content: raw };
    case "ean13":
      if (!EAN13_RE.test(raw) || !validateCheckDigit(raw, 13)) {
        return {
          ok: false,
          message: `ean13 content must be 12 digits or 13 digits with a valid check digit (got ${JSON.stringify(raw)}).`,
        };
      }
      return { ok: true, content: raw };
    case "upca":
      if (!UPCA_RE.test(raw) || !validateCheckDigit(raw, 12)) {
        return {
          ok: false,
          message: `upca content must be 11 digits or 12 digits with a valid check digit (got ${JSON.stringify(raw)}).`,
        };
      }
      return { ok: true, content: raw };
    case "code39":
      if (!CODE39_RE.test(raw)) {
        return {
          ok: false,
          message: `code39 content only supports 0-9, A-Z, space, and - . $ / + % (got ${JSON.stringify(raw)}).`,
        };
      }
      return { ok: true, content: raw };
    case "code128":
      if (CODE128_DISALLOWED_RE.test(raw)) {
        return { ok: false, message: "code128 content cannot contain fullwidth or CJK characters." };
      }
      return { ok: true, content: raw };
    case "pdf417":
      if (raw.length > 1000) {
        return { ok: false, message: `pdf417 content must be at most 1000 characters (got ${raw.length}).` };
      }
      return { ok: true, content: raw };
  }
}

/** Validate a date block's raw content string so pdfme's date parser will not throw RangeError. */
export function validateDateContent(raw: unknown): { ok: true; content: string } | { ok: false; message: string } {
  if (typeof raw !== "string") {
    return { ok: false, message: "date content must be a string." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, content: "" };
  }
  if (/^\d+$/.test(trimmed)) {
    return { ok: false, message: `Invalid date "${trimmed}" (use e.g. "2026/12/08" or "2026-12-08").` };
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, message: `Invalid date "${trimmed}" (use e.g. "2026/12/08" or "2026-12-08").` };
  }
  return { ok: true, content: trimmed };
}

/** Validate a time block's raw content string using pdfme's `strDateToDate(..., "time")` rules. */
export function validateTimeContent(raw: unknown): { ok: true; content: string } | { ok: false; message: string } {
  if (typeof raw !== "string") {
    return { ok: false, message: "time content must be a string." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, content: "" };
  }
  const parsed = FULL_DATE_TIME_RE.test(trimmed)
    ? new Date(trimmed.replace(/\//g, "-").replace(" ", "T"))
    : new Date(`2021-01-01T${trimmed}`);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, message: `Invalid time "${trimmed}" (use "HH:mm", "HH:mm:ss", or "YYYY/MM/DD HH:mm").` };
  }
  return { ok: true, content: trimmed };
}

/** Validate a table block's JSON-encoded `string[][]` content. */
export function validateTableContent(
  raw: unknown,
): { ok: true; rows: string[][] } | { ok: false; message: string } {
  if (typeof raw !== "string") {
    return { ok: false, message: "table content must be a JSON string." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, message: "table content must be valid JSON representing string[][]." };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, message: "table content must be a JSON array of rows." };
  }
  if (parsed.length > MAX_TABLE_ROWS) {
    return { ok: false, message: `table cannot exceed ${MAX_TABLE_ROWS} rows.` };
  }
  for (let r = 0; r < parsed.length; r++) {
    const row = parsed[r];
    if (!Array.isArray(row)) {
      return { ok: false, message: `table row ${r + 1} must be an array of strings.` };
    }
    if (row.length > MAX_TABLE_COLS) {
      return { ok: false, message: `table row ${r + 1} cannot exceed ${MAX_TABLE_COLS} columns.` };
    }
    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      if (typeof cell !== "string") {
        return { ok: false, message: `table cell (${r + 1}, ${c + 1}) must be a string.` };
      }
      if (cell.length > MAX_TABLE_CELL_LENGTH) {
        return {
          ok: false,
          message: `table cell (${r + 1}, ${c + 1}) exceeds maximum length of ${MAX_TABLE_CELL_LENGTH} characters.`,
        };
      }
    }
  }
  return { ok: true, rows: parsed as string[][] };
}

function validateBoxDimension(raw: unknown, label: string): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return `${label} must be an object { top, right, bottom, left }.`;
  }
  const box = raw as Record<string, unknown>;
  for (const side of ["top", "right", "bottom", "left"] as const) {
    if (!isFiniteNum(box[side]) || box[side] < 0) {
      return `${label}.${side} must be a non-negative finite number.`;
    }
  }
  return null;
}

function validateTableCellStyle(
  raw: unknown,
  label: string,
  fonts: { has(key: string): boolean },
): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return `${label} must be an object.`;
  }
  const style = raw as Record<string, unknown>;
  if (style.fontName !== undefined && style.fontName !== "") {
    if (typeof style.fontName !== "string") {
      return `${label}.fontName must be a string.`;
    }
    if (!fonts.has(style.fontName)) {
      return `${label}.fontName uses unknown font "${style.fontName}".`;
    }
  }
  if (!isFiniteNum(style.fontSize) || style.fontSize <= 0) {
    return `${label}.fontSize must be a positive finite number.`;
  }
  if (!isFiniteNum(style.lineHeight) || style.lineHeight <= 0) {
    return `${label}.lineHeight must be a positive finite number.`;
  }
  if (!isFiniteNum(style.characterSpacing)) {
    return `${label}.characterSpacing must be a finite number.`;
  }
  if (typeof style.fontColor !== "string" || typeof style.backgroundColor !== "string" || typeof style.borderColor !== "string") {
    return `${label} color fields must be strings.`;
  }
  const borderErr = validateBoxDimension(style.borderWidth, `${label}.borderWidth`);
  if (borderErr) return borderErr;
  const paddingErr = validateBoxDimension(style.padding, `${label}.padding`);
  if (paddingErr) return paddingErr;
  return null;
}

const VALID_BLOCK_TYPES = new Set([
  "text",
  "image",
  "rectangle",
  "ellipse",
  "line",
  "qrcode",
  "code128",
  "ean13",
  "code39",
  "upca",
  "pdf417",
  "table",
  "checkbox",
  "radioGroup",
  "date",
  "time",
  "svg",
]);

/**
 * Validate untrusted `pages` (from PUT /api/assets/:id or an embedded PDF source)
 * before storing or restoring them.
 */
export function validatePages(
  pages: unknown,
  expect: ValidatePagesExpect,
): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(pages)) {
    return { ok: false, error: "pages must be an array." };
  }
  if (pages.length > MAX_ASSET_PAGES) {
    return { ok: false, error: `Document cannot exceed ${MAX_ASSET_PAGES} pages.` };
  }
  if (expect.pageSizes.length === 0) {
    return { ok: false, error: "Document must have at least one page." };
  }
  if (pages.length !== expect.pageSizes.length) {
    return {
      ok: false,
      error: `Expected ${expect.pageSizes.length} page${expect.pageSizes.length === 1 ? "" : "s"}, got ${pages.length}.`,
    };
  }

  const seenNames = new Set<string>();
  let totalImageBytes = 0;

  for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
    const pageNum = pageIdx + 1;
    const rawPage = pages[pageIdx];
    if (!rawPage || typeof rawPage !== "object" || Array.isArray(rawPage)) {
      return { ok: false, error: `Page ${pageNum} must be an object.` };
    }
    const page = rawPage as Record<string, unknown>;
    const expectedSize = expect.pageSizes[pageIdx]!;

    if (!isFiniteNum(page.width) || page.width <= 0 || !isFiniteNum(page.height) || page.height <= 0) {
      return { ok: false, error: `Page ${pageNum} width and height must be positive finite numbers.` };
    }
    if (
      Math.abs(page.width - expectedSize.width) > PAGE_SIZE_TOLERANCE_MM ||
      Math.abs(page.height - expectedSize.height) > PAGE_SIZE_TOLERANCE_MM
    ) {
      return {
        ok: false,
        error: `Page ${pageNum} size (${page.width}×${page.height} mm) does not match expected size (${expectedSize.width.toFixed(2)}×${expectedSize.height.toFixed(2)} mm).`,
      };
    }

    if (!Array.isArray(page.blocks)) {
      return { ok: false, error: `Page ${pageNum} blocks must be an array.` };
    }
    if (page.blocks.length > MAX_BLOCKS_PER_PAGE) {
      return { ok: false, error: `Page ${pageNum} cannot exceed ${MAX_BLOCKS_PER_PAGE} blocks.` };
    }

    for (let blockIdx = 0; blockIdx < page.blocks.length; blockIdx++) {
      const rawBlock = page.blocks[blockIdx];
      if (!rawBlock || typeof rawBlock !== "object" || Array.isArray(rawBlock)) {
        return { ok: false, error: `Page ${pageNum}, block ${blockIdx + 1} must be an object.` };
      }
      const block = rawBlock as Record<string, unknown>;
      if (!validGroupId(block.groupId)) return { ok: false, error: "Invalid group name." };

      if (typeof block.name !== "string" || block.name.trim().length === 0) {
        return { ok: false, error: `Page ${pageNum}, block ${blockIdx + 1} must have a non-empty string name.` };
      }
      if (block.name.length > MAX_BLOCK_NAME_LENGTH) {
        return {
          ok: false,
          error: `Page ${pageNum}, block ${blockIdx + 1} name exceeds maximum length of ${MAX_BLOCK_NAME_LENGTH} characters.`,
        };
      }
      if (seenNames.has(block.name)) {
        return { ok: false, error: `Duplicate block name "${block.name}".` };
      }
      seenNames.add(block.name);

      if (typeof block.type !== "string" || !VALID_BLOCK_TYPES.has(block.type)) {
        return {
          ok: false,
          error: `Block "${block.name}" has invalid type "${String(block.type)}".`,
        };
      }

      const pos = block.position;
      if (!pos || typeof pos !== "object" || Array.isArray(pos)) {
        return { ok: false, error: `Block "${block.name}" must have a position { x, y }.` };
      }
      const posObj = pos as Record<string, unknown>;
      if (!isFiniteNum(posObj.x) || !isFiniteNum(posObj.y)) {
        return { ok: false, error: `Block "${block.name}" position.x and position.y must be finite numbers.` };
      }
      if (!isFiniteNum(block.width) || block.width <= 0 || !isFiniteNum(block.height) || block.height <= 0) {
        return { ok: false, error: `Block "${block.name}" width and height must be positive finite numbers.` };
      }
      if (block.rotate !== undefined && !isFiniteNum(block.rotate)) {
        return { ok: false, error: `Block "${block.name}" rotate must be a finite number.` };
      }
      if (block.opacity !== undefined && (!isFiniteNum(block.opacity) || block.opacity < 0 || block.opacity > 1)) {
        return { ok: false, error: `Block "${block.name}" opacity must be between 0 and 1.` };
      }
      if (block.link !== undefined) {
        const linkCheck = validateLinkUrl(block.link);
        if (!linkCheck.ok) {
          return { ok: false, error: `Block "${block.name}": ${linkCheck.message}` };
        }
      }

      if (block.type === "text") {
        if (typeof block.content !== "string") {
          return { ok: false, error: `Text block "${block.name}" content must be a string.` };
        }
        if (block.content.length > MAX_TEXT_CONTENT_LENGTH) {
          return {
            ok: false,
            error: `Text block "${block.name}" content exceeds maximum length of ${MAX_TEXT_CONTENT_LENGTH} characters.`,
          };
        }
        if (!isFiniteNum(block.fontSize) || block.fontSize <= 0 || block.fontSize > 400) {
          return { ok: false, error: `Text block "${block.name}" fontSize must be a finite number between 0 and 400.` };
        }
        if (block.lineHeight !== undefined && (!isFiniteNum(block.lineHeight) || block.lineHeight <= 0 || block.lineHeight > 20)) {
          return { ok: false, error: `Text block "${block.name}" lineHeight must be a finite number between 0 and 20.` };
        }
        if (block.characterSpacing !== undefined && !isFiniteNum(block.characterSpacing)) {
          return { ok: false, error: `Text block "${block.name}" characterSpacing must be a finite number.` };
        }
        if (block.fontName !== undefined && block.fontName !== "") {
          if (typeof block.fontName !== "string") {
            return { ok: false, error: `Text block "${block.name}" fontName must be a string.` };
          }
          if (!expect.fonts.has(block.fontName)) {
            return { ok: false, error: `Text block "${block.name}" uses unknown fontName "${block.fontName}".` };
          }
        }
      } else if (block.type === "image") {
        if (typeof block.content !== "string") {
          return { ok: false, error: `Image block "${block.name}" content must be a string.` };
        }
        if (block.content !== "") {
          const imgCheck = validateImageDataUrl(block.content, `Image block "${block.name}"`, MAX_IMAGE_BYTES);
          if (!imgCheck.ok) {
            return { ok: false, error: imgCheck.message };
          }
          totalImageBytes += imgCheck.byteLength;
          if (totalImageBytes > MAX_DOC_IMAGE_BYTES) {
            return { ok: false, error: "Total embedded image size exceeds 40 MB limit." };
          }
        }
      } else if (block.type === "rectangle" || block.type === "ellipse") {
        if (block.borderWidth !== undefined && (!isFiniteNum(block.borderWidth) || block.borderWidth < 0)) {
          return { ok: false, error: `Shape block "${block.name}" borderWidth must be a non-negative finite number.` };
        }
        if (block.radius !== undefined && (!isFiniteNum(block.radius) || block.radius < 0)) {
          return { ok: false, error: `Shape block "${block.name}" radius must be a non-negative finite number.` };
        }
        if (block.borderColor !== undefined && typeof block.borderColor !== "string") {
          return { ok: false, error: `Shape block "${block.name}" borderColor must be a string.` };
        }
        if (block.color !== undefined && typeof block.color !== "string") {
          return { ok: false, error: `Shape block "${block.name}" color must be a string.` };
        }
      } else if (block.type === "line") {
        if (block.color !== undefined && typeof block.color !== "string") {
          return { ok: false, error: `Line block "${block.name}" color must be a string.` };
        }
      } else if (
        block.type === "qrcode" ||
        block.type === "code128" ||
        block.type === "ean13" ||
        block.type === "code39" ||
        block.type === "upca" ||
        block.type === "pdf417"
      ) {
        const bcCheck = validateBarcodeContent(block.type, block.content);
        if (!bcCheck.ok) {
          return { ok: false, error: `Barcode block "${block.name}": ${bcCheck.message}` };
        }
        if (block.backgroundColor !== undefined && typeof block.backgroundColor !== "string") {
          return { ok: false, error: `Barcode block "${block.name}" backgroundColor must be a string.` };
        }
        if (block.barColor !== undefined && typeof block.barColor !== "string") {
          return { ok: false, error: `Barcode block "${block.name}" barColor must be a string.` };
        }
        if (block.textColor !== undefined && typeof block.textColor !== "string") {
          return { ok: false, error: `Barcode block "${block.name}" textColor must be a string.` };
        }
        if (block.includetext !== undefined && typeof block.includetext !== "boolean") {
          return { ok: false, error: `Barcode block "${block.name}" includetext must be a boolean.` };
        }
      } else if (block.type === "checkbox") {
        if (block.content !== "true" && block.content !== "false") {
          return { ok: false, error: `Checkbox block "${block.name}" content must be "true" or "false".` };
        }
        if (typeof block.color !== "string") {
          return { ok: false, error: `Checkbox block "${block.name}" color must be a string.` };
        }
      } else if (block.type === "radioGroup") {
        if (block.content !== "true" && block.content !== "false") {
          return { ok: false, error: `RadioGroup block "${block.name}" content must be "true" or "false".` };
        }
        if (typeof block.group !== "string" || block.group.trim().length === 0) {
          return { ok: false, error: `RadioGroup block "${block.name}" must have a non-empty group.` };
        }
        if (typeof block.color !== "string") {
          return { ok: false, error: `RadioGroup block "${block.name}" color must be a string.` };
        }
      } else if (block.type === "date" || block.type === "time") {
        const dtCheck =
          block.type === "date" ? validateDateContent(block.content) : validateTimeContent(block.content);
        if (!dtCheck.ok) {
          return { ok: false, error: `Block "${block.name}": ${dtCheck.message}` };
        }
        if (typeof block.content === "string" && block.content.length > 256) {
          return { ok: false, error: `Block "${block.name}" content exceeds maximum length.` };
        }
        if (typeof block.format !== "string" || block.format.trim().length === 0 || block.format.length > 128) {
          return { ok: false, error: `Block "${block.name}" must have a valid format string.` };
        }
        if (!isFiniteNum(block.fontSize) || block.fontSize <= 0 || block.fontSize > 400) {
          return { ok: false, error: `Block "${block.name}" fontSize must be a finite number between 0 and 400.` };
        }
        if (block.characterSpacing !== undefined && !isFiniteNum(block.characterSpacing)) {
          return { ok: false, error: `Block "${block.name}" characterSpacing must be a finite number.` };
        }
        if (block.fontName !== undefined && block.fontName !== "") {
          if (typeof block.fontName !== "string") {
            return { ok: false, error: `Block "${block.name}" fontName must be a string.` };
          }
          if (!expect.fonts.has(block.fontName)) {
            return { ok: false, error: `Block "${block.name}" uses unknown fontName "${block.fontName}".` };
          }
        }
      } else if (block.type === "svg") {
        const svgCheck = validateSvgContent(block.content);
        if (!svgCheck.ok) {
          return { ok: false, error: `SVG block "${block.name}": ${svgCheck.message}` };
        }
      } else if (block.type === "table") {
        const tblCheck = validateTableContent(block.content);
        if (!tblCheck.ok) {
          return { ok: false, error: `Table block "${block.name}": ${tblCheck.message}` };
        }
        if (
          !Array.isArray(block.head) ||
          block.head.length === 0 ||
          block.head.length > MAX_TABLE_COLS ||
          !block.head.every((h) => typeof h === "string" && h.length <= MAX_TABLE_CELL_LENGTH)
        ) {
          return { ok: false, error: `Table block "${block.name}" head must be a valid array of 1-${MAX_TABLE_COLS} strings.` };
        }
        if (
          !Array.isArray(block.headWidthPercentages) ||
          block.headWidthPercentages.length !== block.head.length ||
          !block.headWidthPercentages.every((w) => isFiniteNum(w) && w > 0)
        ) {
          return {
            ok: false,
            error: `Table block "${block.name}" headWidthPercentages must be positive numbers matching head length.`,
          };
        }
        for (const row of tblCheck.rows) {
          if (row.length !== block.head.length) {
            return {
              ok: false,
              error: `Table block "${block.name}" has a row with ${row.length} columns (expected ${block.head.length}).`,
            };
          }
        }
        if (typeof block.showHead !== "boolean") {
          return { ok: false, error: `Table block "${block.name}" showHead must be a boolean.` };
        }
        if (!block.tableStyles || typeof block.tableStyles !== "object" || Array.isArray(block.tableStyles)) {
          return { ok: false, error: `Table block "${block.name}" must have tableStyles.` };
        }
        const ts = block.tableStyles as Record<string, unknown>;
        if (typeof ts.borderColor !== "string" || !isFiniteNum(ts.borderWidth) || ts.borderWidth < 0) {
          return { ok: false, error: `Table block "${block.name}" tableStyles are invalid.` };
        }
        const headErr = validateTableCellStyle(block.headStyles, `Table "${block.name}".headStyles`, expect.fonts);
        if (headErr) return { ok: false, error: headErr };
        const bodyErr = validateTableCellStyle(block.bodyStyles, `Table "${block.name}".bodyStyles`, expect.fonts);
        if (bodyErr) return { ok: false, error: bodyErr };
      }
    }
  }

  return { ok: true };
}

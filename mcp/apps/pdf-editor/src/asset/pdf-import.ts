import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import zlib from "node:zlib";
import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
} from "@pdfme/pdf-lib";
import * as fontkit from "fontkit";
import sharp from "sharp";
import { getFontRegistry, stripSubsetPrefix, type FontRegistry } from "./fonts.ts";
import type { AssetPage, Block, FontMapping, ImageBlock, ImportReport, TextBlock } from "./types.ts";

/** Grouping and layout thresholds ported from the Q2 import spike. */
export const IMPORT_THRESHOLDS = {
  /** pt: two text items belong to the same line if |dy| <= this. */
  sameBaseline: 0.5,
  /** em: max horizontal gap (prev end -> next start) to keep items on one line segment. */
  maxWordGapEm: 0.6,
  /** em: min horizontal overlap tolerated on one line segment (negative gap). */
  minWordGapEm: -0.1,
  /** em: gap above which a space is inserted when neither side has whitespace at the join. */
  insertSpaceEm: 0.15,
  /** pt: consecutive paragraph lines must share the left edge within this tolerance. */
  leftEdge: 1.0,
  /** em: max vertical baseline step for consecutive lines to merge into one paragraph block. */
  maxLeadingEm: 1.5,
  /** em: min vertical baseline step for consecutive lines to merge into one paragraph block. */
  minLeadingEm: 1.0,
  /** pt: 3rd+ line baseline step must equal the first step within this tolerance. */
  leadingConsistency: 0.5,
  /** pt: horizontal padding added to the widest line for the tight pdfme box width. */
  widthPad: 0.5,
  /** rad: rotation/skew tolerance above which text or images stay in the background. */
  maxRotationRad: 0.01,
  /** pt: horizontal clearance kept before the next block on the right when widening a text box. */
  widenGapPt: 2.0,
} as const;

const PT2MM = 25.4 / 72;
const BULLET_RE = /^\s*([•·▪◦‣\-–*]|\d+[.)])\s/;
const MATRIX_EPS = 1e-3;
export const MAX_IMPORT_PAGES = 200;
const MAX_IMAGE_DIM = 16_384;
const MAX_IMAGE_PIXELS = 32_000_000;
const MAX_DECODED_IMAGE_BYTES = 128 * 1024 * 1024;
const MAX_CONTENT_STREAM_BYTES = 10 * 1024 * 1024;
const MAX_STREAM_DECODE_BYTES = 64 * 1024 * 1024;

const r2 = (v: number): number => Math.round(v * 100) / 100;
const r3 = (v: number): number => Math.round(v * 1000) / 1000;

type Matrix = [number, number, number, number, number, number];

interface ShowTextEvent {
  str: string;
  fill: string;
  font: string;
  fsize: number;
  inForm: boolean;
  invisible: boolean;
}

interface RawImageDraw {
  objId: string | null;
  inline: boolean;
  pxW: number;
  pxH: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  ctm: Matrix;
  inForm: boolean;
}

interface ExtractedTextItem {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fs: number;
  rot: number;
  skewed: boolean;
  pdfjsFont: string;
  fill: string;
  realFont: string | null;
  pdfFont: string;
  fontKey: string;
  inForm: boolean;
  invisible: boolean;
}

interface LineSegment {
  y: number;
  x: number;
  right: number;
  runs: ExtractedTextItem[];
}

interface GroupedBlock {
  fontKey: string;
  fs: number;
  fill: string;
  x: number;
  right: number;
  baseline1: number;
  leading: number | null;
  lines: LineSegment[];
  lineTexts: string[];
  mixedFonts: string[];
}

interface PdfToken {
  t: string;
  st: number;
  en: number;
  k: "str" | "op" | "br" | "name" | "tok";
}

interface ExtractedImageData {
  mimeType: "image/jpeg" | "image/png";
  bytes: Uint8Array;
}

interface PageDoCandidate {
  tokenIndex: number;
  xobjName: string;
  pxW: number;
  pxH: number;
  stream: PDFRawStream | null;
  extractError?: string;
}

interface PdfjsTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  fontName: string;
  hasEOL?: boolean;
}

interface PdfjsLoadingTask {
  promise: Promise<PdfjsDocument>;
  destroy(): Promise<void>;
}

interface PdfjsModule {
  OPS: Record<string, number>;
  getDocument(params: Record<string, unknown>): PdfjsLoadingTask;
}

interface PdfjsDocument {
  numPages: number;
  getPage(pageNum: number): Promise<PdfjsPage>;
  destroy?: () => Promise<void>;
}

interface PdfjsPage {
  view: [number, number, number, number];
  rotate: number;
  getTextContent(): Promise<{ items: Array<PdfjsTextItem | Record<string, unknown>>; styles: Record<string, { fontFamily?: string }> }>;
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
  commonObjs: {
    has(id: string): boolean;
    get(id: string, cb?: (obj: { name?: string }) => void): { name?: string } | undefined;
  };
}

let cachedPdfjs: Promise<PdfjsModule> | null = null;
let cachedStandardFontUrl: string | undefined;
let cachedCMapUrl: string | undefined;

async function getPdfjs(): Promise<{ pdfjs: PdfjsModule; standardFontDataUrl?: string; cMapUrl?: string }> {
  if (!cachedPdfjs) {
    cachedPdfjs = import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as Promise<PdfjsModule>;
    try {
      const req = createRequire(import.meta.url);
      const pkgDir = path.dirname(req.resolve("pdfjs-dist/package.json"));
      const stdDir = path.join(pkgDir, "standard_fonts");
      if (fs.existsSync(stdDir)) cachedStandardFontUrl = `${stdDir}/`;
      const cmapDir = path.join(pkgDir, "cmaps");
      if (fs.existsSync(cmapDir)) cachedCMapUrl = `${cmapDir}/`;
    } catch {
      // Optional asset paths; pdf.js still works for embedded fonts without them.
    }
  }
  return {
    pdfjs: await cachedPdfjs,
    standardFontDataUrl: cachedStandardFontUrl,
    cMapUrl: cachedCMapUrl,
  };
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 5) return false;
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
  return head.includes("%PDF-");
}

function mulMatrix(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function isRotatedOrSkewedMatrix(m: Matrix): boolean {
  const scaleX = Math.hypot(m[0], m[1]);
  const scaleY = Math.hypot(m[2], m[3]);
  if (scaleX < 1e-6 || scaleY < 1e-6) return false;
  const rot = Math.abs(Math.atan2(m[1], m[0]));
  if (rot > IMPORT_THRESHOLDS.maxRotationRad) return true;
  if (Math.abs(m[1]) / scaleX > MATRIX_EPS || Math.abs(m[2]) / scaleY > MATRIX_EPS) return true;
  if (m[0] < 0 || m[3] < 0) return true;
  return false;
}

function hexByte(v: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(v)));
  return clamped.toString(16).padStart(2, "0");
}

function parseRgbColor(args: unknown[]): string | null {
  if (args.length === 1 && typeof args[0] === "string") {
    const s = args[0].trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(s)) return s;
    if (/^#[0-9a-f]{3}$/.test(s)) {
      return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
    }
    return null;
  }
  if (args.length >= 3 && typeof args[0] === "number" && typeof args[1] === "number" && typeof args[2] === "number") {
    const scale = args[0] <= 1 && args[1] <= 1 && args[2] <= 1 ? 255 : 1;
    return `#${hexByte(args[0] * scale)}${hexByte(args[1] * scale)}${hexByte(args[2] * scale)}`;
  }
  return null;
}

function parseGrayColor(args: unknown[]): string | null {
  if (typeof args[0] !== "number") return null;
  const scale = args[0] <= 1 ? 255 : 1;
  const h = hexByte(args[0] * scale);
  return `#${h}${h}${h}`;
}

async function resolveCommonFontName(page: PdfjsPage, fontId: string): Promise<string | null> {
  if (!fontId) return null;
  try {
    if (page.commonObjs.has(fontId)) {
      const fo = page.commonObjs.get(fontId);
      return fo?.name ?? null;
    }
    const fo = await new Promise<{ name?: string } | undefined>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 1500);
      page.commonObjs.get(fontId, (obj) => {
        clearTimeout(timer);
        resolve(obj);
      });
    });
    return fo?.name ?? null;
  } catch {
    return null;
  }
}

function decodeAscii85(buf: Uint8Array, maxBytes = MAX_STREAM_DECODE_BYTES): Uint8Array {
  if (buf.length > maxBytes * 2) {
    throw new Error(`ASCII85 stream exceeds maximum size (${maxBytes} bytes)`);
  }
  const text = Buffer.from(buf).toString("latin1").replace(/\s/g, "").replace(/^<~/, "").replace(/~>$/, "");
  const out: number[] = [];
  let group: number[] = [];
  for (const ch of text) {
    if (ch === "z" && group.length === 0) {
      if (out.length + 4 > maxBytes) {
        throw new Error(`Decoded ASCII85 stream exceeds ${maxBytes} bytes`);
      }
      out.push(0, 0, 0, 0);
      continue;
    }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) {
      if (out.length + 4 > maxBytes) {
        throw new Error(`Decoded ASCII85 stream exceeds ${maxBytes} bytes`);
      }
      let val = 0;
      for (const d of group) val = val * 85 + d;
      out.push((val >>> 24) & 255, (val >>> 16) & 255, (val >>> 8) & 255, val & 255);
      group = [];
    }
  }
  if (group.length > 0) {
    const n = group.length;
    if (out.length + (n - 1) > maxBytes) {
      throw new Error(`Decoded ASCII85 stream exceeds ${maxBytes} bytes`);
    }
    while (group.length < 5) group.push(84);
    let val = 0;
    for (const d of group) val = val * 85 + d;
    const tail = [(val >>> 24) & 255, (val >>> 16) & 255, (val >>> 8) & 255, val & 255];
    out.push(...tail.slice(0, n - 1));
  }
  return new Uint8Array(out);
}

function decodeAsciiHex(buf: Uint8Array, maxBytes = MAX_STREAM_DECODE_BYTES): Uint8Array {
  if (buf.length > maxBytes * 4) {
    throw new Error(`ASCIIHex stream exceeds maximum size (${maxBytes} bytes)`);
  }
  const hex = Buffer.from(buf).toString("latin1").replace(/[^0-9a-fA-F]/g, "");
  if (Math.ceil(hex.length / 2) > maxBytes) {
    throw new Error(`Decoded ASCIIHex stream exceeds ${maxBytes} bytes`);
  }
  const padded = hex.length % 2 === 1 ? `${hex}0` : hex;
  return new Uint8Array(Buffer.from(padded, "hex"));
}

function getFilterNames(dict: PDFDict): string[] {
  const flt = dict.lookup(PDFName.of("Filter"));
  if (!flt) return [];
  if (flt instanceof PDFName) return [flt.decodeText()];
  if (flt instanceof PDFArray) {
    return flt.asArray().map((item) => (item instanceof PDFName ? item.decodeText() : String(item)));
  }
  return [String(flt)];
}

function numVal(value: unknown): number | undefined {
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

function getColorSpaceChannels(doc: PDFDocument, value: unknown): 1 | 3 | null {
  const resolved = value instanceof PDFRef ? doc.context.lookup(value) : value;
  if (resolved instanceof PDFName) {
    const name = resolved.decodeText();
    if (name === "DeviceRGB" || name === "CalRGB") return 3;
    if (name === "DeviceGray" || name === "CalGray") return 1;
    return null;
  }
  if (resolved instanceof PDFArray && resolved.size() >= 2) {
    const first = resolved.get(0);
    if (!(first instanceof PDFName)) return null;
    const kind = first.decodeText();
    if (kind === "CalRGB") return 3;
    if (kind === "CalGray") return 1;
    if (kind === "ICCBased") {
      const profile = doc.context.lookup(resolved.get(1));
      const n = profile instanceof PDFRawStream ? numVal(profile.dict.lookup(PDFName.of("N"))) : undefined;
      if (n === 3) return 3;
      if (n === 1) return 1;
    }
  }
  return null;
}

function decodeStreamRaw(stream: PDFRawStream | PDFStream, maxBytes = MAX_STREAM_DECODE_BYTES): Uint8Array {
  if (stream instanceof PDFRawStream) {
    const bytes = decodePDFRawStream(stream).getBytes(maxBytes + 1);
    if (bytes.length > maxBytes) {
      throw new Error(`Decoded PDF stream exceeds ${maxBytes} bytes`);
    }
    return bytes instanceof Uint8Array
      ? bytes
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const contents = stream.getContents();
  if (contents.length > maxBytes) {
    throw new Error(`PDF stream exceeds ${maxBytes} bytes`);
  }
  return contents;
}

function extractSoftMaskAlpha(doc: PDFDocument, dict: PDFDict, width: number, height: number): Uint8Array | null {
  const smaskObj = dict.lookup(PDFName.of("SMask"));
  if (!smaskObj) return null;
  if (!(smaskObj instanceof PDFRawStream)) return null;
  const smW = numVal(smaskObj.dict.lookup(PDFName.of("Width")));
  const smH = numVal(smaskObj.dict.lookup(PDFName.of("Height")));
  const smBpc = numVal(smaskObj.dict.lookup(PDFName.of("BitsPerComponent"))) ?? 8;
  if (smW !== width || smH !== height || smBpc !== 8) return null;
  const filters = getFilterNames(smaskObj.dict);
  if (filters.includes("DCTDecode") || filters.includes("JPXDecode") || filters.includes("JBIG2Decode")) {
    return null;
  }
  const expectedAlpha = width * height;
  const maxAlphaBytes = Math.min(MAX_DECODED_IMAGE_BYTES, expectedAlpha + 1024);
  let raw: Uint8Array;
  try {
    raw = decodeStreamRaw(smaskObj, maxAlphaBytes);
  } catch {
    return null;
  }
  if (raw.length < expectedAlpha) return null;
  return raw.subarray(0, expectedAlpha);
}

async function extractImageFromStream(
  doc: PDFDocument,
  stream: PDFRawStream,
): Promise<{ data: ExtractedImageData } | { error: string }> {
  const dict = stream.dict;
  if (dict.lookup(PDFName.of("Subtype"))?.toString() !== "/Image") {
    return { error: "XObject is not an image" };
  }
  if (dict.has(PDFName.of("ImageMask")) || dict.has(PDFName.of("Mask")) || dict.has(PDFName.of("Decode"))) {
    return { error: "masked or custom-Decode image is not supported" };
  }

  const width = numVal(dict.lookup(PDFName.of("Width")));
  const height = numVal(dict.lookup(PDFName.of("Height")));
  if (
    !width ||
    !height ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_IMAGE_DIM ||
    height > MAX_IMAGE_DIM ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    return { error: "image dimensions missing or exceed limit" };
  }

  const channels = getColorSpaceChannels(doc, dict.lookup(PDFName.of("ColorSpace")));
  if (!channels) return { error: "unsupported colour space" };

  const filters = getFilterNames(dict);
  const hasSMask = dict.has(PDFName.of("SMask"));
  let alpha: Uint8Array | null = null;
  if (hasSMask) {
    alpha = extractSoftMaskAlpha(doc, dict, width, height);
    if (!alpha) return { error: "unsupported soft mask encoding or dimensions" };
  }

  const dctIdx = filters.indexOf("DCTDecode");
  if (dctIdx !== -1) {
    if (dctIdx !== filters.length - 1) {
      return { error: `unsupported filter chain (${filters.join(", ")})` };
    }
    const maxDctBytes = Math.min(MAX_STREAM_DECODE_BYTES, Math.max(width * height * channels * 2, 1024 * 1024));
    let buf: Uint8Array = stream.contents;
    if (buf.length > maxDctBytes * 2) {
      return { error: "DCT image stream exceeds size limit" };
    }
    try {
      for (let i = 0; i < dctIdx; i++) {
        const f = filters[i];
        if (f === "ASCII85Decode") buf = decodeAscii85(buf, maxDctBytes);
        else if (f === "ASCIIHexDecode") buf = decodeAsciiHex(buf, maxDctBytes);
        else if (f === "FlateDecode") {
          buf = new Uint8Array(zlib.inflateSync(buf, { maxOutputLength: maxDctBytes }));
        } else {
          return { error: `unsupported pre-DCT filter ${f}` };
        }
      }
    } catch {
      return { error: "failed to decode pre-DCT image stream" };
    }
    if (buf.length < 2 || buf[0] !== 0xff || buf[1] !== 0xd8) {
      return { error: "decoded DCT stream is not a valid JPEG" };
    }
    if (!alpha) {
      return { data: { mimeType: "image/jpeg", bytes: buf } };
    }
    // DCT image with soft mask: composite into PNG so transparency survives.
    const rgbBuf = await sharp(Buffer.from(buf), { limitInputPixels: MAX_IMAGE_PIXELS }).ensureAlpha().removeAlpha().raw().toBuffer();
    if (rgbBuf.length < width * height * 3) {
      return { error: "decoded JPEG size mismatch for soft mask" };
    }
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = rgbBuf[i * 3];
      rgba[i * 4 + 1] = rgbBuf[i * 3 + 1];
      rgba[i * 4 + 2] = rgbBuf[i * 3 + 2];
      rgba[i * 4 + 3] = alpha[i];
    }
    const png = await sharp(rgba, { limitInputPixels: MAX_IMAGE_PIXELS, raw: { width, height, channels: 4 } }).png().toBuffer();
    return { data: { mimeType: "image/png", bytes: new Uint8Array(png) } };
  }

  const bpc = numVal(dict.lookup(PDFName.of("BitsPerComponent")));
  if (bpc !== 8) {
    return { error: `unsupported BitsPerComponent (${bpc ?? "unknown"})` };
  }
  const supportedRaw = filters.every(
    (f) => f === "FlateDecode" || f === "ASCII85Decode" || f === "ASCIIHexDecode" || f === "LZWDecode" || f === "RunLengthDecode",
  );
  if (!supportedRaw) {
    return { error: `unsupported filter(s) (${filters.join(", ")})` };
  }

  const expected = width * height * channels;
  const maxRawBytes = Math.min(MAX_DECODED_IMAGE_BYTES, expected + 1024);
  let raw: Uint8Array;
  try {
    if (filters.length === 0) {
      if (stream.contents.length > maxRawBytes) {
        return { error: "raw image stream exceeds size limit" };
      }
      raw = stream.contents;
    } else {
      raw = decodeStreamRaw(stream, maxRawBytes);
    }
  } catch {
    return { error: "failed to decode image stream" };
  }

  if (raw.length < expected) {
    return { error: `decoded pixel buffer too short (${raw.length} < ${expected})` };
  }

  if (alpha) {
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      if (channels === 3) {
        rgba[i * 4] = raw[i * 3];
        rgba[i * 4 + 1] = raw[i * 3 + 1];
        rgba[i * 4 + 2] = raw[i * 3 + 2];
      } else {
        const g = raw[i];
        rgba[i * 4] = g;
        rgba[i * 4 + 1] = g;
        rgba[i * 4 + 2] = g;
      }
      rgba[i * 4 + 3] = alpha[i];
    }
    const png = await sharp(rgba, { limitInputPixels: MAX_IMAGE_PIXELS, raw: { width, height, channels: 4 } }).png().toBuffer();
    return { data: { mimeType: "image/png", bytes: new Uint8Array(png) } };
  }

  const png = await sharp(Buffer.from(raw.subarray(0, expected)), {
    limitInputPixels: MAX_IMAGE_PIXELS,
    raw: { width, height, channels },
  })
    .png()
    .toBuffer();
  return { data: { mimeType: "image/png", bytes: new Uint8Array(png) } };
}

/** Minimal PDF content stream tokenizer (strings, hex strings, names, delimiters, comments). */
function tokenizeContentStream(s: string): PdfToken[] {
  const out: PdfToken[] = [];
  let i = 0;
  const n = s.length;
  const ws = " \t\r\n\f\0";
  const dl = "()<>[]{}/%";

  while (i < n) {
    const c = s[i];
    if (ws.includes(c)) {
      i++;
      continue;
    }
    const st = i;
    if (c === "%") {
      while (i < n && s[i] !== "\n" && s[i] !== "\r") i++;
      continue;
    }
    if (c === "(") {
      let depth = 0;
      while (i < n) {
        if (s[i] === "\\") {
          i += 2;
        } else {
          if (s[i] === "(") depth++;
          else if (s[i] === ")") {
            depth--;
            if (depth === 0) {
              i++;
              break;
            }
          }
          i++;
        }
      }
      out.push({ t: s.slice(st, i), st, en: i, k: "str" });
      continue;
    }
    if (c === "<" && s[i + 1] !== "<") {
      while (i < n && s[i] !== ">") i++;
      i++;
      out.push({ t: s.slice(st, i), st, en: i, k: "str" });
      continue;
    }
    if (c === "<" || c === ">") {
      i += 2;
      out.push({ t: s.slice(st, i), st, en: i, k: "op" });
      continue;
    }
    if ("[]{}".includes(c)) {
      i++;
      out.push({ t: c, st, en: i, k: "br" });
      continue;
    }
    if (c === "/") {
      i++;
      while (i < n && !ws.includes(s[i]) && !dl.includes(s[i])) i++;
      out.push({ t: s.slice(st, i), st, en: i, k: "name" });
      continue;
    }
    while (i < n && !ws.includes(s[i]) && !dl.includes(s[i])) i++;
    out.push({ t: s.slice(st, i), st, en: i, k: "tok" });
  }
  return out;
}

const PURE_IMAGE_FORM_OPS = new Set(["q", "Q", "cm", "Do", "BMC", "BDC", "EMC", "gs"]);

/** If a Form XObject is a pure wrapper around one image XObject (no vectors or text), return that image stream. */
function unwrapImageOnlyForm(doc: PDFDocument, obj: unknown, depth = 0): PDFRawStream | null {
  if (!(obj instanceof PDFRawStream) || depth > 4) return null;
  const st = obj.dict.lookup(PDFName.of("Subtype"))?.toString();
  if (st === "/Image") return obj;
  if (st !== "/Form") return null;

  const formRes = obj.dict.lookupMaybe(PDFName.of("Resources"), PDFDict);
  const formXo = formRes?.lookupMaybe(PDFName.of("XObject"), PDFDict);
  if (!formXo) return null;

  let raw: string;
  try {
    raw = Buffer.from(decodeStreamRaw(obj, MAX_CONTENT_STREAM_BYTES)).toString("latin1");
  } catch {
    return null;
  }
  const tokens = tokenizeContentStream(raw);
  let targetName: string | null = null;
  let doCount = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.k !== "tok") continue;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tk.t)) continue;
    if (tk.t === "true" || tk.t === "false" || tk.t === "null") continue;
    if (!PURE_IMAGE_FORM_OPS.has(tk.t)) return null;
    if (tk.t === "Do" && i > 0 && tokens[i - 1].k === "name") {
      doCount++;
      targetName = tokens[i - 1].t;
    }
  }
  if (doCount !== 1 || !targetName) return null;
  const sub = formXo.lookup(PDFName.of(targetName.slice(1)));
  return unwrapImageOnlyForm(doc, sub, depth + 1);
}

function resolvePageResources(pageNode: PDFDict): PDFDict | undefined {
  let cur: PDFDict | undefined = pageNode;
  for (let depth = 0; depth < 16 && cur; depth++) {
    const res = cur.lookupMaybe(PDFName.of("Resources"), PDFDict);
    if (res) return res;
    cur = cur.lookupMaybe(PDFName.of("Parent"), PDFDict);
  }
  return undefined;
}

function readPageContentStream(doc: PDFDocument, pageNode: PDFDict): string {
  const contents = pageNode.lookup(PDFName.of("Contents"));
  if (!contents) return "";
  const streams: Array<PDFRawStream | PDFStream> = [];
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const item = contents.lookup(i);
      if (item instanceof PDFRawStream || item instanceof PDFStream) streams.push(item);
    }
  } else if (contents instanceof PDFRawStream || contents instanceof PDFStream) {
    streams.push(contents);
  }
  if (streams.length === 0) return "";
  const parts: Buffer[] = [];
  let totalBytes = 0;
  for (const s of streams) {
    const remaining = MAX_CONTENT_STREAM_BYTES - totalBytes;
    if (remaining <= 0) {
      throw new Error(`Page content stream exceeds ${MAX_CONTENT_STREAM_BYTES} bytes`);
    }
    const decoded = decodeStreamRaw(s, remaining);
    totalBytes += decoded.length;
    parts.push(Buffer.from(decoded), Buffer.from("\n"));
  }
  return Buffer.concat(parts).toString("latin1");
}

function parseSixNumbers(tokens: PdfToken[], endIdx: number): Matrix | null {
  if (endIdx < 6) return null;
  const nums: number[] = [];
  for (let k = endIdx - 6; k < endIdx; k++) {
    const v = Number(tokens[k].t);
    if (!Number.isFinite(v)) return null;
    nums.push(v);
  }
  return nums as Matrix;
}

function groupLinesAndBlocks(items: ExtractedTextItem[]): GroupedBlock[] {
  const lines: LineSegment[] = [];
  for (const it of items) {
    const prevLine = lines[lines.length - 1];
    const lastRun = prevLine?.runs[prevLine.runs.length - 1];
    const gap = lastRun ? it.x - (lastRun.x + lastRun.w) : 0;
    if (
      prevLine &&
      Math.abs(it.y - prevLine.y) <= IMPORT_THRESHOLDS.sameBaseline &&
      gap <= IMPORT_THRESHOLDS.maxWordGapEm * it.fs &&
      gap >= IMPORT_THRESHOLDS.minWordGapEm * it.fs
    ) {
      let s = it.str;
      if (gap > IMPORT_THRESHOLDS.insertSpaceEm * it.fs && !/\s$/.test(lastRun.str) && !/^\s/.test(s)) {
        s = " " + s;
      }
      const sameStyle =
        lastRun.fontKey === it.fontKey && lastRun.fill === it.fill && Math.abs(lastRun.fs - it.fs) < 0.01;
      if (sameStyle) {
        lastRun.str += s;
        lastRun.w = it.x + it.w - lastRun.x;
      } else {
        prevLine.runs.push({ ...it, str: s });
      }
      prevLine.right = Math.max(prevLine.right, it.x + it.w);
    } else {
      lines.push({ y: it.y, x: it.x, right: it.x + it.w, runs: [{ ...it }] });
    }
  }

  const lineText = (line: LineSegment): string => line.runs.map((r) => r.str).join("");
  const dominantLineStyle = (line: LineSegment): { fontKey: string; fs: number; fill: string } => {
    const counts = new Map<string, { count: number; fontKey: string; fs: number; fill: string }>();
    for (const r of line.runs) {
      const key = `${r.fontKey}|${r.fs.toFixed(2)}|${r.fill}`;
      const existing = counts.get(key);
      if (existing) existing.count += r.str.length;
      else counts.set(key, { count: r.str.length, fontKey: r.fontKey, fs: r.fs, fill: r.fill });
    }
    let best = counts.values().next().value!;
    for (const entry of counts.values()) {
      if (entry.count > best.count) best = entry;
    }
    return { fontKey: best.fontKey, fs: best.fs, fill: best.fill };
  };

  const blocks: GroupedBlock[] = [];
  for (const line of lines) {
    const prevBlock = blocks[blocks.length - 1];
    let join = false;
    if (prevBlock) {
      const prevLine = prevBlock.lines[prevBlock.lines.length - 1];
      const fsB = prevBlock.fs;
      const step = prevLine.y - line.y;
      join =
        !BULLET_RE.test(lineText(line)) &&
        line.runs.some((r) => r.fontKey === prevBlock.fontKey) &&
        line.runs.every((r) => Math.abs(r.fs - fsB) < 0.01 && r.fill === prevBlock.fill) &&
        Math.abs(line.x - prevBlock.x) <= IMPORT_THRESHOLDS.leftEdge &&
        step >= IMPORT_THRESHOLDS.minLeadingEm * fsB &&
        step <= IMPORT_THRESHOLDS.maxLeadingEm * fsB &&
        (prevBlock.lines.length < 2 || Math.abs(step - (prevBlock.leading ?? step)) <= IMPORT_THRESHOLDS.leadingConsistency);
      if (join && prevBlock.lines.length === 1) {
        prevBlock.leading = step;
      }
    }
    if (join) {
      prevBlock.lines.push(line);
    } else {
      const style = dominantLineStyle(line);
      blocks.push({
        fontKey: style.fontKey,
        fs: style.fs,
        fill: style.fill,
        x: line.x,
        right: line.right,
        baseline1: line.y,
        leading: null,
        lines: [line],
        lineTexts: [],
        mixedFonts: [],
      });
    }
  }

  for (const b of blocks) {
    const byFont = new Map<string, number>();
    for (const line of b.lines) {
      for (const r of line.runs) {
        byFont.set(r.fontKey, (byFont.get(r.fontKey) ?? 0) + r.str.length);
      }
    }
    let dominantFont = b.fontKey;
    let maxChars = -1;
    for (const [fk, count] of byFont.entries()) {
      if (count > maxChars) {
        maxChars = count;
        dominantFont = fk;
      }
    }
    b.fontKey = dominantFont;
    b.right = Math.max(...b.lines.map((l) => l.right));
    b.baseline1 = b.lines[0].y;
    b.lineTexts = b.lines.map(lineText);
    b.mixedFonts = [...new Set(b.lines.flatMap((l) => l.runs.map((r) => r.fontKey)))];
  }

  return blocks;
}

export function createTextMeasurer(registry: FontRegistry): (fontKey: string, fontSize: number, text: string) => number {
  const cache = new Map<string, fontkit.Font>();
  return (fontKey: string, fontSize: number, text: string): number => {
    let font = cache.get(fontKey);
    if (!font) {
      const data = registry.bytes(fontKey);
      const parsed = fontkit.create(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      font = "unitsPerEm" in parsed ? parsed : parsed.fonts[0];
      cache.set(fontKey, font);
    }
    return (font.layout(text).advanceWidth / font.unitsPerEm) * fontSize;
  };
}

/** Greedy space-based word wrapper used to verify that widening does not change original line breaks. */
function wrapWords(content: string, maxWidthPt: number, measure: (s: string) => number): string[] {
  const words = content.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current.length > 0 ? `${current} ${word}` : word;
    if (current.length > 0 && measure(candidate) > maxWidthPt) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0 || lines.length === 0) lines.push(current);
  return lines;
}

interface PlacedRect {
  xPt: number;
  yPt: number;
  wPt: number;
  hPt: number;
}

function widenTextBoxes(
  textSpecs: Array<{
    block: GroupedBlock;
    content: string;
    xPt: number;
    topPt: number;
    tightWidthPt: number;
    heightPt: number;
    lineHeight: number;
  }>,
  imageRects: PlacedRect[],
  pageW: number,
  measure: (fontKey: string, fontSize: number, s: string) => number,
): number[] {
  const allRects: PlacedRect[] = [
    ...textSpecs.map((t) => ({ xPt: t.xPt, yPt: t.topPt, wPt: t.tightWidthPt, hPt: t.heightPt })),
    ...imageRects,
  ];
  const minLeft = allRects.length > 0 ? Math.min(...allRects.map((r) => r.xPt)) : 0;
  const pageLeftMargin = Math.max(0, Math.min(minLeft, pageW * 0.25));

  return textSpecs.map((spec, idx) => {
    const y0 = spec.topPt;
    const y1 = spec.topPt + spec.heightPt;
    const tightRight = spec.xPt + spec.tightWidthPt;

    // Mirror page margin from the left edge, capped safely when the block starts past mid-page.
    const mirroredRight = spec.xPt <= pageW / 2 ? pageW - Math.min(spec.xPt, pageLeftMargin) : pageW - pageLeftMargin;
    let rightLimit = Math.max(tightRight, Math.min(pageW, mirroredRight));

    for (let j = 0; j < allRects.length; j++) {
      if (j === idx) continue;
      const other = allRects[j];
      const vertOverlap = other.yPt < y1 - 0.5 && other.yPt + other.hPt > y0 + 0.5;
      if (!vertOverlap) continue;
      if (other.xPt >= tightRight - 1.0 && other.xPt > spec.xPt) {
        rightLimit = Math.min(rightLimit, other.xPt - IMPORT_THRESHOLDS.widenGapPt);
      }
    }

    const candidateWidthPt = Math.max(spec.tightWidthPt, rightLimit - spec.xPt);
    if (candidateWidthPt <= spec.tightWidthPt + 0.01) {
      return spec.tightWidthPt;
    }

    // Single-line blocks never change wrapping when widened.
    if (spec.block.lines.length <= 1) {
      return candidateWidthPt;
    }

    // Multi-line blocks: widen only if wrapping is identical at the widened width.
    const measureLine = (s: string) => measure(spec.block.fontKey, spec.block.fs, s);
    const wrappedTight = wrapWords(spec.content, spec.tightWidthPt, measureLine);
    const wrappedWide = wrapWords(spec.content, candidateWidthPt, measureLine);
    const sameWrap =
      wrappedWide.length === wrappedTight.length && wrappedWide.every((line, i) => line === wrappedTight[i]);

    return sameWrap ? candidateWidthPt : spec.tightWidthPt;
  });
}

function computeClippedUnionArea(
  rects: Array<{ x0: number; y0: number; x1: number; y1: number }>,
  pageW: number,
  pageH: number,
): number {
  const clipped: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  for (const r of rects) {
    const x0 = Math.max(0, Math.min(pageW, r.x0));
    const y0 = Math.max(0, Math.min(pageH, r.y0));
    const x1 = Math.max(0, Math.min(pageW, r.x1));
    const y1 = Math.max(0, Math.min(pageH, r.y1));
    if (x1 > x0 && y1 > y0) clipped.push({ x0, y0, x1, y1 });
  }
  if (clipped.length === 0) return 0;

  const xs = [...new Set(clipped.flatMap((r) => [r.x0, r.x1]))].sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i < xs.length - 1; i++) {
    const dx = xs[i + 1] - xs[i];
    if (dx <= 0) continue;
    const intervals: Array<[number, number]> = [];
    for (const r of clipped) {
      if (r.x0 <= xs[i] && r.x1 >= xs[i + 1]) {
        intervals.push([r.y0, r.y1]);
      }
    }
    if (intervals.length === 0) continue;
    intervals.sort((a, b) => a[0] - b[0]);
    let coveredY = 0;
    let curStart = intervals[0][0];
    let curEnd = intervals[0][1];
    for (let k = 1; k < intervals.length; k++) {
      const [s, e] = intervals[k];
      if (s <= curEnd) {
        if (e > curEnd) curEnd = e;
      } else {
        coveredY += curEnd - curStart;
        curStart = s;
        curEnd = e;
      }
    }
    coveredY += curEnd - curStart;
    area += dx * coveredY;
  }
  return area;
}

function failReport(bytes: Uint8Array, reason: string, pages = 0, warnings: string[] = []): {
  pages: AssetPage[];
  background: Uint8Array;
  report: ImportReport;
} {
  return {
    pages: [],
    background: bytes,
    report: {
      pages,
      textBlocks: 0,
      images: 0,
      fonts: [],
      warnings,
      designMode: false,
      reason,
    },
  };
}

export async function importPdf(
  bytes: Uint8Array,
): Promise<{ pages: AssetPage[]; background: Uint8Array; report: ImportReport }> {
  if (!(bytes instanceof Uint8Array) || !hasPdfHeader(bytes)) {
    throw new Error("Input bytes are not a valid PDF document");
  }

  const registry = getFontRegistry();
  const measure = createTextMeasurer(registry);

  let bgDoc: PDFDocument;
  try {
    bgDoc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/encrypt/i.test(msg)) {
      return failReport(bytes, "PDF is encrypted and cannot be imported into design mode.");
    }
    return failReport(bytes, `PDF could not be loaded: ${msg}`);
  }

  if (bgDoc.isEncrypted) {
    return failReport(bytes, "PDF is encrypted and cannot be imported into design mode.");
  }

  let bgPageCount: number;
  try {
    bgPageCount = bgDoc.getPageCount();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return failReport(bytes, `PDF could not be loaded: ${msg}`);
  }
  if (bgPageCount === 0 || bgPageCount > MAX_IMPORT_PAGES) {
    return failReport(
      bytes,
      bgPageCount === 0
        ? "PDF has no pages."
        : `PDF has ${bgPageCount} pages, which exceeds the design mode limit of ${MAX_IMPORT_PAGES} pages.`,
      bgPageCount,
    );
  }

  const { pdfjs, standardFontDataUrl, cMapUrl } = await getPdfjs();
  const OPS = pdfjs.OPS;

  const loadingTask = pdfjs.getDocument({
    data: bytes.slice(),
    verbosity: 0,
    isEvalSupported: false,
    disableFontFace: true,
    fontExtraProperties: true,
    ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
  });
  let pdfjsDoc: PdfjsDocument;
  try {
    pdfjsDoc = await loadingTask.promise;
  } catch (err) {
    await loadingTask.destroy().catch(() => {});
    const name = err instanceof Error ? err.name : "";
    const msg = err instanceof Error ? err.message : String(err);
    if (name === "PasswordException" || /password|encrypt/i.test(msg)) {
      return failReport(bytes, "PDF is encrypted and cannot be imported into design mode.");
    }
    return failReport(bytes, `PDF could not be parsed by pdf.js: ${msg}`);
  }

  const warnings: string[] = [];
  const fontMappings = new Map<string, FontMapping>();
  const pages: AssetPage[] = [];
  let totalTextBlocks = 0;
  let totalImages = 0;
  let contentPages = 0;
  let fullPageScanPages = 0;

  try {
    const numPages = pdfjsDoc.numPages;
    if (numPages === 0 || numPages > MAX_IMPORT_PAGES || bgPageCount !== numPages) {
      return failReport(bytes, "PDF page count mismatch, empty, or exceeds design mode page limit.", numPages);
    }

    for (let pageIdx = 0; pageIdx < numPages; pageIdx++) {
      const pageNum = pageIdx + 1;
      const page = await pdfjsDoc.getPage(pageNum);

      if (page.rotate % 360 !== 0) {
        return failReport(
          bytes,
          `Page ${pageNum} has page rotation (${page.rotate}°), which is not supported in design mode.`,
          numPages,
          warnings,
        );
      }

      const [vx0, vy0, vx1, vy1] = page.view;
      const pageW = vx1 - vx0;
      const pageH = vy1 - vy0;
      if (pageW <= 0 || pageH <= 0) {
        return failReport(bytes, `Page ${pageNum} has invalid dimensions.`, numPages, warnings);
      }

      const tc = await page.getTextContent();
      const ol = await page.getOperatorList();

      // ---- Stage A: walk operator list for colours, fonts, showText events, and image draws ----
      let fill = "#000000";
      let font = "";
      let fsize = 0;
      let textRenderingMode = 0;
      let ctm: Matrix = [1, 0, 0, 1, 0, 0];
      let formDepth = 0;
      const stateStack: Array<{
        fill: string;
        font: string;
        fsize: number;
        textRenderingMode: number;
        ctm: Matrix;
      }> = [];
      const events: ShowTextEvent[] = [];
      const rawImages: RawImageDraw[] = [];
      const unhandledColorOps = new Set<string>();

      for (let i = 0; i < ol.fnArray.length; i++) {
        const op = ol.fnArray[i];
        const a = ol.argsArray[i] ?? [];
        switch (op) {
          case OPS.save:
            stateStack.push({ fill, font, fsize, textRenderingMode, ctm: [...ctm] as Matrix });
            break;
          case OPS.restore: {
            const s = stateStack.pop();
            if (s) ({ fill, font, fsize, textRenderingMode, ctm } = s);
            break;
          }
          case OPS.transform:
            if (a.length >= 6) ctm = mulMatrix(ctm, a.slice(0, 6) as Matrix);
            break;
          case OPS.paintFormXObjectBegin:
            stateStack.push({ fill, font, fsize, textRenderingMode, ctm: [...ctm] as Matrix });
            formDepth++;
            if (Array.isArray(a[0]) && a[0].length >= 6) {
              ctm = mulMatrix(ctm, a[0].slice(0, 6) as Matrix);
            }
            break;
          case OPS.paintFormXObjectEnd: {
            formDepth = Math.max(0, formDepth - 1);
            const s = stateStack.pop();
            if (s) ({ fill, font, fsize, textRenderingMode, ctm } = s);
            break;
          }
          case OPS.setTextRenderingMode:
            textRenderingMode = typeof a[0] === "number" ? a[0] : 0;
            break;
          case OPS.setFillRGBColor: {
            const parsed = parseRgbColor(a);
            if (parsed) fill = parsed;
            break;
          }
          case OPS.setFillGray: {
            const parsed = parseGrayColor(a);
            if (parsed) fill = parsed;
            break;
          }
          case OPS.setFillColorN:
          case OPS.setFillColor:
          case OPS.setFillCMYKColor: {
            const opName = Object.keys(OPS).find((k) => OPS[k] === op) ?? String(op);
            unhandledColorOps.add(opName);
            break;
          }
          case OPS.setFont:
            font = typeof a[0] === "string" ? a[0] : "";
            fsize = typeof a[1] === "number" ? a[1] : 0;
            break;
          case OPS.showText:
          case OPS.showSpacedText: {
            const glyphs = Array.isArray(a[0]) ? a[0] : [];
            const str = glyphs
              .filter((x): x is { unicode?: string } => Boolean(x) && typeof x === "object")
              .map((x) => x.unicode ?? "")
              .join("");
            events.push({ str, fill, font, fsize, inForm: formDepth > 0, invisible: textRenderingMode === 3 });
            break;
          }
          case OPS.paintImageXObject: {
            const corners: Array<[number, number]> = [
              [0, 0],
              [1, 0],
              [0, 1],
              [1, 1],
            ].map(([u, v]) => [ctm[0] * u + ctm[2] * v + ctm[4], ctm[1] * u + ctm[3] * v + ctm[5]]);
            const xs = corners.map((q) => q[0] - vx0);
            const ys = corners.map((q) => q[1] - vy0);
            rawImages.push({
              objId: typeof a[0] === "string" ? a[0] : null,
              inline: false,
              pxW: typeof a[1] === "number" ? a[1] : 0,
              pxH: typeof a[2] === "number" ? a[2] : 0,
              x0: Math.min(...xs),
              y0: Math.min(...ys),
              x1: Math.max(...xs),
              y1: Math.max(...ys),
              ctm: [...ctm] as Matrix,
              inForm: formDepth > 0,
            });
            break;
          }
          case OPS.paintInlineImageXObject: {
            const imgObj = (a[0] ?? {}) as { width?: number; height?: number };
            const corners: Array<[number, number]> = [
              [0, 0],
              [1, 0],
              [0, 1],
              [1, 1],
            ].map(([u, v]) => [ctm[0] * u + ctm[2] * v + ctm[4], ctm[1] * u + ctm[3] * v + ctm[5]]);
            const xs = corners.map((q) => q[0] - vx0);
            const ys = corners.map((q) => q[1] - vy0);
            rawImages.push({
              objId: null,
              inline: true,
              pxW: typeof imgObj.width === "number" ? imgObj.width : 0,
              pxH: typeof imgObj.height === "number" ? imgObj.height : 0,
              x0: Math.min(...xs),
              y0: Math.min(...ys),
              x1: Math.max(...xs),
              y1: Math.max(...ys),
              ctm: [...ctm] as Matrix,
              inForm: formDepth > 0,
            });
            break;
          }
        }
      }

      if (unhandledColorOps.size > 0) {
        warnings.push(
          `Page ${pageNum}: unsupported fill colour operator(s) (${[...unhandledColorOps].join(", ")}) encountered.`,
        );
      }

      const fontNames = new Map<string, string | null>();
      for (const e of events) {
        if (!fontNames.has(e.font)) {
          fontNames.set(e.font, await resolveCommonFontName(page, e.font));
        }
      }

      // Align getTextContent items with showText events by non-whitespace character stream.
      const rawItems = tc.items.filter(
        (it): it is PdfjsTextItem => typeof (it as PdfjsTextItem).str === "string" && (it as PdfjsTextItem).str.trim() !== "",
      );

      // Normalize via NFKC during alignment so ligatures (e.g. "ﬁ" -> "fi" in getTextContent) match showText glyphs.
      const evChars: Array<{ ch: string; ei: number; o: number; len: number }> = [];
      events.forEach((e, ei) => {
        let offset = 0;
        for (const ch of e.str) {
          for (const nc of ch.normalize("NFKC")) {
            if (!/\s/.test(nc)) evChars.push({ ch: nc, ei, o: offset, len: ch.length });
          }
          offset += ch.length;
        }
      });

      let ptr = 0;
      let misaligned = 0;
      const alignedItems: ExtractedTextItem[] = [];

      for (const it of rawItems) {
        const chars = [...it.str.normalize("NFKC")].filter((c) => !/\s/.test(c));
        let ok = chars.length > 0;
        for (let k = 0; k < chars.length; k++) {
          if (evChars[ptr + k]?.ch !== chars[k]) {
            ok = false;
            break;
          }
        }
        if (!ok) {
          misaligned++;
          continue;
        }

        const firstEv = evChars[ptr];
        const lastEv = evChars[ptr + chars.length - 1];
        const e = events[firstEv.ei];
        let str = it.str;
        // pdf.js getTextContent collapses runs of spaces; recover raw glyphs when within one showText.
        if (lastEv.ei === firstEv.ei) {
          const raw = e.str.slice(firstEv.o, lastEv.o + lastEv.len);
          if (raw.normalize("NFKC") !== it.str.trim().normalize("NFKC")) {
            str = raw;
          }
        }
        ptr += chars.length;

        const tf = it.transform as Matrix;
        const fs = Math.hypot(tf[0], tf[1]);
        const rot = Math.atan2(tf[1], tf[0]);
        const skewed = isRotatedOrSkewedMatrix(tf);
        const realFont = fontNames.get(e.font) ?? fontNames.get(it.fontName) ?? null;
        const pdfFont = stripSubsetPrefix(realFont || tc.styles[it.fontName]?.fontFamily || it.fontName);
        const resolved = registry.resolve(pdfFont);

        alignedItems.push({
          str,
          x: tf[4] - vx0,
          y: tf[5] - vy0,
          w: it.width,
          h: it.height,
          fs,
          rot,
          skewed,
          pdfjsFont: it.fontName,
          fill: e.fill,
          realFont,
          pdfFont,
          fontKey: resolved.fontKey,
          inForm: e.inForm,
          invisible: e.invisible,
        });
      }

      if (misaligned > 0) {
        return failReport(
          bytes,
          `Page ${pageNum}: text/operator alignment failed (${misaligned} of ${rawItems.length} items did not match).`,
          numPages,
          warnings,
        );
      }

      // Separate editable text from form-XObject text and rotated/skewed text (both stay in background).
      let formTextCount = 0;
      let rotatedTextCount = 0;
      const editableItems: ExtractedTextItem[] = [];
      for (const item of alignedItems) {
        if (item.invisible) {
          continue;
        }
        if (item.inForm) {
          formTextCount++;
          continue;
        }
        if (item.skewed || Math.abs(item.rot) > IMPORT_THRESHOLDS.maxRotationRad) {
          rotatedTextCount++;
          continue;
        }
        editableItems.push(item);
      }

      if (formTextCount > 0) {
        warnings.push(`Page ${pageNum}: ${formTextCount} text item(s) inside form XObject(s) left in the background.`);
      }
      if (rotatedTextCount > 0) {
        warnings.push(`Page ${pageNum}: ${rotatedTextCount} rotated or skewed text item(s) left in the background.`);
      }

      // Record unique font mappings for editable text.
      for (const item of editableItems) {
        if (!fontMappings.has(item.pdfFont)) {
          const resolved = registry.resolve(item.pdfFont);
          fontMappings.set(item.pdfFont, {
            pdfFont: item.pdfFont,
            fontKey: resolved.fontKey,
            exact: resolved.exact,
          });
          if (!resolved.exact) {
            warnings.push(`Font "${item.pdfFont}" is not in the registry; mapped to "${resolved.fontKey}".`);
          }
        }
      }

      // ---- Stage B: group editable text items into lines and blocks ----
      const groupedBlocks = groupLinesAndBlocks(editableItems);

      // ---- Stage C & D: inspect page content stream, extract images, strip imported content ----
      const pdfPage = bgDoc.getPage(pageIdx);
      const pageRes = resolvePageResources(pdfPage.node);
      const pageXo = pageRes?.lookupMaybe(PDFName.of("XObject"), PDFDict);
      let rawContent: string;
      try {
        rawContent = readPageContentStream(bgDoc, pdfPage.node);
      } catch (err) {
        return failReport(
          bytes,
          err instanceof Error ? err.message : `Page ${pageNum} content stream exceeds size limit.`,
          numPages,
          warnings,
        );
      }
      const tokens = tokenizeContentStream(rawContent);

      // Collect ordered image-capable Do invocations in the page's content stream.
      const doCandidates: PageDoCandidate[] = [];
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].t === "Do" && tokens[i].k === "tok" && i > 0 && tokens[i - 1].k === "name") {
          const xobjName = tokens[i - 1].t;
          const xobj = pageXo?.lookup(PDFName.of(xobjName.slice(1)));
          const imgStream = unwrapImageOnlyForm(bgDoc, xobj);
          if (imgStream) {
            const pxW = numVal(imgStream.dict.lookup(PDFName.of("Width"))) ?? 0;
            const pxH = numVal(imgStream.dict.lookup(PDFName.of("Height"))) ?? 0;
            doCandidates.push({ tokenIndex: i, xobjName, pxW, pxH, stream: imgStream });
          }
        }
      }

      const usedCandidateIdx = new Set<number>();
      const importedDoTokenIndices = new Set<number>();
      const importedImages: Array<{ draw: RawImageDraw; data: ExtractedImageData }> = [];

      for (const draw of rawImages) {
        if (draw.inline) {
          warnings.push(`Page ${pageNum}: inline image (${draw.pxW}x${draw.pxH}) left in the background.`);
          continue;
        }
        if (isRotatedOrSkewedMatrix(draw.ctm)) {
          warnings.push(`Page ${pageNum}: rotated or flipped image (${draw.pxW}x${draw.pxH}) left in the background.`);
          continue;
        }
        const candIdx = doCandidates.findIndex(
          (c, idx) => !usedCandidateIdx.has(idx) && c.pxW === draw.pxW && c.pxH === draw.pxH,
        );
        if (candIdx === -1) {
          warnings.push(
            `Page ${pageNum}: image (${draw.pxW}x${draw.pxH}) could not be isolated from page content and was left in the background.`,
          );
          continue;
        }
        const cand = doCandidates[candIdx];
        usedCandidateIdx.add(candIdx);
        if (!cand.stream) {
          warnings.push(`Page ${pageNum}: image (${draw.pxW}x${draw.pxH}) left in the background.`);
          continue;
        }
        const extracted = await extractImageFromStream(bgDoc, cand.stream);
        if ("error" in extracted) {
          warnings.push(
            `Page ${pageNum}: image (${draw.pxW}x${draw.pxH}) not imported (${extracted.error}); left in the background.`,
          );
          continue;
        }
        importedDoTokenIndices.add(cand.tokenIndex);
        importedImages.push({ draw, data: extracted.data });
      }

      // Stage D: strip upright BT..ET blocks and imported image Do calls from this page's stream.
      const cuts: Array<[number, number]> = [];
      let dCtm: Matrix = [1, 0, 0, 1, 0, 0];
      let dTrMode = 0;
      const dStack: Array<{ ctm: Matrix; trMode: number }> = [];
      let keptTextBlocks = 0;
      const keptXObjectNames = new Set<string>();

      for (let i = 0; i < tokens.length; i++) {
        const tk = tokens[i];
        if (tk.k !== "tok") continue;

        if (tk.t === "q") {
          dStack.push({ ctm: [...dCtm] as Matrix, trMode: dTrMode });
        } else if (tk.t === "Q") {
          const prev = dStack.pop();
          if (prev) {
            dCtm = prev.ctm;
            dTrMode = prev.trMode;
          }
        } else if (tk.t === "cm") {
          const m = parseSixNumbers(tokens, i);
          if (m) dCtm = mulMatrix(dCtm, m);
        } else if (tk.t === "Tr") {
          if (i > 0 && tokens[i - 1].k === "tok") {
            const v = Number(tokens[i - 1].t);
            if (Number.isFinite(v)) dTrMode = v;
          }
        } else if (tk.t === "BT") {
          let j = i + 1;
          let tm: Matrix = [1, 0, 0, 1, 0, 0];
          let hasRotatedText = false;
          let hasInvisibleText = false;
          while (j < tokens.length && !(tokens[j].t === "ET" && tokens[j].k === "tok")) {
            if (tokens[j].k === "tok") {
              if (tokens[j].t === "Tm") {
                const m = parseSixNumbers(tokens, j);
                if (m) tm = m;
              } else if (tokens[j].t === "Tr") {
                if (j > 0 && tokens[j - 1].k === "tok") {
                  const v = Number(tokens[j - 1].t);
                  if (Number.isFinite(v)) dTrMode = v;
                }
              } else if (tokens[j].t === "Tj" || tokens[j].t === "TJ" || tokens[j].t === "'" || tokens[j].t === "\"") {
                if (isRotatedOrSkewedMatrix(mulMatrix(dCtm, tm))) {
                  hasRotatedText = true;
                }
                if (dTrMode === 3) {
                  hasInvisibleText = true;
                }
              }
            }
            j++;
          }
          if (j < tokens.length) {
            if (hasRotatedText || hasInvisibleText) {
              keptTextBlocks++;
            } else {
              cuts.push([tokens[i].st, tokens[j].en]);
            }
            i = j;
          }
        } else if (tk.t === "Do" && i > 0 && tokens[i - 1].k === "name") {
          const xobjName = tokens[i - 1].t;
          if (importedDoTokenIndices.has(i)) {
            cuts.push([tokens[i - 1].st, tk.en]);
          } else {
            keptXObjectNames.add(xobjName);
          }
        }
      }

      if (cuts.length > 0) {
        let stripped = "";
        let pos = 0;
        for (const [start, end] of cuts) {
          stripped += rawContent.slice(pos, start) + " ";
          pos = end;
        }
        stripped += rawContent.slice(pos);
        const newStream = bgDoc.context.flateStream(Buffer.from(stripped, "latin1"));
        pdfPage.node.set(PDFName.of("Contents"), bgDoc.context.register(newStream));
      }

      // Clone page Resources before trimming so shared /Resources dicts on other pages are unaffected.
      if (pageRes) {
        const clonedRes = bgDoc.context.obj({});
        for (const [k, v] of pageRes.entries()) {
          clonedRes.set(k, v);
        }
        // Only drop /Font when no text and no Form XObjects remain on the page.
        let hasRemainingForm = false;
        if (pageXo) {
          const clonedXo = bgDoc.context.obj({});
          for (const [k, v] of pageXo.entries()) {
            const nameStr = k.toString();
            if (keptXObjectNames.has(nameStr)) {
              clonedXo.set(k, v);
              const obj = pageXo.lookup(k);
              if (obj instanceof PDFRawStream && obj.dict.lookup(PDFName.of("Subtype"))?.toString() === "/Form") {
                hasRemainingForm = true;
              }
            }
          }
          if (clonedXo.keys().length > 0) {
            clonedRes.set(PDFName.of("XObject"), clonedXo);
          } else {
            clonedRes.delete(PDFName.of("XObject"));
          }
        }
        if (keptTextBlocks === 0 && !hasRemainingForm) {
          clonedRes.delete(PDFName.of("Font"));
        }
        pdfPage.node.set(PDFName.of("Resources"), clonedRes);
      }

      // ---- Stage E: convert blocks and images into pdfme mm schemas ----
      const textSpecs = groupedBlocks.map((b) => {
        const { ascent, descent } = registry.metrics(b.fontKey);
        const nl = b.lines.length;
        const lh = nl > 1 && b.leading !== null ? b.leading / b.fs : 1;
        // pdfme "top" alignment places the first baseline at: top + ascent*fs + (lh - 1)*fs/2.
        const topPt = pageH - b.baseline1 - ascent * b.fs - ((lh - 1) * b.fs) / 2;
        const heightPt = nl * lh * b.fs + (ascent + descent - 1) * b.fs;
        const tightWidthPt = b.right - b.x + IMPORT_THRESHOLDS.widthPad;
        const content = b.lineTexts.join(" ");
        return { block: b, content, xPt: b.x, topPt, tightWidthPt, heightPt, lineHeight: lh };
      });

      const imageRects: PlacedRect[] = importedImages.map(({ draw }) => ({
        xPt: draw.x0,
        yPt: pageH - draw.y1,
        wPt: draw.x1 - draw.x0,
        hPt: draw.y1 - draw.y0,
      }));

      const finalWidthsPt = widenTextBoxes(textSpecs, imageRects, pageW, measure);

      const pageBlocks: Block[] = [];
      textSpecs.forEach((spec, i) => {
        const name = `p${pageNum}-t${i + 1}`;
        if (spec.block.mixedFonts.length > 1) {
          warnings.push(
            `Page ${pageNum}: block ${name} contained mixed fonts (${spec.block.mixedFonts.join(", ")}); normalized to ${spec.block.fontKey}.`,
          );
        }
        const textBlock: TextBlock = {
          name,
          type: "text",
          position: { x: r2(spec.xPt * PT2MM), y: r3(spec.topPt * PT2MM) },
          width: r2(finalWidthsPt[i] * PT2MM),
          height: r2(spec.heightPt * PT2MM),
          content: spec.content,
          fontName: spec.block.fontKey,
          fontSize: r2(spec.block.fs),
          fontColor: spec.block.fill,
          lineHeight: r3(spec.lineHeight),
          alignment: "left",
          verticalAlignment: "top",
        };
        pageBlocks.push(textBlock);
      });

      importedImages.forEach(({ draw, data }, i) => {
        const imgBlock: ImageBlock = {
          name: `p${pageNum}-img${i + 1}`,
          type: "image",
          position: { x: r2(draw.x0 * PT2MM), y: r3((pageH - draw.y1) * PT2MM) },
          width: r2((draw.x1 - draw.x0) * PT2MM),
          height: r2((draw.y1 - draw.y0) * PT2MM),
          content: `data:${data.mimeType};base64,${Buffer.from(data.bytes).toString("base64")}`,
        };
        pageBlocks.push(imgBlock);
      });

      if (textSpecs.length > 0 || rawImages.length > 0) {
        contentPages++;
        if (textSpecs.length === 0 && computeClippedUnionArea(rawImages, pageW, pageH) >= 0.85 * pageW * pageH) {
          fullPageScanPages++;
        }
      }

      totalTextBlocks += textSpecs.length;
      totalImages += importedImages.length;

      pages.push({
        width: r2(pageW * PT2MM),
        height: r2(pageH * PT2MM),
        blocks: pageBlocks,
      });
    }

    if (totalTextBlocks === 0 && contentPages > 0 && fullPageScanPages === contentPages) {
      return failReport(
        bytes,
        "This PDF appears to be a scanned image without editable vector text. Opening in Touch-Up mode (where you can run OCR to make text searchable and editable).",
        numPages,
        warnings,
      );
    }

    if (totalTextBlocks === 0 && totalImages === 0) {
      return failReport(
        bytes,
        "No editable text or image blocks were found in the PDF.",
        numPages,
        warnings,
      );
    }

    // Copy pages into a fresh PDFDocument so unreferenced fonts and imported image streams are dropped (no qpdf).
    const cleanBg = await PDFDocument.create();
    const copied = await cleanBg.copyPages(bgDoc, bgDoc.getPageIndices());
    for (const pg of copied) cleanBg.addPage(pg);
    const background = await cleanBg.save({ useObjectStreams: true });

    return {
      pages,
      background,
      report: {
        pages: numPages,
        textBlocks: totalTextBlocks,
        images: totalImages,
        fonts: [...fontMappings.values()],
        warnings,
        designMode: true,
      },
    };
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

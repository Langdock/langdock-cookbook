import { createRequire } from "node:module";
import path from "node:path";
import { RE2JS } from "re2js";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { Page, PdfDoc } from "./types.ts";
import { componentSummary } from "./model-protocol.ts";
import { detectScannedPages } from "./ocr/scanned.ts";
import { inspectPdfForms } from "./pdf-forms.ts";
import { diagnoseTouchupPage } from "./asset/diagnostics.ts";

const dir = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
export type TextLine = { lineId: string; text: string; x: number; y: number; w: number; h: number; fontSize: number };
type Rect = { x: number; y: number; w: number; h: number };
type Span = { offset: number; text: string; box: (start: number, end: number) => Rect };
type Line = TextLine & { spans: Span[] };
async function withPdf<T>(bytes: Uint8Array, read: (doc: PDFDocumentProxy) => Promise<T>) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: Uint8Array.from(bytes),
    verbosity: 0,
    standardFontDataUrl: dir + "/standard_fonts/",
    cMapUrl: dir + "/cmaps/",
    cMapPacked: true,
  });
  try {
    return await read(await task.promise);
  } finally {
    await task.destroy();
  }
}
function union(a: Rect, b: Rect) {
  const x = Math.min(a.x, b.x),
    y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}
// PDF.js text items group many glyphs. Recover the actual advances (including
// TJ spacing) for substring selection instead of dividing by character count.
async function advances(page: PDFPageProxy) {
  const { OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const ops = await page.getOperatorList();
  let text = "";
  const widths = [0];
  for (const [i, op] of ops.fnArray.entries()) {
    if (op !== OPS.showText) continue;
    for (const glyph of ops.argsArray[i][0]) {
      if (typeof glyph === "number") {
        widths[widths.length - 1] -= glyph;
        continue;
      }
      const chars = String(glyph.unicode ?? "");
      text += chars;
      for (let n = 0; n < chars.length; n++) widths.push(widths.at(-1)! + glyph.width / chars.length);
    }
  }
  let cursor = 0;
  return (item: string) => {
    const start = text.indexOf(item, cursor);
    if (start < 0) return;
    cursor = start + item.length;
    const total = widths[cursor] - widths[start];
    if (total > 0) return (i: number) => (widths[start + i] - widths[start]) / total;
  };
}
async function linesFor(pdf: PDFDocumentProxy, ref: Page | number, precise = false) {
  const number = typeof ref === "number" ? ref : ref.sourceIndex + 1;
  if (number < 1) return [];
  const page = await pdf.getPage(number);
  // PDF.js multiplies the viewport by UserUnit; pdf-lib stores unscaled CropBox coordinates.
  if (!Number.isFinite(page.userUnit) || page.userUnit <= 0) throw new Error("Invalid PDF page scale.");
  const viewport = page.getViewport({
    scale: 1 / page.userUnit,
    rotation: (page.rotate + (typeof ref === "number" ? 0 : ref.rotation)) % 360,
  });
  if (![viewport.width, viewport.height].every((n) => Number.isFinite(n) && n > 0) ||
      (typeof ref !== "number" && !(Math.abs(viewport.width - ref.width) < 0.01 && Math.abs(viewport.height - ref.height) < 0.01))) {
    throw new Error("Cannot safely map text onto this page. Check its size and rotation before editing.");
  }
  const crop = typeof ref === "number" ? null : ref.cropBox;
  const content = await page.getTextContent();
  const advance = precise ? await advances(page) : undefined;
  const lines: Line[] = [];
  for (const item of content.items) {
    if (!("str" in item) || !item.str || !item.width) continue;
    const [a, b, c, d, e, f] = item.transform;
    const fs = item.height || Math.hypot(c, d);
    const style = content.styles[item.fontName];
    const fraction = advance?.(item.str);
    const at = (index: number) => {
      if (index === 0) return 0;
      if (index === item.str.length) return 1;
      if (!fraction)
        throw new Error(
          "Cannot resolve glyph positions reliably. Select the full line or inspect snapshot_pdf and use coordinates.",
        );
      return fraction(index);
    };
    const box = (start: number, end: number) => {
      const pts = [];
      for (const t of [at(start), at(end)])
        for (const v of [style?.ascent || 0.8, style?.descent || -0.2]) {
          const u = (t * item.width) / (Math.hypot(a, b) || 1);
          pts.push(viewport.convertToViewportPoint(e + a * u + c * v, f + b * u + d * v));
        }
      const xs = pts.map((p) => p[0]),
        ys = pts.map((p) => p[1]);
      const x = Math.min(...xs),
        y = Math.min(...ys);
      const w = Math.max(...xs) - x, h = Math.max(...ys) - y;
      if (precise && (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0))
        throw new Error("Cannot safely locate text on this page. Check the page before editing.");
      return { x, y, w, h };
    };
    const rect = box(0, item.str.length);
    if (
      crop &&
      (rect.x + rect.w <= crop.x ||
        rect.x >= crop.x + crop.width ||
        rect.y + rect.h <= crop.y ||
        rect.y >= crop.y + crop.height)
    )
      continue;
    const prev = lines.at(-1);
    const gap = prev ? rect.x - prev.x - prev.w : Infinity;
    if (prev && Math.abs(rect.y - prev.y) < fs * 0.25 && gap >= -fs * 0.15 && gap < fs * 0.9) {
      if (gap > fs * 0.12 && !/\s$/.test(prev.text) && !/^\s/.test(item.str)) prev.text += " ";
      prev.spans.push({ offset: prev.text.length, text: item.str, box });
      prev.text += item.str;
      Object.assign(prev, union(prev, rect));
    } else
      lines.push({
        ...rect,
        fontSize: fs,
        lineId: `p${number}-l${lines.length + 1}`,
        text: item.str,
        spans: [{ offset: 0, text: item.str, box }],
      });
  }
  return lines.filter((l) => l.text.trim());
}
export function extractTextLines(bytes: Uint8Array, page: Page | number) {
  return withPdf(bytes, async (pdf) => (await linesFor(pdf, page)).map(({ spans, ...line }) => line));
}
export async function findTextMatches(
  bytes: Uint8Array,
  page: Page | number,
  query: string,
  opts: { regex?: boolean; occurrence?: number } = {},
) {
  if (!query || query.length > 512) throw new Error("Provide a query of 1–512 characters.");
  const re = RE2JS.compile(opts.regex ? query : RE2JS.quote(query));
  const matches: TextLine[] = [];
  const lines = await withPdf(bytes, (pdf) => linesFor(pdf, page, true));
  for (const line of lines) {
    const m = re.matcher(line.text);
    while (m.find()) {
      const start = m.start(),
        end = m.end();
      if (start === end) continue;
      const parts = line.spans.flatMap((s) => {
        const a = Math.max(0, start - s.offset),
          b = Math.min(s.text.length, end - s.offset);
        return a < b ? [s.box(a, b)] : [];
      });
      if (parts.length)
        matches.push({
          ...parts.reduce(union),
          lineId: line.lineId,
          fontSize: line.fontSize,
          text: line.text.slice(start, end),
        });
      if (opts.occurrence === matches.length) return [matches.at(-1)!];
      if (matches.length > 1000) throw new Error("Too many matches; use a more specific query.");
    }
  }
  return opts.occurrence ? [] : matches;
}
export async function inspectTouchup(
  doc: PdfDoc,
  bytes: Uint8Array | undefined,
  opts: {
    pages?: number[];
    mode?: "outline" | "full";
    includeText?: boolean;
    query?: string;
    maxTextLinesPerPage?: number;
  },
) {
  const scanned = bytes ? (await detectScannedPages(bytes)).scannedPages : [];
  const query = opts.query?.toLowerCase();
  async function read(pdf?: PDFDocumentProxy) {
    const pages = [];
    for (const [i, p] of doc.pages.entries()) {
      if (opts.pages?.length && !opts.pages.includes(i + 1)) continue;
      const text =
        pdf && opts.includeText !== false
          ? (await linesFor(pdf, p)).filter((l) => !query || l.text.toLowerCase().includes(query))
          : [];
      const textLines = text
        .slice(0, opts.maxTextLinesPerPage ?? (opts.mode === "outline" ? 5 : 100))
        .map(({ spans, ...line }) => line);
      const components = p.components
        .filter((c) => !query || `${c.id} ${c.name} ${c.text ?? ""}`.toLowerCase().includes(query))
        .map(componentSummary);
      pages.push({
        page: i + 1,
        widthPt: p.width,
        heightPt: p.height,
        rotation: p.rotation,
        cropBox: p.cropBox ?? null,
        components,
        textLines,
        moreLines: text.length > textLines.length,
        diagnostics: diagnoseTouchupPage(p, i + 1),
      });
    }
    return pages;
  }
  return {
    docId: doc.id,
    title: doc.title,
    mode: "touchup",
    version: doc.version,
    lastEditedBy: doc.lastEditedBy,
    unit: "pt",
    origin: "top-left",
    pageCount: doc.pages.length,
    scannedPages: doc.pages.flatMap((p, i) => (scanned.includes(p.sourceIndex + 1) ? [i + 1] : [])),
    documentSettings: {
      watermark: doc.watermark ?? null,
      metadata: doc.metadata ?? null,
      headerFooter: doc.headerFooter ?? null,
      flattenForms: !!doc.flattenForms,
      formFieldCount: bytes ? (await inspectPdfForms(bytes)).length : 0,
    },
    pages: bytes ? await withPdf(bytes, read) : await read(),
  };
}

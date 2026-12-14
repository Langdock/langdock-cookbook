import {
  PDFFont,
  PDFPage,
  TextRenderingMode,
  beginText,
  endText,
  popGraphicsState,
  pushGraphicsState,
  setFontAndSize,
  setTextMatrix,
  setTextRenderingMode,
  showText,
} from "@pdfme/pdf-lib";
import { orderLines } from "./reading-order.ts";
import type { OcrLine, OcrWord, PageRecognition, Point, Quad, Rotation } from "./types.ts";

/**
 * Writes the recognised text into a page as an invisible text layer.
 *
 * Quads are in pixels of the upright page image. The writer turns them into display points (y down), then into
 * the page's unrotated user space according to the page's /Rotate, and sets one text run per *segment* (a stretch of
 * words on one line without a column-sized gap) so that extractors see "Total 12.50" as one item, while the run's
 * horizontal scale is fitted so the run spans the ink.
 */

/** Font size as a share of the quad's height; the quad spans ascender top to descender bottom (about 1.0 em of Noto Sans). */
export const FONT_SIZE_RATIO = 0.8;
/** Baseline as a share of the quad's height measured from its top. */
export const BASELINE_RATIO = 0.79;
const MIN_FONT_SIZE = 4;
const MAX_FONT_SIZE = 72;
/** Words further apart than this many line heights start a new text run (column / cell separation). */
export const SEGMENT_GAP_HEIGHTS = 1.5;
const MIN_HSCALE = 0.2;
const MAX_HSCALE = 5;

/**
 * How runs follow a skewed line. Every run is axis-aligned (its direction is snapped to the nearest page axis), so
 * no extractor sees tilted text matrices.
 *
 * "stair" (default): a line is cut into runs wherever the words' baselines spread by more than `MAX_RUN_DRIFT_EM` of
 * the font size, and each run sits on its own words' baseline. A search highlight therefore lands on its word however
 * skewed the scan is, and on straight text nothing is cut (one run per segment). The price is that an extractor that
 * builds lines from page geometry alone (poppler's `pdftotext` default and `-layout` modes, pdfminer) sees the
 * skewed lines as they really are on the page and, once the skew moves a line by more than the line spacing across
 * its width (about 2 degrees on A4), interleaves neighbouring lines. Extractors that follow the content stream
 * (pdf.js, `pdftotext -raw`) are not affected.
 * "flat": a line is one run on the mean baseline of its words, so `pdftotext` reads skewed scans cleanly, but
 * highlights end up off by half the line's drift at its ends (a full line height on a 2 degree skew; `OCR_TEXT_PLACEMENT=flat`).
 */
export type TextPlacement = "stair" | "flat";

/** A "stair" run is cut where its baselines spread more than this share of the font size (highlight error stays within +-0.125 em). */
export const MAX_RUN_DRIFT_EM = 0.25;

export type Affine = { a: number; b: number; c: number; d: number; e: number; f: number };

export type PageBox = { x: number; y: number; width: number; height: number };

/**
 * Affine map from the displayed page in points (origin top-left, y down, i.e. what you see after /Rotate) to the
 * page's unrotated PDF user space: X = a x + c y + e, Y = b x + d y + f.
 */
export function displayToUser(rot: Rotation, box: PageBox): Affine {
  const x0 = box.x;
  const y0 = box.y;
  const x1 = box.x + box.width;
  const y1 = box.y + box.height;
  switch (rot) {
    case 90:
      return { a: 0, b: 1, c: 1, d: 0, e: x0, f: y0 };
    case 180:
      return { a: -1, b: 0, c: 0, d: 1, e: x1, f: y0 };
    case 270:
      return { a: 0, b: -1, c: -1, d: 0, e: x1, f: y1 };
    default:
      return { a: 1, b: 0, c: 0, d: -1, e: x0, f: y1 };
  }
}

export function normalizeRotation(angle: number): Rotation {
  return ((((Math.round(angle / 90) * 90) % 360) + 360) % 360) as Rotation;
}

export type Segment = { words: OcrWord[]; quad: Quad };

/** Group a line's words into runs, splitting at gaps wider than `SEGMENT_GAP_HEIGHTS` line heights. */
export function segmentLine(line: OcrLine): OcrWord[][] {
  const words = line.words;
  if (words.length === 0) return [];
  const [p0, p1, , p3] = line.quad;
  const ux = p1[0] - p0[0];
  const uy = p1[1] - p0[1];
  const len = Math.hypot(ux, uy) || 1;
  const height = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
  const along = (p: Point) => ((p[0] - p0[0]) * ux + (p[1] - p0[1]) * uy) / len;
  const groups: OcrWord[][] = [[words[0]!]];
  for (let i = 1; i < words.length; i++) {
    const prev = words[i - 1]!;
    const gap = along(words[i]!.quad[0]) - along(prev.quad[1]);
    if (gap > SEGMENT_GAP_HEIGHTS * height) groups.push([words[i]!]);
    else groups[groups.length - 1]!.push(words[i]!);
  }
  return groups;
}

type WordFrame = { cx: number; cy: number; len: number; height: number };

function wordFrame(word: OcrWord, sx: number, sy: number): WordFrame {
  const [a, b, c, d] = word.quad;
  return {
    cx: ((a[0] + b[0] + c[0] + d[0]) / 4) * sx,
    cy: ((a[1] + b[1] + c[1] + d[1]) / 4) * sy,
    len: Math.hypot((b[0] - a[0]) * sx, (b[1] - a[1]) * sy),
    height: Math.hypot((d[0] - a[0]) * sx, (d[1] - a[1]) * sy),
  };
}

/** Writing direction of a word snapped to the nearest page axis, and the perpendicular pointing to the text's bottom. */
function snappedAxes(word: OcrWord, sx: number, sy: number): { ux: number; uy: number; nx: number; ny: number } {
  const [a, b] = word.quad;
  let ux = (b[0] - a[0]) * sx;
  let uy = (b[1] - a[1]) * sy;
  if (Math.abs(ux) >= Math.abs(uy)) [ux, uy] = [Math.sign(ux) || 1, 0];
  else [ux, uy] = [0, Math.sign(uy)];
  return { ux, uy, nx: -uy, ny: ux };
}

/**
 * Splits a run where the words' baselines (measured perpendicular to the snapped writing direction) spread by more
 * than `maxDriftEm` of the font size. On straight text nothing splits; on a skewed line each run keeps a baseline
 * that is within that fraction of an em of every word it holds, however long the line is.
 */
export function splitByDrift(group: OcrWord[], sx: number, sy: number, maxDriftEm: number): OcrWord[][] {
  if (group.length < 2 || !Number.isFinite(maxDriftEm)) return [group];
  const { nx, ny } = snappedAxes(group[0]!, sx, sy);
  const runs: OcrWord[][] = [];
  let cur: OcrWord[] = [];
  let lo = 0;
  let hi = 0;
  let fontSize = 0;
  for (const w of group) {
    const f = wordFrame(w, sx, sy);
    const base = f.cx * nx + f.cy * ny + (BASELINE_RATIO - 0.5) * f.height;
    if (cur.length === 0) {
      cur = [w];
      lo = hi = base;
      fontSize = clamp(f.height * FONT_SIZE_RATIO, MIN_FONT_SIZE, MAX_FONT_SIZE);
      continue;
    }
    const nlo = Math.min(lo, base);
    const nhi = Math.max(hi, base);
    if (nhi - nlo > maxDriftEm * fontSize) {
      runs.push(cur);
      cur = [w];
      lo = hi = base;
      fontSize = clamp(f.height * FONT_SIZE_RATIO, MIN_FONT_SIZE, MAX_FONT_SIZE);
    } else {
      cur.push(w);
      lo = nlo;
      hi = nhi;
    }
  }
  if (cur.length) runs.push(cur);
  return runs;
}

/**
 * Least-squares horizontal scale of a text run: the single factor `scale` that best puts every word's start and end
 * (`start_i`, `end_i`, measured along the line) at `scale * natural position` in the run's font metrics. Fitting a
 * second parameter (character spacing) was tried and dropped: word positions inside a run are almost proportional to
 * the character count, so the two parameters are collinear and the fit trades them against each other (wide
 * spacing with a squeezed font), which makes extractors split words into letters.
 */
export function fitRun(
  words: { start: number; end: number; prefix: number; natural: number }[],
): { scale: number } {
  let num = 0;
  let den = 0;
  for (const w of words) {
    num += w.start * w.prefix + w.end * (w.prefix + w.natural);
    den += w.prefix * w.prefix + (w.prefix + w.natural) * (w.prefix + w.natural);
  }
  return { scale: clamp(den > 0 ? num / den : 1, MIN_HSCALE, MAX_HSCALE) };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function sanitizeForFont(text: string, font: PDFFont, encodableCache: Map<string, boolean>): string {
  const normalized = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  let out = "";
  for (const ch of normalized) {
    let ok = encodableCache.get(ch);
    if (ok === undefined) {
      try {
        font.encodeText(ch);
        ok = true;
      } catch {
        ok = false;
      }
      encodableCache.set(ch, ok);
    }
    out += ok ? ch : " ";
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

export type TextLayerStats = { words: number; confidenceSum: number };

export function drawOcrTextLayer(
  pdfPage: PDFPage,
  font: PDFFont,
  rec: PageRecognition,
  encodableCache: Map<string, boolean>,
  placement: TextPlacement = "stair",
): TextLayerStats {
  const stats: TextLayerStats = { words: 0, confidenceSum: 0 };
  const lines = rec.ordered ? rec.lines : orderLines(rec.lines);
  if (lines.length === 0) return stats;

  const box = pdfPage.getCropBox();
  const rot = normalizeRotation(pdfPage.getRotation().angle);
  const displayW = rot === 90 || rot === 270 ? box.height : box.width;
  const displayH = rot === 90 || rot === 270 ? box.width : box.height;
  const sx = displayW / Math.max(1, rec.width);
  const sy = displayH / Math.max(1, rec.height);
  const toUser = displayToUser(rot, box);

  const fontKey = pdfPage.node.newFontDictionary(font.name, font.ref);
  const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];

  for (const line of lines) {
    const maxDrift = placement === "stair" ? MAX_RUN_DRIFT_EM : Infinity;
    for (const group of segmentLine(line).flatMap((g) => splitByDrift(g, sx, sy, maxDrift))) {
      const placed = placeSegment(group, sx, sy, font, encodableCache, font);
      if (!placed) continue;
      // Display-space vectors -> user space (linear part only).
      const lin = (vx: number, vy: number): [number, number] => [toUser.a * vx + toUser.c * vy, toUser.b * vx + toUser.d * vy];
      const [xa, xb] = lin(placed.ux, placed.uy);
      const [ya, yb] = lin(placed.upx, placed.upy);
      const e = toUser.a * placed.ox + toUser.c * placed.oy + toUser.e;
      const f = toUser.b * placed.ox + toUser.d * placed.oy + toUser.f;
      ops.push(
        setFontAndSize(fontKey, placed.fontSize),
        setTextMatrix(xa * placed.scale, xb * placed.scale, ya, yb, e, f),
        showText(font.encodeText(placed.text)),
      );
      stats.words += placed.words;
      stats.confidenceSum += placed.confidenceSum;
    }
  }

  if (stats.words === 0) return stats;
  ops.push(endText(), popGraphicsState());
  pdfPage.pushOperators(...ops);
  return stats;
}

export type PlacedSegment = {
  text: string;
  fontSize: number;
  scale: number;
  /** Baseline origin in display points (y down). */
  ox: number;
  oy: number;
  /** Unit vector along the baseline, and unit vector pointing up from it (display space, y down). */
  ux: number;
  uy: number;
  upx: number;
  upy: number;
  words: number;
  confidenceSum: number;
};

/** Pure placement of one text run (no PDF objects except the font used for metrics). */
export function placeSegment(
  group: OcrWord[],
  sx: number,
  sy: number,
  font: Pick<PDFFont, "widthOfTextAtSize" | "encodeText">,
  encodableCache: Map<string, boolean>,
  fontForSanitize: PDFFont = font as PDFFont,
): PlacedSegment | null {
  const items: { word: OcrWord; text: string }[] = [];
  for (const w of group) {
    const text = sanitizeForFont(w.text, fontForSanitize, encodableCache);
    if (text) items.push({ word: w, text });
  }
  if (items.length === 0) return null;

  // Axis-aligned run: direction snapped to a page axis, every word measured by its own quad centre, so a tilted
  // word is not placed by its top-left corner.
  const { ux, uy, nx, ny } = snappedAxes(items[0]!.word, sx, sy);
  const frames = items.map(({ word }) => wordFrame(word, sx, sy));
  const startAbs = frames.map((f) => f.cx * ux + f.cy * uy - f.len / 2);
  const height = Math.max(1, frames[0]!.height);
  const fontSize = clamp(height * FONT_SIZE_RATIO, MIN_FONT_SIZE, MAX_FONT_SIZE);
  let prefixText = "";
  const fitWords = items.map(({ text }, i) => {
    const prefix = prefixText ? font.widthOfTextAtSize(`${prefixText} `, fontSize) : 0;
    const natural = font.widthOfTextAtSize(text, fontSize);
    prefixText = prefixText ? `${prefixText} ${text}` : text;
    const start = startAbs[i]! - startAbs[0]!;
    return { start, end: start + frames[i]!.len, prefix, natural };
  });
  const { scale } = fitRun(fitWords);
  const base = frames.reduce((a, f) => a + f.cx * nx + f.cy * ny + (BASELINE_RATIO - 0.5) * f.height, 0) / frames.length;
  return {
    text: items.map((i) => i.text).join(" "),
    fontSize,
    scale,
    ox: ux * startAbs[0]! + nx * base,
    oy: uy * startAbs[0]! + ny * base,
    ux,
    uy,
    upx: -nx,
    upy: -ny,
    words: items.length,
    confidenceSum: items.reduce((a, i) => a + i.word.conf, 0),
  };
}

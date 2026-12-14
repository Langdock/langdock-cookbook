import type { OcrLine } from "./types.ts";

/**
 * Reading order of text lines: recursive XY-cut in the page's deskewed frame.
 *
 * At every step the widest empty gap between the items is found along each axis. A horizontal gap (between rows)
 * splits the block into top and bottom. A vertical gap splits it into left and right only if both sides look like
 * running text ("a column": at least `MIN_COLUMN_LINES` lines with a median of at least `MIN_COLUMN_WORDS` words)
 * or like independent lists of short lines (see `isIndependentLists`); otherwise the sides are cells of the same rows
 * (table, form, label/value pairs) and are read across, row by row.
 */

export const MIN_COLUMN_LINES = 3;
export const MIN_COLUMN_WORDS = 3;
/** A vertical gap must be at least this many median line heights wide to be a gutter. */
const GUTTER_HEIGHTS = 1;
/** A vertical gap must also be this much wider than the widest horizontal gap to win over it. */
const GUTTER_DOMINANCE = 1.2;
/**
 * Short-line columns (indexes, reference and citation lists, glossaries, directories) fail the running-text test, yet
 * are read column by column. Two things must hold for the sides of a gutter to be such lists rather than cells of one
 * table or form:
 *  - same format: the token shapes (letter runs -> "a", digit runs -> "9", punctuation kept) of the two sides
 *    overlap. Table columns hold different attributes ("AB-123" | "red" | "XL" | "1,013"), the columns of one list hold
 *    the same kind of entry. `SAME_FORMAT_DISTANCE` is the largest total-variation distance between the two token-shape
 *    distributions (0 = identical, 1 = disjoint) still counted as the same: the benchmark's lists measure 0.00-0.04, the
 *    label and value columns of a real German form 0.28 (the closest call: both are plain words) and tables with
 *    differently formatted columns 0.56-0.98, so 0.15 sits in the empty middle.
 *  - no shared row grid: baselines pair one-to-one across the gutter in a table, whereas independent columns carry
 *    their own line breaks (headings, indented sub-entries, wrapped entries, a shorter last column). At least
 *    `GRID_PAIRED` of the rows must pair for the sides to count as one grid; 0.9 with at least `MIN_LIST_ROWS` rows on
 *    the longer side (and `MIN_COLUMN_LINES` on the shorter, so a short last column still counts) tolerates one blank cell. If the baselines do pair (same font, same leading, equally long columns) geometry cannot
 *    tell a list from a table; the answer is then "table", i.e. read across as before: a table read column by column is
 *    as scrambled as a list read across, and tables, forms and receipts are the more common page.
 */
export const SAME_FORMAT_DISTANCE = 0.15;
export const GRID_PAIRED = 0.9;
export const MIN_LIST_ROWS = 10;
/**
 * Two rows pair if their centres differ by less than this share of the row pitch (the median distance between
 * neighbouring rows of the block): a row is matched to the nearest row, never to a neighbour, and the margin
 * absorbs the box-edge noise of lines with and without descenders. Relative to the pitch, not to the line height,
 * because tightly leaded text has a pitch barely above the line height.
 */
const PAIR_TOLERANCE = 0.4;

/**
 * A lone line (heading, running head, footer) set off from the rest by a gap of at least this many line heights is cut
 * off before any vertical split: its centre says nothing about which column it belongs to (a heading centred on narrow
 * columns can sit above the right column's ink and would be read between the columns). A gap inside a column is
 * never as wide as a whole line height unless a blank line separates paragraphs.
 */
const LONE_LINE_GAP = 1;
/** Lines whose centres differ by less than this many line heights belong to one row. */
const ROW_TOLERANCE = 0.6;

export type OrderItem<T> = {
  ref: T;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  words: number;
  /** Recognised text; enables the short-line column test, which is skipped without it. */
  text?: string;
};

export function orderLines(lines: OcrLine[]): OcrLine[] {
  if (lines.length <= 1) return lines.slice();
  const skew = estimateSkew(lines);
  const cs = Math.cos(-skew);
  const sn = Math.sin(-skew);
  const items: OrderItem<OcrLine>[] = lines.map((line) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [x, y] of line.quad) {
      xs.push(x * cs - y * sn);
      ys.push(x * sn + y * cs);
    }
    return {
      ref: line,
      x0: Math.min(...xs),
      y0: Math.min(...ys),
      x1: Math.max(...xs),
      y1: Math.max(...ys),
      words: line.words.length,
      text: line.text,
    };
  });
  return orderItems(items).map((i) => i.ref);
}

/** Page skew: median direction of the long lines, in radians. */
export function estimateSkew(lines: OcrLine[]): number {
  const angles: number[] = [];
  for (const l of lines) {
    const [p0, p1, , p3] = l.quad;
    const w = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const h = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
    if (h > 0 && w / h > 4) angles.push(Math.atan2(p1[1] - p0[1], p1[0] - p0[0]));
  }
  if (angles.length === 0) return 0;
  angles.sort((a, b) => a - b);
  return angles[angles.length >> 1]!;
}

type Gap = { size: number; at: number };

/** Widest empty interval between the [lo, hi] extents of the items along one axis. */
function widestGap<T>(items: OrderItem<T>[], lo: "x0" | "y0", hi: "x1" | "y1"): Gap {
  const sorted = items.slice().sort((a, b) => a[lo] - b[lo]);
  let reach = sorted[0]![hi];
  let best: Gap = { size: 0, at: 0 };
  for (let i = 1; i < sorted.length; i++) {
    const g = sorted[i]![lo] - reach;
    if (g > best.size) best = { size: g, at: (sorted[i]![lo] + reach) / 2 };
    reach = Math.max(reach, sorted[i]![hi]);
  }
  return best;
}

function median(values: number[]): number {
  const s = values.slice().sort((a, b) => a - b);
  return s[s.length >> 1] ?? 0;
}

function isColumn<T>(side: OrderItem<T>[]): boolean {
  return side.length >= MIN_COLUMN_LINES && median(side.map((i) => i.words)) >= MIN_COLUMN_WORDS;
}

/** Vertical centres of the rows (lines within `ROW_TOLERANCE` heights share one) of a set of items, ascending. */
function rowCentres<T>(items: OrderItem<T>[], medHeight: number): number[] {
  const cys = items.map((i) => (i.y0 + i.y1) / 2).sort((a, b) => a - b);
  const rows: { sum: number; n: number }[] = [];
  for (const cy of cys) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(cy - r.sum / r.n) < ROW_TOLERANCE * medHeight) {
      r.sum += cy;
      r.n++;
    } else rows.push({ sum: cy, n: 1 });
  }
  return rows.map((r) => r.sum / r.n);
}

/**
 * Share of the rows of `a0` (the shorter side) that have a partner among the rows of `b` within `PAIR_TOLERANCE` row
 * pitches, after removing the constant offset between the sides: a residual page tilt (the skew estimate of a page of
 * short lines rests on few boxes) shifts one column against the other by the same amount in every row, and must not
 * make a table look like two lists.
 */
function rowPairing(a0: number[], b: number[], pitch: number): number {
  const diffs = a0.map((y) => {
    let best = Infinity;
    for (const z of b) if (Math.abs(z - y) < Math.abs(best)) best = z - y;
    return best;
  });
  const shift = median(diffs.filter((d) => Math.abs(d) < pitch / 2));
  const a = a0.map((y) => y + shift);
  let i = 0;
  let j = 0;
  let paired = 0;
  while (i < a.length && j < b.length) {
    const d = a[i]! - b[j]!;
    if (Math.abs(d) < PAIR_TOLERANCE * pitch) {
      paired++;
      i++;
      j++;
    } else if (d < 0) i++;
    else j++;
  }
  return paired / a.length;
}

function tokenShapes<T>(items: OrderItem<T>[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items)
    for (const t of (it.text ?? "").split(/\s+/).filter(Boolean)) {
      const shape = t.replace(/\p{L}+/gu, "a").replace(/\d+/g, "9");
      m.set(shape, (m.get(shape) ?? 0) + 1);
    }
  return m;
}

/** Total-variation distance between two count distributions, 0..1. */
function distance(a: Map<string, number>, b: Map<string, number>): number {
  const na = [...a.values()].reduce((x, y) => x + y, 0);
  const nb = [...b.values()].reduce((x, y) => x + y, 0);
  if (!na || !nb) return 1;
  let d = 0;
  for (const k of new Set([...a.keys(), ...b.keys()])) d += Math.abs((a.get(k) ?? 0) / na - (b.get(k) ?? 0) / nb);
  return d / 2;
}

/** Are the two sides of a gutter independent lists of short lines (see `SAME_FORMAT_DISTANCE`) and not cells of rows? */
export function isIndependentLists<T>(first: OrderItem<T>[], second: OrderItem<T>[], medHeight: number): boolean {
  if (first.some((i) => i.text === undefined) || second.some((i) => i.text === undefined)) return false;
  const ra = rowCentres(first, medHeight);
  const rb = rowCentres(second, medHeight);
  if (Math.max(ra.length, rb.length) < MIN_LIST_ROWS || Math.min(ra.length, rb.length) < MIN_COLUMN_LINES) return false;
  if (distance(tokenShapes(first), tokenShapes(second)) > SAME_FORMAT_DISTANCE) return false;
  const all = rowCentres(first.concat(second), medHeight);
  const pitch = median(all.slice(1).map((y, i) => y - all[i]!));
  const [short, long] = ra.length <= rb.length ? [ra, rb] : [rb, ra];
  return rowPairing(short, long, pitch) < GRID_PAIRED;
}

function rowMajor<T>(items: OrderItem<T>[], medHeight: number): OrderItem<T>[] {
  const sorted = items.slice().sort((a, b) => a.y0 + a.y1 - (b.y0 + b.y1));
  const rows: { cy: number; items: OrderItem<T>[] }[] = [];
  for (const it of sorted) {
    const cy = (it.y0 + it.y1) / 2;
    const row = rows[rows.length - 1];
    if (row && Math.abs(cy - row.cy) < ROW_TOLERANCE * medHeight) {
      row.items.push(it);
      row.cy = row.items.reduce((a, b) => a + (b.y0 + b.y1) / 2, 0) / row.items.length;
    } else {
      rows.push({ cy, items: [it] });
    }
  }
  return rows.flatMap((r) => r.items.sort((a, b) => a.x0 - b.x0));
}

/**
 * Is the topmost or the bottommost item alone in its row, `LONE_LINE_GAP` heights clear of everything else? Returns the
 * y between that line and the rest (the cut that peels it off), or null.
 */
function loneEdgeCut<T>(items: OrderItem<T>[], medHeight: number): number | null {
  if (items.length < 3) return null;
  const byTop = items.slice().sort((a, b) => a.y0 - b.y0);
  const top = byTop[0]!;
  const nextTop = Math.min(...byTop.slice(1).map((i) => i.y0));
  if (nextTop - top.y1 >= LONE_LINE_GAP * medHeight) return (top.y1 + nextTop) / 2;
  const bottom = items.reduce((a, b) => (b.y1 > a.y1 ? b : a));
  const reach = Math.max(...items.filter((i) => i !== bottom).map((i) => i.y1));
  return bottom.y0 - reach >= LONE_LINE_GAP * medHeight ? (reach + bottom.y0) / 2 : null;
}

export function orderItems<T>(items: OrderItem<T>[]): OrderItem<T>[] {
  if (items.length <= 1) return items.slice();
  const med = median(items.map((i) => i.y1 - i.y0)) || 10;
  const gy = widestGap(items, "y0", "y1");
  const gx = widestGap(items, "x0", "x1");

  const split = (axis: "x" | "y", at: number): OrderItem<T>[] | null => {
    const lo = axis === "x" ? "x0" : "y0";
    const hi = axis === "x" ? "x1" : "y1";
    const first = items.filter((i) => (i[lo] + i[hi]) / 2 < at);
    const second = items.filter((i) => (i[lo] + i[hi]) / 2 >= at);
    if (!first.length || !second.length) return null;
    if (axis === "x" && !(isColumn(first) && isColumn(second)) && !isIndependentLists(first, second, med)) return null;
    return orderItems(first).concat(orderItems(second));
  };

  // A lone heading/footer is peeled off at its own gap, whatever the widest gap is: a cut elsewhere would split the
  // columns themselves into top and bottom halves read one after the other.
  const loneAt = loneEdgeCut(items, med);
  if (loneAt !== null) {
    const r = split("y", loneAt);
    if (r) return r;
  }
  const gutterFirst = gx.size >= GUTTER_HEIGHTS * med && gx.size > gy.size * GUTTER_DOMINANCE;
  if (gutterFirst) {
    const r = split("x", gx.at);
    if (r) return r;
  }
  if (gy.size > 0) {
    const r = split("y", gy.at);
    if (r) return r;
  }
  if (!gutterFirst && gx.size > 0) {
    const r = split("x", gx.at);
    if (r) return r;
  }
  return rowMajor(items, med);
}

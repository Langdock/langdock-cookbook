import { foldAxisAngle, type TextBox } from "./geometry.ts";

export type DbOptions = {
  /** Probability above which a pixel counts as text. */
  thresh: number;
  /** Components whose mean probability is below this are dropped. */
  boxThresh: number;
  /** Polygon offset ratio that grows the shrunken DB kernel back to the full text box. */
  unclip: number;
  /** Boxes with a shorter side than this (map pixels) are dropped. */
  minSide: number;
};

export const DB_DEFAULTS: DbOptions = { thresh: 0.3, boxThresh: 0.6, unclip: 1.6, minSide: 3 };

const MIN_COMPONENT_PIXELS = 12;

type Pt = [number, number];
type MinRect = { area: number; a: number; w: number; h: number; cx: number; cy: number };

/**
 * DB (differentiable binarisation) post-processing of a text-probability map: threshold, 8-connected components,
 * mean-probability score, minimum-area rectangle of each component, then unclip (grow by `area * unclip / perimeter`).
 * Returns boxes in map pixels with the long side as `w`.
 */
export function dbPostprocess(prob: ArrayLike<number>, W: number, H: number, opts: Partial<DbOptions> = {}): TextBox[] {
  const { thresh, boxThresh, unclip, minSide } = { ...DB_DEFAULTS, ...opts };
  const label = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);
  const boxes: TextBox[] = [];
  for (let s = 0; s < W * H; s++) {
    if (prob[s]! <= thresh || label[s]) continue;
    let sp = 0;
    let count = 0;
    let sum = 0;
    stack[sp++] = s;
    label[s] = 1;
    const border: number[] = [];
    while (sp) {
      const p = stack[--sp]!;
      count++;
      sum += prob[p]!;
      const x = p % W;
      const y = (p / W) | 0;
      let isBorder = false;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) {
            isBorder = true;
            continue;
          }
          const q = yy * W + xx;
          if (prob[q]! > thresh) {
            if (!label[q]) {
              label[q] = 1;
              stack[sp++] = q;
            }
          } else {
            isBorder = true;
          }
        }
      }
      if (isBorder) border.push(x, y);
    }
    if (count < MIN_COMPONENT_PIXELS) continue;
    const score = sum / count;
    if (score < boxThresh) continue;
    const rect = minAreaRect(convexHull(border));
    if (!rect || Math.min(rect.w, rect.h) < minSide) continue;
    const d = (rect.area * unclip) / (2 * (rect.w + rect.h));
    boxes.push(toTextBox(rect, d, score));
  }
  return boxes;
}

function toTextBox(rect: MinRect, grow: number, score: number): TextBox {
  let w = rect.w + 2 * grow;
  let h = rect.h + 2 * grow;
  let angle = rect.a;
  if (h > w) {
    [w, h] = [h, w];
    angle += Math.PI / 2;
  }
  return { cx: rect.cx, cy: rect.cy, w, h, angle: foldAxisAngle(angle), score };
}

export function convexHull(flat: number[]): Pt[] {
  const pts: Pt[] = [];
  for (let i = 0; i < flat.length; i += 2) pts.push([flat[i]!, flat[i + 1]!]);
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Pt[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** Minimum-area enclosing rectangle by rotating callipers over the hull edges (pixel extents, hence the +1). */
export function minAreaRect(hull: Pt[]): MinRect | null {
  if (hull.length < 3) return null;
  let best: MinRect | null = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    for (const p of hull) {
      const u = p[0] * c + p[1] * s;
      const v = -p[0] * s + p[1] * c;
      if (u < u0) u0 = u;
      if (u > u1) u1 = u;
      if (v < v0) v0 = v;
      if (v > v1) v1 = v;
    }
    const area = (u1 - u0 + 1) * (v1 - v0 + 1);
    if (!best || area < best.area) {
      const cu = (u0 + u1) / 2;
      const cv = (v0 + v1) / 2;
      best = { area, a: ang, w: u1 - u0 + 1, h: v1 - v0 + 1, cx: cu * c - cv * s, cy: cu * s + cv * c };
    }
  }
  return best;
}

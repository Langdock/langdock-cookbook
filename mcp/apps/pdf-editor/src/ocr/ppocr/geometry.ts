import { rotatePoint } from "../image.ts";
import type { Point, Quad, Rotation } from "../types.ts";

/**
 * Oriented text-line rectangle. `w` is the long side; `angle` is the direction of that axis in radians, in
 * (-PI/2, PI/2] unless the box was deliberately turned by PI (an upside-down line). y points down.
 */
export type TextBox = {
  cx: number;
  cy: number;
  w: number;
  h: number;
  angle: number;
  score: number;
};

const HALF_PI = Math.PI / 2;

/** Fold an angle into the half-open range (-PI/2, PI/2]: a line has an axis, not a direction. */
export function foldAxisAngle(a: number): number {
  let r = a;
  while (r > HALF_PI) r -= Math.PI;
  while (r <= -HALF_PI) r += Math.PI;
  return r;
}

/** Corners (TL, TR, BR, BL in reading direction) of the sub-span [u0, u1] (0..w along the long axis) of a box. */
export function boxQuad(box: TextBox, u0 = 0, u1 = box.w): Quad {
  const ca = Math.cos(box.angle);
  const sa = Math.sin(box.angle);
  const pt = (u: number, v: number): Point => [
    box.cx + (u - box.w / 2) * ca - (v - box.h / 2) * sa,
    box.cy + (u - box.w / 2) * sa + (v - box.h / 2) * ca,
  ];
  return [pt(u0, 0), pt(u1, 0), pt(u1, box.h), pt(u0, box.h)];
}

/**
 * Box after the page image of size w x h was rotated clockwise by k degrees. The reading direction is not carried over:
 * the page is now upright, so the axis is re-folded to the horizontal-ish direction.
 */
export function rotateBox(box: TextBox, k: Rotation, w: number, h: number): TextBox {
  if (k === 0) return box;
  const [cx, cy] = rotatePoint(box.cx, box.cy, k, w, h);
  return { ...box, cx, cy, angle: foldAxisAngle(box.angle + (k * Math.PI) / 180) };
}

export function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const s = values.slice().sort((a, b) => a - b);
  return s[s.length >> 1]!;
}

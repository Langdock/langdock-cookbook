import type { BlockBase } from "./asset/types.ts";
import type { Component } from "./types.ts";

// pdfme rotates about the centre of a block.
export function blockBounds(b: BlockBase) {
  const angle = (b.rotate ?? 0) * Math.PI / 180;
  const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle));
  const width = cos * b.width + sin * b.height;
  const height = sin * b.width + cos * b.height;
  return {
    x: b.position.x + (b.width - width) / 2,
    y: b.position.y + (b.height - height) / 2,
    width, height,
  };
}

export function arrowGeometry(c: Component) {
  const pts = c.points && c.points.length >= 2
    ? c.points.slice(0, 5000).map(p => ({ x: c.x + p.x, y: c.y + p.y }))
    : c.x2 != null && c.y2 != null
      ? [{ x: c.x, y: c.y }, { x: c.x2, y: c.y2 }]
      : [{ x: c.x, y: c.y + c.height / 2 }, { x: c.x + c.width, y: c.y + c.height / 2 }];
  const sw = Math.max(0.5, c.strokeWidth ?? 2.5);
  const prev = pts.at(-2)!, end = pts.at(-1)!;
  const dx = end.x - prev.x, dy = end.y - prev.y;
  const segLen = Math.hypot(dx, dy);
  const headLen = c.arrowhead !== false && segLen >= 1 ? Math.min(segLen * 0.45, Math.max(8, sw * 4)) : 0;
  return { pts, sw, end, dx, dy, segLen, headLen };
}

export function componentBounds(c: Component) {
  const { x, y, width, height } = c;
  if (c.type !== "arrow") return { x, y, width, height };
  const { pts, sw, end, dx, dy, segLen, headLen } = arrowGeometry(c);
  const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
  let left = Math.min(...xs) - sw / 2, right = Math.max(...xs) + sw / 2;
  let top = Math.min(...ys) - sw / 2, bottom = Math.max(...ys) + sw / 2;
  if (headLen) {
    const hx = dx * headLen / segLen, hy = dy * headLen / segLen;
    left = Math.min(left, end.x - hx - Math.abs(hy * 0.42));
    right = Math.max(right, end.x - hx + Math.abs(hy * 0.42));
    top = Math.min(top, end.y - hy - Math.abs(hx * 0.42));
    bottom = Math.max(bottom, end.y - hy + Math.abs(hx * 0.42));
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

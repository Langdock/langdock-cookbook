import { createTextMeasurer } from "./pdf-import.ts";
import { getFontRegistry } from "./fonts.ts";
import type { AssetPage, TextBlock } from "./types.ts";
import { blockBounds, componentBounds } from "../rendered-bounds.ts";
import { parseColor, touchupTextOverflows } from "../pdf-export.ts";
import type { Page } from "../types.ts";

const mm = 25.4 / 72;
let measure: ReturnType<typeof createTextMeasurer> | undefined;
export function estimatedHeightMm(b: TextBlock) {
  const fonts = getFontRegistry();
  const key = fonts.has(b.fontName) ? b.fontName : fonts.fallbackKey;
  measure ??= createTextMeasurer(fonts);
  const limit = b.width / mm;
  let lines = 0;
  for (const para of b.content.split("\n")) {
    lines++;
    let used = 0;
    for (const word of para.split(/(?<=\s)/u)) {
      const width = Math.max(0, measure(key, b.fontSize, word) + (b.characterSpacing ?? 0) * word.length);
      if (used && used + width > limit + 0.01) {
        lines++;
        used = 0;
      }
      const wraps = Math.max(0, Math.ceil(width / limit) - 1);
      lines += wraps;
      used += width - wraps * limit;
    }
  }
  return Math.ceil(lines * b.fontSize * (b.lineHeight ?? 1.2) * mm * 100) / 100;
}
export function fitText(b: TextBlock, mode?: "none" | "expand_height" | "shrink_font") {
  if (mode === "expand_height") b.height = Math.max(b.height, estimatedHeightMm(b));
  if (mode === "shrink_font" && estimatedHeightMm(b) > b.height) {
    let lo = 10,
      hi = Math.floor(b.fontSize * 10);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      b.fontSize = mid / 10;
      if (estimatedHeightMm(b) <= b.height) lo = mid;
      else hi = mid - 1;
    }
    b.fontSize = lo / 10;
  }
}
export type Diagnostic = {
  page: number;
  block: string;
  kind: "overlap" | "overflow" | "out_of_bounds" | "near_edge" | "low_contrast";
  suggestion: string;
  other?: string;
  ratio?: number;
  threshold?: number;
  estimatedHeightMm?: number;
  boxHeightMm?: number;
};
type Box = {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  coverFor?: string;
  container?: boolean;
  fill?: string;
  ink?: string;
  size?: number;
  bold?: boolean;
  skip?: boolean;
  opacity?: number;
};
const white = { r: 1, g: 1, b: 1 };
function composite(color: string | undefined, opacity = 1, below = white) {
  const fg = parseColor(color ?? "");
  if (!fg) return below;
  const alpha = fg.a * opacity;
  return {
    r: fg.r * alpha + below.r * (1 - alpha),
    g: fg.g * alpha + below.g * (1 - alpha),
    b: fg.b * alpha + below.b * (1 - alpha),
  };
}
function luminance(color: typeof white) {
  const [r, g, b] = [color.r, color.g, color.b].map((n) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function diagnose(
  boxes: Box[],
  page: number,
  area: { x: number; y: number; width: number; height: number },
  margin: number,
  bg: string,
) {
  const out: Diagnostic[] = [];
  for (const [index, b] of boxes.entries()) {
    if (out.length >= 200) break;
    const base = { page, block: b.id };
    const edge = Math.min(
      b.x - area.x,
      b.y - area.y,
      area.x + area.width - b.x - b.width,
      area.y + area.height - b.y - b.height,
    );
    if (edge < -0.01) out.push({ ...base, kind: "out_of_bounds", suggestion: "Move inside the visible page." });
    else if (edge < margin && !b.container)
      out.push({ ...base, kind: "near_edge", suggestion: "Increase the page margin." });
    let background = composite(bg);
    for (let i = 0; i < index && out.length < 200; i++) {
      const a = boxes[i]!;
      if (a.coverFor === b.id || b.coverFor === a.id || a.skip || b.skip) continue;
      const dx = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
        dy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (dx <= 0.01 || dy <= 0.01) continue;
      if (a.container && dx >= b.width - 0.01 && dy >= b.height - 0.01) {
        background = composite(a.fill, a.opacity, background);
        continue;
      }
      out.push({ ...base, kind: "overlap", other: a.id, suggestion: "Check stacking or move the objects apart." });
    }
    if (b.ink) {
      const paper = composite(b.fill, b.opacity, background);
      const a = luminance(composite(b.ink, b.opacity, paper)), c = luminance(paper);
      const ratio = (Math.max(a, c) + 0.05) / (Math.min(a, c) + 0.05);
      const threshold = (b.size ?? 0) >= (b.bold ? 14 : 18) ? 3 : 4.5;
      if (ratio < threshold)
        out.push({
          ...base,
          kind: "low_contrast",
          ratio: +ratio.toFixed(2),
          threshold,
          suggestion: "Increase contrast with the background.",
        });
    }
  }
  return out;
}
export function diagnoseAssetPage(p: AssetPage, page = 1) {
  const out: Diagnostic[] = [];
  const boxes = p.blocks.map((b) => {
    const box = { id: b.name, ...blockBounds(b), opacity: b.opacity };
    if (b.type === "text") {
      const height = estimatedHeightMm(b);
      if (height > b.height + 0.01)
        out.push({
          page,
          block: b.name,
          kind: "overflow",
          estimatedHeightMm: height,
          boxHeightMm: b.height,
          suggestion: `Resize to ${height} mm high or shrink_font.`,
        });
      return {
        ...box,
        ink: b.fontColor,
        size: b.fontSize,
        bold: /bold|black|heavy/i.test(b.fontName),
        fill: b.backgroundColor,
      };
    }
    if (b.type === "rectangle" || b.type === "ellipse") return { ...box, container: true, fill: b.color };
    return box;
  });
  return out.concat(diagnose(boxes, page, { x: 0, y: 0, width: p.width, height: p.height }, 3, "#ffffff"));
}
export function diagnoseTouchupPage(p: Page, page = 1) {
  const overflow: Diagnostic[] = p.components.filter(c => c.type === "text" && touchupTextOverflows(c)).map(c => ({
    page, block: c.id, kind: "overflow", suggestion: "Enlarge the text box or reduce the text size.",
  }));
  return overflow.concat(diagnose(
    p.components.map((c) => ({
      ...c,
      ...componentBounds(c),
      ink: c.type === "text" ? c.color ?? "#111111" : undefined,
      fill: c.background,
      size: c.fontSize,
      bold: (c.fontWeight ?? 0) >= 700,
      container: c.type === "rect" && !c.role,
      skip: c.role === "highlight" || (!!c.link && c.type === "rect"),
    })),
    page,
    p.cropBox ?? { x: 0, y: 0, width: p.width, height: p.height },
    8,
    p.background,
  ));
}

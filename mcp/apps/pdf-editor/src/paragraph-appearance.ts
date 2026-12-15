import type { TextItem } from "./pdf-render.ts";

// Text extraction doesn't expose paint colors or drawn rules. Inspect only
// the small candidate strips on the original page, never the editable layers.
export function pageAppearance(canvas: HTMLCanvasElement, pageWidth: number) {
  const ctx = canvas.getContext("2d");
  const scale = canvas.width / pageWidth;
  function pixels(x: number, y: number, width: number, height: number) {
    return ctx?.getImageData(
      Math.round(x * scale),
      Math.round(y * scale),
      Math.max(1, Math.round(width * scale)),
      Math.max(1, Math.round(height * scale)),
    );
  }
  function ink(l: TextItem) {
    const data = pixels(l.x, l.y + l.height * 0.15, l.width, l.height * 0.7)?.data;
    let darkest = 765,
      rgb = [255, 255, 255];
    if (data)
      for (let i = 0; i < data.length; i += 4) {
        const total = data[i] + data[i + 1] + data[i + 2];
        if (total < darkest) {
          darkest = total;
          rgb = [data[i], data[i + 1], data[i + 2]];
        }
      }
    return rgb;
  }
  const colors = new Map<TextItem, number[]>();
  function color(l: TextItem) {
    if (!colors.has(l)) colors.set(l, ink(l));
    return colors.get(l)!;
  }
  function divided(a: TextItem, b: TextItem) {
    if (color(a).some((c, i) => Math.abs(c - color(b)[i]) > 32)) return true;
    const x = Math.max(a.x, b.x),
      y = a.y + a.height * 0.8;
    const strip = pixels(x, y, Math.min(a.x + a.width, b.x + b.width) - x, b.y + b.height * 0.15 - y);
    if (!strip) return false;
    for (let row = 0; row < strip.height; row++) {
      let marked = 0;
      for (let col = 0; col < strip.width; col++) {
        const i = (row * strip.width + col) * 4;
        if (Math.min(strip.data[i], strip.data[i + 1], strip.data[i + 2]) < 225) marked++;
      }
      if (marked > strip.width * 0.8) return true;
    }
    return false;
  }
  return { divided, color };
}

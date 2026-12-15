import * as pdfjs from "pdfjs-dist";
import * as pdfjsWorker from "pdfjs-dist/build/pdf.worker.mjs";
import type { Rotation } from "./types.ts";

// The app is one self-contained HTML file inside the host's sandboxed iframe
// (opaque origin): no same-origin URL to load a real Worker from. pdf.js runs
// its worker code on the main thread when it finds the module here.
(globalThis as unknown as { pdfjsWorker?: unknown }).pdfjsWorker = pdfjsWorker;

// pdf.js 6 uses the ES2026 Map/WeakMap "upsert" methods; polyfill for
// browsers (and host webviews) that do not ship them yet.
for (const proto of [Map.prototype, WeakMap.prototype] as unknown as Array<Record<string, unknown>>) {
  if (typeof proto.getOrInsert !== "function") {
    proto.getOrInsert = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (!this.has(key)) this.set(key, value);
      return this.get(key);
    };
  }
  if (typeof proto.getOrInsertComputed !== "function") {
    proto.getOrInsertComputed = function (this: Map<unknown, unknown>, key: unknown, compute: (key: unknown) => unknown) {
      if (!this.has(key)) this.set(key, compute(key));
      return this.get(key);
    };
  }
}

export type TextItem = {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** pt */
  fontSize: number;
  bold: boolean;
  fontFamily?: string;
};

export type PageBitmap = { url: string; width: number; height: number; scale: number; canvas: HTMLCanvasElement };

/** Longest canvas side we render; Safari caps canvases around 4096². */
const MAX_SIDE = 4096;
/** Device pixels per pt the renderer will go up to (zoom × DPR, bucketed). */
export const BITMAP_SCALES = [1, 1.5, 2, 3, 4, 5] as const;
/** High-resolution bitmaps are big; keep only the last few. */
const HIGH_RES_KEEP = 4;
/** Resolved bitmaps, so the editor can pick a cached one synchronously. */
const settled = new WeakMap<Promise<PageBitmap>, PageBitmap>();

/** Smallest render scale that keeps the page sharp at `zoom` on this screen. */
export function bitmapScaleFor(zoom: number, pageSidePt: number): number {
  const want = zoom * (window.devicePixelRatio || 1);
  const cap = MAX_SIDE / Math.max(1, pageSidePt);
  const bucket = BITMAP_SCALES.find((scale) => scale >= want) ?? BITMAP_SCALES[BITMAP_SCALES.length - 1];
  return Math.min(bucket, Math.max(1, Math.floor(cap * 10) / 10));
}

/** A loaded original PDF: renders pages and reads their text, in display pt. */
export class PdfSource {
  private readonly bitmaps = new Map<string, Promise<PageBitmap>>();
  private readonly text = new Map<string, Promise<TextItem[]>>();

  private constructor(private readonly doc: pdfjs.PDFDocumentProxy) {}

  static async load(bytes: Uint8Array): Promise<PdfSource> {
    const doc = await pdfjs.getDocument({
      data: bytes,
      isEvalSupported: false,
    } as Parameters<typeof pdfjs.getDocument>[0]).promise;
    return new PdfSource(doc);
  }

  get pageCount(): number {
    return this.doc.numPages;
  }

  /**
   * Rendered page at `scale` device pixels per pt (cached per page, rotation
   * and scale) as a blob URL. High-res entries are evicted oldest-first.
   */
  render(sourceIndex: number, rotation: Rotation, scale = 2): Promise<PageBitmap> {
    const key = `${sourceIndex}:${rotation}@${scale}`;
    let pending = this.bitmaps.get(key);
    if (!pending) {
      const started = this.renderPage(sourceIndex, rotation, scale);
      pending = started;
      this.bitmaps.set(key, started);
      started.then((bitmap) => settled.set(started, bitmap)).catch(() => this.bitmaps.delete(key));
      if (scale > 2) this.evictHighRes(key);
    }
    return pending;
  }

  /** The sharpest bitmap already rendered for a page, if any (no render). */
  cached(sourceIndex: number, rotation: Rotation): PageBitmap | undefined {
    const prefix = `${sourceIndex}:${rotation}@`;
    let best: PageBitmap | undefined;
    for (const [key, entry] of this.bitmaps) {
      if (!key.startsWith(prefix)) continue;
      const bitmap = settled.get(entry);
      if (bitmap && (!best || bitmap.scale > best.scale)) best = bitmap;
    }
    return best;
  }

  private evictHighRes(keep: string) {
    const highRes = [...this.bitmaps.keys()].filter((key) => Number(key.split("@")[1]) > 2 && key !== keep);
    while (highRes.length > HIGH_RES_KEEP - 1) {
      const key = highRes.shift()!;
      const entry = this.bitmaps.get(key);
      this.bitmaps.delete(key);
      void entry?.then((bitmap) => {
        settled.delete(entry);
        URL.revokeObjectURL(bitmap.url);
      });
    }
  }

  private async renderPage(sourceIndex: number, rotation: Rotation, scale: number): Promise<PageBitmap> {
    const page = await this.doc.getPage(sourceIndex + 1);
    const base = page.getViewport({ scale: 1 / page.userUnit, rotation: page.rotate + rotation });
    const viewport = page.getViewport({ scale: scale / page.userUnit, rotation: page.rotate + rotation });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, canvas, viewport }).promise;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("Could not encode the page bitmap");
    return { url: URL.createObjectURL(blob), width: base.width, height: base.height, scale, canvas };
  }

  /** Text runs of a page, merged into lines, in display coordinates. */
  textItems(sourceIndex: number, rotation: Rotation): Promise<TextItem[]> {
    const key = `${sourceIndex}:${rotation}`;
    let pending = this.text.get(key);
    if (!pending) {
      pending = this.readText(sourceIndex, rotation);
      this.text.set(key, pending);
    }
    return pending;
  }

  private async readText(sourceIndex: number, rotation: Rotation): Promise<TextItem[]> {
    const page = await this.doc.getPage(sourceIndex + 1);
    const viewport = page.getViewport({ scale: 1 / page.userUnit, rotation: page.rotate + rotation });
    const content = await page.getTextContent();
    const items: TextItem[] = [];
    for (const raw of content.items) {
      if (!("str" in raw) || !raw.str.trim()) continue;
      const [a, b, c, d, e, f] = raw.transform as [number, number, number, number, number, number];
      const w = raw.width;
      const h = raw.height || Math.hypot(c, d);
      if (w <= 0 || h <= 0) continue;
      const style = content.styles[raw.fontName];
      const ascent = style?.ascent || 0.8;
      const descent = style?.descent || -0.2;
      const lx = Math.hypot(a, b) || 1;
      const ly = Math.hypot(c, d) || 1;
      const ux = [a / lx, b / lx];
      const uy = [c / ly, d / ly];
      // Glyph box in user space: along the baseline for the width, and from
      // descent to ascent for the height. Then into the rotated viewport.
      const corners = [
        [e + uy[0]! * descent * h, f + uy[1]! * descent * h],
        [e + ux[0]! * w + uy[0]! * descent * h, f + ux[1]! * w + uy[1]! * descent * h],
        [e + uy[0]! * ascent * h, f + uy[1]! * ascent * h],
        [e + ux[0]! * w + uy[0]! * ascent * h, f + ux[1]! * w + uy[1]! * ascent * h],
      ].map(([px, py]) => {
        // pdf.js 6 transforms in place.
        const point: [number, number] = [px!, py!];
        pdfjs.Util.applyTransform(point, viewport.transform);
        return point;
      });
      const xs = corners.map((p) => p[0]);
      const ys = corners.map((p) => p[1]);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      items.push({
        text: raw.str,
        x,
        y,
        width: Math.max(...xs) - x,
        height: Math.max(...ys) - y,
        fontSize: h,
        fontFamily: style?.fontFamily ?? raw.fontName,
        bold: /bold|black|heavy|semibold|demi/i.test(`${style?.fontFamily ?? ""} ${raw.fontName}`),
      });
    }
    return mergeLines(items);
  }
}

/** pdf.js splits text into fragments; the editor wants one item per line. */
function mergeLines(items: TextItem[]): TextItem[] {
  const sorted = [...items].sort((p, q) => p.y - q.y || p.x - q.x);
  const lines: TextItem[] = [];
  for (const item of sorted) {
    const last = lines[lines.length - 1];
    if (last) {
      const sameLine = Math.abs(item.y + item.height / 2 - (last.y + last.height / 2)) < Math.min(item.height, last.height) * 0.5;
      const gap = item.x - (last.x + last.width);
      if (sameLine && gap > -item.height * 0.3 && gap < item.height * 0.9) {
        const space = gap > item.height * 0.12 && !last.text.endsWith(" ") && !item.text.startsWith(" ") ? " " : "";
        const right = Math.max(last.x + last.width, item.x + item.width);
        const top = Math.min(last.y, item.y);
        const bottom = Math.max(last.y + last.height, item.y + item.height);
        last.text += space + item.text;
        last.width = right - last.x;
        last.y = top;
        last.height = bottom - top;
        last.fontSize = Math.max(last.fontSize, item.fontSize);
        // Preserve the dominant style rather than promoting one emphasized word.
        if (item.width > last.width / 2) {
          last.bold = item.bold;
          last.fontFamily = item.fontFamily;
        }
        continue;
      }
    }
    lines.push({ ...item });
  }
  return lines.map((line) => ({ ...line, text: line.text.replace(/\s+/g, " ").trim() })).filter((line) => line.text);
}

/** Rasterise any image the browser can decode into PNG (SVG, WebP, GIF…). */
export const MAX_CLIENT_IMAGE_BYTES = 20 * 1024 * 1024;

export async function toPngDataUrl(file: File | Blob, maxSide = 2000): Promise<string> {
  if (file.size > MAX_CLIENT_IMAGE_BYTES) {
    throw new Error(`Image file exceeds maximum size of ${MAX_CLIENT_IMAGE_BYTES / (1024 * 1024)} MB`);
  }
  if (file.type === "image/png" || file.type === "image/jpeg") {
    const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    const isPng =
      head.length >= 8 &&
      head[0] === 0x89 &&
      head[1] === 0x50 &&
      head[2] === 0x4e &&
      head[3] === 0x47 &&
      head[4] === 0x0d &&
      head[5] === 0x0a &&
      head[6] === 0x1a &&
      head[7] === 0x0a;
    const isJpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    if ((file.type === "image/png" && !isPng) || (file.type === "image/jpeg" && !isJpeg)) {
      throw new Error(`Invalid ${file.type} file header`);
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Could not decode image"));
      img.src = url;
    });
    const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight, 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

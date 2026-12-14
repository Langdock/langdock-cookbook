import bwipjs from "bwip-js/browser";
import type { BarcodeType } from "./asset/types.ts";
import { validateBarcodeContent } from "./asset/validate.ts";

export type BarcodeFormat = BarcodeType;

export const BARCODE_FORMATS = ["qrcode", "code128", "ean13", "code39", "upca", "pdf417"] as const;

export const BARCODE_FORMAT_LABELS: Record<BarcodeFormat, string> = {
  qrcode: "QR Code",
  code128: "Code 128",
  ean13: "EAN-13",
  code39: "Code 39",
  upca: "UPC-A",
  pdf417: "PDF417",
};

export const BARCODE_DEFAULT_VALUES: Record<BarcodeFormat, string> = {
  qrcode: "https://langdock.com",
  code128: "LANGDOCK-01",
  ean13: "5901234123457",
  code39: "ABC-123",
  upca: "036000291452",
  pdf417: "Langdock PDF Editor",
};

export const BARCODE_DEFAULT_SIZES: Record<BarcodeFormat, { width: number; height: number }> = {
  qrcode: { width: 100, height: 100 },
  code128: { width: 180, height: 72 },
  ean13: { width: 180, height: 72 },
  code39: { width: 180, height: 72 },
  upca: { width: 180, height: 72 },
  pdf417: { width: 180, height: 72 },
};

export interface BarcodeRenderOptions {
  format: BarcodeFormat;
  value: string;
  barColor?: string;
  backgroundColor?: string;
  includeText?: boolean;
}

export interface BarcodePngOptions extends BarcodeRenderOptions {
  scale?: number;
}

type BwipRenderOptions = {
  bcid: string;
  text: string;
  scale?: number;
  padding?: number;
  barcolor?: string;
  backgroundcolor?: string;
  includetext?: boolean;
  textxalign?: "offleft" | "left" | "center" | "right" | "offright" | "justify";
  textcolor?: string;
};

type BwipModule = {
  toSVG: (opts: BwipRenderOptions) => string;
  toBuffer?: (opts: BwipRenderOptions) => Promise<Uint8Array>;
  toCanvas?: (canvas: HTMLCanvasElement | OffscreenCanvas, opts: BwipRenderOptions) => HTMLCanvasElement | OffscreenCanvas;
};

const bwip = bwipjs as unknown as BwipModule;

function isLinearFormat(format: BarcodeFormat): boolean {
  return format === "code128" || format === "ean13" || format === "code39" || format === "upca";
}

function toHexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");
}

/** Normalize CSS colors (#rrggbb, #rgb, rgb/rgba, named) to 6-char hex without `#`, or undefined for transparent/invalid. */
export function normalizeBwipColor(color?: string): string | undefined {
  if (!color) return undefined;
  const v = color.trim().toLowerCase();
  if (!v || v === "transparent" || v === "none") return undefined;
  if (v === "black") return "000000";
  if (v === "white") return "ffffff";

  let m = v.match(/^#?([0-9a-f]{3})([0-9a-f])?$/);
  if (m) {
    if (m[2] === "0") return undefined;
    const [r, g, b] = m[1]!.split("");
    return `${r}${r}${g}${g}${b}${b}`;
  }

  m = v.match(/^#?([0-9a-f]{6})([0-9a-f]{2})?$/);
  if (m) {
    if (m[2] === "00") return undefined;
    return m[1]!;
  }

  m = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (m) {
    if (m[4] !== undefined && Number(m[4]) <= 0) return undefined;
    return `${toHexByte(Number(m[1]))}${toHexByte(Number(m[2]))}${toHexByte(Number(m[3]))}`;
  }

  return undefined;
}

function buildBwipOptions(opts: BarcodeRenderOptions, extra?: { scale?: number; padding?: number }): BwipRenderOptions {
  const barcolor = normalizeBwipColor(opts.barColor);
  const backgroundcolor = normalizeBwipColor(opts.backgroundColor);
  const linear = isLinearFormat(opts.format);
  return {
    bcid: opts.format,
    text: opts.value,
    ...(extra?.scale !== undefined ? { scale: extra.scale } : {}),
    ...(extra?.padding !== undefined ? { padding: extra.padding } : {}),
    ...(barcolor ? { barcolor } : {}),
    ...(backgroundcolor ? { backgroundcolor } : {}),
    ...(linear && opts.includeText !== false
      ? {
          includetext: true,
          textxalign: "center" as const,
          ...(barcolor ? { textcolor: barcolor } : {}),
        }
      : {}),
  };
}

export function validateBarcodeValue(
  format: BarcodeFormat,
  value: unknown,
): { ok: true; content: string } | { ok: false; message: string } {
  if (!BARCODE_FORMATS.includes(format)) {
    return { ok: false, message: `Unsupported barcode format "${String(format)}".` };
  }
  const checked = validateBarcodeContent(format, value);
  if (!checked.ok) return checked;
  try {
    bwip.toSVG({ bcid: format, text: checked.content });
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  return checked;
}

export function renderBarcodeSvg(opts: BarcodeRenderOptions): string {
  const svg = bwip.toSVG(buildBwipOptions(opts));
  return svg.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    let next = attrs;
    if (!/\bwidth\s*=/.test(next)) next += ' width="100%"';
    if (!/\bheight\s*=/.test(next)) next += ' height="100%"';
    if (!/\bpreserveAspectRatio\s*=/.test(next)) next += ' preserveAspectRatio="xMidYMid meet"';
    return `<svg${next}>`;
  });
}

async function svgToPngBytesInBrowser(svg: string, scale: number): Promise<Uint8Array> {
  const viewBoxMatch = svg.match(/viewBox\s*=\s*"[\d.\s-]+\s+([\d.]+)\s+([\d.]+)"/i);
  const baseW = viewBoxMatch ? Math.max(1, Math.ceil(Number(viewBoxMatch[1]))) : 200;
  const baseH = viewBoxMatch ? Math.max(1, Math.ceil(Number(viewBoxMatch[2]))) : 200;
  const width = Math.max(1, Math.round(baseW * scale));
  const height = Math.max(1, Math.round(baseH * scale));

  const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to load barcode SVG into image."));
      el.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas context is unavailable.");
    ctx.drawImage(img, 0, 0, width, height);
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!pngBlob) throw new Error("Failed to encode barcode canvas to PNG.");
    return new Uint8Array(await pngBlob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function renderBarcodePngBytes(opts: BarcodePngOptions): Promise<Uint8Array> {
  const scale = opts.scale ?? 4;
  const bwipOpts = buildBwipOptions(opts, { scale, padding: 2 });

  if (typeof process !== "undefined" && Boolean(process.versions?.node)) {
    const nodePkg = "bwip-js/node";
    const mod = (await import(/* @vite-ignore */ nodePkg)) as { default?: BwipModule } & BwipModule;
    const nodeBwip = mod.default ?? mod;
    if (typeof nodeBwip.toBuffer === "function") {
      const buf = await nodeBwip.toBuffer(bwipOpts);
      return new Uint8Array(buf);
    }
  }

  if (typeof bwip.toCanvas === "function") {
    if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      bwip.toCanvas(canvas, bwipOpts);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (blob) return new Uint8Array(await blob.arrayBuffer());
    } else if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(1, 1);
      bwip.toCanvas(canvas, bwipOpts);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      return new Uint8Array(await blob.arrayBuffer());
    }
  }

  if (typeof document !== "undefined") {
    const svg = renderBarcodeSvg(opts);
    return svgToPngBytesInBrowser(svg, scale);
  }

  throw new Error("Barcode PNG rendering is unavailable in this environment.");
}

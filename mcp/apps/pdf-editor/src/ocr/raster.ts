import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parsePnm } from "./image.ts";
import { SUBPROCESS_TIMEOUT_MS, runBinary } from "./subprocess.ts";
import type { RawImage } from "./types.ts";

/** Resolution used for pages that carry no embedded image (vector or text pages). */
export const DEFAULT_DPI = 200;
/** Render resolution bounds when it is derived from the embedded image. */
export const MIN_AUTO_DPI = 150;
export const MAX_AUTO_DPI = 300;
/** Largest raster we are willing to hold in memory (pixels): about A4 at 450 dpi. */
export const MAX_RASTER_PIXELS = 36_000_000;
const MAX_PNM_FILE_BYTES = 192 * 1024 * 1024;

/**
 * Native resolution (ppi) of the largest embedded image on the page, from `pdfimages -list`; null if there is none.
 * Rendering a 100 dpi scan at 200 dpi only invents pixels, and rendering a 300 dpi scan at 200 dpi throws detail away.
 */
export async function probeImagePpi(pdfPath: string, page: number): Promise<number | null> {
  try {
    const { stdout } = await runBinary("pdfimages", ["-list", "-f", String(page), "-l", String(page), pdfPath], {
      timeoutMs: SUBPROCESS_TIMEOUT_MS,
    });
    return parseImagePpi(stdout);
  } catch {
    return null;
  }
}

export function parseImagePpi(listing: string): number | null {
  let best: { pixels: number; ppi: number } | null = null;
  for (const line of listing.split(/\r?\n/).slice(2)) {
    const cols = line.trim().split(/\s+/);
    // page num type width height color comp bpc enc interp object ID x-ppi y-ppi size ratio
    if (cols.length < 14) continue;
    const width = Number(cols[3]);
    const height = Number(cols[4]);
    const ppi = Math.max(Number(cols[12]), Number(cols[13]));
    if (!(width > 0 && height > 0 && ppi > 0)) continue;
    if (!best || width * height > best.pixels) best = { pixels: width * height, ppi };
  }
  return best ? best.ppi : null;
}

export function chooseRenderDpi(opts: {
  requested?: number;
  nativePpi: number | null;
  widthPt: number;
  heightPt: number;
}): number {
  const wanted =
    opts.requested ??
    (opts.nativePpi === null
      ? DEFAULT_DPI
      : Math.min(MAX_AUTO_DPI, Math.max(MIN_AUTO_DPI, Math.round(opts.nativePpi))));
  const areaIn2 = Math.max(1e-6, (opts.widthPt / 72) * (opts.heightPt / 72));
  const cap = Math.max(36, Math.floor(Math.sqrt(MAX_RASTER_PIXELS / areaIn2)));
  return Math.max(36, Math.min(wanted, cap));
}

export async function renderPage(pdfPath: string, page: number, dpi: number, gray: boolean): Promise<RawImage> {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "pdf-ocr-page-"));
  try {
    const prefix = path.join(dir, "page");
    await runBinary(
      "pdftoppm",
      [
        ...(gray ? ["-gray"] : []),
        "-cropbox",
        "-r",
        String(dpi),
        "-f",
        String(page),
        "-l",
        String(page),
        "-singlefile",
        pdfPath,
        prefix,
      ],
      { timeoutMs: SUBPROCESS_TIMEOUT_MS },
    );
    const pnmPath = `${prefix}.${gray ? "pgm" : "ppm"}`;
    const stat = await fsp.stat(pnmPath);
    if (stat.size > MAX_PNM_FILE_BYTES) {
      throw new Error(`Rasterized PNM exceeds maximum file size (${stat.size} > ${MAX_PNM_FILE_BYTES})`);
    }
    const buf = await fsp.readFile(pnmPath);
    const img = parsePnm(buf);
    // Detach from the file buffer so the file contents are not retained longer than the pixels need.
    return { ...img, data: Uint8Array.from(img.data) };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

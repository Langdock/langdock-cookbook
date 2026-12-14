import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DetectScannedPagesOptions, DetectScannedPagesResult } from "./public-types.ts";

export const MAX_SCAN_INSPECT_PAGES = 200;
const DEFAULT_MIN_DIGITAL_CHARS = 20;

type PdfjsModule = {
  getDocument(params: { data: Uint8Array; verbosity?: number; isEvalSupported?: boolean; standardFontDataUrl?: string; cMapUrl?: string }): {
    promise: Promise<{
      numPages: number;
      getPage(pageNumber: number): Promise<{
        getTextContent(): Promise<{ items: Array<{ str?: string }> }>;
      }>;
    }>;
    destroy(): Promise<void>;
  };
};

let cachedPdfjs: Promise<PdfjsModule> | null = null;
let cachedStandardFontUrl: string | undefined;
let cachedCMapUrl: string | undefined;

async function getPdfjs(): Promise<{ pdfjs: PdfjsModule; standardFontDataUrl?: string; cMapUrl?: string }> {
  if (!cachedPdfjs) {
    cachedPdfjs = import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as Promise<PdfjsModule>;
    try {
      const req = createRequire(import.meta.url);
      const pkgDir = path.dirname(req.resolve("pdfjs-dist/package.json"));
      const stdDir = path.join(pkgDir, "standard_fonts");
      if (existsSync(stdDir)) cachedStandardFontUrl = `${stdDir}/`;
      const cmapDir = path.join(pkgDir, "cmaps");
      if (existsSync(cmapDir)) cachedCMapUrl = `${cmapDir}/`;
    } catch {
      // Optional asset paths; pdf.js still handles embedded fonts without them.
    }
  }
  return { pdfjs: await cachedPdfjs, standardFontDataUrl: cachedStandardFontUrl, cMapUrl: cachedCMapUrl };
}

/** Classify pages as scanned (fewer than `minDigitalChars` non-space characters of text) or digital. */
export async function detectScannedPages(
  bytes: Uint8Array,
  opts?: DetectScannedPagesOptions,
): Promise<DetectScannedPagesResult> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("Input PDF bytes must be a non-empty Uint8Array");
  }
  const minDigitalChars = opts?.minDigitalChars ?? DEFAULT_MIN_DIGITAL_CHARS;
  if (!Number.isFinite(minDigitalChars) || minDigitalChars < 0) {
    throw new Error(`Invalid minDigitalChars: ${minDigitalChars}`);
  }

  const { pdfjs, standardFontDataUrl, cMapUrl } = await getPdfjs();
  const loadingTask = pdfjs.getDocument({
    data: bytes.slice(),
    verbosity: 0,
    isEvalSupported: false,
    ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    ...(cMapUrl ? { cMapUrl } : {}),
  });

  try {
    const doc = await loadingTask.promise;
    const totalPages = doc.numPages;
    const inspectPages = Math.min(totalPages, MAX_SCAN_INSPECT_PAGES);
    const scannedPages: number[] = [];
    const digitalPages: number[] = [];
    for (let pageNum = 1; pageNum <= inspectPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      let charCount = 0;
      for (const item of content.items) {
        if (typeof item.str === "string" && item.str.length > 0) charCount += item.str.replace(/\s+/g, "").length;
      }
      if (charCount < minDigitalChars) scannedPages.push(pageNum);
      else digitalPages.push(pageNum);
    }
    return { totalPages, scannedPages, digitalPages };
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

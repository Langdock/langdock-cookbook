import type { EngineName } from "./types.ts";

export type OcrAvailability = {
  /** True if pages can be OCRed with at least one engine (and `pdftoppm` is present). */
  available: boolean;
  /** Installed Tesseract version (the fallback engine); absent if Tesseract is not installed. */
  tesseractVersion?: string;
  pdftoppm?: boolean;
  /** Installed Tesseract languages. PP-OCR needs none (it ignores `lang`). */
  languages: string[];
  /** The engine used first: "ppocr" when its models and runtime are present, otherwise "tesseract". */
  engine?: EngineName;
  /** Why PP-OCR is not usable (models missing or failed verification, runtime missing); absent when it is usable. */
  ppocrUnavailableReason?: string;
};

export type DetectScannedPagesOptions = {
  minDigitalChars?: number;
};

export type DetectScannedPagesResult = {
  totalPages: number;
  scannedPages: number[];
  digitalPages: number[];
};

export type OcrOptions = {
  pages?: number[];
  /** Tesseract language code(s). Only the Tesseract fallback uses it; PP-OCR is multilingual and ignores it. */
  lang?: string;
  /** Raster resolution. Default: the scan's native resolution clamped to 150–300 dpi (200 for pages without an image). */
  dpi?: number;
  force?: boolean;
  autoRotate?: boolean;
};

export type OcrResult = {
  bytes: Uint8Array;
  pagesProcessed: number[];
  pagesSkipped: number[];
  /** Pages that were requested and should have been OCRed but were not (time budget reached, or both engines failed). */
  pagesNotProcessed?: number[];
  totalWords: number;
  /** Mean word confidence on a 0–100 scale. */
  averageConfidence: number;
  warnings: string[];
  /** Tesseract language used if the fallback engine runs ("auto" if Tesseract is not installed). */
  language: string;
  /** Which engine produced the text: "ppocr", "tesseract", or "mixed" if some pages fell back. */
  engine?: EngineName | "mixed";
};

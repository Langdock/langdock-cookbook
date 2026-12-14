// Public OCR API. The implementation lives in src/ocr/ (see README "OCR"): PP-OCR (ONNX Runtime, in supervised worker
// processes) with Tesseract as the fallback engine.
export { MAX_OCR_PAGES, ocrPdf } from "./ocr/job.ts";
export { isOcrAvailable } from "./ocr/availability.ts";
export { detectScannedPages, MAX_SCAN_INSPECT_PAGES } from "./ocr/scanned.ts";
export type {
  DetectScannedPagesOptions,
  DetectScannedPagesResult,
  OcrAvailability,
  OcrOptions,
  OcrResult,
} from "./ocr/public-types.ts";

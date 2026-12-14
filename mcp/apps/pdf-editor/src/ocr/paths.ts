import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Repository / app root (the directory that holds `fonts/` and `models/`). */
export const APP_ROOT = path.resolve(here, "../..");

export function defaultModelsDir(): string {
  return process.env.OCR_MODELS_DIR?.trim() || path.join(APP_ROOT, "models", "ocr");
}

export function locateNotoSans(): string {
  const candidates = [
    path.resolve(APP_ROOT, "fonts/NotoSans-Regular.ttf"),
    path.resolve(process.cwd(), "fonts/NotoSans-Regular.ttf"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Could not locate fonts/NotoSans-Regular.ttf for OCR text embedding");
}

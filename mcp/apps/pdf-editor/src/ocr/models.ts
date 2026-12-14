import { createHash } from "node:crypto";
import { createReadStream, promises as fsp, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultModelsDir } from "./paths.ts";
import type { PpOcrFiles } from "./ppocr/engine.ts";

export type ModelEntry = {
  key: "det" | "rec" | "cls";
  name: string;
  url: string;
  sha256: string;
  bytes: number;
  license: string;
  source: string;
};

const manifest = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "models.manifest.json"), "utf8"),
) as { version: number; baseUrl: string; files: ModelEntry[] };

export const MODEL_MANIFEST = manifest;

export type ModelStatus =
  | { ok: true; files: PpOcrFiles; dir: string }
  | { ok: false; dir: string; reason: string };

// sha256 of a model file is computed once per process per (path, size, mtime); the files are 32 MB in total.
const verified = new Map<string, Promise<boolean>>();

function sha256Of(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

async function verifyFile(file: string, entry: ModelEntry): Promise<string | null> {
  let st;
  try {
    st = await fsp.stat(file);
  } catch {
    return `${entry.name} is missing`;
  }
  if (st.size !== entry.bytes) return `${entry.name} has the wrong size (${st.size} bytes, expected ${entry.bytes})`;
  const key = `${file}:${st.size}:${st.mtimeMs}`;
  let ok = verified.get(key);
  if (!ok) {
    ok = sha256Of(file).then((h) => h === entry.sha256);
    verified.set(key, ok);
  }
  return (await ok) ? null : `${entry.name} failed its sha256 check`;
}

/** Locate the PP-OCR model files and verify them against the manifest. Never throws. */
export async function checkModels(dir: string = defaultModelsDir()): Promise<ModelStatus> {
  const files: Record<string, string> = {};
  for (const entry of manifest.files) {
    const file = path.join(dir, entry.name);
    const problem = await verifyFile(file, entry).catch((e: unknown) => `${entry.name}: ${String(e)}`);
    if (problem) {
      return { ok: false, dir, reason: `${problem} in ${dir} (run \`pnpm ocr:models\`)` };
    }
    files[entry.key] = file;
  }
  return { ok: true, dir, files: files as PpOcrFiles };
}

/** True if `onnxruntime-node` can be resolved (its native binding is loaded only inside the worker). */
export function onnxRuntimeResolvable(): boolean {
  try {
    createRequire(import.meta.url).resolve("onnxruntime-node");
    return true;
  } catch {
    return false;
  }
}

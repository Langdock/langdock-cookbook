#!/usr/bin/env node
// Downloads the PP-OCR ONNX models used by the OCR engine (src/ocr/models.manifest.json) into models/ocr/.
//
//   node scripts/fetch-ocr-models.mjs            download what is missing or corrupt, verify sha256
//   node scripts/fetch-ocr-models.mjs --check    only verify; exit 1 if anything is missing or wrong
//
// Environment:
//   OCR_MODELS_DIR      destination directory (default: <app>/models/ocr); the server reads the same variable
//   OCR_MODELS_MIRROR   alternative base URL that replaces the manifest's `baseUrl` (same relative paths), e.g. an
//                       internal artifact store; the sha256 check still applies
//
// Idempotent: files that already match their sha256 are left alone. Downloads go to a temporary file that is renamed
// into place only after verification, so a failed or interrupted run never leaves a half-written model behind.
import { createHash } from "node:crypto";
import { createReadStream, promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await fsp.readFile(path.join(root, "src/ocr/models.manifest.json"), "utf8"));
const dest = path.resolve(process.env.OCR_MODELS_DIR?.trim() || path.join(root, "models", "ocr"));
const baseUrl = (process.env.OCR_MODELS_MIRROR?.trim() || manifest.baseUrl).replace(/\/?$/, "/");
const checkOnly = process.argv.includes("--check");

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => hash.update(c))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

async function isValid(file, entry) {
  try {
    const st = await fsp.stat(file);
    return st.size === entry.bytes && (await sha256(file)) === entry.sha256;
  } catch {
    return false;
  }
}

async function download(entry, file) {
  const url = new URL(entry.url, baseUrl).href;
  const tmp = `${file}.${process.pid}.part`;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      await fsp.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
      const got = await sha256(tmp);
      if (got !== entry.sha256) throw new Error(`sha256 mismatch for ${entry.name}: expected ${entry.sha256}, got ${got}`);
      await fsp.rename(tmp, file);
      return;
    } catch (err) {
      lastError = err;
      await fsp.rm(tmp, { force: true });
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw lastError;
}

await fsp.mkdir(dest, { recursive: true });
let failed = false;
for (const entry of manifest.files) {
  const file = path.join(dest, entry.name);
  if (await isValid(file, entry)) {
    console.log(`ok       ${entry.name} (${entry.license})`);
    continue;
  }
  if (checkOnly) {
    console.error(`INVALID  ${entry.name} in ${dest} (missing or wrong sha256)`);
    failed = true;
    continue;
  }
  try {
    console.log(`fetching ${entry.name} from ${baseUrl}`);
    await download(entry, file);
    console.log(`ok       ${entry.name}`);
  } catch (err) {
    console.error(`FAILED   ${entry.name}: ${err instanceof Error ? err.message : err}`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);

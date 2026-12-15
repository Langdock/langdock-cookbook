#!/usr/bin/env node
/**
 * Round-trip fidelity check: import a PDF -> export it -> rasterise original and exported at 100 dpi
 * -> compare pixel-by-pixel (strict and 1px-tolerant, threshold 32, matching measure.py).
 *
 * Usage: node scripts/fidelity.mjs <in.pdf> [outDir]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { register } from "tsx/esm/api";

const unregister = register();
const { importPdf } = await import("../src/asset/pdf-import.ts");
const { exportAssetPdf } = await import("../src/asset/pdf-export.ts");

const DIFF_THRESHOLD = 32;
const DPI = 100;

function usage() {
  console.error("Usage: node scripts/fidelity.mjs <in.pdf> [outDir]");
  process.exit(2);
}

function runCommand(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    return `(${cmd} failed: ${err instanceof Error ? err.message : String(err)})`;
  }
}

function listRenderedPages(dir, prefix) {
  const re = new RegExp(`^${prefix}-(\\d+)\\.png$`);
  return fs
    .readdirSync(dir)
    .map((name) => {
      const m = re.exec(name);
      return m ? { page: Number(m[1]), file: path.join(dir, name) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.page - b.page);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Compare two RGB buffers of identical dimensions using the same metrics as measure.py:
 * - strict: max channel abs diff > threshold
 * - tolerant: pixel differs from every pixel in the 3x3 neighbourhood of the other image (symmetric)
 */
async function comparePngPair(origPath, outPath, diffPath, thr = DIFF_THRESHOLD) {
  const aImg = await sharp(origPath).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const bImg = await sharp(outPath).removeAlpha().raw().toBuffer({ resolveWithObject: true });

  const w = aImg.info.width;
  const h = aImg.info.height;
  if (w !== bImg.info.width || h !== bImg.info.height) {
    return {
      width: w,
      height: h,
      outWidth: bImg.info.width,
      outHeight: bImg.info.height,
      sizeMismatch: true,
      totalPixels: w * h,
      strictDiff: w * h,
      tolerantDiff: w * h,
    };
  }

  const A = aImg.data;
  const B = bImg.data;
  const totalPixels = w * h;
  const strictMask = new Uint8Array(totalPixels);
  let strictDiff = 0;

  for (let p = 0; p < totalPixels; p++) {
    const i = p * 3;
    const d0 = Math.abs(A[i] - B[i]);
    const d1 = Math.abs(A[i + 1] - B[i + 1]);
    const d2 = Math.abs(A[i + 2] - B[i + 2]);
    if (d0 > thr || d1 > thr || d2 > thr) {
      strictMask[p] = 1;
      strictDiff++;
    }
  }

  const hasCloseInNeighbourhood = (src, dst, x, y) => {
    const si = (y * w + x) * 3;
    const r = src[si];
    const g = src[si + 1];
    const b = src[si + 2];
    for (let dy = -1; dy <= 1; dy++) {
      const ny = clamp(y + dy, 0, h - 1);
      for (let dx = -1; dx <= 1; dx++) {
        const nx = clamp(x + dx, 0, w - 1);
        const di = (ny * w + nx) * 3;
        if (
          Math.abs(dst[di] - r) <= thr &&
          Math.abs(dst[di + 1] - g) <= thr &&
          Math.abs(dst[di + 2] - b) <= thr
        ) {
          return true;
        }
      }
    }
    return false;
  };

  let tolerantDiff = 0;
  const vis = Buffer.allocUnsafe(totalPixels * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const i = p * 3;
      if (strictMask[p]) {
        vis[i] = 255;
        vis[i + 1] = 0;
        vis[i + 2] = 0;
        if (!hasCloseInNeighbourhood(A, B, x, y) && !hasCloseInNeighbourhood(B, A, x, y)) {
          tolerantDiff++;
        }
      } else {
        vis[i] = Math.floor(A[i] / 3) + 170;
        vis[i + 1] = Math.floor(A[i + 1] / 3) + 170;
        vis[i + 2] = Math.floor(A[i + 2] / 3) + 170;
      }
    }
  }

  await sharp(vis, { raw: { width: w, height: h, channels: 3 } }).png().toFile(diffPath);

  return {
    width: w,
    height: h,
    outWidth: w,
    outHeight: h,
    sizeMismatch: false,
    totalPixels,
    strictDiff,
    tolerantDiff,
  };
}

async function main() {
  const inputPath = process.argv[2];
  if (!inputPath) usage();

  const resolvedInput = path.resolve(inputPath);
  if (!fs.existsSync(resolvedInput)) {
    console.error(`Input file not found: ${resolvedInput}`);
    process.exit(1);
  }

  const outDir = process.argv[3]
    ? path.resolve(process.argv[3])
    : fs.mkdtempSync(path.join(os.tmpdir(), "pdf-fidelity-"));
  fs.mkdirSync(outDir, { recursive: true });

  const inputBytes = new Uint8Array(fs.readFileSync(resolvedInput));
  const { pages, background, report } = await importPdf(inputBytes);

  console.log(`=== Fidelity Report: ${path.basename(resolvedInput)} ===`);
  console.log(`Output dir:   ${outDir}`);
  console.log(`designMode:   ${report.designMode}${report.reason ? ` (${report.reason})` : ""}`);
  console.log(`Pages:        ${report.pages}`);
  console.log(`Text blocks:  ${report.textBlocks}`);
  console.log(`Images:       ${report.images}`);

  if (report.fonts.length > 0) {
    console.log("Font mappings:");
    for (const f of report.fonts) {
      console.log(`  ${f.pdfFont} -> ${f.fontKey} (${f.exact ? "exact" : "approx"})`);
    }
  }
  if (report.warnings.length > 0) {
    console.log(`Warnings (${report.warnings.length}):`);
    for (const w of report.warnings) {
      console.log(`  - ${w}`);
    }
  }

  if (!report.designMode) {
    console.log("Importer declined design mode; skipping export and raster comparison.");
    return;
  }

  const bgPath = path.join(outDir, "background.pdf");
  const outPath = path.join(outDir, "exported.pdf");
  const blocksPath = path.join(outDir, "blocks.json");

  fs.writeFileSync(bgPath, background);
  fs.writeFileSync(blocksPath, JSON.stringify({ report, pages }, null, 2));

  const exported = await exportAssetPdf(
    { title: path.basename(resolvedInput, ".pdf"), version: 1, pages },
    background,
  );
  fs.writeFileSync(outPath, exported);

  console.log(`Sizes:        orig=${inputBytes.length} B, bg=${background.length} B, exported=${exported.length} B`);

  console.log("\n--- pdffonts (original) ---");
  console.log(runCommand("pdffonts", [resolvedInput]).trimEnd());
  console.log("\n--- pdffonts (exported) ---");
  console.log(runCommand("pdffonts", [outPath]).trimEnd());

  // Clean old raster files in outDir before rendering.
  for (const name of fs.readdirSync(outDir)) {
    if (/^(orig|out|diff)-\d+\.png$/.test(name)) {
      fs.unlinkSync(path.join(outDir, name));
    }
  }

  execFileSync("pdftoppm", ["-r", String(DPI), "-png", resolvedInput, path.join(outDir, "orig")], {
    stdio: "inherit",
  });
  execFileSync("pdftoppm", ["-r", String(DPI), "-png", outPath, path.join(outDir, "out")], {
    stdio: "inherit",
  });

  const origPages = listRenderedPages(outDir, "orig");
  const outPages = listRenderedPages(outDir, "out");

  if (origPages.length !== outPages.length) {
    console.error(`Page count mismatch after rasterisation: orig=${origPages.length}, out=${outPages.length}`);
    process.exit(1);
  }

  console.log(`\n--- Pixel diff (${DPI} dpi, threshold ${DIFF_THRESHOLD}) ---`);
  let totalPixelsAll = 0;
  let totalStrictAll = 0;
  let totalTolerantAll = 0;

  for (let i = 0; i < origPages.length; i++) {
    const diffPath = path.join(outDir, `diff-${origPages[i].page}.png`);
    const res = await comparePngPair(origPages[i].file, outPages[i].file, diffPath, DIFF_THRESHOLD);
    totalPixelsAll += res.totalPixels;
    totalStrictAll += res.strictDiff;
    totalTolerantAll += res.tolerantDiff;

    const strictPct = ((100 * res.strictDiff) / res.totalPixels).toFixed(3);
    const tolPct = ((100 * res.tolerantDiff) / res.totalPixels).toFixed(3);
    if (res.sizeMismatch) {
      console.log(
        `Page ${origPages[i].page}: SIZE MISMATCH orig=${res.width}x${res.height}, out=${res.outWidth}x${res.outHeight}`,
      );
    } else {
      console.log(
        `Page ${origPages[i].page} (${res.width}x${res.height}): strict ${res.strictDiff} of ${res.totalPixels} px (${strictPct}%), 1px-tolerant ${res.tolerantDiff} px (${tolPct}%)`,
      );
    }
  }

  if (origPages.length > 1) {
    const strictPct = ((100 * totalStrictAll) / totalPixelsAll).toFixed(3);
    const tolPct = ((100 * totalTolerantAll) / totalPixelsAll).toFixed(3);
    console.log(
      `Total (${origPages.length} pages): strict ${totalStrictAll} of ${totalPixelsAll} px (${strictPct}%), 1px-tolerant ${totalTolerantAll} px (${tolPct}%)`,
    );
  }
}

try {
  await main();
} finally {
  unregister();
}

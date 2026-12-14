import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts, degrees, rgb } from "@pdfme/pdf-lib";
import * as fontkit from "fontkit";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { MAX_OCR_PAGES, detectScannedPages, isOcrAvailable, ocrPdf } from "./ocr.ts";

async function loadNotoSans(): Promise<Uint8Array> {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return new Uint8Array(await fsp.readFile(path.resolve(dir, "../fonts/NotoSans-Regular.ttf")));
}

async function createImageOnlyPdfFromDrawing(
  draw: (page: ReturnType<PDFDocument["addPage"]>, font: Awaited<ReturnType<PDFDocument["embedFont"]>>) => void,
  opts?: { width?: number; height?: number; pdfPageRotation?: 0 | 90 | 180 | 270 },
): Promise<Uint8Array> {
  const width = opts?.width ?? 595;
  const height = opts?.height ?? 842;

  const srcDoc = await PDFDocument.create();
  srcDoc.registerFontkit(fontkit as unknown as Parameters<PDFDocument["registerFontkit"]>[0]);
  const font = await srcDoc.embedFont(await loadNotoSans(), { subset: true });
  const srcPage = srcDoc.addPage([width, height]);
  srcPage.drawRectangle({ x: 0, y: 0, width, height, color: rgb(1, 1, 1) });
  draw(srcPage, font);
  if (opts?.pdfPageRotation) {
    srcPage.setRotation(degrees(opts.pdfPageRotation));
  }
  const srcBytes = await srcDoc.save();

  const tempDir = await fsp.mkdtemp(path.join(tmpdir(), "ocr-test-gen-"));
  try {
    const srcPath = path.join(tempDir, "src.pdf");
    const pngPrefix = path.join(tempDir, "raster");
    await fsp.writeFile(srcPath, srcBytes);
    execFileSync("pdftoppm", ["-png", "-r", "200", "-f", "1", "-l", "1", "-singlefile", srcPath, pngPrefix]);
    const pngBytes = new Uint8Array(await fsp.readFile(`${pngPrefix}.png`));

    const scanDoc = await PDFDocument.create();
    const embeddedPng = await scanDoc.embedPng(pngBytes);
    const outW = opts?.pdfPageRotation === 90 || opts?.pdfPageRotation === 270 ? height : width;
    const outH = opts?.pdfPageRotation === 90 || opts?.pdfPageRotation === 270 ? width : height;
    const scanPage = scanDoc.addPage([outW, outH]);
    scanPage.drawImage(embeddedPng, { x: 0, y: 0, width: outW, height: outH });
    return await scanDoc.save();
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
}

async function readPdfTextItems(bytes: Uint8Array, pageNum = 1): Promise<{
  items: string[];
  fullText: string;
  rotation: number;
  hasImageOp: boolean;
}> {
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(pageNum);
    const content = await page.getTextContent();
    const items = content.items
      .map((item) => ("str" in item ? item.str.trim() : ""))
      .filter((s) => s.length > 0);
    const ops = await page.getOperatorList();
    const hasImageOp = ops.fnArray.includes(pdfjs.OPS.paintImageXObject);
    return {
      items,
      fullText: items.join("\n"),
      rotation: page.rotate,
      hasImageOp,
    };
  } finally {
    await task.destroy().catch(() => {});
  }
}

test("isOcrAvailable reports tesseract, pdftoppm, and installed languages", async () => {
  const avail = await isOcrAvailable();
  assert.equal(avail.available, true);
  assert.equal(avail.pdftoppm, true);
  assert.ok(avail.tesseractVersion && avail.tesseractVersion.length > 0);
  assert.ok(avail.languages.includes("eng"));
  assert.ok(avail.languages.includes("deu"));
});

test("detectScannedPages and ocrPdf handle German umlauts, two-column layout, and idempotency", async () => {
  const scannedPdf = await createImageOnlyPdfFromDrawing((page, font) => {
    page.drawText("Invoice Summary Report", { x: 56, y: 760, size: 22, font, color: rgb(0, 0, 0) });
    page.drawText("Übersicht € 1.250,00 für Größe und Währung", {
      x: 56,
      y: 715,
      size: 16,
      font,
      color: rgb(0, 0, 0),
    });

    // Two distinct columns separated by a wide gutter at the same baseline
    page.drawText("Left Column Alpha", { x: 56, y: 650, size: 14, font, color: rgb(0, 0, 0) });
    page.drawText("Right Column Beta", { x: 350, y: 650, size: 14, font, color: rgb(0, 0, 0) });

    page.drawText("Customer Street Address", { x: 56, y: 615, size: 14, font, color: rgb(0, 0, 0) });
    page.drawText("Straße München 42", { x: 350, y: 615, size: 14, font, color: rgb(0, 0, 0) });
  });

  const before = await detectScannedPages(scannedPdf);
  assert.equal(before.totalPages, 1);
  assert.deepEqual(before.scannedPages, [1]);
  assert.deepEqual(before.digitalPages, []);

  const firstRun = await ocrPdf(scannedPdf);
  assert.deepEqual(firstRun.pagesProcessed, [1]);
  assert.deepEqual(firstRun.pagesSkipped, []);
  assert.equal(firstRun.language, "eng+deu");
  assert.ok(firstRun.totalWords > 0, `expected totalWords > 0, got ${firstRun.totalWords}`);
  assert.ok(
    firstRun.averageConfidence > 70,
    `expected averageConfidence > 70, got ${firstRun.averageConfidence}`,
  );

  const extracted = await readPdfTextItems(firstRun.bytes, 1);
  assert.equal(extracted.hasImageOp, true, "original scanned raster image must remain intact");
  assert.match(extracted.fullText, /Invoice Summary Report/);
  assert.match(extracted.fullText, /[ÜU]bersicht/);
  assert.match(extracted.fullText, /€\s*1\.250,00/);
  assert.match(extracted.fullText, /Größe/);
  assert.match(extracted.fullText, /Währung/);
  assert.match(extracted.fullText, /Straße/);
  assert.match(extracted.fullText, /München/);

  // Verify line segments are NOT shattered into single-word fragments and columns are separated cleanly
  assert.ok(
    extracted.items.some((item) => item.includes("Left Column Alpha") && !item.includes("Right Column Beta")),
    `expected left column segment intact and separated from right column, got: ${JSON.stringify(extracted.items)}`,
  );
  assert.ok(
    extracted.items.some((item) => item.includes("Right Column Beta") && !item.includes("Left Column Alpha")),
    `expected right column segment intact and separated from left column, got: ${JSON.stringify(extracted.items)}`,
  );

  // Reading order: header comes before columns
  const headerIdx = extracted.items.findIndex((item) => item.includes("Invoice Summary"));
  const colIdx = extracted.items.findIndex((item) => item.includes("Left Column Alpha"));
  assert.ok(headerIdx >= 0 && colIdx > headerIdx, "expected header before body lines in reading order");

  // Second run without force should detect the page as digital and skip it
  const after = await detectScannedPages(firstRun.bytes);
  assert.deepEqual(after.scannedPages, []);
  assert.deepEqual(after.digitalPages, [1]);

  const secondRun = await ocrPdf(firstRun.bytes);
  assert.deepEqual(secondRun.pagesProcessed, []);
  assert.deepEqual(secondRun.pagesSkipped, [1]);
  assert.equal(secondRun.totalWords, 0);

  // Third run with force: true should re-process the page
  const forcedRun = await ocrPdf(firstRun.bytes, { force: true });
  assert.deepEqual(forcedRun.pagesProcessed, [1]);
  assert.deepEqual(forcedRun.pagesSkipped, []);
  assert.ok(forcedRun.totalWords > 0);
});

test("ocrPdf skips digital pages in mixed PDF and handles concurrent jobs", async () => {
  const scannedSingle = await createImageOnlyPdfFromDrawing((page, font) => {
    page.drawText("Scanned Attachment Page Two", { x: 64, y: 740, size: 18, font, color: rgb(0, 0, 0) });
  });

  const mixedDoc = await PDFDocument.create();
  const stdFont = await mixedDoc.embedFont(StandardFonts.Helvetica);
  const digitalPage = mixedDoc.addPage([595, 842]);
  digitalPage.drawText("This is already a searchable digital PDF page with plenty of text.", {
    x: 64,
    y: 740,
    size: 14,
    font: stdFont,
  });
  const scanSrc = await PDFDocument.load(scannedSingle);
  const [copiedScanPage] = await mixedDoc.copyPages(scanSrc, [0]);
  mixedDoc.addPage(copiedScanPage!);
  const mixedBytes = await mixedDoc.save();

  const detection = await detectScannedPages(mixedBytes);
  assert.equal(detection.totalPages, 2);
  assert.deepEqual(detection.digitalPages, [1]);
  assert.deepEqual(detection.scannedPages, [2]);

  // Run 3 concurrent OCR jobs to exercise the max-2 concurrency semaphore
  const [res1, res2, res3] = await Promise.all([
    ocrPdf(mixedBytes, { lang: "eng" }),
    ocrPdf(mixedBytes, { lang: "eng" }),
    ocrPdf(mixedBytes, { lang: "eng", pages: [2] }),
  ]);

  assert.deepEqual(res1.pagesProcessed, [2]);
  assert.deepEqual(res1.pagesSkipped, [1]);
  assert.deepEqual(res2.pagesProcessed, [2]);
  assert.deepEqual(res3.pagesProcessed, [2]);
  assert.deepEqual(res3.pagesSkipped, []);

  const page2Text = await readPdfTextItems(res1.bytes, 2);
  assert.match(page2Text.fullText, /Scanned Attachment Page Two/);
});

test("ocrPdf auto-rotates 90-degree sideways scanned page into upright orientation", async () => {
  const sidewaysScan = await createImageOnlyPdfFromDrawing(
    (page, font) => {
      for (let i = 0; i < 6; i++) {
        page.drawText(`Quarterly Financial Statement Row ${i + 1}`, {
          x: 64,
          y: 740 - i * 48,
          size: 18,
          font,
          color: rgb(0, 0, 0),
        });
      }
    },
    { pdfPageRotation: 90 },
  );

  const result = await ocrPdf(sidewaysScan, { lang: "eng", autoRotate: true });
  assert.deepEqual(result.pagesProcessed, [1]);
  assert.ok(result.totalWords >= 10, `expected >= 10 words, got ${result.totalWords}`);
  assert.ok(result.averageConfidence > 70, `expected > 70 conf, got ${result.averageConfidence}`);

  const extracted = await readPdfTextItems(result.bytes, 1);
  assert.equal(extracted.rotation, 270, "90° CW sideways scan should be corrected by 270° CW rotation");
  assert.match(extracted.fullText, /Quarterly Financial Statement Row 1/);
});

test("ocrPdf validates MAX_OCR_PAGES cap and rejects invalid languages", async () => {
  const bigDoc = await PDFDocument.create();
  const font = await bigDoc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < MAX_OCR_PAGES + 1; i++) {
    const page = bigDoc.addPage([200, 200]);
    page.drawText(`${i + 1}`, { x: 20, y: 100, size: 12, font });
  }
  const bigBytes = await bigDoc.save();

  await assert.rejects(
    () => ocrPdf(bigBytes),
    (err: unknown) =>
      err instanceof Error && /25/.test(err.message) && /pages/i.test(err.message),
  );

  await assert.rejects(
    () => ocrPdf(bigBytes, { pages: Array.from({ length: MAX_OCR_PAGES + 1 }, (_, i) => i + 1) }),
    (err: unknown) => err instanceof Error && /25/.test(err.message),
  );

  await assert.rejects(
    () => ocrPdf(bigBytes, { pages: [1], lang: "eng; rm -rf /" }),
    (err: unknown) => err instanceof Error && /Invalid OCR language/i.test(err.message),
  );

  await assert.rejects(
    () => ocrPdf(bigBytes, { pages: [1], lang: "zzz" }),
    (err: unknown) => err instanceof Error && /not installed/i.test(err.message),
  );
});

test("ocrPdf names the engine that produced the text and agrees with isOcrAvailable", async () => {
  const pdf = await createImageOnlyPdfFromDrawing((page, font) => {
    page.drawText("Engine reporting sample text", { x: 64, y: 740, size: 18, font, color: rgb(0, 0, 0) });
  });
  const avail = await isOcrAvailable();
  assert.ok(avail.engine === "ppocr" || avail.engine === "tesseract");
  const res = await ocrPdf(pdf);
  assert.equal(res.engine, avail.engine);
  assert.equal(res.pagesNotProcessed, undefined);
  assert.match((await readPdfTextItems(res.bytes, 1)).fullText, /Engine reporting sample text/);
  if (avail.engine === "ppocr") {
    const withLang = await ocrPdf(pdf, { lang: "eng" });
    assert.ok(withLang.warnings.some((w) => /ignores it/.test(w)), "lang is documented as Tesseract-only");
  }
});

test("without model files OCR falls back to Tesseract and the warning says so", async () => {
  const emptyDir = await fsp.mkdtemp(path.join(tmpdir(), "ocr-no-models-"));
  const previous = process.env.OCR_MODELS_DIR;
  process.env.OCR_MODELS_DIR = emptyDir;
  try {
    const avail = await isOcrAvailable();
    assert.equal(avail.available, true);
    assert.equal(avail.engine, "tesseract");
    assert.match(avail.ppocrUnavailableReason ?? "", /missing/);

    const pdf = await createImageOnlyPdfFromDrawing((page, font) => {
      page.drawText("Fallback engine sample text", { x: 64, y: 740, size: 18, font, color: rgb(0, 0, 0) });
    });
    const res = await ocrPdf(pdf, { lang: "eng" });
    assert.equal(res.engine, "tesseract");
    assert.equal(res.language, "eng");
    assert.ok(res.warnings.some((w) => /Tesseract fallback/.test(w) && /PP-OCR is unavailable/.test(w)), res.warnings.join("|"));
    assert.match((await readPdfTextItems(res.bytes, 1)).fullText, /Fallback engine sample text/);
  } finally {
    if (previous === undefined) delete process.env.OCR_MODELS_DIR;
    else process.env.OCR_MODELS_DIR = previous;
    await fsp.rm(emptyDir, { recursive: true, force: true });
  }
});

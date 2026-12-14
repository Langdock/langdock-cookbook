import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  beginText,
  degrees,
  endText,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setFontAndSize,
  setTextMatrix,
  setTextRenderingMode,
  showText,
  StandardFonts,
  TextRenderingMode,
} from "@pdfme/pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import sharp from "sharp";
import { importPdf } from "./pdf-import.ts";
import type { ImageBlock, TextBlock } from "./types.ts";

const FIXTURE_PATH = fileURLToPath(new URL("../../test/fixtures/sample-onepager.pdf", import.meta.url));

async function inspectPdfWithPdfjs(bytes: Uint8Array): Promise<{
  numPages: number;
  pageTexts: string[];
  imageOps: number[];
}> {
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  try {
    const pageTexts: string[] = [];
    const imageOps: number[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      const text = tc.items
        .map((it) => ("str" in it ? it.str : ""))
        .join("")
        .trim();
      pageTexts.push(text);

      const ol = await page.getOperatorList();
      let imgs = 0;
      for (const fn of ol.fnArray) {
        if (
          fn === pdfjs.OPS.paintImageXObject ||
          fn === pdfjs.OPS.paintInlineImageXObject ||
          fn === pdfjs.OPS.paintImageXObjectRepeat
        ) {
          imgs++;
        }
      }
      imageOps.push(imgs);
    }
    return { numPages: doc.numPages, pageTexts, imageOps };
  } finally {
    await task.destroy();
  }
}

test("importPdf imports sample-onepager.pdf with 17 text blocks, 1 JPEG image, and clean background", async () => {
  const bytes = new Uint8Array(fs.readFileSync(FIXTURE_PATH));
  const { pages, background, report } = await importPdf(bytes);

  assert.equal(report.designMode, true);
  assert.equal(report.pages, 1);
  assert.equal(report.textBlocks, 17);
  assert.equal(report.images, 1);
  assert.equal(pages.length, 1);

  const page = pages[0];
  assert.ok(Math.abs(page.width - 210) <= 0.1, `expected width ~210mm, got ${page.width}`);
  assert.ok(Math.abs(page.height - 297) <= 0.1, `expected height ~297mm, got ${page.height}`);

  const textBlocks = page.blocks.filter((b): b is TextBlock => b.type === "text");
  const imageBlocks = page.blocks.filter((b): b is ImageBlock => b.type === "image");
  assert.equal(textBlocks.length, 17);
  assert.equal(imageBlocks.length, 1);

  // Names follow 1-based reading-order contract.
  assert.equal(textBlocks[0].name, "p1-t1");
  assert.equal(textBlocks[16].name, "p1-t17");
  assert.equal(imageBlocks[0].name, "p1-img1");

  // Headline, body paragraph, and 3 bullet blocks.
  assert.equal(textBlocks[0].content, "Laserschneiden neu gedacht");
  assert.equal(textBlocks[0].fontName, "NotoSans-Bold");
  assert.equal(textBlocks[0].fontSize, 26);
  assert.equal(textBlocks[0].fontColor, "#ffffff");

  const bodyBlocks = textBlocks.filter((b) => b.content.includes("aktiven Geschwindigkeitsregler"));
  assert.equal(bodyBlocks.length, 1);
  assert.ok(bodyBlocks[0].content.includes("Das spart Rüstzeit und senkt die Kosten pro Teil."));

  const bullets = textBlocks.filter((b) => b.content.startsWith("•"));
  assert.equal(bullets.length, 3);

  // Text boxes widen into free space to the right (e.g. headline to mirrored margin, table cell "6 kW" has room for "6,5 kW").
  assert.ok(textBlocks[0].width >= 175, `expected widened headline width >=175mm, got ${textBlocks[0].width}`);
  const kwBlock = textBlocks.find((b) => b.content === "6 kW");
  assert.ok(kwBlock && kwBlock.width >= 20, `expected widened "6 kW" cell >=20mm, got ${kwBlock?.width}`);

  // Image is extracted as raw JPEG data URL.
  assert.ok(imageBlocks[0].content.startsWith("data:image/jpeg;base64,"));

  // Exact font mapping for both NotoSans fonts.
  const regularMap = report.fonts.find((f) => f.pdfFont === "NotoSans-Regular");
  const boldMap = report.fonts.find((f) => f.pdfFont === "NotoSans-Bold");
  assert.deepEqual(regularMap, { pdfFont: "NotoSans-Regular", fontKey: "NotoSans-Regular", exact: true });
  assert.deepEqual(boldMap, { pdfFont: "NotoSans-Bold", fontKey: "NotoSans-Bold", exact: true });

  // Background PDF is valid 1-page PDF with 0 text and 0 painted images.
  const bgInfo = await inspectPdfWithPdfjs(background);
  assert.equal(bgInfo.numPages, 1);
  assert.equal(bgInfo.pageTexts[0], "");
  assert.equal(bgInfo.imageOps[0], 0);
});

test("importPdf handles multi-page PDFs with page-scoped block names and standard Helvetica warnings", async () => {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const helvBold = await doc.embedFont(StandardFonts.HelveticaBold);

  const p1 = doc.addPage([595.28, 841.89]);
  p1.drawText("Page One Title", { x: 50, y: 760, size: 20, font: helvBold, color: rgb(0, 0.2, 0.6) });
  p1.drawText("First page body text.", { x: 50, y: 710, size: 11, font: helv, color: rgb(0.1, 0.1, 0.1) });

  const p2 = doc.addPage([595.28, 841.89]);
  p2.drawText("Page Two Heading", { x: 50, y: 760, size: 18, font: helvBold, color: rgb(0, 0, 0) });
  p2.drawText("Second page content line.", { x: 50, y: 710, size: 11, font: helv, color: rgb(0.2, 0.2, 0.2) });

  const bytes = await doc.save();
  const { pages, background, report } = await importPdf(bytes);

  assert.equal(report.designMode, true);
  assert.equal(report.pages, 2);
  assert.equal(pages.length, 2);
  assert.equal(report.textBlocks, 4);
  assert.equal(report.images, 0);

  const p1Texts = pages[0].blocks.filter((b): b is TextBlock => b.type === "text");
  const p2Texts = pages[1].blocks.filter((b): b is TextBlock => b.type === "text");
  assert.deepEqual(
    p1Texts.map((b) => [b.name, b.content]),
    [
      ["p1-t1", "Page One Title"],
      ["p1-t2", "First page body text."],
    ],
  );
  assert.deepEqual(
    p2Texts.map((b) => [b.name, b.content]),
    [
      ["p2-t1", "Page Two Heading"],
      ["p2-t2", "Second page content line."],
    ],
  );

  // Helvetica / Helvetica-Bold mapped approximately with warnings.
  const hReg = report.fonts.find((f) => f.pdfFont === "Helvetica");
  const hBold = report.fonts.find((f) => f.pdfFont === "Helvetica-Bold");
  assert.deepEqual(hReg, { pdfFont: "Helvetica", fontKey: "NotoSans-Regular", exact: false });
  assert.deepEqual(hBold, { pdfFont: "Helvetica-Bold", fontKey: "NotoSans-Bold", exact: false });
  assert.ok(report.warnings.some((w) => w.includes("Helvetica")));

  // Background retains 2 pages and 0 text.
  const bgInfo = await inspectPdfWithPdfjs(background);
  assert.equal(bgInfo.numPages, 2);
  assert.deepEqual(bgInfo.pageTexts, ["", ""]);
});

test("importPdf imports Flate/PNG images (including alpha SMask) as PNG blocks and strips them from background", async () => {
  // Build a small 40x30 RGBA PNG with sharp and embed it in a PDF (pdf-lib stores PNG as Flate RGB + SMask).
  const rgbaPng = await sharp({
    create: { width: 40, height: 30, channels: 4, background: { r: 0, g: 120, b: 220, alpha: 0.75 } },
  })
    .png()
    .toBuffer();

  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const embedded = await doc.embedPng(rgbaPng);
  page.drawText("PNG Test", { x: 50, y: 760, size: 16, font: helv });
  page.drawImage(embedded, { x: 50, y: 600, width: 120, height: 90 });

  const bytes = await doc.save();
  const { pages, background, report } = await importPdf(bytes);

  assert.equal(report.designMode, true);
  assert.equal(report.textBlocks, 1);
  assert.equal(report.images, 1);

  const imgBlock = pages[0].blocks.find((b): b is ImageBlock => b.type === "image");
  assert.ok(imgBlock);
  assert.equal(imgBlock.name, "p1-img1");
  assert.ok(imgBlock.content.startsWith("data:image/png;base64,"));

  const decodedBytes = Buffer.from(imgBlock.content.split(",")[1], "base64");
  const meta = await sharp(decodedBytes).metadata();
  assert.equal(meta.width, 40);
  assert.equal(meta.height, 30);

  const bgInfo = await inspectPdfWithPdfjs(background);
  assert.equal(bgInfo.imageOps[0], 0);
  assert.equal(bgInfo.pageTexts[0], "");
});

test("importPdf returns designMode=false for blank/vector-only, rotated, or corrupt PDFs, and throws for non-PDF bytes", async () => {
  // Blank / vector-only PDF
  const blankDoc = await PDFDocument.create();
  const blankPage = blankDoc.addPage([595.28, 841.89]);
  blankPage.drawRectangle({ x: 20, y: 20, width: 100, height: 40, color: rgb(0.2, 0.4, 0.8) });
  const blankRes = await importPdf(await blankDoc.save());
  assert.equal(blankRes.report.designMode, false);
  assert.ok(blankRes.report.reason && blankRes.report.reason.length > 0);
  assert.deepEqual(blankRes.pages, []);

  // Rotated page PDF
  const rotDoc = await PDFDocument.create();
  const rotPage = rotDoc.addPage([595.28, 841.89]);
  rotPage.setRotation(degrees(90));
  const helv = await rotDoc.embedFont(StandardFonts.Helvetica);
  rotPage.drawText("Rotated Page", { x: 50, y: 700, size: 14, font: helv });
  const rotRes = await importPdf(await rotDoc.save());
  assert.equal(rotRes.report.designMode, false);
  assert.match(rotRes.report.reason ?? "", /rotation/i);

  // Truncated / malformed PDF (starts with %PDF- so does not throw, returns designMode=false)
  const corruptBytes = new TextEncoder().encode("%PDF-1.7\n%corrupted-body-without-xref");
  const corruptRes = await importPdf(corruptBytes);
  assert.equal(corruptRes.report.designMode, false);
  assert.ok(corruptRes.report.reason && corruptRes.report.reason.length > 0);

  // Non-PDF bytes -> must throw
  await assert.rejects(() => importPdf(new TextEncoder().encode("not a pdf at all")), /not a valid PDF/i);
});

test("importPdf ignores invisible Tr=3 OCR text while keeping visible text and preserving Tr=3 in background", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  const helv = await doc.embedFont(StandardFonts.Helvetica);

  // Visible text
  page.drawText("Visible Heading", { x: 50, y: 760, size: 18, font: helv, color: rgb(0, 0, 0) });

  // Invisible OCR text (Tr = 3)
  const fontKey = page.node.newFontDictionary(helv.name, helv.ref);
  page.pushOperators(
    pushGraphicsState(),
    beginText(),
    setTextRenderingMode(TextRenderingMode.Invisible),
    setFontAndSize(fontKey, 12),
    setTextMatrix(1, 0, 0, 1, 50, 700),
    showText(helv.encodeText("Hidden OCR layer")),
    endText(),
    popGraphicsState(),
  );

  const bytes = await doc.save();
  const { pages, background, report } = await importPdf(bytes);

  assert.equal(report.designMode, true);
  assert.equal(report.textBlocks, 1);
  const textBlocks = pages[0].blocks.filter((b): b is TextBlock => b.type === "text");
  assert.equal(textBlocks.length, 1);
  assert.equal(textBlocks[0].content, "Visible Heading");

  const bgInfo = await inspectPdfWithPdfjs(background);
  assert.equal(bgInfo.numPages, 1);
  assert.ok(bgInfo.pageTexts[0].includes("Hidden OCR layer"));
  assert.ok(!bgInfo.pageTexts[0].includes("Visible Heading"));
});

test("importPdf falls back to touch-up mode for full-page scanned image PDFs (with or without Tr=3 OCR text)", async () => {
  const scanPng = await sharp({
    create: { width: 200, height: 280, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .png()
    .toBuffer();

  // Case 1: full-page scan image without any text
  const scanOnlyDoc = await PDFDocument.create();
  const p1 = scanOnlyDoc.addPage([595.28, 841.89]);
  const img1 = await scanOnlyDoc.embedPng(scanPng);
  p1.drawImage(img1, { x: 0, y: 0, width: 595.28, height: 841.89 });
  const scanOnlyRes = await importPdf(await scanOnlyDoc.save());
  assert.equal(scanOnlyRes.report.designMode, false);
  assert.match(scanOnlyRes.report.reason ?? "", /scanned image/i);
  assert.deepEqual(scanOnlyRes.pages, []);

  // Case 2: full-page scan image with invisible Tr=3 OCR text layer
  const ocrDoc = await PDFDocument.create();
  const p2 = ocrDoc.addPage([595.28, 841.89]);
  const img2 = await ocrDoc.embedPng(scanPng);
  p2.drawImage(img2, { x: 10, y: 10, width: 575, height: 820 }); // >93% coverage
  const helv = await ocrDoc.embedFont(StandardFonts.Helvetica);
  const fontKey = p2.node.newFontDictionary(helv.name, helv.ref);
  p2.pushOperators(
    pushGraphicsState(),
    beginText(),
    setTextRenderingMode(TextRenderingMode.Invisible),
    setFontAndSize(fontKey, 12),
    setTextMatrix(1, 0, 0, 1, 50, 700),
    showText(helv.encodeText("Scanned OCR text")),
    endText(),
    popGraphicsState(),
  );
  const ocrRes = await importPdf(await ocrDoc.save());
  assert.equal(ocrRes.report.designMode, false);
  assert.match(ocrRes.report.reason ?? "", /scanned image/i);
  assert.deepEqual(ocrRes.pages, []);
});

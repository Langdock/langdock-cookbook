import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, StandardFonts, degrees } from "pdf-lib";
import { compressPdf } from "./pdf-compress.ts";
import { describeIndices, extractPages, mergePdfs, parseRanges, pdfPageCount, splitAfter } from "./pdf-pages.ts";

async function samplePdf(pages: number, label: string, rotateLast = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let index = 0; index < pages; index++) {
    const page = doc.addPage([400, 300]);
    page.drawText(`${label} ${index + 1}`, { x: 20, y: 260, size: 18, font });
    if (rotateLast && index === pages - 1) page.setRotation(degrees(90));
  }
  return doc.save();
}

test("parseRanges handles closed, open and single ranges", () => {
  assert.deepEqual(parseRanges(["1-2", "3", "4-"], 5), [[0, 1], [2], [3, 4]]);
  assert.deepEqual(parseRanges(["1,3-4"], 4), [[0, 2, 3]]);
  assert.throws(() => parseRanges(["0-2"], 5), /outside 1-5/);
  assert.throws(() => parseRanges(["3-2"], 5), /outside/);
  assert.throws(() => parseRanges(["abc"], 5), /Bad page range/);
});

test("splitAfter yields two parts and validates the cut", () => {
  assert.deepEqual(splitAfter(2, 5), [[0, 1], [2, 3, 4]]);
  assert.throws(() => splitAfter(5, 5), /between 1 and 4/);
  assert.throws(() => splitAfter(0, 5), /between 1 and 4/);
});

test("describeIndices compacts runs", () => {
  assert.equal(describeIndices([0, 1, 2]), "1-3");
  assert.equal(describeIndices([0, 2, 3, 6]), "1, 3-4, 7");
  assert.equal(describeIndices([4]), "5");
});

test("mergePdfs keeps every page in order, extractPages picks a subset", async () => {
  const a = await samplePdf(2, "A");
  const b = await samplePdf(3, "B", true);
  const merged = await mergePdfs([a, b], "Merged");
  assert.equal(await pdfPageCount(merged), 5);
  const doc = await PDFDocument.load(merged);
  assert.equal(doc.getPage(4).getRotation().angle, 90, "intrinsic rotation survives the copy");

  const part = await extractPages(merged, [4, 0]);
  const partDoc = await PDFDocument.load(part);
  assert.equal(partDoc.getPageCount(), 2);
  assert.equal(partDoc.getPage(0).getRotation().angle, 90, "order follows the indices");
  await assert.rejects(extractPages(merged, [9]), /No pages selected/);
});

test("compressPdf shrinks a PDF with a large lossless image and keeps the page count", async () => {
  const doc = await PDFDocument.create();
  const sharp = (await import("sharp")).default;
  // A noisy 1800×1200 RGB image stored as PNG (Flate) is the classic heavy case.
  const noise = Buffer.alloc(1800 * 1200 * 3);
  let seed = 0x9e3779b9;
  for (let index = 0; index < noise.length; index++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    noise[index] = seed & 255;
  }
  const png = await sharp(noise, { raw: { width: 1800, height: 1200, channels: 3 } }).png().toBuffer();
  const image = await doc.embedPng(png);
  const page = doc.addPage([600, 400]);
  page.drawImage(image, { x: 0, y: 0, width: 600, height: 400 });
  doc.addPage([600, 400]);
  const input = await doc.save();

  const result = await compressPdf(input, "strong");
  assert.equal(result.images, 1);
  assert.ok(result.after < result.before * 0.5, `expected a big saving, got ${result.before} → ${result.after}`);
  const out = await PDFDocument.load(result.bytes);
  assert.equal(out.getPageCount(), 2);
});

test("compressPdf downsamples an oversized JPEG", async () => {
  const sharp = (await import("sharp")).default;
  const jpeg = await sharp({
    create: { width: 3000, height: 2000, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 40 } },
  })
    .jpeg({ quality: 95 })
    .toBuffer();
  const doc = await PDFDocument.create();
  const image = await doc.embedJpg(jpeg);
  doc.addPage([600, 400]).drawImage(image, { x: 0, y: 0, width: 600, height: 400 });
  const input = await doc.save();

  const result = await compressPdf(input, "medium");
  assert.equal(result.images, 1);
  assert.ok(result.after < result.before * 0.6, `expected a saving, got ${result.before} → ${result.after}`);
  const out = await PDFDocument.load(result.bytes);
  const xobjects = out.getPage(0).node.Resources()?.lookup(PDFName.of("XObject"), PDFDict);
  const ref = xobjects?.entries()[0]?.[1] as PDFRef;
  const stream = out.context.lookup(ref) as PDFRawStream;
  assert.equal((stream.dict.get(PDFName.of("Width")) as PDFNumber).asNumber(), 1600, "longest side capped for medium");
});

test("compressPdf returns the input when nothing can be gained", async () => {
  const input = await samplePdf(1, "Tiny");
  const result = await compressPdf(input, "medium");
  assert.equal(result.images, 0);
  assert.ok(result.after <= result.before);
});

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mock, test } from "node:test";
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, StandardFonts } from "pdf-lib";
import { createApp, isUnmodifiedFromSource } from "../main.ts";
import { compressPdf } from "./pdf-compress.ts";
import { docStore } from "./store.ts";
import { blankPage, defaultComponent, type PdfDoc } from "./types.ts";

async function makeNoisyPng(width: number, height: number, seedInit: number): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  const raw = Buffer.alloc(width * height * 3);
  let seed = seedInit >>> 0;
  for (let i = 0; i < raw.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    raw[i] = seed & 255;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

async function makeHeavyJpeg(width: number, height: number, mean = 128): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: "#808080",
      noise: { type: "gaussian", mean, sigma: 45 },
    },
  })
    .jpeg({ quality: 96 })
    .toBuffer();
}

async function makeCompactTextPdf(pages = 1, label = "Compact"): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([400, 300]);
    page.drawText(`${label} ${i + 1}`, { x: 20, y: 260, size: 16, font });
  }
  return doc.save({ useObjectStreams: true });
}

test("compressPdf processes many images concurrently across levels and isolates corrupt streams", async () => {
  const doc = await PDFDocument.create();

  // Embed 8 distinct heavy images (6 PNGs + 2 oversized JPEGs) across 4 pages.
  for (let i = 0; i < 6; i++) {
    const png = await makeNoisyPng(1200, 900, 0x12345678 + i * 997);
    const img = await doc.embedPng(png);
    const page = doc.addPage([600, 450]);
    page.drawImage(img, { x: 0, y: 0, width: 600, height: 450 });
  }
  for (let i = 0; i < 2; i++) {
    const jpeg = await makeHeavyJpeg(2600, 1800, 100 + i * 30);
    const img = await doc.embedJpg(jpeg);
    const page = doc.addPage([600, 450]);
    page.drawImage(img, { x: 0, y: 0, width: 600, height: 450 });
  }

  // Also attach a corrupt DCTDecode image stream (> 4 KB) to verify per-image error isolation.
  const corruptBytes = new Uint8Array(6 * 1024);
  corruptBytes.fill(0xab);
  const corruptDict = doc.context.obj({
    Type: "XObject",
    Subtype: "Image",
    Width: 2000,
    Height: 2000,
    BitsPerComponent: 8,
    ColorSpace: "DeviceRGB",
    Filter: "DCTDecode",
  });
  const corruptRef = doc.context.register(PDFRawStream.of(corruptDict, corruptBytes));
  const p0Resources = doc.getPage(0).node.Resources();
  const xobj = p0Resources?.lookup(PDFName.of("XObject"), PDFDict);
  xobj?.set(PDFName.of("CorruptImg"), corruptRef);

  const input = await doc.save();

  const warnMock = mock.method(console, "warn", () => {});
  try {
    const medium = await compressPdf(input, "medium");
    assert.equal(medium.images, 8, "all 8 valid images should be re-encoded concurrently");
    assert.ok(medium.after < medium.before * 0.5, `expected major savings, got ${medium.before} -> ${medium.after}`);
    assert.ok(
      warnMock.mock.calls.some((c) => String(c.arguments[0]).includes("Skipping image")),
      "corrupt image should be skipped with a warning instead of failing compression",
    );

    const outDoc = await PDFDocument.load(medium.bytes);
    assert.equal(outDoc.getPageCount(), 8);
    // Check oversized JPEG page (page index 6) was capped to 1600px on medium
    const jpegXObjs = outDoc.getPage(6).node.Resources()?.lookup(PDFName.of("XObject"), PDFDict);
    const jpegRef = jpegXObjs?.entries()[0]?.[1] as PDFRef;
    const jpegStream = outDoc.context.lookup(jpegRef) as PDFRawStream;
    assert.equal((jpegStream.dict.get(PDFName.of("Width")) as PDFNumber).asNumber(), 1600);

    // Also test light (maxSide 2400) and strong (maxSide 1000, mozjpeg: true)
    const light = await compressPdf(input, "light");
    assert.equal(light.images, 8);
    const lightDoc = await PDFDocument.load(light.bytes);
    const lightJpegRef = lightDoc.getPage(6).node.Resources()?.lookup(PDFName.of("XObject"), PDFDict)?.entries()[0]?.[1] as PDFRef;
    const lightStream = lightDoc.context.lookup(lightJpegRef) as PDFRawStream;
    assert.equal((lightStream.dict.get(PDFName.of("Width")) as PDFNumber).asNumber(), 2400);

    const strong = await compressPdf(input, "strong");
    assert.equal(strong.images, 8);
    assert.ok(strong.after < medium.after, "strong compression should produce smaller output than medium");
    const strongDoc = await PDFDocument.load(strong.bytes);
    const strongJpegRef = strongDoc.getPage(6).node.Resources()?.lookup(PDFName.of("XObject"), PDFDict)?.entries()[0]?.[1] as PDFRef;
    const strongStream = strongDoc.context.lookup(strongJpegRef) as PDFRawStream;
    assert.equal((strongStream.dict.get(PDFName.of("Width")) as PDFNumber).asNumber(), 1000);
  } finally {
    warnMock.mock.restore();
  }
});

test("isUnmodifiedFromSource detects unmodified docs and rejects any edit", async () => {
  const twoPageBytes = await makeCompactTextPdf(2, "Check");
  const baseDoc = await docStore.createFromPdf(twoPageBytes, "check.pdf", "user");

  assert.equal(await isUnmodifiedFromSource(baseDoc, twoPageBytes), true);
  assert.equal(await isUnmodifiedFromSource(baseDoc, undefined), false);
  assert.equal(await isUnmodifiedFromSource(baseDoc, new Uint8Array()), false);

  // Deleted trailing page
  const deletedPageDoc: PdfDoc = { ...baseDoc, pages: [baseDoc.pages[0]!] };
  assert.equal(await isUnmodifiedFromSource(deletedPageDoc, twoPageBytes), false);

  // Reordered pages
  const reorderedDoc: PdfDoc = { ...baseDoc, pages: [baseDoc.pages[1]!, baseDoc.pages[0]!] };
  assert.equal(await isUnmodifiedFromSource(reorderedDoc, twoPageBytes), false);

  // Added blank page
  const addedPageDoc: PdfDoc = { ...baseDoc, pages: [...baseDoc.pages, blankPage()] };
  assert.equal(await isUnmodifiedFromSource(addedPageDoc, twoPageBytes), false);

  // Rotated page
  const rotatedDoc: PdfDoc = structuredClone(baseDoc);
  rotatedDoc.pages[0]!.rotation = 90;
  assert.equal(await isUnmodifiedFromSource(rotatedDoc, twoPageBytes), false);

  // Cropped page
  const croppedDoc: PdfDoc = structuredClone(baseDoc);
  croppedDoc.pages[1]!.cropBox = { x: 10, y: 10, width: 100, height: 100 };
  assert.equal(await isUnmodifiedFromSource(croppedDoc, twoPageBytes), false);

  // Added component
  const withCompDoc: PdfDoc = structuredClone(baseDoc);
  withCompDoc.pages[0]!.components.push(defaultComponent("text", 20, 20));
  assert.equal(await isUnmodifiedFromSource(withCompDoc, twoPageBytes), false);

  // Watermark / headerFooter / metadata / formValues / flattenForms
  assert.equal(await isUnmodifiedFromSource({ ...baseDoc, watermark: { text: "DRAFT" } }, twoPageBytes), false);
  assert.equal(await isUnmodifiedFromSource({ ...baseDoc, headerFooter: { pageNumbers: true } }, twoPageBytes), false);
  assert.equal(await isUnmodifiedFromSource({ ...baseDoc, headerFooter: { headerLeft: "Confidential" } }, twoPageBytes), false);
  assert.equal(await isUnmodifiedFromSource({ ...baseDoc, metadata: { author: "Alice" } }, twoPageBytes), false);
  assert.equal(await isUnmodifiedFromSource({ ...baseDoc, formValues: { name: "Bob" } }, twoPageBytes), false);
  assert.equal(await isUnmodifiedFromSource({ ...baseDoc, flattenForms: true }, twoPageBytes), false);
});

test("POST /api/docs/:id/compress skips createFromPdf on already-compact docs and handles unmodified vs modified paths", async () => {
  const app = createApp();
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Already-compact PDF: skips docStore.createFromPdf and returns existing doc + working downloadUrl
    const compactBytes = await makeCompactTextPdf(1, "Already Compact");
    const uploadCompact = await fetch(`${baseUrl}/api/docs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "compact.pdf", pdfBase64: Buffer.from(compactBytes).toString("base64") }),
    });
    assert.equal(uploadCompact.status, 200);
    const compactDoc = (await uploadCompact.json()) as PdfDoc;

    const createSpy = mock.method(docStore, "createFromPdf");
    try {
      const compactRes = await fetch(`${baseUrl}/api/docs/${compactDoc.id}/compress`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc: compactDoc, baseVersion: compactDoc.version, level: "medium" }),
      });
      assert.equal(compactRes.status, 200);
      const compactBody = (await compactRes.json()) as {
        doc: PdfDoc;
        before: number;
        after: number;
        images: number;
        summary: string;
        downloadUrl: string;
      };
      assert.equal(createSpy.mock.callCount(), 0, "createFromPdf must be skipped when already compact");
      assert.equal(compactBody.doc.id, compactDoc.id, "should return the existing doc id");
      assert.ok(compactBody.after >= compactBody.before * 0.99);
      assert.match(compactBody.summary, /^Already compact/);
      const dlRes = await fetch(compactBody.downloadUrl);
      assert.equal(dlRes.status, 200);
      const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
      assert.equal(Buffer.from(dlBytes.subarray(0, 5)).toString("latin1"), "%PDF-");
    } finally {
      createSpy.mock.restore();
    }

    // 2. Heavy unmodified 2-page PDF: takes direct source path and produces smaller compressed doc
    const heavyPdf = await PDFDocument.create();
    for (let i = 0; i < 2; i++) {
      const png = await makeNoisyPng(1400, 1000, 0xabcdef01 + i * 313);
      const img = await heavyPdf.embedPng(png);
      heavyPdf.addPage([600, 450]).drawImage(img, { x: 0, y: 0, width: 600, height: 450 });
    }
    const heavyBytes = await heavyPdf.save();

    const uploadHeavy = await fetch(`${baseUrl}/api/docs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "heavy.pdf", pdfBase64: Buffer.from(heavyBytes).toString("base64") }),
    });
    assert.equal(uploadHeavy.status, 200);
    const heavyDoc = (await uploadHeavy.json()) as PdfDoc;

    const unmodRes = await fetch(`${baseUrl}/api/docs/${heavyDoc.id}/compress`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ doc: heavyDoc, baseVersion: heavyDoc.version, level: "medium" }),
    });
    assert.equal(unmodRes.status, 200);
    const unmodBody = (await unmodRes.json()) as {
      doc: PdfDoc;
      before: number;
      after: number;
      images: number;
      summary: string;
      downloadUrl: string;
    };
    assert.notEqual(unmodBody.doc.id, heavyDoc.id);
    assert.equal(unmodBody.doc.pages.length, 2);
    assert.equal(unmodBody.images, 2);
    assert.ok(unmodBody.after < unmodBody.before * 0.5);
    assert.match(unmodBody.summary, /smaller\)$/);

    // 3. Modified doc (page 2 deleted): must go through docToPdf so compressed output has 1 page
    const modifiedDoc: PdfDoc = {
      ...structuredClone(heavyDoc),
      pages: [structuredClone(heavyDoc.pages[0]!)],
    };
    const modRes = await fetch(`${baseUrl}/api/docs/${heavyDoc.id}/compress`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ doc: modifiedDoc, baseVersion: modifiedDoc.version, level: "strong" }),
    });
    assert.equal(modRes.status, 200);
    const modBody = (await modRes.json()) as {
      doc: PdfDoc;
      before: number;
      after: number;
      images: number;
      downloadUrl: string;
    };
    assert.notEqual(modBody.doc.id, heavyDoc.id);
    assert.equal(modBody.doc.pages.length, 1, "page deletion must be preserved via docToPdf");
    assert.equal(modBody.images, 1);
  } finally {
    server.close();
  }
});

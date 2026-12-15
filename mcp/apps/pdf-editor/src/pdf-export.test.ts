import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFString, StandardFonts, decodePDFRawStream, degrees } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { docToPdf, exportPdf, hasRedactions } from "./pdf-export.ts";
import { blankPage, defaultComponent, emptyDoc, type PdfDoc, type Rotation } from "./types.ts";

async function makeSourcePdf(rotations: Rotation[] = [0, 90, 180, 270]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  rotations.forEach((rot, idx) => {
    const page = doc.addPage([600, 400]);
    page.drawText(`Page ${idx + 1}`, { x: 40, y: 340, size: 16, font });
    if (rot) page.setRotation(degrees(rot));
  });
  return doc.save();
}

function pageContentText(doc: PDFDocument, pageIndex: number): string {
  const page = doc.getPage(pageIndex);
  const contents = page.node.get(PDFName.of("Contents"));
  const refs: PDFRef[] = [];
  if (contents instanceof PDFRef) {
    refs.push(contents);
  } else if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const item = contents.get(i);
      if (item instanceof PDFRef) refs.push(item);
    }
  }
  const chunks: string[] = [];
  for (const ref of refs) {
    const obj = doc.context.lookup(ref);
    if (obj instanceof PDFRawStream) {
      const decoded = decodePDFRawStream(obj).decode();
      chunks.push(Buffer.from(decoded).toString("latin1"));
    }
  }
  return chunks.join("\n");
}

test("exportPdf is an alias for docToPdf", () => {
  assert.equal(exportPdf, docToPdf);
});

test("docToPdf succeeds without watermark or with empty/whitespace watermark", async () => {
  const baseDoc = emptyDoc("No Watermark");

  const bytesUndefined = await docToPdf(baseDoc);
  const pdfUndefined = await PDFDocument.load(bytesUndefined);
  assert.equal(pdfUndefined.getPageCount(), 1);
  assert.equal(pageContentText(pdfUndefined, 0).trim(), "");

  const docNull: PdfDoc = { ...baseDoc, watermark: null };
  const bytesNull = await exportPdf(docNull);
  const pdfNull = await PDFDocument.load(bytesNull);
  assert.equal(pdfNull.getPageCount(), 1);
  assert.equal(pageContentText(pdfNull, 0).trim(), "");

  const docBlankText: PdfDoc = { ...baseDoc, watermark: { text: "   \n  ", opacity: 0.2, fontSize: 48 } };
  const bytesBlankText = await docToPdf(docBlankText);
  const pdfBlankText = await PDFDocument.load(bytesBlankText);
  assert.equal(pdfBlankText.getPageCount(), 1);
  assert.equal(pageContentText(pdfBlankText, 0).trim(), "");
});

test("docToPdf skips drawing when watermark opacity is 0", async () => {
  const doc: PdfDoc = {
    ...emptyDoc("Zero Opacity"),
    watermark: { text: "HIDDEN", opacity: 0 },
  };
  const bytes = await docToPdf(doc);
  const loaded = await PDFDocument.load(bytes);
  assert.equal(loaded.getPageCount(), 1);
  assert.equal(pageContentText(loaded, 0).trim(), "");
});

test("docToPdf draws watermark with defaults and custom options across blank and rotated source pages", async () => {
  const source = await makeSourcePdf([0, 90, 180, 270]);
  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    title: "Watermarked",
    source: "user",
    updatedAt: new Date().toISOString(),
    pages: [
      { id: "p1", name: "Page 1", sourceIndex: 0, width: 600, height: 400, rotation: 0, background: "#ffffff", components: [] },
      { id: "p2", name: "Page 2", sourceIndex: 1, width: 400, height: 600, rotation: 0, background: "#ffffff", components: [] },
      { id: "p3", name: "Page 3", sourceIndex: 2, width: 600, height: 400, rotation: 0, background: "#ffffff", components: [] },
      { id: "p4", name: "Page 4", sourceIndex: 3, width: 400, height: 600, rotation: 0, background: "#ffffff", components: [] },
      { id: "p5", name: "Page 5", sourceIndex: 0, width: 400, height: 600, rotation: 90, background: "#ffffff", components: [] },
      blankPage(595.28, 841.89, "Blank"),
    ],
    watermark: {
      text: "CONFIDENTIAL",
    },
  };

  const baselineBytes = await docToPdf({ ...doc, watermark: null }, source);
  const watermarkedBytes = await exportPdf(doc, source);

  const loaded = await PDFDocument.load(watermarkedBytes);
  assert.equal(loaded.getPageCount(), 6);
  assert.ok(watermarkedBytes.length > baselineBytes.length, "watermarked PDF should contain additional content");

  // Every page (source, rotated, editor-rotated, and blank) should have a watermark draw call.
  const tms: string[] = [];
  for (let i = 0; i < 6; i++) {
    const stream = pageContentText(loaded, i);
    assert.ok(stream.includes(" Tj") || stream.includes(" TJ"), `page ${i + 1} should draw watermark text`);
    const tmMatch = stream.match(/([^\n]+ Tm)/g);
    assert.ok(tmMatch && tmMatch.length >= 1, `page ${i + 1} should include a text matrix`);
    tms.push(tmMatch[tmMatch.length - 1]!);
  }
  // Rotated pages (0, 90, 180, 270) should produce distinct rotation matrices,
  // while page 2 (intrinsic 90, editor 0) and page 5 (intrinsic 0, editor 90) should match.
  assert.notEqual(tms[0], tms[1]);
  assert.notEqual(tms[1], tms[2]);
  assert.notEqual(tms[2], tms[3]);
  assert.equal(tms[1], tms[4]);
});

test("docToPdf supports custom watermark styling and multiline text", async () => {
  const doc: PdfDoc = {
    ...emptyDoc("Custom Watermark"),
    watermark: {
      text: "DRAFT\nINTERNAL ONLY",
      opacity: 0.45,
      fontSize: 36,
      color: "#dc2626",
      angle: 25,
    },
  };

  const bytes = await docToPdf(doc);
  const loaded = await PDFDocument.load(bytes);
  assert.equal(loaded.getPageCount(), 1);
  const stream = pageContentText(loaded, 0);
  const tjMatches = stream.match(/Tj/g) ?? [];
  assert.equal(tjMatches.length, 2, "two lines should produce two text draw operations");
  // #dc2626 -> (220/255, 38/255, 38/255) ~ (0.8627, 0.1490, 0.1490)
  assert.match(stream, /0\.86\d* 0\.14\d* 0\.14\d* rg/);
});

const ONE_BY_ONE_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    "base64",
  ),
);

test("docToPdf draws arrow via points, x2/y2, with and without arrowhead, and across rotations", async () => {
  const source = await makeSourcePdf([0, 90, 180, 270]);
  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    title: "Arrows",
    source: "user",
    updatedAt: new Date().toISOString(),
    pages: [
      {
        id: "p0",
        name: "P0",
        sourceIndex: 0,
        width: 600,
        height: 400,
        rotation: 0,
        background: "#ffffff",
        components: [
          {
            id: "a-pts",
            type: "arrow",
            name: "Arrow Pts",
            x: 50,
            y: 50,
            width: 120,
            height: 40,
            opacity: 1,
            color: "#dc2626",
            strokeWidth: 3,
            points: [
              { x: 0, y: 0 },
              { x: 60, y: 20 },
              { x: 120, y: 0 },
            ],
          },
          {
            id: "a-x2y2-nohead",
            type: "arrow",
            name: "Arrow x2/y2",
            x: 100,
            y: 200,
            x2: 260,
            y2: 240,
            width: 160,
            height: 40,
            opacity: 0.8,
            arrowhead: false,
            strokeWidth: 2,
          },
        ],
      },
      {
        id: "p90",
        name: "P90",
        sourceIndex: 1,
        width: 400,
        height: 600,
        rotation: 0,
        background: "#ffffff",
        components: [defaultComponent("arrow", 40, 60)],
      },
    ],
  };

  const bytes = await docToPdf(doc, source);
  const loaded = await PDFDocument.load(bytes);
  const s0 = pageContentText(loaded, 0);
  // Arrow with head draws a stroked shaft ("S") and a filled triangle ("f")
  assert.match(s0, /\bS\b/);
  assert.match(s0, /\bf\b/);
  // Round line join (1 j) and round line cap (1 J)
  assert.match(s0, /1 j/);
  assert.match(s0, /1 J/);

  // Arrow with arrowhead: false only strokes, no filled triangle when isolated
  const noHeadDoc: PdfDoc = {
    ...emptyDoc("NoHead"),
    pages: [
      {
        ...blankPage(400, 400),
        components: [
          {
            id: "a-nh",
            type: "arrow",
            name: "NoHead",
            x: 20,
            y: 20,
            x2: 180,
            y2: 20,
            width: 160,
            height: 10,
            opacity: 1,
            arrowhead: false,
          },
        ],
      },
    ],
  };
  const noHeadPdf = await PDFDocument.load(await docToPdf(noHeadDoc));
  const sNoHead = pageContentText(noHeadPdf, 0);
  assert.match(sNoHead, /\bS\b/);
  assert.doesNotMatch(sNoHead, /\bf\b/);

  const s90 = pageContentText(loaded, 1);
  assert.match(s90, /\bS\b/);
  assert.match(s90, /\bf\b/);
});

test("docToPdf draws pen strokes for single point, 2 points, and multi-point quadratic curves", async () => {
  const doc: PdfDoc = {
    ...emptyDoc("Pen"),
    pages: [
      {
        ...blankPage(500, 500),
        components: [
          {
            id: "pen-dot",
            type: "pen",
            name: "Dot",
            x: 50,
            y: 50,
            width: 10,
            height: 10,
            opacity: 1,
            strokeWidth: 4,
            points: [{ x: 2, y: 2 }],
          },
          {
            id: "pen-line",
            type: "pen",
            name: "Line",
            x: 100,
            y: 100,
            width: 100,
            height: 20,
            opacity: 1,
            points: [
              { x: 0, y: 0 },
              { x: 100, y: 20 },
            ],
          },
          {
            id: "pen-curve",
            type: "pen",
            name: "Curve",
            x: 150,
            y: 200,
            width: 120,
            height: 60,
            opacity: 0.7,
            color: "#2563eb",
            strokeWidth: 3,
            points: [
              { x: 0, y: 0 },
              { x: 40, y: 50 },
              { x: 80, y: 10 },
              { x: 120, y: 40 },
            ],
          },
        ],
      },
    ],
  };

  const loaded = await PDFDocument.load(await docToPdf(doc), { updateMetadata: false });
  const stream = pageContentText(loaded, 0);
  // Single point uses ellipse (cubic bezier "c" + fill "f")
  assert.match(stream, /\bc\b/);
  assert.match(stream, /\bf\b/);
  // Multi-point quadratic spline converts Q to cubic "c" operators and strokes "S"
  assert.match(stream, /\bS\b/);
  assert.match(stream, /1 j/);
  assert.match(stream, /1 J/);
});

test("docToPdf draws stamp and rounded rect with fill, border, blend mode, and text", async () => {
  const stamp = defaultComponent("stamp", 80, 100);
  const roundedRect = {
    ...defaultComponent("rect", 80, 200),
    borderRadius: 10,
    background: "#fde047",
    border: "2px solid #ca8a04",
    blend: "multiply" as const,
    opacity: 0.75,
  };
  const doc: PdfDoc = {
    ...emptyDoc("Stamps and Rounded Rect"),
    pages: [{ ...blankPage(500, 500), components: [stamp, roundedRect] }],
  };

  const loaded = await PDFDocument.load(await docToPdf(doc));
  const stream = pageContentText(loaded, 0);
  // Rounded rect SVG path uses fill-and-stroke ("B") and Bezier curve operator ("v")
  assert.match(stream, /\bB\b/);
  assert.match(stream, /\bv\b/);
  // Stamp text is drawn
  assert.ok(stream.includes(" Tj") || stream.includes(" TJ"));
});

test("docToPdf writes document metadata including keywords split and title fallback", async () => {
  const doc: PdfDoc = {
    ...emptyDoc("Fallback Title"),
    metadata: {
      title: "Custom Title",
      author: "Jane Doe",
      subject: "Quarterly Review",
      keywords: "finance, q4; audit , summary",
    },
  };
  const loaded = await PDFDocument.load(await docToPdf(doc), { updateMetadata: false });
  assert.equal(loaded.getTitle(), "Custom Title");
  assert.equal(loaded.getAuthor(), "Jane Doe");
  assert.equal(loaded.getSubject(), "Quarterly Review");
  assert.equal(loaded.getKeywords(), "finance q4 audit summary");
  assert.equal(loaded.getProducer(), "Langdock PDF editor");

  const fallbackDoc: PdfDoc = {
    ...emptyDoc("Fallback Title"),
    metadata: { author: "Bob" },
  };
  const loadedFallback = await PDFDocument.load(await docToPdf(fallbackDoc));
  assert.equal(loadedFallback.getTitle(), "Fallback Title");
  assert.equal(loadedFallback.getAuthor(), "Bob");
});

test("docToPdf renders headerFooter slots, pageNumbers, startPage, tokens, and cropBox across rotations", async () => {
  const source = await makeSourcePdf([0, 90, 180, 270]);
  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    title: "Annual Report",
    source: "user",
    updatedAt: new Date().toISOString(),
    headerFooter: {
      headerLeft: "{title}",
      headerCenter: "CONFIDENTIAL",
      headerRight: "{date}",
      footerLeft: "Acme Corp",
      pageNumbers: true,
      startPage: 2,
      fontSize: 10,
      color: "#1e293b",
    },
    pages: [
      {
        id: "p0",
        name: "P0",
        sourceIndex: 0,
        width: 600,
        height: 400,
        rotation: 0,
        background: "#ffffff",
        components: [],
        cropBox: { x: 20, y: 10, width: 500, height: 350 },
      },
      {
        id: "p1",
        name: "P1",
        sourceIndex: 1,
        width: 400,
        height: 600,
        rotation: 0,
        background: "#ffffff",
        components: [],
        cropBox: { x: 10, y: 20, width: 350, height: 500 },
      },
      {
        id: "p2",
        name: "P2",
        sourceIndex: 2,
        width: 600,
        height: 400,
        rotation: 0,
        background: "#ffffff",
        components: [],
        cropBox: { x: 20, y: 10, width: 500, height: 350 },
      },
      {
        id: "p3",
        name: "P3",
        sourceIndex: 3,
        width: 400,
        height: 600,
        rotation: 0,
        background: "#ffffff",
        components: [],
        // Out-of-bounds cropBox should clamp cleanly
        cropBox: { x: -50, y: 10, width: 9999, height: 9999 },
      },
    ],
  };

  const loaded = await PDFDocument.load(await docToPdf(doc, source));

  // Page 1 (pageIndex 0) is before startPage: 2 -> only original "Page 1" Tj, no header/footer
  const s0 = pageContentText(loaded, 0);
  assert.equal((s0.match(/\bTj\b/g) ?? []).length, 1);

  // Page 2..4 (pageIndex 1..3) should have 5 header/footer Tj calls (3 headers + footerLeft + auto footerCenter pageNumbers) on top of original "Page N"
  for (let i = 1; i < 4; i++) {
    const stream = pageContentText(loaded, i);
    assert.equal((stream.match(/\bTj\b/g) ?? []).length, 6, `page ${i + 1} should draw 5 header/footer slots + original`);
  }

  // Verify CropBox coordinates on each rotated page
  // p0 (rot 0, 600x400, crop x=20..520, y=10..360 => pdf y: 400-360=40 .. 400-10=390)
  assert.deepEqual(loaded.getPage(0).getCropBox(), { x: 20, y: 40, width: 500, height: 350 });
  // p1 (rot 90, pdf box 600x400, display 400x600, crop x=10..360, y=20..520 => pdf x=20..520 (w=500), pdf y=10..360 (h=350))
  assert.deepEqual(loaded.getPage(1).getCropBox(), { x: 20, y: 10, width: 500, height: 350 });
  // p2 (rot 180, 600x400, crop x=20..520, y=10..360 => pdf x=600-520=80 (w=500), pdf y=10..360 (h=350))
  assert.deepEqual(loaded.getPage(2).getCropBox(), { x: 80, y: 10, width: 500, height: 350 });
  // p3 (rot 270, pdf box 600x400, display 400x600, clamped crop x=0..400, y=10..600 => pdf x=0..590 (w=590), pdf y=0..400 (h=400))
  assert.deepEqual(loaded.getPage(3).getCropBox(), { x: 0, y: 0, width: 590, height: 400 });
});

test("docToPdf exports safe Link annotations and rejects unsafe URI schemes", async () => {
  const doc: PdfDoc = {
    ...emptyDoc("Links"),
    pages: [
      {
        ...blankPage(500, 500),
        components: [
          {
            ...defaultComponent("text", 40, 40),
            text: "Visit Langdock",
            link: "https://langdock.com/docs",
          },
          {
            ...defaultComponent("arrow", 40, 120),
            x2: 200,
            y2: 160,
            points: undefined,
            link: "mailto:support@langdock.com",
          },
          {
            ...defaultComponent("rect", 40, 220),
            link: "javascript:alert(1)",
          },
          {
            ...defaultComponent("rect", 40, 340),
            link: "file:///etc/passwd",
          },
        ],
      },
    ],
  };

  const loaded = await PDFDocument.load(await docToPdf(doc));
  const annots = loaded.getPage(0).node.Annots();
  assert.ok(annots, "Annots array should exist");
  assert.equal(annots.size(), 2, "Only https: and mailto: links should be emitted");

  const uris: string[] = [];
  for (let i = 0; i < annots.size(); i++) {
    const dict: PDFDict = annots.lookup(i, PDFDict);
    assert.equal(dict.get(PDFName.of("Subtype")), PDFName.of("Link"));
    const action: PDFDict = dict.lookup(PDFName.of("A"), PDFDict);
    assert.equal(action.get(PDFName.of("S")), PDFName.of("URI"));
    const uri: PDFString = action.lookup(PDFName.of("URI"), PDFString);
    uris.push(uri.decodeText());
  }
  assert.deepEqual(uris, ["https://langdock.com/docs", "mailto:support@langdock.com"]);
});

test("hasRedactions and docToPdf true redaction replace source content with raster while keeping links, cropBox, headerFooter, and watermark", async () => {
  const source = await makeSourcePdf([0, 0]);
  const whiteout = defaultComponent("whiteout", 30, 30);
  const linkRect = {
    ...defaultComponent("rect", 100, 100),
    link: "https://example.com/redacted",
  };
  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    title: "Redacted Doc",
    source: "user",
    updatedAt: new Date().toISOString(),
    headerFooter: { headerCenter: "REDACTED COPY" },
    watermark: { text: "CONFIDENTIAL" },
    pages: [
      {
        id: "p0",
        name: "Redacted Page",
        sourceIndex: 0,
        width: 600,
        height: 400,
        rotation: 0,
        background: "#ffffff",
        components: [whiteout, linkRect],
        cropBox: { x: 10, y: 10, width: 580, height: 380 },
      },
      {
        id: "p1",
        name: "Normal Page",
        sourceIndex: 1,
        width: 600,
        height: 400,
        rotation: 0,
        background: "#ffffff",
        components: [],
      },
    ],
  };

  assert.equal(hasRedactions(doc), true);
  assert.equal(hasRedactions(emptyDoc("Clean")), false);

  const outBytes = await docToPdf(doc, source, {
    redactedPagePngs: new Map([[0, ONE_BY_ONE_PNG]]),
  });
  const loaded = await PDFDocument.load(outBytes);
  assert.equal(loaded.getPageCount(), 2);

  // Page 0 was raster-redacted: original "Page 1" text operator must NOT exist anywhere in its content stream,
  // while raster image XObject ("Do"), headerFooter ("REDACTED COPY"), and watermark ("CONFIDENTIAL") ARE drawn.
  const s0 = pageContentText(loaded, 0);
  assert.ok(!s0.includes("Page 1"), "Original source text must be stripped on redacted page");
  assert.match(s0, /\bDo\b/, "Redacted PNG image XObject should be drawn");
  // Header + Watermark = 2 Tj calls
  assert.equal((s0.match(/\bTj\b/g) ?? []).length, 2);
  // CropBox preserved
  assert.deepEqual(loaded.getPage(0).getCropBox(), { x: 10, y: 10, width: 580, height: 380 });
  // Link annotation preserved
  const annots = loaded.getPage(0).node.Annots();
  assert.ok(annots && annots.size() === 1);

  // Page 1 had no whiteout and flatten was not set, so its original "Page 2" text stream remains intact
  const s1 = pageContentText(loaded, 1);
  assert.equal((s1.match(/\bTj\b/g) ?? []).length, 3);
});

test("docToPdf embeds barcode components across rotations and skips invalid barcode payloads gracefully", async () => {
  const source = await makeSourcePdf([0, 90, 180, 270]);
  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    title: "Barcodes",
    source: "user",
    updatedAt: new Date().toISOString(),
    pages: [
      {
        id: "p0",
        name: "P0",
        sourceIndex: 0,
        width: 600,
        height: 400,
        rotation: 0,
        background: "#ffffff",
        components: [
          {
            ...defaultComponent("barcode", 40, 40),
            barcodeFormat: "qrcode",
            barcodeValue: "https://langdock.com",
            background: "#ffffff",
            border: "1px solid #cbd5e1",
          },
          {
            ...defaultComponent("barcode", 180, 40),
            width: 180,
            height: 72,
            barcodeFormat: "code128",
            barcodeValue: "INV-1001",
            background: "transparent",
            includeText: false,
          },
          {
            ...defaultComponent("barcode", 40, 200),
            barcodeFormat: "ean13",
            barcodeValue: "not-valid-ean13",
            background: "transparent",
          },
        ],
      },
      {
        id: "p90",
        name: "P90",
        sourceIndex: 1,
        width: 400,
        height: 600,
        rotation: 0,
        background: "#ffffff",
        components: [defaultComponent("barcode", 50, 50)],
      },
      {
        id: "p180",
        name: "P180",
        sourceIndex: 2,
        width: 600,
        height: 400,
        rotation: 0,
        background: "#ffffff",
        components: [
          {
            ...defaultComponent("barcode", 50, 50),
            width: 180,
            height: 72,
            barcodeFormat: "pdf417",
            barcodeValue: "PDF417 payload",
          },
        ],
      },
      {
        id: "p270",
        name: "P270",
        sourceIndex: 3,
        width: 400,
        height: 600,
        rotation: 0,
        background: "#ffffff",
        components: [
          {
            ...defaultComponent("barcode", 50, 50),
            width: 180,
            height: 72,
            barcodeFormat: "upca",
            barcodeValue: "036000291452",
          },
        ],
      },
    ],
  };

  const origWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  let bytes: Uint8Array;
  try {
    bytes = await docToPdf(doc, source);
  } finally {
    console.warn = origWarn;
  }

  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /Skipping invalid barcode component/);

  const loaded = await PDFDocument.load(bytes);
  assert.equal(loaded.getPageCount(), 4);
  // Page 0 has 2 valid barcodes (1 invalid skipped)
  assert.equal((pageContentText(loaded, 0).match(/\bDo\b/g) ?? []).length, 2);
  // Pages 1..3 each have 1 valid barcode
  for (let i = 1; i < 4; i++) {
    assert.equal((pageContentText(loaded, i).match(/\bDo\b/g) ?? []).length, 1);
  }
});

async function extractTextWithPdfjs(bytes: Uint8Array): Promise<string> {
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  try {
    const parts: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      parts.push(tc.items.map((it) => ("str" in it ? it.str : "")).join(""));
    }
    return parts.join("\n");
  } finally {
    await task.destroy();
  }
}

test("docToPdf embeds bundled regular and bold fonts with non-ASCII text while keeping Helvetica default", async () => {
  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    id: "fonts-doc",
    title: "Bundled Fonts",
    source: "agent",
    updatedAt: "",
    pages: [
      {
        ...blankPage(),
        components: [
          {
            ...defaultComponent("text", 40, 40),
            id: "t-default",
            text: "Default Helvetica text",
            fontSize: 12,
            fontWeight: 400,
          },
          {
            ...defaultComponent("text", 40, 90),
            id: "t-opensans",
            text: "OpenSans Größe 100 €",
            fontFamily: "OpenSans",
            fontSize: 14,
            fontWeight: 400,
            width: 300,
          },
          {
            ...defaultComponent("text", 40, 140),
            id: "t-playfair-bold",
            text: "Playfair Bold äöüß€",
            fontFamily: "Playfair Display",
            fontSize: 16,
            fontWeight: 700,
            width: 300,
          },
        ],
      },
    ],
  };

  const bytes = await docToPdf(doc);
  const loaded = await PDFDocument.load(bytes);
  assert.equal(loaded.getPageCount(), 1);

  const fontDict = loaded.getPage(0).node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
  assert.ok(fontDict);
  const baseFonts = fontDict.keys().map((key) => {
    const f = fontDict.lookupMaybe(key, PDFDict);
    const bf = f?.get(PDFName.of("BaseFont"));
    return bf instanceof PDFName ? bf.decodeText() : String(bf ?? "");
  });
  assert.ok(baseFonts.some((name) => name === "Helvetica"), `Expected standard Helvetica in ${baseFonts.join(", ")}`);
  assert.ok(baseFonts.some((name) => /OpenSans/i.test(name)), `Expected embedded OpenSans in ${baseFonts.join(", ")}`);
  assert.ok(baseFonts.some((name) => /PlayfairDisplay/i.test(name)), `Expected embedded PlayfairDisplay in ${baseFonts.join(", ")}`);

  const extracted = await extractTextWithPdfjs(bytes);
  assert.match(extracted, /Default Helvetica text/);
  assert.match(extracted, /OpenSans Größe 100 €/);
  assert.match(extracted, /Playfair Bold äöüß€/);
});

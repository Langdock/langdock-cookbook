import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFString } from "@pdfme/pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { getFontRegistry } from "./fonts.ts";
import { applyOps } from "./ops.ts";
import { exportAssetPdf, readEmbeddedSource } from "./pdf-export.ts";
import { importPdf } from "./pdf-import.ts";
import type { AssetPage, DateBlock, TableBlock, TextBlock, TimeBlock } from "./types.ts";

const FIXTURE_PATH = fileURLToPath(new URL("../../test/fixtures/sample-onepager.pdf", import.meta.url));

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

test("exportAssetPdf embeds editable source that readEmbeddedSource restores losslessly", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pages: AssetPage[] = [
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p1-t1",
          type: "text",
          position: { x: 15, y: 20 },
          width: 180,
          height: 15,
          content: "Präzise schneiden für 100 € – groß & süß",
          fontName: "NotoSans-Bold",
          fontSize: 18,
          fontColor: "#0033a0",
          lineHeight: 1.2,
          alignment: "left",
          verticalAlignment: "top",
        },
      ],
    },
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p2-t1",
          type: "text",
          position: { x: 15, y: 25 },
          width: 160,
          height: 10,
          content: "Zweite Seite: ä ö ü ß €",
          fontName: "NotoSans-Regular",
          fontSize: 11,
          fontColor: "#1a1a1a",
          lineHeight: 1.3,
          alignment: "left",
          verticalAlignment: "top",
        },
      ],
    },
  ];

  const first = pages[0].blocks[0] as TextBlock;
  first.groupId = "pair";
  pages[0].blocks.push({ ...first, name: "p1-t2", position: { x: 15, y: 45 }, content: "Second grouped line" });
  const exported = await exportAssetPdf({ title: "Roundtrip Doc", version: 3, pages }, background);
  const restored = await readEmbeddedSource(exported);

  assert.ok(restored);
  assert.equal(restored.title, "Roundtrip Doc");
  assert.equal(restored.version, 3);
  assert.deepEqual(restored.pages, pages);
  assert.equal(Buffer.compare(restored.background, background), 0);

  // Extract text via pdf.js and verify umlauts, Euro sign, and Eszett survived subset embedding.
  const extracted = await extractTextWithPdfjs(exported);
  assert.ok(extracted.includes("Präzise schneiden für 100 €"), `extracted text was: ${extracted}`);
  assert.ok(extracted.includes("Second grouped line"));
  assert.ok(extracted.includes("ß"));
  assert.ok(extracted.includes("ä ö ü ß €"));
});

test("readEmbeddedSource returns null for PDFs without attachment and for invalid bytes", async () => {
  const fixtureBytes = new Uint8Array(fs.readFileSync(FIXTURE_PATH));
  assert.equal(await readEmbeddedSource(fixtureBytes), null);
  assert.equal(await readEmbeddedSource(new TextEncoder().encode("not a pdf")), null);
});

test("exportAssetPdf falls back gracefully for blocks with an unknown fontName without mutating input", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pages: AssetPage[] = [
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p1-t1",
          type: "text",
          position: { x: 20, y: 20 },
          width: 150,
          height: 12,
          content: "Fallback font check: ä ü € ß",
          fontName: "NonExistent-CustomFont",
          fontSize: 12,
          fontColor: "#000000",
          lineHeight: 1.2,
          alignment: "left",
          verticalAlignment: "top",
        },
      ],
    },
  ];

  const exported = await exportAssetPdf({ title: "Fallback Test", version: 1, pages }, background);
  assert.equal((pages[0].blocks[0] as TextBlock).fontName, "NonExistent-CustomFont");

  const extracted = await extractTextWithPdfjs(exported);
  assert.ok(extracted.includes("Fallback font check: ä ü € ß"), `extracted text was: ${extracted}`);
});

test("lossless reopen: import -> export without edits -> readEmbeddedSource equals first import", async () => {
  const fixtureBytes = new Uint8Array(fs.readFileSync(FIXTURE_PATH));
  const imported = await importPdf(fixtureBytes);
  assert.equal(imported.report.designMode, true);

  const exported = await exportAssetPdf(
    { title: "Sample Test", version: 1, pages: imported.pages },
    imported.background,
  );
  const reopened = await readEmbeddedSource(exported);

  assert.ok(reopened);
  assert.equal(reopened.title, "Sample Test");
  assert.equal(reopened.version, 1);
  assert.deepEqual(reopened.pages, imported.pages);
  assert.equal(Buffer.compare(reopened.background, imported.background), 0);
});

test("exportAssetPdf exports rectangle, ellipse, line, and qrcode blocks and round-trips losslessly", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pages: AssetPage[] = [
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p1-t1",
          type: "text",
          position: { x: 15, y: 15 },
          width: 120,
          height: 12,
          content: "Shapes and QR test",
          fontName: "NotoSans-Bold",
          fontSize: 14,
          fontColor: "#111111",
          lineHeight: 1.2,
          alignment: "left",
          verticalAlignment: "top",
        },
        {
          name: "p1-rect1",
          type: "rectangle",
          position: { x: 15, y: 40 },
          width: 60,
          height: 25,
          borderWidth: 1.5,
          borderColor: "#0033a0",
          color: "#eef3ff",
          radius: 3,
          readOnly: true,
        },
        {
          name: "p1-ell1",
          type: "ellipse",
          position: { x: 90, y: 40 },
          width: 35,
          height: 25,
          borderWidth: 1,
          borderColor: "#cc0044",
          color: "#ffeef4",
          radius: 0,
          readOnly: true,
          opacity: 0.9,
        },
        {
          name: "p1-line1",
          type: "line",
          position: { x: 15, y: 75 },
          width: 160,
          height: 1.5,
          color: "#222222",
          readOnly: true,
        },
        {
          name: "p1-qr1",
          type: "qrcode",
          position: { x: 15, y: 90 },
          width: 35,
          height: 35,
          content: "https://langdock.com/example",
          backgroundColor: "#ffffff",
          barColor: "#0033a0",
        },
      ],
    },
  ];

  const exported = await exportAssetPdf({ title: "Shapes & QR", version: 2, pages }, background);
  assert.equal(Buffer.from(exported.subarray(0, 5)).toString("latin1"), "%PDF-");

  const restored = await readEmbeddedSource(exported);
  assert.ok(restored);
  assert.equal(restored.title, "Shapes & QR");
  assert.equal(restored.version, 2);
  assert.deepEqual(restored.pages, pages);
  assert.equal(Buffer.compare(restored.background, background), 0);

  const extracted = await extractTextWithPdfjs(exported);
  assert.ok(extracted.includes("Shapes and QR test"), `extracted text was: ${extracted}`);
});

test("exportAssetPdf with includeSource: false produces a valid PDF without pdf-editor-source.json", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pages: AssetPage[] = [
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p1-t1",
          type: "text",
          position: { x: 15, y: 20 },
          width: 160,
          height: 15,
          content: "Clean export copy",
          fontName: "NotoSans-Regular",
          fontSize: 14,
          fontColor: "#000000",
          lineHeight: 1.2,
          alignment: "left",
          verticalAlignment: "top",
        },
        {
          name: "p1-rect1",
          type: "rectangle",
          position: { x: 15, y: 45 },
          width: 80,
          height: 20,
          borderWidth: 1,
          borderColor: "#000000",
          color: "#f5f5f5",
          radius: 2,
          readOnly: true,
        },
      ],
    },
  ];

  const withSource = await exportAssetPdf({ title: "Clean Check", version: 1, pages }, background);
  const clean = await exportAssetPdf({ title: "Clean Check", version: 1, pages }, background, { includeSource: false });

  assert.equal(Buffer.from(clean.subarray(0, 5)).toString("latin1"), "%PDF-");
  assert.ok(clean.length < withSource.length, `expected clean (${clean.length}) < withSource (${withSource.length})`);
  assert.ok(await readEmbeddedSource(withSource));
  assert.equal(await readEmbeddedSource(clean), null);

  const pdfDoc = await PDFDocument.load(clean);
  const namesDict = pdfDoc.catalog.lookupMaybe(PDFName.of("Names"), PDFDict);
  assert.equal(namesDict?.lookupMaybe(PDFName.of("EmbeddedFiles"), PDFDict), undefined);

  const extracted = await extractTextWithPdfjs(clean);
  assert.ok(extracted.includes("Clean export copy"), `extracted text was: ${extracted}`);
});

test("exportAssetPdf exports all 17 block types including tables (empty & non-empty) and round-trips losslessly", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pngDataUrl =
    "data:image/png;base64," +
    Buffer.from(
      "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082",
      "hex",
    ).toString("base64");

  const registry = getFontRegistry();
  const { pages, results } = applyOps(
    [{ width: 210, height: 297, blocks: [] }],
    [
      { op: "add_block", page: 1, type: "text", x: 10, y: 10, width: 80, height: 10, text: "All 17 blocks" },
      { op: "add_block", page: 1, type: "image", x: 100, y: 10, width: 20, height: 20, image: 0 },
      { op: "add_block", page: 1, type: "rectangle", x: 130, y: 10, width: 30, height: 15 },
      { op: "add_block", page: 1, type: "ellipse", x: 165, y: 10, width: 20, height: 15 },
      { op: "add_block", page: 1, type: "line", x: 10, y: 25, width: 80, height: 1 },
      { op: "add_block", page: 1, type: "qrcode", x: 10, y: 30, width: 20, height: 20, text: "https://langdock.com" },
      { op: "add_block", page: 1, type: "code128", x: 35, y: 30, width: 50, height: 18, text: "CODE-128" },
      { op: "add_block", page: 1, type: "ean13", x: 90, y: 30, width: 50, height: 18, text: "4006381333931" },
      { op: "add_block", page: 1, type: "code39", x: 145, y: 30, width: 50, height: 18, text: "CODE39" },
      { op: "add_block", page: 1, type: "upca", x: 10, y: 55, width: 50, height: 18, text: "012345678905" },
      { op: "add_block", page: 1, type: "pdf417", x: 65, y: 55, width: 60, height: 22, text: "PDF417 PAYLOAD" },
      {
        op: "add_block",
        page: 1,
        type: "table",
        x: 10,
        y: 85,
        width: 180,
        height: 45,
        table: { head: ["Item", "Price"], body: [["Widget", "10 €"], ["Gadget", "25 €"]] },
      },
      {
        op: "add_block",
        page: 1,
        type: "table",
        x: 10,
        y: 140,
        width: 180,
        height: 25,
        table: { head: ["EmptyCol1", "EmptyCol2"], body: [] },
      },
      { op: "add_block", page: 1, type: "checkbox", x: 10, y: 175, width: 8, height: 8, text: "true" },
      { op: "add_block", page: 1, type: "radioGroup", x: 25, y: 175, width: 8, height: 8, text: "true", group: "g1" },
      { op: "add_block", page: 1, type: "date", x: 40, y: 175, width: 45, height: 10, text: "2026/12/08" },
      { op: "add_block", page: 1, type: "time", x: 90, y: 175, width: 35, height: 10, text: "14:30" },
      {
        op: "add_block",
        page: 1,
        type: "svg",
        x: 135,
        y: 175,
        width: 25,
        height: 25,
        text: "<svg viewBox=\"0 0 10 10\" xmlns=\"http://www.w3.org/2000/svg\"><circle cx=\"5\" cy=\"5\" r=\"4\" fill=\"#0033a0\"/></svg>",
      },
    ],
    [{ dataUrl: pngDataUrl }],
    registry,
  );
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));

  const exported = await exportAssetPdf({ title: "All 17 Types", version: 4, pages }, background);
  assert.equal(Buffer.from(exported.subarray(0, 5)).toString("latin1"), "%PDF-");

  const restored = await readEmbeddedSource(exported);
  assert.ok(restored);
  assert.deepEqual(restored.pages, pages);

  const extracted = await extractTextWithPdfjs(exported);
  assert.ok(extracted.includes("All 17 blocks"), extracted);
  assert.ok(extracted.includes("Widget"), extracted);
});

test("exportAssetPdf falls back unknown fonts on date, time, and table without mutating input", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const registry = getFontRegistry();
  const { pages } = applyOps(
    [{ width: 210, height: 297, blocks: [] }],
    [
      { op: "add_block", page: 1, type: "date", name: "d1", x: 10, y: 15, width: 50, height: 10, text: "2026/12/08" },
      { op: "add_block", page: 1, type: "time", name: "t1", x: 70, y: 15, width: 40, height: 10, text: "10:15" },
      {
        op: "add_block",
        page: 1,
        type: "table",
        name: "tbl",
        x: 10,
        y: 35,
        width: 150,
        height: 40,
        table: { head: ["Col"], body: [["Val"]] },
      },
    ],
    [],
    registry,
  );

  (pages[0]!.blocks[0] as DateBlock).fontName = "MissingFont";
  (pages[0]!.blocks[1] as TimeBlock).fontName = "MissingFont";
  (pages[0]!.blocks[2] as TableBlock).headStyles.fontName = "MissingFont";
  (pages[0]!.blocks[2] as TableBlock).bodyStyles.fontName = "MissingFont";

  const exported = await exportAssetPdf({ title: "Fallback All", version: 1, pages }, background);
  assert.equal(Buffer.from(exported.subarray(0, 5)).toString("latin1"), "%PDF-");
  assert.equal((pages[0]!.blocks[0] as DateBlock).fontName, "MissingFont");
  assert.equal((pages[0]!.blocks[1] as TimeBlock).fontName, "MissingFont");
  assert.equal((pages[0]!.blocks[2] as TableBlock).headStyles.fontName, "MissingFont");
  assert.equal((pages[0]!.blocks[2] as TableBlock).bodyStyles.fontName, "MissingFont");
});

test("exportAssetPdf writes PDF URI Link annotations with accurate Rect and preserves block.link losslessly", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pages: AssetPage[] = [
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p1-t1",
          type: "text",
          position: { x: 20, y: 30 },
          width: 100,
          height: 15,
          content: "Visit Langdock",
          fontName: "NotoSans-Bold",
          fontSize: 14,
          fontColor: "#0033a0",
          lineHeight: 1.2,
          alignment: "left",
          verticalAlignment: "top",
          link: "https://langdock.com/docs",
        },
        {
          name: "p1-rect1",
          type: "rectangle",
          position: { x: 20, y: 60 },
          width: 50,
          height: 20,
          borderWidth: 1,
          borderColor: "#000000",
          color: "#ffffff",
          radius: 0,
          readOnly: true,
          link: "mailto:support@langdock.com",
        },
      ],
    },
  ];

  const exported = await exportAssetPdf({ title: "Links Doc", version: 1, pages }, background);
  const pdfDoc = await PDFDocument.load(exported);
  const pdfPage = pdfDoc.getPage(0);
  const { height: pageHeightPt } = pdfPage.getSize();
  const annots = pdfPage.node.Annots();
  assert.ok(annots, "expected /Annots on exported page");
  assert.equal(annots.size(), 2);

  const MM2PT = 72 / 25.4;
  const firstAnnot = annots.lookupMaybe(0, PDFDict)!;
  assert.equal(firstAnnot.get(PDFName.of("Subtype"))?.toString(), "/Link");
  const rect = firstAnnot.lookupMaybe(PDFName.of("Rect"), PDFArray)!;
  assert.equal(rect.size(), 4);
  const nums = [0, 1, 2, 3].map((idx) => (rect.lookup(idx) as PDFNumber).asNumber());
  assert.ok(Math.abs(nums[0]! - 20 * MM2PT) < 0.05);
  assert.ok(Math.abs(nums[1]! - (pageHeightPt - 45 * MM2PT)) < 0.05);
  assert.ok(Math.abs(nums[2]! - 120 * MM2PT) < 0.05);
  assert.ok(Math.abs(nums[3]! - (pageHeightPt - 30 * MM2PT)) < 0.05);

  const firstAction = firstAnnot.lookupMaybe(PDFName.of("A"), PDFDict)!;
  assert.equal(firstAction.get(PDFName.of("S"))?.toString(), "/URI");
  assert.equal((firstAction.get(PDFName.of("URI")) as PDFString).decodeText(), "https://langdock.com/docs");

  const secondAnnot = annots.lookupMaybe(1, PDFDict)!;
  const secondAction = secondAnnot.lookupMaybe(PDFName.of("A"), PDFDict)!;
  assert.equal((secondAction.get(PDFName.of("URI")) as PDFString).decodeText(), "mailto:support@langdock.com");

  // Lossless round-trip preserves block.link on both blocks
  const restored = await readEmbeddedSource(exported);
  assert.ok(restored);
  assert.deepEqual(restored.pages, pages);
});

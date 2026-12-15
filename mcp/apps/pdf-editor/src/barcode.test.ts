import { docStore } from "./store.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument, PDFName, PDFArray, PDFRef, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { createServer } from "../server.ts";
import {
  BARCODE_DEFAULT_SIZES,
  BARCODE_DEFAULT_VALUES,
  BARCODE_FORMATS,
  normalizeBwipColor,
  renderBarcodePngBytes,
  renderBarcodeSvg,
  validateBarcodeValue,
  type BarcodeFormat,
} from "./barcode.ts";
import { defaultComponent } from "./types.ts";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function hasPngMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && PNG_MAGIC.every((b, i) => bytes[i] === b);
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

test("normalizeBwipColor converts CSS colors to 6-char hex and treats transparent as undefined", () => {
  assert.equal(normalizeBwipColor("#111111"), "111111");
  assert.equal(normalizeBwipColor("#abc"), "aabbcc");
  assert.equal(normalizeBwipColor("black"), "000000");
  assert.equal(normalizeBwipColor("white"), "ffffff");
  assert.equal(normalizeBwipColor("rgb(10, 20, 30)"), "0a141e");
  assert.equal(normalizeBwipColor("rgba(255, 0, 128, 0.5)"), "ff0080");
  assert.equal(normalizeBwipColor("transparent"), undefined);
  assert.equal(normalizeBwipColor("none"), undefined);
  assert.equal(normalizeBwipColor(""), undefined);
  assert.equal(normalizeBwipColor("rgba(0, 0, 0, 0)"), undefined);
  assert.equal(normalizeBwipColor("#00000000"), undefined);
  assert.equal(normalizeBwipColor("not-a-color"), undefined);
});

test("validateBarcodeValue accepts all 6 formats and rejects invalid payloads", () => {
  for (const format of BARCODE_FORMATS) {
    const res = validateBarcodeValue(format, BARCODE_DEFAULT_VALUES[format]);
    assert.equal(res.ok, true, `expected default value for ${format} to validate`);
  }

  // Valid 12-digit EAN-13 and 11-digit UPC-A (bwip computes check digit)
  assert.equal(validateBarcodeValue("ean13", "590123412345").ok, true);
  assert.equal(validateBarcodeValue("upca", "03600029145").ok, true);

  // Invalid cases
  assert.equal(validateBarcodeValue("unknown" as BarcodeFormat, "abc").ok, false);
  assert.equal(validateBarcodeValue("qrcode", "").ok, false);
  assert.equal(validateBarcodeValue("qrcode", "x".repeat(500)).ok, false);
  assert.equal(validateBarcodeValue("ean13", "5901234123450").ok, false);
  assert.equal(validateBarcodeValue("upca", "036000291450").ok, false);
  assert.equal(validateBarcodeValue("code39", "lowercase").ok, false);
  assert.equal(validateBarcodeValue("code128", "日本語").ok, false);
});

test("renderBarcodeSvg renders responsive SVG for all 6 formats with color and includeText options", () => {
  for (const format of BARCODE_FORMATS) {
    const svg = renderBarcodeSvg({
      format,
      value: BARCODE_DEFAULT_VALUES[format],
      barColor: "#1e293b",
      backgroundColor: "#ffffff",
      includeText: true,
    });
    assert.match(svg, /^<svg\b/i);
    assert.match(svg, /\bviewBox="/);
    assert.match(svg, /\bwidth="100%"/);
    assert.match(svg, /\bheight="100%"/);
    assert.match(svg, /\bpreserveAspectRatio="xMidYMid meet"/);
  }

  const withText = renderBarcodeSvg({
    format: "code128",
    value: "LANGDOCK-01",
    includeText: true,
  });
  const withoutText = renderBarcodeSvg({
    format: "code128",
    value: "LANGDOCK-01",
    includeText: false,
  });
  assert.notEqual(withText, withoutText);

  const transparentSvg = renderBarcodeSvg({
    format: "qrcode",
    value: "https://langdock.com",
    barColor: "#000000",
    backgroundColor: "transparent",
  });
  assert.match(transparentSvg, /^<svg\b/i);
});

test("renderBarcodePngBytes renders valid PNG bytes for all 6 formats", async () => {
  for (const format of BARCODE_FORMATS) {
    const bytes = await renderBarcodePngBytes({
      format,
      value: BARCODE_DEFAULT_VALUES[format],
      barColor: "#111111",
      backgroundColor: format === "qrcode" ? "transparent" : "#ffffff",
      includeText: format !== "code39",
    });
    assert.ok(hasPngMagic(bytes), `expected PNG magic bytes for ${format}`);
  }
});

test("defaultComponent supports barcode type with expected defaults", () => {
  const comp = defaultComponent("barcode", 24, 48);
  assert.equal(comp.type, "barcode");
  assert.equal(comp.x, 24);
  assert.equal(comp.y, 48);
  assert.equal(comp.width, BARCODE_DEFAULT_SIZES.qrcode.width);
  assert.equal(comp.height, BARCODE_DEFAULT_SIZES.qrcode.height);
  assert.equal(comp.barcodeFormat, "qrcode");
  assert.equal(comp.barcodeValue, BARCODE_DEFAULT_VALUES.qrcode);
  assert.equal(comp.includeText, true);
  assert.equal(comp.color, "#111111");
  assert.equal(comp.background, "#ffffff");
});

test("MCP apply_pdf_edits supports adding, updating, validating, and exporting barcode components", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([595.28, 841.89]);
  const pdfBytes = await pdf.save();

  const server = createServer("");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "barcode-test-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const opened = (await client.callTool({
      name: "open_pdf_editor",
      arguments: {
        file: {
          fileName: "blank.pdf",
          mimeType: "application/pdf",
          base64: Buffer.from(pdfBytes).toString("base64"),
          size: pdfBytes.length,
        },
      },
    })) as { structuredContent?: { docId?: string } };
    const docId = opened.structuredContent?.docId;
    assert.ok(docId, "expected docId from open_pdf_editor");

    const added = (await client.callTool({
      name: "apply_pdf_edits",
      arguments: {
        docId,
        baseVersion: 1,
        atomic: false,
        ops: [
          {
            op: "add_component",
            page: 1,
            type: "barcode",
            x: 40,
            y: 50,
            barcodeFormat: "qrcode",
            barcodeValue: "https://langdock.com/docs",
            link: "https://langdock.com/docs",
          },
          {
            op: "add_component",
            page: 1,
            type: "barcode",
            x: 200,
            y: 50,
            barcodeFormat: "code128",
            barcodeValue: "INV-2026",
            includeText: false,
          },
          {
            op: "add_component",
            page: 1,
            type: "text",
            x: 40,
            y: 200,
            text: "Hello",
          },
          {
            op: "add_component",
            page: 1,
            type: "barcode",
            x: 40,
            y: 300,
            barcodeFormat: "ean13",
            barcodeValue: "5901234123450",
          },
        ],
      },
    })) as {
      structuredContent?: {
        results: Array<{ index: number; ok: boolean; id?: string; message?: string }>;
      };
    };

    const results = added.structuredContent!.results;
    assert.equal(results[0]!.ok, true);
    assert.equal(results[1]!.ok, true);
    assert.equal(results[2]!.ok, true);
    assert.equal(results[3]!.ok, false);
    assert.match(results[3]!.message ?? "", /check digit/i);

    const qrId = results[0]!.id!;
    const code128Id = results[1]!.id!;
    const textId = results[2]!.id!;

    const comps = docStore.get(docId)!.pages[0]!.components;
    const qrComp = comps.find((c) => c.id === qrId)!;
    assert.equal(qrComp.width, 100);
    assert.equal(qrComp.height, 100);
    assert.equal(qrComp.barcodeFormat, "qrcode");
    assert.equal(qrComp.barcodeValue, "https://langdock.com/docs");
    assert.equal(qrComp.link, "https://langdock.com/docs");

    const code128Comp = comps.find((c) => c.id === code128Id)!;
    assert.equal(code128Comp.width, 180);
    assert.equal(code128Comp.height, 72);
    assert.equal(code128Comp.includeText, false);

    // Update barcode and test invalid updates
    const updated = (await client.callTool({
      name: "apply_pdf_edits",
      arguments: {
        docId,
        baseVersion: 2,
        atomic: false,
        ops: [
          {
            op: "update_component",
            id: code128Id,
            barcodeFormat: "ean13",
            barcodeValue: "5901234123457",
            includeText: true,
          },
          {
            op: "update_component",
            id: textId,
            barcodeValue: "SHOULD-FAIL",
          },
          {
            op: "update_component",
            id: qrId,
            barcodeFormat: "ean13",
          },
        ],
      },
    })) as {
      structuredContent?: {
        results: Array<{ index: number; ok: boolean; message?: string }>;
      };
    };

    const updResults = updated.structuredContent!.results;
    assert.equal(updResults[0]!.ok, true);
    assert.equal(updResults[1]!.ok, false);
    assert.match(updResults[1]!.message ?? "", /not "barcode"/);
    assert.equal(updResults[2]!.ok, false);

    const eanComp = docStore.get(docId)!.pages[0]!.components.find((c) => c.id === code128Id)!;
    assert.equal(eanComp.barcodeFormat, "ean13");
    assert.equal(eanComp.barcodeValue, "5901234123457");
    assert.equal(eanComp.includeText, true);

    // Export PDF resource and verify barcode images are embedded
    const resource = await client.readResource({ uri: `file:///pdf/${docId}.pdf` });
    const blob = (resource.contents[0] as { blob?: string }).blob;
    assert.ok(blob, "expected PDF blob from resource");
    const exportedPdf = await PDFDocument.load(Buffer.from(blob, "base64"));
    const stream = pageContentText(exportedPdf, 0);
    const doMatches = stream.match(/\bDo\b/g) ?? [];
    assert.equal(doMatches.length, 2, "expected 2 embedded barcode image XObjects");
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

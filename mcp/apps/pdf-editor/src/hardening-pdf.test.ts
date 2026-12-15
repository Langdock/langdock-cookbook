import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFString,
  StandardFonts,
} from "pdf-lib";
import {
  PDFArray as PdfmeArray,
  PDFDict as PdfmeDict,
  PDFDocument as PdfmeDocument,
  PDFName as PdfmeName,
  PDFRawStream as PdfmeRawStream,
  PDFString as PdfmeString,
} from "@pdfme/pdf-lib";
import { validateBrowserSvg } from "./asset-editor.ts";
import { MAX_EMBEDDED_SOURCE_BYTES, readEmbeddedSource } from "./asset/pdf-export.ts";
import { importPdf, MAX_IMPORT_PAGES } from "./asset/pdf-import.ts";
import { detectScannedPages, MAX_SCAN_INSPECT_PAGES } from "./ocr.ts";
import { compressPdf } from "./pdf-compress.ts";
import { docToPdf } from "./pdf-export.ts";
import { MAX_CLIENT_IMAGE_BYTES, toPngDataUrl } from "./pdf-render.ts";
import type { Component, PdfDoc } from "./types.ts";

function ascii85Encode(data: Uint8Array): Uint8Array {
  const chunks: string[] = ["<~"];
  for (let i = 0; i < data.length; i += 4) {
    const remain = Math.min(4, data.length - i);
    if (remain === 4 && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 0) {
      chunks.push("z");
      continue;
    }
    let val =
      ((data[i] ?? 0) * 0x1000000) +
      ((data[i + 1] ?? 0) << 16) +
      ((data[i + 2] ?? 0) << 8) +
      (data[i + 3] ?? 0);
    const digits: string[] = [];
    for (let k = 0; k < 5; k++) {
      digits.unshift(String.fromCharCode(33 + (val % 85)));
      val = Math.floor(val / 85);
    }
    chunks.push(digits.slice(0, remain + 1).join(""));
  }
  chunks.push("~>");
  return Buffer.from(chunks.join(""), "latin1");
}

function pageContentText(doc: PDFDocument, pageIndex: number): string {
  const page = doc.getPage(pageIndex);
  const contents = page.node.lookup(PDFName.of("Contents"));
  if (!contents) return "";
  const streams: PDFRawStream[] = [];
  if (contents instanceof PDFRawStream) streams.push(contents);
  else if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const item = contents.lookup(i);
      if (item instanceof PDFRawStream) streams.push(item);
    }
  }
  return streams
    .map((s) => {
      const flt = s.dict.lookup(PDFName.of("Filter"))?.toString();
      return (flt === "/FlateDecode" ? zlib.inflateSync(s.contents) : Buffer.from(s.contents)).toString("latin1");
    })
    .join("\n");
}

test("compressPdf skips oversized image dimensions and oversized decoded streams safely", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);

  // 1. Oversized declared dimensions (20000 x 20000 = 400M pixels)
  const bigDict = doc.context.obj({
    Type: "XObject",
    Subtype: "Image",
    Width: 20000,
    Height: 20000,
    BitsPerComponent: 8,
    ColorSpace: "DeviceRGB",
    Filter: "FlateDecode",
  });
  const bigStream = PDFRawStream.of(bigDict as PDFDict, zlib.deflateSync(Buffer.alloc(6000, 1)));
  const bigRef = doc.context.register(bigStream);

  // 2. Small declared dimensions (20x20 RGB = 1200 bytes), but Flate stream > 4KB compressed and decompresses to 2MB
  const noisy = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < 6000; i++) noisy[i] = (i * 73) & 0xff;
  const bombDict = doc.context.obj({
    Type: "XObject",
    Subtype: "Image",
    Width: 20,
    Height: 20,
    BitsPerComponent: 8,
    ColorSpace: "DeviceRGB",
    Filter: "FlateDecode",
  });
  const bombStream = PDFRawStream.of(bombDict as PDFDict, zlib.deflateSync(noisy));
  const bombRef = doc.context.register(bombStream);

  const xobjs = doc.context.obj({ Im1: bigRef, Im2: bombRef });
  page.node.set(PDFName.of("Resources"), doc.context.obj({ XObject: xobjs }));

  const input = await doc.save();
  const res = await compressPdf(input, "medium");
  assert.equal(res.images, 0);
  const reloaded = await PDFDocument.load(res.bytes);
  assert.equal(reloaded.getPageCount(), 1);
});

test("readEmbeddedSource rejects non-plain-Flate decompression bombs exceeding MAX_EMBEDDED_SOURCE_BYTES", async () => {
  const doc = await PdfmeDocument.create();
  doc.addPage([200, 200]);

  const bombPayload = Buffer.alloc(MAX_EMBEDDED_SOURCE_BYTES + 1024 * 1024, 0x20);
  const deflated = zlib.deflateSync(bombPayload);
  const encoded = ascii85Encode(deflated);

  const efDict = doc.context.obj({
    Type: "EmbeddedFile",
    Subtype: "application/json",
    Filter: ["ASCII85Decode", "FlateDecode"],
  }) as PdfmeDict;
  const efStream = PdfmeRawStream.of(efDict, encoded);
  const efRef = doc.context.register(efStream);

  const fileSpec = doc.context.obj({
    Type: "Filespec",
    F: PdfmeString.of("pdf-editor-source.json"),
    UF: PdfmeString.of("pdf-editor-source.json"),
    EF: doc.context.obj({ F: efRef, UF: efRef }),
  });
  const fsRef = doc.context.register(fileSpec);
  const namesArr = PdfmeArray.withContext(doc.context);
  namesArr.push(PdfmeString.of("pdf-editor-source.json"));
  namesArr.push(fsRef);
  const namesDict = doc.context.obj({
    EmbeddedFiles: doc.context.obj({ Names: namesArr }),
  });
  doc.catalog.set(PdfmeName.of("Names"), namesDict);

  const pdfBytes = await doc.save({ useObjectStreams: false });
  const restored = await readEmbeddedSource(pdfBytes);
  assert.equal(restored, null);
});

test("importPdf rejects PDFs exceeding MAX_IMPORT_PAGES without running pdfjs", async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < MAX_IMPORT_PAGES + 1; i++) {
    doc.addPage([100, 100]);
  }
  const bytes = await doc.save();
  const res = await importPdf(bytes);
  assert.equal(res.report.designMode, false);
  assert.equal(res.report.pages, MAX_IMPORT_PAGES + 1);
  assert.match(res.report.reason ?? "", /limit/i);
});

test("importPdf rejects oversized content stream bombs and skips oversized image XObjects", async () => {
  // 1. Oversized content stream (> 10 MB)
  {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 300]);
    const bigContent = zlib.deflateSync(Buffer.alloc(11 * 1024 * 1024, 0x20));
    const stream = PDFRawStream.of(doc.context.obj({ Filter: "FlateDecode" }) as PDFDict, bigContent);
    const ref = doc.context.register(stream);
    page.node.set(PDFName.of("Contents"), ref);
    const res = await importPdf(await doc.save());
    assert.equal(res.report.designMode, false);
    assert.match(res.report.reason ?? "", /exceeds|content/i);
  }

  // 2. Oversized image XObject dimensions (20000 x 3000 = 60M pixels > 32M limit)
  {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText("Hello world", { x: 40, y: 300, size: 14, font });

    const imgDict = doc.context.obj({
      Type: "XObject",
      Subtype: "Image",
      Width: 20000,
      Height: 3000,
      BitsPerComponent: 8,
      ColorSpace: "DeviceRGB",
      Filter: "FlateDecode",
    }) as PDFDict;
    const imgStream = PDFRawStream.of(imgDict, zlib.deflateSync(Buffer.alloc(1024, 0)));
    const imgRef = doc.context.register(imgStream);
    const resDict = page.node.lookup(PDFName.of("Resources"), PDFDict)!;
    resDict.set(PDFName.of("XObject"), doc.context.obj({ Im1: imgRef }));

    // Append Do invocation to page content without clobbering existing PDFContentStream
    const extraStream = doc.context.flateStream(Buffer.from("\nq 100 0 0 100 50 50 cm /Im1 Do Q\n", "latin1"));
    const extraRef = doc.context.register(extraStream);
    const rawContents = page.node.get(PDFName.of("Contents"));
    const resolvedContents = page.node.lookup(PDFName.of("Contents"));
    if (resolvedContents instanceof PDFArray) {
      resolvedContents.push(extraRef);
    } else if (rawContents) {
      page.node.set(PDFName.of("Contents"), doc.context.obj([rawContents, extraRef]));
    } else {
      page.node.set(PDFName.of("Contents"), extraRef);
    }

    const res = await importPdf(await doc.save());
    assert.equal(res.report.designMode, true);
    assert.equal(res.report.images, 0);
    assert.ok(res.report.warnings.some((w) => /exceed limit|not imported/i.test(w)));
  }
});

test("docToPdf server-side pdftoppm redaction fallback strips original text and keeps overlays, blank pages, and point caps", async () => {
  const srcDoc = await PDFDocument.create();
  const srcPage = srcDoc.addPage([600, 400]);
  const font = await srcDoc.embedFont(StandardFonts.Helvetica);
  srcPage.drawText("SECRET-TOKEN-12345", { x: 50, y: 300, size: 18, font });
  const sourceBytes = await srcDoc.save();

  const whiteout: Component = {
    id: "w1",
    name: "Redaction",
    type: "rect",
    role: "whiteout",
    x: 40,
    y: 70,
    width: 260,
    height: 40,
    opacity: 1,
    background: "#ffffff",
  };
  const linkRect: Component = {
    id: "r1",
    name: "Link Box",
    type: "rect",
    x: 100,
    y: 200,
    width: 100,
    height: 40,
    opacity: 1,
    link: "https://example.com/safe",
  };
  const hugePen: Component = {
    id: "pen1",
    name: "Huge Pen",
    type: "pen",
    x: 10,
    y: 10,
    width: 100,
    height: 100,
    opacity: 1,
    points: Array.from({ length: 12_000 }, (_, i) => ({ x: i % 100, y: (i * 3) % 100 })),
  };
  const hugeArrow: Component = {
    id: "arr1",
    name: "Huge Arrow",
    type: "arrow",
    x: 20,
    y: 20,
    width: 100,
    height: 100,
    opacity: 1,
    points: Array.from({ length: 8_000 }, (_, i) => ({ x: i % 80, y: (i * 2) % 80 })),
  };

  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    title: "Server Redact Test",
    source: "user",
    updatedAt: new Date().toISOString(),
    headerFooter: { headerLeft: "SAFE HEADER", fontSize: 10 },
    watermark: { text: "CONFIDENTIAL" },
    pages: [
      {
        id: "p0",
        name: "Source Redacted",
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
        name: "Blank With Whiteout And Long Paths",
        sourceIndex: -1,
        width: 600,
        height: 400,
        rotation: 0,
        background: "#ffffff",
        components: [whiteout, hugePen, hugeArrow],
      },
    ],
  };

  // Deliberately omit redactedPagePngs to exercise server-side pdftoppm fallback.
  const outBytes = await docToPdf(doc, sourceBytes);
  const loaded = await PDFDocument.load(outBytes);
  assert.equal(loaded.getPageCount(), 2);

  const s0 = pageContentText(loaded, 0);
  assert.ok(!s0.includes("SECRET-TOKEN-12345"), "Source text must not survive in redacted page stream");
  assert.ok(
    !Buffer.from(outBytes).toString("latin1").includes("SECRET-TOKEN-12345"),
    "Secret text must not survive anywhere in exported PDF",
  );
  assert.match(s0, /\bDo\b/, "Fallback rasterized image XObject should be drawn");
  assert.deepEqual(loaded.getPage(0).getCropBox(), { x: 10, y: 10, width: 580, height: 380 });
  assert.equal(loaded.getPage(0).node.Annots()?.size(), 1);

  // Blank page with whiteout + capped pen/arrow points still exports cleanly
  const s1 = pageContentText(loaded, 1);
  assert.ok(s1.length > 0);
});

test("detectScannedPages caps inspected pages at MAX_SCAN_INSPECT_PAGES", async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < MAX_SCAN_INSPECT_PAGES + 5; i++) {
    doc.addPage([100, 100]);
  }
  const res = await detectScannedPages(await doc.save());
  assert.equal(res.totalPages, MAX_SCAN_INSPECT_PAGES + 5);
  assert.equal(res.scannedPages.length + res.digitalPages.length, MAX_SCAN_INSPECT_PAGES);
});

test("toPngDataUrl enforces 20 MB size limit and image magic bytes", async () => {
  const oversizedBlob = {
    size: MAX_CLIENT_IMAGE_BYTES + 1,
    type: "image/png",
    slice: () => new Blob([]),
  } as unknown as Blob;
  await assert.rejects(() => toPngDataUrl(oversizedBlob), /exceeds maximum size/i);

  const spoofedPng = new Blob([new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e, 0x00, 0x00])], {
    type: "image/png",
  });
  await assert.rejects(() => toPngDataUrl(spoofedPng), /Invalid image\/png/i);

  const spoofedJpeg = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
    type: "image/jpeg",
  });
  await assert.rejects(() => toPngDataUrl(spoofedJpeg), /Invalid image\/jpeg/i);
});

test("validateBrowserSvg rejects DOCTYPE, disallowed tags, event handlers, and dangerous/external URLs", () => {
  const makeFakeDomParser = () => {
    class FakeEl {
      localName: string;
      tagName: string;
      attributes: Array<{ name: string; value: string }>;
      textContent: string;
      children: FakeEl[];
      constructor(
        tag: string,
        attrs: Array<{ name: string; value: string }> = [],
        children: FakeEl[] = [],
        textContent = "",
      ) {
        this.localName = tag;
        this.tagName = tag;
        this.attributes = attrs;
        this.children = children;
        this.textContent = textContent;
      }
      getAttribute(name: string) {
        return this.attributes.find((a) => a.name === name)?.value ?? null;
      }
      querySelector(sel: string) {
        if (sel === "parsererror") return null;
        return this.querySelectorAll(sel)[0] ?? null;
      }
      querySelectorAll(sel: string): FakeEl[] {
        const out: FakeEl[] = [];
        const walk = (node: FakeEl) => {
          for (const c of node.children) {
            if (sel === "*" || c.localName.toLowerCase() === sel.toLowerCase()) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
    }

    return class FakeDOMParser {
      parseFromString(str: string) {
        const attrs = (tagBody: string): Array<{ name: string; value: string }> => {
          const res: Array<{ name: string; value: string }> = [];
          for (const m of tagBody.matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
            res.push({ name: m[1]!, value: m[2] ?? m[3] ?? "" });
          }
          return res;
        };
        const svgOpen = str.match(/<svg([^>]*)>/i);
        const rootAttrs = svgOpen ? attrs(svgOpen[1]!) : [];
        const children: FakeEl[] = [];
        const body = str.replace(/^[\s\S]*?<svg[^>]*>/i, "").replace(/<\/svg>\s*$/i, "");
        for (const m of body.matchAll(/<([a-zA-Z][\w:-]*)([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g)) {
          children.push(new FakeEl(m[1]!, attrs(m[2]!), [], m[3] ?? ""));
        }
        const root = new FakeEl("svg", rootAttrs, children);
        return {
          documentElement: root,
          querySelector: (sel: string) => root.querySelector(sel),
        };
      }
    };
  };

  const prevDomParser = (globalThis as Record<string, unknown>).DOMParser;
  (globalThis as Record<string, unknown>).DOMParser = makeFakeDomParser();
  try {
    assert.equal(
      validateBrowserSvg(`<!DOCTYPE svg SYSTEM "http://evil"><svg viewBox="0 0 10 10"></svg>`).ok,
      false,
    );
    assert.equal(
      validateBrowserSvg(`<svg viewBox="0 0 10 10"><foreignObject><div/></foreignObject></svg>`).ok,
      false,
    );
    assert.equal(
      validateBrowserSvg(`<svg viewBox="0 0 10 10"><animate attributeName="href"/></svg>`).ok,
      false,
    );
    assert.equal(
      validateBrowserSvg(`<svg viewBox="0 0 10 10"><rect onclick="alert(1)"/></svg>`).ok,
      false,
    );
    assert.equal(
      validateBrowserSvg(`<svg viewBox="0 0 10 10"><a href="https://evil.example"><rect/></a></svg>`).ok,
      false,
    );
    assert.equal(
      validateBrowserSvg(`<svg viewBox="0 0 10 10"><a xlink:href="vbscript:msgbox(1)"><rect/></a></svg>`).ok,
      false,
    );
    assert.equal(
      validateBrowserSvg(`<svg viewBox="0 0 10 10"><rect style="fill:url(https://evil.example/x)"/></svg>`).ok,
      false,
    );
    assert.equal(
      validateBrowserSvg(`<svg viewBox="0 0 10 10"><style>rect{fill:url(http://evil.example/x)}</style></svg>`).ok,
      false,
    );
    assert.equal(
      validateBrowserSvg(`<svg viewBox="0 0 20 10"><rect width="20" height="10" style="fill:url(#g)"/></svg>`).ok,
      true,
    );
  } finally {
    if (prevDomParser === undefined) delete (globalThis as Record<string, unknown>).DOMParser;
    else (globalThis as Record<string, unknown>).DOMParser = prevDomParser;
  }
});

test("client source invariants: sessionStorage, serverBase API URLs, and no SVG innerHTML", () => {
  const sigSrc = fs.readFileSync(path.resolve("src/signature.ts"), "utf8");
  assert.ok(!sigSrc.includes("localStorage"), "signature.ts must not use localStorage");
  assert.ok(sigSrc.includes("sessionStorage"), "signature.ts should use sessionStorage");

  const mcpSrc = fs.readFileSync(path.resolve("src/mcp-app.ts"), "utf8");
  assert.ok(!mcpSrc.includes('fetch("/api/docs"'), "mcp-app.ts must prefix /api/docs with serverBase");
  assert.ok(!mcpSrc.includes("fetch(`/api/docs/"), "mcp-app.ts must prefix /api/docs/:id with serverBase");

  const editorSrc = fs.readFileSync(path.resolve("src/editor.ts"), "utf8");
  assert.ok(!editorSrc.includes("wrap.innerHTML"), "editor.ts must not assign SVG markup via innerHTML");

  const dialogsSrc = fs.readFileSync(path.resolve("src/doc-dialogs.ts"), "utf8");
  assert.ok(!dialogsSrc.includes("closeBtn.innerHTML"), "doc-dialogs.ts must not assign SVG markup via innerHTML");
  assert.ok(!dialogsSrc.includes("previewBox.innerHTML"), "doc-dialogs.ts must not assign SVG markup via innerHTML");
});

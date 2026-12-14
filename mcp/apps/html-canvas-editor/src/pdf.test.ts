import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import puppeteer from "puppeteer-core";
import { build as viteBuild } from "vite";
import { createApp } from "../main.ts";
import { createServer } from "../server.ts";
import { PDF_MIME, closePdfBrowser, deckToPdf, findChromiumExecutable, htmlToPdf, prepareHtmlForPdf } from "./pdf.ts";
import { deckStore } from "./store.ts";
import type { Deck } from "./types.ts";
import { SLIDE_HEIGHT, SLIDE_WIDTH } from "./types.ts";

after(async () => {
  await closePdfBrowser();
});

function withTempPdf<T>(bytes: Uint8Array, fn: (pdfPath: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "html-canvas-pdf-test-"));
  const file = path.join(dir, "out.pdf");
  fs.writeFileSync(file, bytes);
  try {
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function pdfMagic(bytes: Uint8Array): string {
  return Buffer.from(bytes.subarray(0, 5)).toString("latin1");
}

function parsePdfInfo(pdfPath: string): { pages: number; widthPt: number; heightPt: number; raw: string } {
  const raw = execFileSync("pdfinfo", [pdfPath], { encoding: "utf8" });
  const pages = Number(raw.match(/^Pages:\s+(\d+)/m)?.[1] ?? 0);
  const sizeMatch = raw.match(/^Page size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/m);
  const widthPt = Number(sizeMatch?.[1] ?? 0);
  const heightPt = Number(sizeMatch?.[2] ?? 0);
  return { pages, widthPt, heightPt, raw };
}

test("prepareHtmlForPdf injects exact color-adjust and @page size when explicit size has no @page rule", () => {
  const html = `<!DOCTYPE html><html><head><style>body{width:794px;height:1123px;}</style></head><body>Hi</body></html>`;
  const out = prepareHtmlForPdf(html);
  assert.match(out, /@page\s*\{\s*size:\s*794px 1123px;\s*margin:\s*0;\s*\}/);
  assert.match(out, /print-color-adjust:\s*exact/);

  const withExistingPage = `<!DOCTYPE html><html><head><style>@page{size:A4 landscape;margin:0;}</style></head><body>Hi</body></html>`;
  const out2 = prepareHtmlForPdf(withExistingPage);
  assert.equal((out2.match(/@page/g) ?? []).length, 1);
  assert.match(out2, /print-color-adjust:\s*exact/);
});

test("htmlToPdf renders A4 portrait and A4 landscape with accurate PDF page sizes", async () => {
  const a4PortraitHtml = `<!DOCTYPE html>
<html>
  <head>
    <style>
      @page { size: A4; margin: 0; }
      body { margin: 0; width: 210mm; height: 297mm; background: #0f172a; color: #fff; font-family: sans-serif; padding: 24px; box-sizing: border-box; }
    </style>
  </head>
  <body><h1>A4 Portrait Datasheet</h1></body>
</html>`;

  const portraitBytes = await htmlToPdf(a4PortraitHtml);
  assert.equal(pdfMagic(portraitBytes), "%PDF-");
  withTempPdf(portraitBytes, (pdfPath) => {
    const info = parsePdfInfo(pdfPath);
    assert.equal(info.pages, 1);
    assert.ok(Math.abs(info.widthPt - 595.28) < 3, `Expected A4 portrait width ~595pt, got ${info.widthPt}`);
    assert.ok(Math.abs(info.heightPt - 841.89) < 3, `Expected A4 portrait height ~842pt, got ${info.heightPt}`);
    const text = execFileSync("pdftotext", [pdfPath, "-"], { encoding: "utf8" });
    assert.match(text, /A4 Portrait Datasheet/);
  });

  const a4LandscapeHtml = `<!DOCTYPE html>
<html>
  <head>
    <style>
      @page { size: A4 landscape; margin: 0; }
      body { margin: 0; width: 297mm; height: 210mm; background: #ffffff; color: #111827; font-family: sans-serif; padding: 24px; box-sizing: border-box; }
    </style>
  </head>
  <body><h1>A4 Landscape Brochure</h1></body>
</html>`;

  const landscapeBytes = await htmlToPdf(a4LandscapeHtml);
  assert.equal(pdfMagic(landscapeBytes), "%PDF-");
  withTempPdf(landscapeBytes, (pdfPath) => {
    const info = parsePdfInfo(pdfPath);
    assert.equal(info.pages, 1);
    assert.ok(Math.abs(info.widthPt - 841.89) < 3, `Expected A4 landscape width ~842pt, got ${info.widthPt}`);
    assert.ok(Math.abs(info.heightPt - 595.28) < 3, `Expected A4 landscape height ~595pt, got ${info.heightPt}`);
  });
});

test("deckToPdf exports multi-slide 16:9 presentation with matching slide page dimensions", async () => {
  const deck: Deck = {
    title: "Quarterly Overview Pitch",
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    mode: "slide",
    source: "user",
    updatedAt: new Date().toISOString(),
    slides: [
      {
        id: "s1",
        name: "Slide 1",
        background: "#ffffff",
        components: [
          {
            id: "c1",
            type: "text",
            name: "Title",
            x: 80,
            y: 80,
            width: 900,
            height: 90,
            opacity: 1,
            text: "Slide One Heading",
            fontSize: 56,
            fontWeight: 700,
            color: "#111827",
          },
        ],
      },
      {
        id: "s2",
        name: "Slide 2",
        background: "#f8fafc",
        components: [
          {
            id: "c2",
            type: "text",
            name: "Title 2",
            x: 80,
            y: 80,
            width: 900,
            height: 90,
            opacity: 1,
            text: "Slide Two Summary",
            fontSize: 56,
            fontWeight: 700,
            color: "#111827",
          },
        ],
      },
    ],
  };

  const bytes = await deckToPdf(deck);
  assert.equal(pdfMagic(bytes), "%PDF-");
  withTempPdf(bytes, (pdfPath) => {
    const info = parsePdfInfo(pdfPath);
    assert.equal(info.pages, 2);
    // 1920x1080 CSS px at 96dpi = 1440x810 PDF pts
    assert.ok(Math.abs(info.widthPt - 1440) < 3, `Expected 1440pt width, got ${info.widthPt}`);
    assert.ok(Math.abs(info.heightPt - 810) < 3, `Expected 810pt height, got ${info.heightPt}`);
    const text = execFileSync("pdftotext", [pdfPath, "-"], { encoding: "utf8" });
    assert.match(text, /Slide One Heading/);
    assert.match(text, /Slide Two Summary/);
  });
});

const testFontPair = [
  ["/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"],
  ["/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf", "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf"],
  ["/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/Supplemental/Arial Bold.ttf"],
].find(pair => pair.every(file => fs.existsSync(file)));

test("real Chromium flatten + deckToPdf embeds zero Type 3 fonts for inline bold and preserves A4 size and list markers", {
  skip: testFontPair ? false : "Install Liberation Sans or Arial regular and bold test fonts",
}, async () => {
  const [regularTtf, boldTtf] = testFontPair!.map(file => fs.readFileSync(file).toString("base64"));

  const sourceHtml = `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Product Specification Sheet</title>
    <style>
      @page { size: A4; margin: 0; }
      @font-face {
        font-family: "BrandSans";
        src: url("data:font/ttf;base64,${regularTtf}") format("truetype");
        font-weight: 400;
        font-style: normal;
      }
      @font-face {
        font-family: "BrandSans";
        src: url("data:font/ttf;base64,${boldTtf}") format("truetype");
        font-weight: 700;
        font-style: normal;
      }
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        width: 210mm;
        min-height: 297mm;
        background: #ffffff;
        color: #111827;
        font-family: "BrandSans", sans-serif;
        font-weight: 400;
        font-size: 16px;
        line-height: 1.5;
      }
      .sheet {
        padding: 40px 48px;
      }
      h1 {
        font-size: 28px;
        font-weight: 700;
        margin: 0 0 16px 0;
      }
      p { margin: 0 0 14px 0; }
      ul, ol { margin: 0 0 16px 0; padding-left: 26px; }
      li { margin-bottom: 6px; }
    </style>
  </head>
  <body>
    <div class="sheet">
      <h1>Precision System 3000</h1>
      <p>High productivity with <strong>High-Speed Optics</strong> and <strong>Active Cooling</strong> precision quality.</p>
      <ul>
        <li>Fast solid-state laser source</li>
        <li>Automated nozzle changer</li>
      </ul>
      <ol start="3">
        <li>Load sheet metal blank</li>
        <li>Start automated cutting program</li>
      </ol>
    </div>
  </body>
</html>`;

  // Bundle src/flatten.ts into a browser IIFE so we execute the exact browser flattener inside Chromium.
  const built = await viteBuild({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      lib: {
        entry: path.resolve("src/flatten.ts"),
        formats: ["iife"],
        name: "FlattenTest",
        fileName: () => "flatten.js",
      },
    },
  });
  const firstOutput = Array.isArray(built) ? built[0]! : built;
  const flattenBundle = ("output" in firstOutput ? firstOutput.output[0] : undefined)?.code;
  assert.ok(flattenBundle, "Expected Vite to produce flatten.ts IIFE bundle");

  const browser = await puppeteer.launch({
    executablePath: findChromiumExecutable(),
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });

  const hostServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!DOCTYPE html><html><head></head><body></body></html>");
  });
  await new Promise<void>((resolve) => hostServer.listen(0, "127.0.0.1", resolve));
  const { port: hostPort } = hostServer.address() as AddressInfo;

  let flattened: Deck;
  try {
    const page = await browser.newPage();
    await page.goto(`http://localhost:${hostPort}/`, { waitUntil: "load" });
    await page.addScriptTag({ content: flattenBundle });
    flattened = await page.evaluate(async (html: string) => {
      const api = (window as unknown as { FlattenTest: { flattenHtmlDocument: (h: string) => Promise<Deck> } }).FlattenTest;
      return await api.flattenHtmlDocument(html);
    }, sourceHtml);
    await page.close();
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => hostServer.close(() => resolve()));
  }

  // Verify flattened deck preserved A4 sizing, isolated fonts, inline bold rewrite, and list markers.
  assert.equal(flattened.width, 794);
  assert.ok(flattened.height >= 1122 && flattened.height <= 1125, `Expected A4 height ~1123, got ${flattened.height}`);
  assert.match(flattened.fontCss ?? "", /font-family:"BrandSans-400"/);
  assert.match(flattened.fontCss ?? "", /font-family:"BrandSans-700"/);

  const textLayers = flattened.slides[0]!.components.filter((c) => c.type === "text");
  const paragraphLayer = textLayers.find((c) => (c.text ?? "").includes("High-Speed Optics"));
  assert.ok(paragraphLayer, "Expected paragraph layer with inline bold text");
  assert.match(paragraphLayer.html ?? "", /font-family:'BrandSans-700'/);

  const allLayerText = textLayers.map((c) => c.text ?? "").join("\n");
  assert.match(allLayerText, /•\s+Fast solid-state laser source/, `Missing bullet marker in:\n${allLayerText}`);
  assert.match(allLayerText, /•\s+Automated nozzle changer/, `Missing second bullet marker in:\n${allLayerText}`);
  assert.match(allLayerText, /3\.\s+Load sheet metal blank/, `Missing ordered marker 3. in:\n${allLayerText}`);
  assert.match(allLayerText, /4\.\s+Start automated cutting program/, `Missing ordered marker 4. in:\n${allLayerText}`);

  // Ensure deckToPdf exports the flattened deck (not rawHtml)
  delete flattened.rawHtml;
  const pdfBytes = await deckToPdf(flattened);
  assert.equal(pdfMagic(pdfBytes), "%PDF-");

  withTempPdf(pdfBytes, (pdfPath) => {
    const info = parsePdfInfo(pdfPath);
    assert.equal(info.pages, 1);
    assert.ok(Math.abs(info.widthPt - 595.5) < 3, `Expected A4 width ~595pt, got ${info.widthPt}`);
    assert.ok(Math.abs(info.heightPt - 842.25) < 3, `Expected A4 height ~842pt, got ${info.heightPt}`);

    const fontsOutput = execFileSync("pdffonts", [pdfPath], { encoding: "utf8" });
    assert.equal(/Type 3/i.test(fontsOutput), false, `Unexpected Type 3 bitmap font in PDF:\n${fontsOutput}`);
    assert.match(fontsOutput, /TrueType/i, `Expected embedded TrueType fonts:\n${fontsOutput}`);

    const pdfText = execFileSync("pdftotext", [pdfPath, "-"], { encoding: "utf8" });
    assert.match(pdfText, /Precision System 3000/);
    assert.match(pdfText, /High-Speed Optics/);
    assert.match(pdfText, /Active Cooling/);
    assert.match(pdfText, /•\s*Fast solid-state laser source/);
    assert.match(pdfText, /3\.\s*Load sheet metal blank/);
    assert.match(pdfText, /4\.\s*Start automated cutting program/);
  });
});

test("MCP export_slides_pdf + resources/read returns valid PDF bytes for both deckId and direct html", async () => {
  const server = createServer("http://localhost:8788");
  const client = new Client({ name: "pdf-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const opened = await client.callTool({
      name: "open_slide_canvas",
      arguments: {
        title: "MCP Deck PDF",
        html: "<!DOCTYPE html><html><head><style>@page{size:A4;margin:0;}</style></head><body><h1>From Canvas Deck</h1></body></html>",
      },
    });
    const deckId = (opened.structuredContent as { deckId: string }).deckId;

    const exportDeckRes = await client.callTool({
      name: "export_slides_pdf",
      arguments: { deckId },
    });
    const deckUri = (exportDeckRes.content as Array<{ type: string; uri?: string }>).find(
      (c) => c.type === "resource_link",
    )?.uri;
    assert.ok(deckUri);

    const readDeckPdf = await client.readResource({ uri: deckUri });
    const deckBlob = (readDeckPdf.contents[0] as { mimeType?: string; blob?: string });
    assert.equal(deckBlob.mimeType, PDF_MIME);
    assert.ok(deckBlob.blob);
    const deckBytes = new Uint8Array(Buffer.from(deckBlob.blob, "base64"));
    assert.equal(pdfMagic(deckBytes), "%PDF-");
    withTempPdf(deckBytes, (pdfPath) => {
      const text = execFileSync("pdftotext", [pdfPath, "-"], { encoding: "utf8" });
      assert.match(text, /From Canvas Deck/);
    });

    // Direct HTML export without opening a canvas
    const exportDirectRes = await client.callTool({
      name: "export_slides_pdf",
      arguments: {
        title: "Direct HTML PDF",
        html: "<!DOCTYPE html><html><head><style>@page{size:A4;margin:0;}</style></head><body><h1>Direct Export Works</h1></body></html>",
      },
    });
    const directUri = (exportDirectRes.content as Array<{ type: string; uri?: string }>).find(
      (c) => c.type === "resource_link",
    )?.uri;
    assert.ok(directUri);

    const readDirectPdf = await client.readResource({ uri: directUri });
    const directBlob = (readDirectPdf.contents[0] as { mimeType?: string; blob?: string });
    assert.equal(directBlob.mimeType, PDF_MIME);
    const directBytes = new Uint8Array(Buffer.from(directBlob.blob!, "base64"));
    assert.equal(pdfMagic(directBytes), "%PDF-");
    withTempPdf(directBytes, (pdfPath) => {
      const text = execFileSync("pdftotext", [pdfPath, "-"], { encoding: "utf8" });
      assert.match(text, /Direct Export Works/);
    });
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

test("HTTP GET /api/decks/:id/export.pdf and GET /download/:id.pdf serve valid PDFs", async () => {
  const app = createApp();
  const httpServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));
  const { port } = httpServer.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  try {
    const deck = deckStore.createFromHtml(
      "<!DOCTYPE html><html><head><title>HTTP PDF Deck</title><style>@page{size:A4;margin:0;}</style></head><body><h1>HTTP Route PDF</h1></body></html>",
      "user",
    );

    // 1. GET /api/decks/:id/export.pdf
    const res1 = await fetch(`${base}/api/decks/${deck.id}/export.pdf`);
    assert.equal(res1.status, 200);
    assert.match(res1.headers.get("content-type") ?? "", /application\/pdf/i);
    assert.match(res1.headers.get("content-disposition") ?? "", /attachment; filename="http-pdf-deck\.pdf"/);
    const bytes1 = new Uint8Array(await res1.arrayBuffer());
    assert.equal(pdfMagic(bytes1), "%PDF-");

    // Invalid & missing deck ids
    assert.equal((await fetch(`${base}/api/decks/bad/export.pdf`)).status, 400);
    assert.equal((await fetch(`${base}/api/decks/nonexistent123456/export.pdf`)).status, 404);

    // 2. GET /download/:id.pdf via deck snapshot
    const snapRes = await fetch(`${base}/api/snapshots`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(deck),
    });
    assert.equal(snapRes.status, 200);
    const { id: snapId } = (await snapRes.json()) as { id: string };
    const res2 = await fetch(`${base}/download/${snapId}.pdf`);
    assert.equal(res2.status, 200);
    assert.match(res2.headers.get("content-type") ?? "", /application\/pdf/i);
    const bytes2 = new Uint8Array(await res2.arrayBuffer());
    assert.equal(pdfMagic(bytes2), "%PDF-");

    // 3. GET /download/:id.pdf via direct PDF HTML snapshot
    const htmlSnapId = deckStore.snapshotPdfHtml(
      "<!DOCTYPE html><html><head><style>@page{size:A4;margin:0;}</style></head><body><h1>Direct Snapshot PDF</h1></body></html>",
      "Direct Snap",
    );
    const res3 = await fetch(`${base}/download/${htmlSnapId}.pdf`);
    assert.equal(res3.status, 200);
    assert.match(res3.headers.get("content-disposition") ?? "", /direct-snap\.pdf/);
    const bytes3 = new Uint8Array(await res3.arrayBuffer());
    assert.equal(pdfMagic(bytes3), "%PDF-");

    // Unknown snapshot returns 404
    assert.equal((await fetch(`${base}/download/unknown-snapshot-id.pdf`)).status, 404);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

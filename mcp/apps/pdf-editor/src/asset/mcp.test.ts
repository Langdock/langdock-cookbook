import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFString, StandardFonts, decodePDFRawStream, rgb } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { createApp } from "../../main.ts";
import { createServer } from "../../server.ts";
import { inspectPdfForms } from "../pdf-forms.ts";
import { docStore } from "../store.ts";
import { blankPage, defaultComponent, emptyDoc, type PdfDoc } from "../types.ts";
import type {
  DescribedAsset,
  DescribedCheckboxBlock,
  DescribedDateBlock,
  DescribedImageBlock,
  DescribedLineBlock,
  DescribedLinearBarcodeBlock,
  DescribedQrcodeBlock,
  DescribedRadioGroupBlock,
  DescribedShapeBlock,
  DescribedSvgBlock,
  DescribedTableBlock,
  DescribedTextBlock,
  DescribedTimeBlock,
} from "./describe.ts";
import { readEmbeddedSource } from "./pdf-export.ts";
import type { AssetDoc, TextBlock } from "./types.ts";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixturePath = path.join(rootDir, "test", "fixtures", "sample-onepager.pdf");

const LONG_BASE64_RE = /[A-Za-z0-9+/]{201,}/;

interface ToolCallResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string; uri?: string; mimeType?: string; name?: string; description?: string }>;
  structuredContent?: Record<string, unknown>;
}

function assertNoLongBase64(label: string, result: ToolCallResult) {
  for (const item of result.content ?? []) {
    if (item.type === "text" && item.text) {
      assert.doesNotMatch(item.text, LONG_BASE64_RE, `${label}: text contained >200-char base64 run`);
    }
  }
  if (result.structuredContent !== undefined) {
    const serialized = JSON.stringify(result.structuredContent);
    assert.doesNotMatch(serialized, LONG_BASE64_RE, `${label}: structuredContent contained >200-char base64 run`);
  }
}

function firstText(result: ToolCallResult): string {
  return (result.content ?? [])
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text!)
    .join("\n");
}

function fileArg(bytes: Uint8Array, fileName: string) {
  return {
    fileName,
    mimeType: "application/pdf",
    base64: Buffer.from(bytes).toString("base64"),
    size: bytes.length,
  };
}

async function blankPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([595.28, 841.89]);
  return doc.save();
}

async function twoPageTextPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 2; i++) {
    const page = doc.addPage([595.28, 841.89]);
    page.drawText(`Page ${i} sample text`, { x: 50, y: 760, size: 16, font });
  }
  return doc.save();
}

async function connectTestClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createServer("http://test.local");
  const client = new Client({ name: "mcp-test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test("MCP tools/list exposes 16 model-visible tools and four internal app-only tools", async () => {
  const { client, close } = await connectTestClient();
  try {
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    const expected = [
      "apply_asset_edits",
      "apply_pdf_edits",
      "compress_pdf",
      "export_asset",
      "export_pdf",
      "get_asset",
      "get_pdf_forms",
      "get_pdf_guide",
      "load_asset",
      "load_doc",
      "load_doc_file",
      "merge_pdfs",
      "ocr_pdf",
      "open_asset_editor",
      "open_pdf_editor",
      "read_pdf",
      "save_doc",
      "snapshot_pdf",
      "split_pdf",
      "undo_pdf",
    ];
    assert.deepEqual(names, expected);
  } finally {
    await close();
  }
});

test("MCP full design-mode lifecycle: open -> get -> apply -> conflict -> export -> lossless reopen", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const { client, close } = await connectTestClient();
  try {
    // 1. Open fixture in design mode
    const opened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "sample-onepager.pdf") },
    })) as ToolCallResult;
    assert.ok(!opened.isError, firstText(opened));
    assertNoLongBase64("open_asset_editor", opened);
    assert.equal(opened.structuredContent?.mode, "design");
    assert.equal(opened.structuredContent?.version, 1);
    const docId = String(opened.structuredContent?.docId);
    assert.ok(docId.length > 0);

    // 2. Read blocks with get_asset
    const initialGet = (await client.callTool({
      name: "get_asset",
      arguments: { docId },
    })) as ToolCallResult;
    assert.ok(!initialGet.isError, firstText(initialGet));
    assertNoLongBase64("get_asset (initial)", initialGet);
    const initialDesc = initialGet.structuredContent as unknown as DescribedAsset;
    assert.equal(initialDesc.version, 1);
    assert.equal(initialDesc.pages.length, 1);

    const blocks = initialDesc.pages[0]!.blocks;
    const textBlocks = blocks.filter((b): b is DescribedTextBlock => b.type === "text");
    const imageBlocks = blocks.filter((b): b is DescribedImageBlock => b.type === "image");
    assert.equal(textBlocks.length, 17);
    assert.equal(imageBlocks.length, 1);
    assert.ok(imageBlocks[0]!.image.bytes > 0);
    assert.match(imageBlocks[0]!.image.mime, /^image\/(jpeg|png)$/);

    const headline = textBlocks[0]!;
    const styledTarget = textBlocks[1]!;
    const deleteTarget = textBlocks[2]!;
    const imgBlock = imageBlocks[0]!;
    const origImgY = imgBlock.y;

    // 3. Apply mixed valid ops + 1 invalid op
    const applied = (await client.callTool({
      name: "apply_asset_edits",
      arguments: {
        docId,
        baseVersion: 1,
        atomic: false,
        ops: [
          { op: "set_text", block: headline.name, text: "Präzise schneiden für 100 €" },
          { op: "move", block: imgBlock.name, dy: 20 },
          {
            op: "set_style",
            block: styledTarget.name,
            style: { fontColor: "#04c", fontSize: 13, alignment: "center" },
          },
          {
            op: "add_block",
            page: 1,
            type: "text",
            x: 20,
            y: 265,
            width: 140,
            height: 10,
            text: "Added footer line",
          },
          { op: "delete_block", block: deleteTarget.name },
          { op: "set_text", block: "nonexistent-block", text: "should fail" },
        ],
      },
    })) as ToolCallResult;
    assert.ok(!applied.isError, firstText(applied));
    assertNoLongBase64("apply_asset_edits", applied);
    assert.equal(applied.structuredContent?.version, 2);
    const results = applied.structuredContent?.results as Array<{ ok: boolean; op: string; block?: string }>;
    assert.equal(results.length, 6);
    assert.deepEqual(
      results.map((r) => r.ok),
      [true, true, true, true, true, false],
    );
    const applyText = firstText(applied);
    assert.match(applyText, /version: 2/);
    assert.match(applyText, /applied/);
    assert.match(applyText, /rejected:/);
    assert.match(applyText, /No editor window is currently connected/i);

    // 4. Stale baseVersion must fail with conflict error
    const stale = (await client.callTool({
      name: "apply_asset_edits",
      arguments: {
        docId,
        baseVersion: 1,
        ops: [{ op: "set_text", block: headline.name, text: "Stale write" }],
      },
    })) as ToolCallResult;
    assert.equal(stale.isError, true);
    assertNoLongBase64("apply_asset_edits (stale)", stale);
    assert.match(firstText(stale), /version 2/);
    assert.match(firstText(stale), /get_asset/);

    // 5. Capture edited state via get_asset
    const editedGet = (await client.callTool({
      name: "get_asset",
      arguments: { docId },
    })) as ToolCallResult;
    assert.ok(!editedGet.isError, firstText(editedGet));
    assertNoLongBase64("get_asset (edited)", editedGet);
    const editedDesc = editedGet.structuredContent as unknown as DescribedAsset;
    const editedHeadline = editedDesc.pages[0]!.blocks.find((b) => b.name === headline.name) as DescribedTextBlock;
    assert.equal(editedHeadline.text, "Präzise schneiden für 100 €");
    const editedImg = editedDesc.pages[0]!.blocks.find((b) => b.name === imgBlock.name) as DescribedImageBlock;
    assert.equal(editedImg.y, Math.round((origImgY + 20) * 10) / 10);
    const editedStyled = editedDesc.pages[0]!.blocks.find((b) => b.name === styledTarget.name) as DescribedTextBlock;
    assert.equal(editedStyled.fontColor, "#0044cc");
    assert.equal(editedStyled.fontSize, 13);
    assert.equal(editedStyled.alignment, "center");
    assert.equal(
      editedDesc.pages[0]!.blocks.find((b) => b.name === deleteTarget.name),
      undefined,
    );

    // 6. Export asset and read resource_link
    const exported = (await client.callTool({
      name: "export_asset",
      arguments: { docId },
    })) as ToolCallResult;
    assert.ok(!exported.isError, firstText(exported));
    assertNoLongBase64("export_asset", exported);
    const link = (exported.content ?? []).find((c) => c.type === "resource_link");
    assert.ok(link?.uri, "expected resource_link in export_asset");
    assert.equal(link!.uri, `file:///asset/${docId}.pdf`);

    const readRes = await client.readResource({ uri: link!.uri });
    const firstContent = readRes.contents[0] as { blob?: string; mimeType?: string };
    assert.equal(firstContent.mimeType, "application/pdf");
    assert.ok(firstContent.blob, "expected base64 blob from resources/read");
    const exportedPdfBytes = new Uint8Array(Buffer.from(firstContent.blob!, "base64"));
    assert.equal(Buffer.from(exportedPdfBytes.subarray(0, 4)).toString("latin1"), "%PDF");

    // 7. Reopen exported PDF via open_asset_editor -> lossless restore
    const reopened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(exportedPdfBytes, "sample-edited.pdf") },
    })) as ToolCallResult;
    assert.ok(!reopened.isError, firstText(reopened));
    assertNoLongBase64("open_asset_editor (reopen)", reopened);
    assert.equal(reopened.structuredContent?.mode, "design");
    assert.match(firstText(reopened), /restored the editable source saved in this PDF/i);

    const reopenedId = String(reopened.structuredContent?.docId);
    const reopenedGet = (await client.callTool({
      name: "get_asset",
      arguments: { docId: reopenedId },
    })) as ToolCallResult;
    assert.ok(!reopenedGet.isError, firstText(reopenedGet));
    assertNoLongBase64("get_asset (reopened)", reopenedGet);
    const reopenedDesc = reopenedGet.structuredContent as unknown as DescribedAsset;

    assert.equal(reopenedDesc.title, editedDesc.title);
    assert.deepEqual(reopenedDesc.pages, editedDesc.pages);
  } finally {
    await close();
  }
});

test("MCP open_asset_editor falls back to touchup mode on a PDF with no text or images", async () => {
  const blankBytes = await blankPdfBytes();
  const { client, close } = await connectTestClient();
  try {
    const res = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(blankBytes, "blank.pdf") },
    })) as ToolCallResult;
    assert.ok(!res.isError, firstText(res));
    assertNoLongBase64("open_asset_editor (blank fallback)", res);
    assert.deepEqual(res.structuredContent?.scannedPages, [1]);
    assert.equal(res.structuredContent?.recommendedNextTool, "ocr_pdf");
    assert.equal(res.structuredContent?.mode, "touchup");
    assert.ok(res.structuredContent?.docId);
    assert.match(firstText(res), /touch-up/i);
  } finally {
    await close();
  }
});

test("MCP existing PDF tools still work with files and also accept asset docIds", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const twoPageBytes = await twoPageTextPdfBytes();
  const { client, close } = await connectTestClient();
  try {
    // Open a touch-up doc
    const touchup = (await client.callTool({
      name: "open_pdf_editor",
      arguments: { file: fileArg(fixtureBytes, "sample-onepager.pdf") },
    })) as ToolCallResult;
    assert.ok(!touchup.isError, firstText(touchup));
    assertNoLongBase64("open_pdf_editor", touchup);
    assert.equal(touchup.structuredContent?.mode, "touchup");
    const touchupId = String(touchup.structuredContent?.docId);

    // Open design-mode assets (1-page fixture + 2-page PDF)
    const asset1 = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "sample-onepager.pdf") },
    })) as ToolCallResult;
    assert.equal(asset1.structuredContent?.mode, "design");
    const asset1Id = String(asset1.structuredContent?.docId);

    const asset2 = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(twoPageBytes, "two-pages.pdf") },
    })) as ToolCallResult;
    assert.equal(asset2.structuredContent?.mode, "design");
    const asset2Id = String(asset2.structuredContent?.docId);

    // export_pdf with touchup docId and asset docId
    for (const [label, id] of [
      ["export_pdf (touchup)", touchupId],
      ["export_pdf (asset)", asset1Id],
    ] as const) {
      const exp = (await client.callTool({ name: "export_pdf", arguments: { docId: id } })) as ToolCallResult;
      assert.ok(!exp.isError, firstText(exp));
      assertNoLongBase64(label, exp);
      const link = (exp.content ?? []).find((c) => c.type === "resource_link");
      assert.ok(link?.uri);
      const read = await client.readResource({ uri: link!.uri });
      const blob = (read.contents[0] as { blob?: string }).blob!;
      assert.equal(Buffer.from(blob, "base64").subarray(0, 4).toString("latin1"), "%PDF");
    }

    // split_pdf with file and with 2-page asset docId
    const splitFile = (await client.callTool({
      name: "split_pdf",
      arguments: { file: fileArg(twoPageBytes, "two-pages.pdf"), afterPage: 1 },
    })) as ToolCallResult;
    assert.ok(!splitFile.isError, firstText(splitFile));
    assertNoLongBase64("split_pdf (file)", splitFile);
    assert.equal((splitFile.structuredContent?.parts as unknown[]).length, 2);

    const splitAsset = (await client.callTool({
      name: "split_pdf",
      arguments: { docId: asset2Id, afterPage: 1 },
    })) as ToolCallResult;
    assert.ok(!splitAsset.isError, firstText(splitAsset));
    assertNoLongBase64("split_pdf (asset)", splitAsset);
    assert.equal((splitAsset.structuredContent?.parts as unknown[]).length, 2);

    // compress_pdf with file and with asset docId
    const compFile = (await client.callTool({
      name: "compress_pdf",
      arguments: { file: fileArg(fixtureBytes, "sample-onepager.pdf"), level: "medium" },
    })) as ToolCallResult;
    assert.ok(!compFile.isError, firstText(compFile));
    assertNoLongBase64("compress_pdf (file)", compFile);

    const compAsset = (await client.callTool({
      name: "compress_pdf",
      arguments: { docId: asset1Id, level: "medium" },
    })) as ToolCallResult;
    assert.ok(!compAsset.isError, firstText(compAsset));
    assertNoLongBase64("compress_pdf (asset)", compAsset);

    // merge_pdfs with files and with [assetDocId, touchupDocId]
    const mergeFiles = (await client.callTool({
      name: "merge_pdfs",
      arguments: { files: [fileArg(fixtureBytes, "a.pdf"), fileArg(twoPageBytes, "b.pdf")] },
    })) as ToolCallResult;
    assert.ok(!mergeFiles.isError, firstText(mergeFiles));
    assertNoLongBase64("merge_pdfs (files)", mergeFiles);
    assert.equal(mergeFiles.structuredContent?.pageCount, 3);

    const mergeIds = (await client.callTool({
      name: "merge_pdfs",
      arguments: { docIds: [asset1Id, touchupId] },
    })) as ToolCallResult;
    assert.ok(!mergeIds.isError, firstText(mergeIds));
    assertNoLongBase64("merge_pdfs (asset + touchup)", mergeIds);
    assert.equal(mergeIds.structuredContent?.pageCount, 2);
  } finally {
    await close();
  }
});

test("HTTP asset and font routes handle happy paths, 404, 409 conflict, and font path traversal", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const blankBytes = await blankPdfBytes();
  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // POST /api/assets -> design mode
    const postDesign = await fetch(`${baseUrl}/api/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "sample-onepager.pdf", base64: Buffer.from(fixtureBytes).toString("base64") }),
    });
    assert.equal(postDesign.status, 200);
    const created = (await postDesign.json()) as { mode: string; doc: AssetDoc };
    assert.equal(created.mode, "design");
    const id = created.doc.id;
    assert.equal(created.doc.version, 1);

    // POST /api/assets -> touchup fallback
    const postTouchup = await fetch(`${baseUrl}/api/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "blank.pdf", base64: Buffer.from(blankBytes).toString("base64") }),
    });
    assert.equal(postTouchup.status, 200);
    const touchupBody = (await postTouchup.json()) as { mode: string; report: { designMode: boolean } };
    assert.equal(touchupBody.mode, "touchup");
    assert.equal(touchupBody.report.designMode, false);

    // GET /api/assets/:id (200 & 404)
    const getAsset = await fetch(`${baseUrl}/api/assets/${id}`);
    assert.equal(getAsset.status, 200);
    const getAssetBody = (await getAsset.json()) as { doc: AssetDoc };
    assert.equal(getAssetBody.doc.id, id);

    assert.equal((await fetch(`${baseUrl}/api/assets/does-not-exist`)).status, 404);

    // GET /api/assets/:id/version (200 & 404)
    const getVer = await fetch(`${baseUrl}/api/assets/${id}/version`);
    assert.equal(getVer.status, 200);
    assert.deepEqual(await getVer.json(), { version: 1, lastEditedBy: "import" });
    assert.equal((await fetch(`${baseUrl}/api/assets/does-not-exist/version`)).status, 404);

    // GET /api/assets/:id/background.pdf (200 & 404)
    const getBg = await fetch(`${baseUrl}/api/assets/${id}/background.pdf`);
    assert.equal(getBg.status, 200);
    const bgBuf = new Uint8Array(await getBg.arrayBuffer());
    assert.equal(Buffer.from(bgBuf.subarray(0, 5)).toString("latin1"), "%PDF-");
    assert.equal((await fetch(`${baseUrl}/api/assets/does-not-exist/background.pdf`)).status, 404);

    // PUT /api/assets/:id (200, 409 conflict, 404)
    const editedPages = structuredClone(created.doc.pages);
    const firstText = editedPages[0]!.blocks.find((b): b is TextBlock => b.type === "text")!;
    firstText.content = "Edited over HTTP";

    const putOk = await fetch(`${baseUrl}/api/assets/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, pages: editedPages }),
    });
    assert.equal(putOk.status, 200);
    const putOkBody = (await putOk.json()) as { doc: AssetDoc };
    assert.equal(putOkBody.doc.version, 2);
    assert.equal(putOkBody.doc.lastEditedBy, "user");

    const putConflict = await fetch(`${baseUrl}/api/assets/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, pages: editedPages }),
    });
    assert.equal(putConflict.status, 409);
    const conflictBody = (await putConflict.json()) as { error: string; doc: AssetDoc };
    assert.equal(conflictBody.error, "conflict");
    assert.equal(conflictBody.doc.version, 2);

    const putUnknown = await fetch(`${baseUrl}/api/assets/does-not-exist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, pages: editedPages }),
    });
    assert.equal(putUnknown.status, 404);

    // GET /api/assets/:id/export.pdf (200, ?clean=1, & 404)
    const getExport = await fetch(`${baseUrl}/api/assets/${id}/export.pdf`);
    assert.equal(getExport.status, 200);
    assert.match(getExport.headers.get("content-disposition") ?? "", /attachment; filename=".*\.pdf"/);
    const expBuf = new Uint8Array(await getExport.arrayBuffer());
    assert.equal(Buffer.from(expBuf.subarray(0, 5)).toString("latin1"), "%PDF-");
    assert.ok(await readEmbeddedSource(expBuf), "default HTTP export should embed source JSON");

    const getCleanExport = await fetch(`${baseUrl}/api/assets/${id}/export.pdf?clean=1`);
    assert.equal(getCleanExport.status, 200);
    assert.match(getCleanExport.headers.get("content-disposition") ?? "", /attachment; filename=".*-clean\.pdf"/);
    const cleanExpBuf = new Uint8Array(await getCleanExport.arrayBuffer());
    assert.equal(Buffer.from(cleanExpBuf.subarray(0, 5)).toString("latin1"), "%PDF-");
    assert.equal(await readEmbeddedSource(cleanExpBuf), null, "?clean=1 HTTP export must omit embedded source");

    assert.equal((await fetch(`${baseUrl}/api/assets/does-not-exist/export.pdf`)).status, 404);

    // GET /api/fonts and GET /fonts/:file (valid + traversal rejection)
    const fontsRes = await fetch(`${baseUrl}/api/fonts`);
    assert.equal(fontsRes.status, 200);
    const fontsBody = (await fontsRes.json()) as { fonts: Array<{ key: string; url: string; fallback: boolean }> };
    assert.ok(fontsBody.fonts.length >= 2);
    assert.ok(fontsBody.fonts.some((f) => f.fallback));

    const firstFont = fontsBody.fonts[0]!;
    assert.match(firstFont.url, /^\/fonts\/.+\.ttf$/);
    const fontFileRes = await fetch(`${baseUrl}${firstFont.url}`);
    assert.equal(fontFileRes.status, 200);
    assert.match(fontFileRes.headers.get("cache-control") ?? "", /max-age=/);
    const fontBytes = new Uint8Array(await fontFileRes.arrayBuffer());
    assert.ok(fontBytes.length > 1000);

    // Reject files not in registry, including config files and path traversal
    assert.equal((await fetch(`${baseUrl}/fonts/fonts.json`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/fonts/OFL.txt`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/fonts/nonexistent.ttf`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/fonts/..%2Fpackage.json`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/fonts/%2e%2e%2fpackage.json`)).status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("MCP UI resource and /editor serve compact HTML referencing server-hosted /assets", async () => {
  const { client, close } = await connectTestClient();
  try {
    const listed = await client.listResources();
    const editorResource = listed.resources.find((r) => r.uri === "ui://pdf-editor/editor.html") as
      | { uri: string; _meta?: { ui?: { csp?: { resourceDomains?: string[]; connectDomains?: string[] } } } }
      | undefined;
    assert.ok(editorResource, "expected editor resource in resources/list");
    assert.deepEqual(editorResource._meta?.ui?.csp?.resourceDomains, [
      "http://test.local",
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);
    assert.deepEqual(editorResource._meta?.ui?.csp?.connectDomains, ["http://test.local"]);

    const readRes = await client.readResource({ uri: "ui://pdf-editor/editor.html" });
    const content = readRes.contents[0] as {
      text?: string;
      mimeType?: string;
      _meta?: { ui?: { csp?: { resourceDomains?: string[]; connectDomains?: string[] } } };
    };
    assert.deepEqual(content._meta?.ui?.csp?.resourceDomains, [
      "http://test.local",
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);
    assert.deepEqual(content._meta?.ui?.csp?.connectDomains, ["http://test.local"]);

    const html = content.text ?? "";
    assert.ok(html.length > 0 && html.length < 50_000, `expected compact HTML (<50KB), got ${html.length} bytes`);
    assert.ok(html.includes(`window.__CANVAS_BASE__="http://test.local"`), "expected injected __CANVAS_BASE__");
    assert.match(html, /src="http:\/\/test\.local\/assets\/mcp-app-[^"]+\.js"/);
    assert.match(html, /href="http:\/\/test\.local\/assets\/style-[^"]+\.css"/);
    assert.doesNotMatch(html, /(?:src|href)=["']\.?\/assets\//);
  } finally {
    await close();
  }

  const app = createApp({ requireEditorHtml: true });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const editorRes = await fetch(`${baseUrl}/editor`);
    assert.equal(editorRes.status, 200);
    const editorHtml = await editorRes.text();
    assert.ok(editorHtml.includes(`window.__CANVAS_BASE__=""`), "expected untouched __CANVAS_BASE__ marker on /editor");
    const scriptMatch = editorHtml.match(/src="([^"]+\/assets\/mcp-app-[^"]+\.js)"/);
    assert.ok(scriptMatch, "expected rewritten script URL in /editor");
    assert.ok(scriptMatch[1]!.startsWith(`${baseUrl}/assets/`));

    const jsRes = await fetch(scriptMatch[1]!);
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers.get("access-control-allow-origin"), "*");
    assert.match(jsRes.headers.get("cache-control") ?? "", /immutable/);
    await jsRes.body?.cancel();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("MCP export_asset and export_pdf with clean: true omit embedded source while default retains it", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const { client, close } = await connectTestClient();
  try {
    const opened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "sample-onepager.pdf"), title: "Brochure" },
    })) as ToolCallResult;
    assert.ok(!opened.isError, firstText(opened));
    const docId = String(opened.structuredContent?.docId);

    // Default export_asset (clean omitted) retains embedded source
    const defaultExp = (await client.callTool({
      name: "export_asset",
      arguments: { docId },
    })) as ToolCallResult;
    assert.ok(!defaultExp.isError, firstText(defaultExp));
    assert.equal(defaultExp.structuredContent?.clean, false);
    assert.equal(defaultExp.structuredContent?.downloadUrl, `http://test.local/api/assets/${docId}/export.pdf`);
    const defaultLink = (defaultExp.content ?? []).find((c) => c.type === "resource_link");
    assert.equal(defaultLink?.uri, `file:///asset/${docId}.pdf`);
    assert.equal(defaultLink?.name, "brochure.pdf");
    const defaultRead = await client.readResource({ uri: defaultLink!.uri! });
    const defaultBytes = new Uint8Array(Buffer.from((defaultRead.contents[0] as { blob: string }).blob, "base64"));
    assert.ok(await readEmbeddedSource(defaultBytes), "default export_asset must attach pdf-editor-source.json");

    // Clean export_asset (clean: true) appends -clean and omits embedded source
    const cleanExp = (await client.callTool({
      name: "export_asset",
      arguments: { docId, clean: true },
    })) as ToolCallResult;
    assert.ok(!cleanExp.isError, firstText(cleanExp));
    assertNoLongBase64("export_asset (clean)", cleanExp);
    assert.equal(cleanExp.structuredContent?.clean, true);
    assert.equal(cleanExp.structuredContent?.downloadUrl, `http://test.local/api/assets/${docId}/export.pdf?clean=1`);
    assert.match(firstText(cleanExp), /brochure-clean\.pdf/);
    const cleanLink = (cleanExp.content ?? []).find((c) => c.type === "resource_link");
    assert.equal(cleanLink?.uri, `file:///asset/${docId}-clean.pdf`);
    assert.equal(cleanLink?.name, "brochure-clean.pdf");
    assert.match(cleanLink?.description ?? "", /-clean/);

    const cleanRead = await client.readResource({ uri: cleanLink!.uri! });
    const cleanContent = cleanRead.contents[0] as { blob?: string; mimeType?: string };
    assert.equal(cleanContent.mimeType, "application/pdf");
    const cleanBytes = new Uint8Array(Buffer.from(cleanContent.blob!, "base64"));
    assert.equal(Buffer.from(cleanBytes.subarray(0, 4)).toString("latin1"), "%PDF");
    assert.equal(await readEmbeddedSource(cleanBytes), null, "clean export_asset must omit embedded source");

    // export_pdf with clean: true on an asset also omits embedded source
    const cleanPdfExp = (await client.callTool({
      name: "export_pdf",
      arguments: { docId, clean: true },
    })) as ToolCallResult;
    assert.ok(!cleanPdfExp.isError, firstText(cleanPdfExp));
    const cleanPdfLink = (cleanPdfExp.content ?? []).find((c) => c.type === "resource_link");
    assert.equal(cleanPdfLink?.uri, `file:///export/${cleanPdfExp.structuredContent?.snapshotId}.pdf`);
    assert.equal(cleanPdfLink?.name, "brochure-clean.pdf");
    const cleanPdfRead = await client.readResource({ uri: cleanPdfLink!.uri! });
    const cleanPdfBytes = new Uint8Array(Buffer.from((cleanPdfRead.contents[0] as { blob: string }).blob, "base64"));
    assert.equal(await readEmbeddedSource(cleanPdfBytes), null);
  } finally {
    await close();
  }
});

test("MCP apply_asset_edits supports shape and qrcode blocks end-to-end", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const { client, close } = await connectTestClient();
  try {
    const opened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "sample-onepager.pdf") },
    })) as ToolCallResult;
    assert.ok(!opened.isError, firstText(opened));
    const docId = String(opened.structuredContent?.docId);

    // Add rectangle, ellipse, line, and qrcode blocks, then style/edit/resize/move them
    const applied = (await client.callTool({
      name: "apply_asset_edits",
      arguments: {
        docId,
        baseVersion: 1,
        ops: [
          {
            op: "add_block",
            page: 1,
            type: "rectangle",
            name: "badge-box",
            x: 15,
            y: 230,
            width: 60,
            height: 20,
            style: { borderWidth: 1, borderColor: "#04c", color: "#eef", radius: 2 },
          },
          {
            op: "add_block",
            page: 1,
            type: "ellipse",
            name: "dot-mark",
            x: 85,
            y: 230,
            width: 20,
            height: 20,
            style: { borderWidth: 1.5, borderColor: "#c00", color: "#fee" },
          },
          {
            op: "add_block",
            page: 1,
            type: "line",
            name: "divider",
            x: 15,
            y: 255,
            width: 150,
            height: 1,
            style: { color: "#333" },
          },
          {
            op: "add_block",
            page: 1,
            type: "qrcode",
            name: "promo-qr",
            x: 150,
            y: 225,
            width: 30,
            height: 30,
            text: "https://langdock.com/initial",
            style: { backgroundColor: "#fff", barColor: "#000" },
          },
          { op: "set_text", block: "promo-qr", text: "https://langdock.com/updated" },
          { op: "set_style", block: "promo-qr", style: { barColor: "#0033a0", opacity: 0.9 } },
          { op: "set_style", block: "badge-box", style: { color: "#ddeeff", borderWidth: 2 } },
          { op: "move", block: "badge-box", dx: 5, dy: -5 },
          { op: "resize", block: "promo-qr", width: 35, height: 35 },
          { op: "delete_block", block: "dot-mark" },
        ],
      },
    })) as ToolCallResult;
    assert.ok(!applied.isError, firstText(applied));
    assertNoLongBase64("apply_asset_edits (shapes+qr)", applied);
    assert.equal(applied.structuredContent?.version, 2);
    const opResults = applied.structuredContent?.results as Array<{ ok: boolean; op: string }>;
    assert.ok(opResults.every((r) => r.ok), JSON.stringify(opResults));

    // Read back via get_asset and verify all shape & qr properties
    const getRes = (await client.callTool({ name: "get_asset", arguments: { docId } })) as ToolCallResult;
    assert.ok(!getRes.isError, firstText(getRes));
    const desc = getRes.structuredContent as unknown as DescribedAsset;
    const blocks = desc.pages[0]!.blocks;

    const rect = blocks.find((b) => b.name === "badge-box") as DescribedShapeBlock;
    assert.equal(rect.type, "rectangle");
    assert.equal(rect.x, 20);
    assert.equal(rect.y, 225);
    assert.equal(rect.borderWidth, 2);
    assert.equal(rect.borderColor, "#0044cc");
    assert.equal(rect.color, "#ddeeff");

    const line = blocks.find((b) => b.name === "divider") as DescribedLineBlock;
    assert.equal(line.type, "line");
    assert.equal(line.color, "#333333");

    const qr = blocks.find((b) => b.name === "promo-qr") as DescribedQrcodeBlock;
    assert.equal(qr.type, "qrcode");
    assert.equal(qr.width, 35);
    assert.equal(qr.height, 35);
    assert.equal(qr.content, "https://langdock.com/updated");
    assert.equal(qr.barColor, "#0033a0");
    assert.equal(qr.opacity, 0.9);

    assert.equal(blocks.find((b) => b.name === "dot-mark"), undefined);

    // Export and reopen losslessly -> shape/line/qrcode blocks persist
    const exp = (await client.callTool({ name: "export_asset", arguments: { docId } })) as ToolCallResult;
    const link = (exp.content ?? []).find((c) => c.type === "resource_link");
    const read = await client.readResource({ uri: link!.uri! });
    const pdfBytes = new Uint8Array(Buffer.from((read.contents[0] as { blob: string }).blob, "base64"));

    const reopened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(pdfBytes, "with-shapes.pdf") },
    })) as ToolCallResult;
    assert.ok(!reopened.isError, firstText(reopened));
    const reopenedGet = (await client.callTool({
      name: "get_asset",
      arguments: { docId: String(reopened.structuredContent?.docId) },
    })) as ToolCallResult;
    const reopenedDesc = reopenedGet.structuredContent as unknown as DescribedAsset;
    assert.deepEqual(reopenedDesc.pages, desc.pages);
  } finally {
    await close();
  }
});


const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const ONE_BY_ONE_PNG = new Uint8Array(Buffer.from(ONE_BY_ONE_PNG_BASE64, "base64"));

function imageFileArg(bytes: Uint8Array, fileName: string, mimeType = "image/png") {
  return {
    fileName,
    mimeType,
    base64: Buffer.from(bytes).toString("base64"),
    size: bytes.length,
  };
}

async function makeAcroFormPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page1 = doc.addPage([600, 800]);
  page1.drawText("Form Page 1", { x: 50, y: 760, size: 16, font });
  const page2 = doc.addPage([600, 800]);
  page2.drawText("Form Page 2", { x: 50, y: 760, size: 16, font });

  const form = doc.getForm();
  const fullName = form.createTextField("full_name");
  fullName.setText("Alice");
  fullName.addToPage(page1, { x: 50, y: 700, width: 200, height: 24 });

  const agree = form.createCheckBox("agree");
  agree.addToPage(page1, { x: 50, y: 650, width: 18, height: 18 });

  const plan = form.createRadioGroup("plan");
  plan.addOptionToPage("free", page1, { x: 50, y: 600, width: 16, height: 16 });
  plan.addOptionToPage("pro", page1, { x: 100, y: 600, width: 16, height: 16 });
  plan.select("free");

  const country = form.createDropdown("country");
  country.addOptions(["DE", "US", "UK"]);
  country.select("DE");
  country.addToPage(page2, { x: 50, y: 700, width: 140, height: 24 });

  return doc.save();
}

async function makeScannedPdfBytes(): Promise<Uint8Array> {
  const srcDoc = await PDFDocument.create();
  const font = await srcDoc.embedFont(StandardFonts.Helvetica);
  const srcPage = srcDoc.addPage([595, 842]);
  srcPage.drawRectangle({ x: 0, y: 0, width: 595, height: 842, color: rgb(1, 1, 1) });
  srcPage.drawText("Invoice Total 420 USD", { x: 56, y: 740, size: 22, font, color: rgb(0, 0, 0) });
  srcPage.drawText("Customer Reference ACME-99", { x: 56, y: 690, size: 18, font, color: rgb(0, 0, 0) });
  const srcBytes = await srcDoc.save();

  const tempDir = await fs.mkdtemp(path.join(tmpdir(), "mcp-ocr-test-"));
  try {
    const srcPath = path.join(tempDir, "src.pdf");
    const pngPrefix = path.join(tempDir, "raster");
    await fs.writeFile(srcPath, srcBytes);
    execFileSync("pdftoppm", ["-png", "-r", "200", "-f", "1", "-l", "1", "-singlefile", srcPath, pngPrefix]);
    const pngBytes = new Uint8Array(await fs.readFile(`${pngPrefix}.png`));

    const scanDoc = await PDFDocument.create();
    const embeddedPng = await scanDoc.embedPng(pngBytes);
    const scanPage = scanDoc.addPage([595, 842]);
    scanPage.drawImage(embeddedPng, { x: 0, y: 0, width: 595, height: 842 });
    return await scanDoc.save();
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function readPdfTextWithPdfjs(bytes: Uint8Array, pageNum = 1): Promise<{ fullText: string; hasImageOp: boolean }> {
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(pageNum);
    const content = await page.getTextContent();
    const items = content.items
      .map((item) => ("str" in item ? item.str.trim() : ""))
      .filter((s) => s.length > 0);
    const ops = await page.getOperatorList();
    return {
      fullText: items.join("\n"),
      hasImageOp: ops.fnArray.includes(pdfjs.OPS.paintImageXObject),
    };
  } finally {
    await task.destroy().catch(() => {});
  }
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
      chunks.push(Buffer.from(decodePDFRawStream(obj).decode()).toString("latin1"));
    }
  }
  return chunks.join("\n");
}

test("MCP apply_asset_edits supports tables, linear barcodes, fields, svg, links, layout, and page ops", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const { client, close } = await connectTestClient();
  try {
    const opened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "sample-onepager.pdf") },
    })) as ToolCallResult;
    assert.ok(!opened.isError, firstText(opened));
    const docId = String(opened.structuredContent?.docId);

    const applied = (await client.callTool({
      name: "apply_asset_edits",
      arguments: {
        docId,
        baseVersion: 1,
        ops: [
          { op: "add_page", width: 210, height: 297 },
          {
            op: "add_block",
            page: 2,
            type: "table",
            name: "price-table",
            x: 10,
            y: 15,
            width: 180,
            height: 45,
            table: { head: ["Item", "Qty"], body: [["Widget", "2"], ["Bolt", "5"]] },
          },
          {
            op: "set_table",
            block: "price-table",
            head: ["Product", "Count"],
            body: [["Widget Pro", "4"]],
            showHead: true,
            repeatHead: true,
            headWidthPercentages: [75, 25],
            tableStyles: { borderColor: "#222", borderWidth: 0.5 },
            headStyles: { fontName: "NotoSans-Bold", backgroundColor: "#eef" },
            bodyStyles: { alternateBackgroundColor: "#fafafa" },
          },
          { op: "set_link", block: "price-table", link: "https://langdock.com/pricing" },
          { op: "add_block", page: 2, type: "code128", name: "bc-128", x: 10, y: 70, width: 55, height: 20, text: "INV-2026" },
          { op: "set_text", block: "bc-128", text: "INV-9999" },
          { op: "set_style", block: "bc-128", style: { barColor: "#003", textColor: "#111", includetext: false } },
          { op: "add_block", page: 2, type: "ean13", name: "bc-ean13", x: 75, y: 70, width: 55, height: 20, text: "4006381333931" },
          { op: "add_block", page: 2, type: "code39", name: "bc-39", x: 140, y: 70, width: 55, height: 20, text: "ABC 123" },
          { op: "add_block", page: 2, type: "upca", name: "bc-upca", x: 10, y: 100, width: 55, height: 20, text: "012345678905" },
          { op: "add_block", page: 2, type: "pdf417", name: "bc-417", x: 75, y: 100, width: 70, height: 25, text: "HELLO PDF417" },
          { op: "add_block", page: 2, type: "checkbox", name: "chk-1", x: 10, y: 135, width: 8, height: 8, text: "true" },
          { op: "set_text", block: "chk-1", text: "false" },
          { op: "add_block", page: 2, type: "radioGroup", name: "rad-1", x: 25, y: 135, width: 8, height: 8, text: "false", group: "grpA" },
          { op: "set_style", block: "rad-1", style: { color: "#0a0", group: "grpB" } },
          { op: "add_block", page: 2, type: "date", name: "dt-1", x: 45, y: 135, width: 45, height: 10, text: "2026/12/08", format: "YYYY-MM-DD" },
          { op: "set_style", block: "dt-1", style: { fontName: "NotoSans-Bold", fontSize: 12, format: "DD.MM.YYYY" } },
          { op: "add_block", page: 2, type: "time", name: "tm-1", x: 100, y: 135, width: 35, height: 10, text: "09:45", format: "HH:mm" },
          { op: "set_style", block: "tm-1", style: { fontColor: "#334", locale: "de" } },
          {
            op: "add_block",
            page: 2,
            type: "svg",
            name: "svg-1",
            x: 150,
            y: 135,
            width: 25,
            height: 25,
            text: '<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="#00f"/></svg>',
            link: "https://langdock.com/svg",
          },
          { op: "add_block", page: 2, type: "rectangle", name: "lay-1", x: 10, y: 180, width: 20, height: 10 },
          { op: "add_block", page: 2, type: "rectangle", name: "lay-2", x: 50, y: 195, width: 30, height: 20 },
          { op: "add_block", page: 2, type: "rectangle", name: "lay-3", x: 100, y: 210, width: 20, height: 10 },
          { op: "align", blocks: ["lay-1", "lay-2", "lay-3"], alignment: "top" },
          { op: "distribute", blocks: ["lay-1", "lay-2", "lay-3"], axis: "horizontal" },
          { op: "reorder_block", block: "lay-1", order: "front" },
          { op: "reorder_block", block: "lay-3", order: "back" },
          { op: "duplicate_page", page: 2 },
          { op: "move_page", page: 3, toPage: 1 },
          { op: "delete_page", page: 1 },
        ],
      },
    })) as ToolCallResult;
    assert.ok(!applied.isError, firstText(applied));
    assertNoLongBase64("apply_asset_edits (extended)", applied);
    assert.equal(applied.structuredContent?.version, 2);
    const opResults = applied.structuredContent?.results as Array<{ ok: boolean; op: string; message?: string }>;
    assert.ok(opResults.every((r) => r.ok), JSON.stringify(opResults));

    const getRes = (await client.callTool({ name: "get_asset", arguments: { docId } })) as ToolCallResult;
    assert.ok(!getRes.isError, firstText(getRes));
    assertNoLongBase64("get_asset (extended)", getRes);
    const desc = getRes.structuredContent as unknown as DescribedAsset;
    assert.equal(desc.pages.length, 2);

    const p2Blocks = desc.pages[1]!.blocks;
    const tbl = p2Blocks.find((b) => b.name === "price-table") as DescribedTableBlock;
    assert.equal(tbl.type, "table");
    assert.deepEqual(tbl.head, ["Product", "Count"]);
    assert.deepEqual(tbl.body, [["Widget Pro", "4"]]);
    assert.equal(tbl.repeatHead, true);
    assert.deepEqual(tbl.headWidthPercentages, [75, 25]);
    assert.equal(tbl.link, "https://langdock.com/pricing");

    const bc128 = p2Blocks.find((b) => b.name === "bc-128") as DescribedLinearBarcodeBlock;
    assert.equal(bc128.type, "code128");
    assert.equal(bc128.content, "INV-9999");
    assert.equal(bc128.barColor, "#000033");
    assert.equal(bc128.textColor, "#111111");
    assert.equal(bc128.includetext, false);
    assert.equal((p2Blocks.find((b) => b.name === "bc-ean13") as DescribedLinearBarcodeBlock).type, "ean13");
    assert.equal((p2Blocks.find((b) => b.name === "bc-39") as DescribedLinearBarcodeBlock).type, "code39");
    assert.equal((p2Blocks.find((b) => b.name === "bc-upca") as DescribedLinearBarcodeBlock).type, "upca");
    assert.equal((p2Blocks.find((b) => b.name === "bc-417") as DescribedLinearBarcodeBlock).type, "pdf417");

    const chk = p2Blocks.find((b) => b.name === "chk-1") as DescribedCheckboxBlock;
    assert.equal(chk.type, "checkbox");
    assert.equal(chk.checked, false);

    const rad = p2Blocks.find((b) => b.name === "rad-1") as DescribedRadioGroupBlock;
    assert.equal(rad.type, "radioGroup");
    assert.equal(rad.group, "grpB");
    assert.equal(rad.color, "#00aa00");

    const dt = p2Blocks.find((b) => b.name === "dt-1") as DescribedDateBlock;
    assert.equal(dt.type, "date");
    assert.equal(dt.fontName, "NotoSans-Bold");
    assert.equal(dt.fontSize, 12);
    assert.equal(dt.format, "DD.MM.YYYY");

    const tm = p2Blocks.find((b) => b.name === "tm-1") as DescribedTimeBlock;
    assert.equal(tm.type, "time");
    assert.equal(tm.fontColor, "#333344");
    assert.equal(tm.locale, "de");

    const svg = p2Blocks.find((b) => b.name === "svg-1") as DescribedSvgBlock;
    assert.equal(svg.type, "svg");
    assert.ok(svg.bytes > 0);
    assert.equal(svg.link, "https://langdock.com/svg");

    const lay1 = p2Blocks.find((b) => b.name === "lay-1") as DescribedShapeBlock;
    const lay2 = p2Blocks.find((b) => b.name === "lay-2") as DescribedShapeBlock;
    const lay3 = p2Blocks.find((b) => b.name === "lay-3") as DescribedShapeBlock;
    assert.equal(lay1.y, 180);
    assert.equal(lay2.y, 180);
    assert.equal(lay3.y, 180);
    assert.equal(lay2.x, 50);
    assert.equal(p2Blocks[0]!.name, "lay-3");
    assert.equal(p2Blocks[p2Blocks.length - 1]!.name, "lay-1");

    // Export and reopen losslessly
    const exp = (await client.callTool({ name: "export_asset", arguments: { docId } })) as ToolCallResult;
    assert.ok(!exp.isError, firstText(exp));
    const link = (exp.content ?? []).find((c) => c.type === "resource_link");
    const read = await client.readResource({ uri: link!.uri! });
    const pdfBytes = new Uint8Array(Buffer.from((read.contents[0] as { blob: string }).blob, "base64"));

    const reopened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(pdfBytes, "extended-roundtrip.pdf") },
    })) as ToolCallResult;
    assert.ok(!reopened.isError, firstText(reopened));
    const reopenedGet = (await client.callTool({
      name: "get_asset",
      arguments: { docId: String(reopened.structuredContent?.docId) },
    })) as ToolCallResult;
    assert.deepEqual((reopenedGet.structuredContent as unknown as DescribedAsset).pages, desc.pages);
  } finally {
    await close();
  }
});

test("MCP get_pdf_forms and apply_pdf_edits inspect forms, edit touch-up docs, and export PDF", async () => {
  const formPdfBytes = await makeAcroFormPdfBytes();
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const { client, close } = await connectTestClient();
  try {
    // 1. Inspect AcroForm directly from file
    const directForms = (await client.callTool({
      name: "get_pdf_forms",
      arguments: { file: fileArg(formPdfBytes, "form.pdf") },
    })) as ToolCallResult;
    assert.ok(!directForms.isError, firstText(directForms));
    assertNoLongBase64("get_pdf_forms (file)", directForms);
    const directFields = directForms.structuredContent?.fields as Array<{ name: string; type: string }>;
    assert.deepEqual(
      directFields.map((f) => f.name).sort(),
      ["agree", "country", "full_name", "plan"],
    );

    // 2. Reject design-mode docId in apply_pdf_edits
    const designOpened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "sample-onepager.pdf") },
    })) as ToolCallResult;
    const designId = String(designOpened.structuredContent?.docId);
    const wrongMode = (await client.callTool({
      name: "apply_pdf_edits",
      arguments: {
        docId: designId,
        ops: [{ op: "set_watermark", watermark: { text: "NOPE" } }],
      },
    })) as ToolCallResult;
    assert.equal(wrongMode.isError, true);
    assert.match(firstText(wrongMode), /design mode/i);
    assert.match(firstText(wrongMode), /apply_asset_edits/);

    // 3. Open AcroForm PDF in touch-up mode and inspect forms by docId
    const opened = (await client.callTool({
      name: "open_pdf_editor",
      arguments: { file: fileArg(formPdfBytes, "form.pdf") },
    })) as ToolCallResult;
    assert.ok(!opened.isError, firstText(opened));
    const docId = String(opened.structuredContent?.docId);

    const docForms = (await client.callTool({
      name: "get_pdf_forms",
      arguments: { docId },
    })) as ToolCallResult;
    assert.ok(!docForms.isError, firstText(docForms));
    assert.deepEqual(docForms.structuredContent?.formValues, {});
    assert.equal(docForms.structuredContent?.flattenForms, false);

    // 4. Apply comprehensive touch-up edits
    const batch1 = (await client.callTool({
      name: "apply_pdf_edits",
      arguments: {
        docId,
        baseVersion: 1,
        images: [imageFileArg(ONE_BY_ONE_PNG, "stamp.png")],
        ops: [
          { op: "set_form_values", values: { full_name: "Bob", agree: true, country: "US", plan: "pro" } },
          { op: "set_flatten_forms", flatten: true },
          { op: "set_watermark", watermark: { text: "CONFIDENTIAL", opacity: 0.25, fontSize: 40, color: "#c00", angle: -35 } },
          {
            op: "set_metadata",
            metadata: { title: "Edited Form PDF", author: "Langdock QA", subject: "AcroForms", keywords: "forms, test" },
          },
          {
            op: "set_header_footer",
            headerFooter: { headerCenter: "TOP HEADER", footerRight: "Page {page} of {pages}", pageNumbers: true },
          },
          { op: "add_component", page: 1, type: "text", x: 50, y: 160, text: "Initial note", link: "https://langdock.com/initial" },
          { op: "add_component", page: 1, type: "arrow", x: 50, y: 220, x2: 220, y2: 260, arrowhead: true, color: "#0044cc" },
          {
            op: "add_component",
            page: 1,
            type: "pen",
            x: 50,
            y: 300,
            points: [
              { x: 50, y: 300 },
              { x: 80, y: 320 },
              { x: 110, y: 305 },
            ],
            strokeWidth: 2,
          },
          { op: "add_component", page: 1, type: "image", x: 250, y: 220, width: 40, height: 40, image: 0 },
          { op: "add_component", page: 1, type: "rect", x: 300, y: 300, width: 60, height: 30 },
          { op: "crop_page", page: 1, cropBox: { x: 10, y: 10, width: 580, height: 780 } },
          { op: "rotate_page", page: 2, by: 90 },
          { op: "add_page", afterPage: 2, width: 500, height: 700 },
          { op: "add_page", afterPage: 3, width: 400, height: 500 },
          { op: "move_page", page: 4, toPage: 3 },
          { op: "delete_page", page: 3 },
        ],
      },
    })) as ToolCallResult;
    assert.ok(!batch1.isError, firstText(batch1));
    assertNoLongBase64("apply_pdf_edits (batch1)", batch1);
    const results1 = batch1.structuredContent?.results as Array<{ index: number; op: string; ok: boolean; id?: string }>;
    assert.ok(results1.every((r) => r.ok), JSON.stringify(results1));
    const textCompId = results1[5]!.id!;
    const rectCompId = results1[9]!.id!;

    // Update and delete components in a follow-up batch
    const batch2 = (await client.callTool({
      name: "apply_pdf_edits",
      arguments: {
        docId,
        baseVersion: 2,
        ops: [
          { op: "update_component", id: textCompId, text: "Updated note", link: "mailto:forms@langdock.com" },
          { op: "delete_component", id: rectCompId },
        ],
      },
    })) as ToolCallResult;
    assert.ok(!batch2.isError, firstText(batch2));
    const results2 = batch2.structuredContent?.results as Array<{ ok: boolean }>;
    assert.ok(results2.every((r) => r.ok), JSON.stringify(results2));

    // Verify staged form state via get_pdf_forms
    const updatedForms = (await client.callTool({
      name: "get_pdf_forms",
      arguments: { docId },
    })) as ToolCallResult;
    assert.deepEqual(updatedForms.structuredContent?.formValues, {
      full_name: "Bob",
      agree: true,
      country: "US",
      plan: "pro",
    });
    assert.equal(updatedForms.structuredContent?.flattenForms, true);

    // 5. Export via export_pdf and inspect output PDF structure
    const exp = (await client.callTool({ name: "export_pdf", arguments: { docId } })) as ToolCallResult;
    assert.ok(!exp.isError, firstText(exp));
    assertNoLongBase64("export_pdf (touchup edits)", exp);
    const link = (exp.content ?? []).find((c) => c.type === "resource_link");
    assert.ok(link?.uri);
    const read = await client.readResource({ uri: link!.uri! });
    const exportedBytes = new Uint8Array(Buffer.from((read.contents[0] as { blob: string }).blob!, "base64"));

    // Forms flattened
    assert.deepEqual(await inspectPdfForms(exportedBytes), []);

    const loaded = await PDFDocument.load(exportedBytes);
    assert.equal(loaded.getPageCount(), 3);
    assert.equal(loaded.getTitle(), "Edited Form PDF");
    assert.equal(loaded.getAuthor(), "Langdock QA");
    assert.equal(loaded.getSubject(), "AcroForms");
    assert.match(loaded.getKeywords() ?? "", /forms/);
    assert.deepEqual(loaded.getPage(0).getCropBox(), { x: 10, y: 10, width: 580, height: 780 });

    const s0 = pageContentText(loaded, 0);
    assert.ok(s0.includes("FlatWidget"), "flattened form widgets should appear in page content");
    assert.ok(s0.includes("Tj") || s0.includes("TJ"), "watermark/header/text should draw text ops");

    const annots = loaded.getPage(0).node.Annots();
    assert.ok(annots, "expected Link annotation on page 1");
    const uris: string[] = [];
    for (let i = 0; i < annots.size(); i++) {
      const dict = annots.lookupMaybe(i, PDFDict);
      if (!dict) continue;
      if (dict.get(PDFName.of("Subtype")) === PDFName.of("Link")) {
        const action = dict.lookup(PDFName.of("A"), PDFDict);
        uris.push(action.lookup(PDFName.of("URI"), PDFString).decodeText());
      }
    }
    assert.deepEqual(uris, ["mailto:forms@langdock.com"]);
  } finally {
    await close();
  }
});

test("MCP ocr_pdf adds searchable text layer to scanned PDF", async () => {
  const scannedBytes = await makeScannedPdfBytes();
  const { client, close } = await connectTestClient();
  try {
    const res = (await client.callTool({
      name: "ocr_pdf",
      arguments: {
        file: fileArg(scannedBytes, "scanned-invoice.pdf"),
        lang: "eng",
      },
    })) as ToolCallResult;
    assert.ok(!res.isError, firstText(res));
    assertNoLongBase64("ocr_pdf", res);
    assert.equal(res.structuredContent?.mode, "touchup");
    assert.deepEqual(res.structuredContent?.pagesProcessed, [1]);
    assert.deepEqual(res.structuredContent?.pagesSkipped, []);
    assert.ok(Number(res.structuredContent?.totalWords) > 0);
    assert.ok(Number(res.structuredContent?.averageConfidence) > 50);
    const ocrDocId = String(res.structuredContent?.docId);
    assert.ok(ocrDocId.length > 0);

    const link = (res.content ?? []).find((c) => c.type === "resource_link");
    assert.equal(link?.uri, `file:///pdf/${ocrDocId}.pdf`);
    const read = await client.readResource({ uri: link!.uri! });
    const outBytes = new Uint8Array(Buffer.from((read.contents[0] as { blob: string }).blob!, "base64"));

    const extracted = await readPdfTextWithPdfjs(outBytes, 1);
    assert.equal(extracted.hasImageOp, true);
    assert.match(extracted.fullText, /Invoice Total/);
    assert.match(extracted.fullText, /ACME-99/);
  } finally {
    await close();
  }
});

test("HTTP snapshot options and touch-up OCR, forms, and extract routes", async () => {
  const formPdfBytes = await makeAcroFormPdfBytes();
  const scannedBytes = await makeScannedPdfBytes();
  const twoPageBytes = await twoPageTextPdfBytes();

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. POST /api/snapshots (legacy PdfDoc + wrapped { doc, redactedPagePngs, flatten } + validation)
    const legacyDoc = emptyDoc("Legacy Snapshot");
    const legacySnapRes = await fetch(`${baseUrl}/api/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(legacyDoc),
    });
    assert.equal(legacySnapRes.status, 200);
    const legacySnap = (await legacySnapRes.json()) as { id: string; url: string };
    assert.match(legacySnap.url, /\/download\//);
    const legacyPdfRes = await fetch(legacySnap.url);
    assert.equal(legacyPdfRes.status, 200);
    const legacyPdfBuf = new Uint8Array(await legacyPdfRes.arrayBuffer());
    assert.equal(Buffer.from(legacyPdfBuf.subarray(0, 5)).toString("latin1"), "%PDF-");

    // Upload AcroForm PDF to create a backed touch-up doc, then snapshot with redactedPagePngs + flatten
    const uploadFormRes = await fetch(`${baseUrl}/api/docs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "form.pdf", pdfBase64: Buffer.from(formPdfBytes).toString("base64") }),
    });
    assert.equal(uploadFormRes.status, 200);
    const formDoc = (await uploadFormRes.json()) as PdfDoc;
    const snapDoc: PdfDoc = structuredClone(formDoc);
    snapDoc.pages[0]!.components.push(defaultComponent("whiteout", 20, 20));
    snapDoc.formValues = { country: "UK" };

    const wrappedSnapRes = await fetch(`${baseUrl}/api/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        doc: snapDoc,
        redactedPagePngs: { "0": `data:image/png;base64,${ONE_BY_ONE_PNG_BASE64}` },
        flatten: true,
      }),
    });
    assert.equal(wrappedSnapRes.status, 200);
    const wrappedSnap = (await wrappedSnapRes.json()) as { id: string; url: string };
    const wrappedPdfRes = await fetch(wrappedSnap.url);
    assert.equal(wrappedPdfRes.status, 200);
    const wrappedPdfBuf = new Uint8Array(await wrappedPdfRes.arrayBuffer());
    assert.deepEqual(await inspectPdfForms(wrappedPdfBuf), [], "snapshot flatten:true should flatten AcroForms");
    const wrappedLoaded = await PDFDocument.load(wrappedPdfBuf);
    const redactedStream = pageContentText(wrappedLoaded, 0);
    assert.ok(!redactedStream.includes("Form Page 1"), "original source text must be stripped on redacted page");
    assert.match(redactedStream, /\bDo\b/, "redacted raster PNG should be drawn");

    // Invalid snapshot payloads -> 400, unknown download -> 404
    for (const badBody of [
      { pages: [] },
      { doc: legacyDoc, redactedPagePngs: [] },
      { doc: legacyDoc, redactedPagePngs: { "-1": ONE_BY_ONE_PNG_BASE64 } },
      { doc: legacyDoc, redactedPagePngs: { "0": "" } },
      { doc: legacyDoc, redactedPagePngs: { "0": 123 } },
    ]) {
      const badRes = await fetch(`${baseUrl}/api/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badBody),
      });
      assert.equal(badRes.status, 400);
    }
    assert.equal((await fetch(`${baseUrl}/download/does-not-exist`)).status, 404);

    // 2. GET /api/docs/:id/forms
    assert.equal((await fetch(`${baseUrl}/api/docs/does-not-exist/forms`)).status, 404);
    const getForms1 = await fetch(`${baseUrl}/api/docs/${formDoc.id}/forms`);
    assert.equal(getForms1.status, 200);
    const formsBody1 = (await getForms1.json()) as { fields: Array<{ name: string }>; formValues: Record<string, unknown>; flattenForms: boolean };
    assert.equal(formsBody1.fields.length, 4);
    assert.deepEqual(formsBody1.formValues, {});
    assert.equal(formsBody1.flattenForms, false);

    await fetch(`${baseUrl}/api/docs/${formDoc.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...formDoc, baseVersion: 1, formValues: { full_name: "Dana" }, flattenForms: true }),
    });
    const getForms2 = await fetch(`${baseUrl}/api/docs/${formDoc.id}/forms`);
    const formsBody2 = (await getForms2.json()) as { formValues: Record<string, unknown>; flattenForms: boolean };
    assert.deepEqual(formsBody2.formValues, { full_name: "Dana" });
    assert.equal(formsBody2.flattenForms, true);

    // 3. GET /api/docs/:id/scanned and POST /api/docs/:id/ocr
    assert.equal((await fetch(`${baseUrl}/api/docs/does-not-exist/scanned`)).status, 404);
    assert.equal(
      (
        await fetch(`${baseUrl}/api/docs/does-not-exist/ocr`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
      ).status,
      404,
    );

    const blankRes = await fetch(`${baseUrl}/api/docs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Blank" }),
    });
    const blankDoc = (await blankRes.json()) as PdfDoc;
    const blankScanRes = await fetch(`${baseUrl}/api/docs/${blankDoc.id}/scanned`);
    assert.equal(blankScanRes.status, 200);
    const blankScanBody = (await blankScanRes.json()) as { totalPages: number; scannedPages: number[]; digitalPages: number[] };
    assert.equal(blankScanBody.totalPages, 1);
    assert.deepEqual(blankScanBody.scannedPages, []);
    assert.deepEqual(blankScanBody.digitalPages, [1]);

    const uploadScanRes = await fetch(`${baseUrl}/api/docs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "scan.pdf", pdfBase64: Buffer.from(scannedBytes).toString("base64") }),
    });
    const scanDoc = (await uploadScanRes.json()) as PdfDoc;
    const scanCheckRes = await fetch(`${baseUrl}/api/docs/${scanDoc.id}/scanned`);
    assert.equal(scanCheckRes.status, 200);
    const scanCheckBody = (await scanCheckRes.json()) as { available: boolean; scannedPages: number[]; digitalPages: number[] };
    assert.equal(scanCheckBody.available, true);
    assert.deepEqual(scanCheckBody.scannedPages, [1]);
    assert.deepEqual(scanCheckBody.digitalPages, []);

    const ocrPostRes = await fetch(`${baseUrl}/api/docs/${scanDoc.id}/ocr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lang: "eng" }),
    });
    assert.equal(ocrPostRes.status, 200);
    const ocrPostBody = (await ocrPostRes.json()) as {
      doc: PdfDoc;
      pagesProcessed: number[];
      totalWords: number;
      downloadUrl: string;
    };
    assert.deepEqual(ocrPostBody.pagesProcessed, [1]);
    assert.ok(ocrPostBody.totalWords > 0);
    const ocrPdfDownload = await fetch(ocrPostBody.downloadUrl);
    assert.equal(ocrPdfDownload.status, 200);
    const ocrPdfBuf = new Uint8Array(await ocrPdfDownload.arrayBuffer());
    const ocrExtracted = await readPdfTextWithPdfjs(ocrPdfBuf, 1);
    assert.match(ocrExtracted.fullText, /Invoice Total/);

    // 4. POST /api/docs/:id/extract
    assert.equal(
      (
        await fetch(`${baseUrl}/api/docs/does-not-exist/extract`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pages: [1] }),
        })
      ).status,
      404,
    );

    const uploadTwoRes = await fetch(`${baseUrl}/api/docs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "two-pages.pdf", pdfBase64: Buffer.from(twoPageBytes).toString("base64") }),
    });
    const twoPageDoc = (await uploadTwoRes.json()) as PdfDoc;

    for (const badExtract of [{ pages: [] }, { pages: [0] }, { pages: [3] }, {}]) {
      const badExtRes = await fetch(`${baseUrl}/api/docs/${twoPageDoc.id}/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badExtract),
      });
      assert.equal(badExtRes.status, 400);
    }

    const extractPagesRes = await fetch(`${baseUrl}/api/docs/${twoPageDoc.id}/extract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pages: [2, 1], title: "Reversed Extract" }),
    });
    assert.equal(extractPagesRes.status, 200);
    const extractPagesBody = (await extractPagesRes.json()) as { doc: PdfDoc; downloadUrl: string };
    assert.equal(extractPagesBody.doc.title, "Reversed Extract");
    assert.equal(extractPagesBody.doc.pages.length, 2);
    const extPdfBuf = new Uint8Array(await (await fetch(extractPagesBody.downloadUrl)).arrayBuffer());
    const extLoaded = await PDFDocument.load(extPdfBuf);
    assert.equal(extLoaded.getPageCount(), 2);
    assert.match((await readPdfTextWithPdfjs(extPdfBuf, 1)).fullText, /Page 2 sample text/);
    assert.match((await readPdfTextWithPdfjs(extPdfBuf, 2)).fullText, /Page 1 sample text/);

    const extractRangesRes = await fetch(`${baseUrl}/api/docs/${twoPageDoc.id}/extract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ranges: ["2"] }),
    });
    assert.equal(extractRangesRes.status, 200);
    const extractRangesBody = (await extractRangesRes.json()) as { doc: PdfDoc };
    assert.equal(extractRangesBody.doc.pages.length, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("MCP apply_pdf_edits validates, normalizes, and embeds touch-up text fonts", async () => {
  const { client, close } = await connectTestClient();
  try {
    const open = (await client.callTool({
      name: "open_pdf_editor",
      arguments: { title: "Touchup Fonts" },
    })) as ToolCallResult;
    assert.ok(!open.isError, firstText(open));
    const docId = String(open.structuredContent?.docId);

    const invalid = (await client.callTool({
      name: "apply_pdf_edits",
      arguments: {
        docId,
        baseVersion: 1,
        ops: [
          {
            op: "add_component",
            page: 1,
            type: "text",
            x: 40,
            y: 40,
            text: "Should fail",
            fontFamily: "Comic Sans MS",
          },
        ],
      },
    })) as ToolCallResult;
    assert.equal(invalid.isError, true);
    const invResults = invalid.structuredContent?.results as Array<{ ok: boolean; message?: string }>;
    assert.equal(invResults[0]?.ok, false);
    assert.match(invResults[0]?.message ?? "", /Unsupported fontFamily/);

    const addRes = (await client.callTool({
      name: "apply_pdf_edits",
      arguments: {
        docId,
        baseVersion: 1,
        ops: [
          {
            op: "add_component",
            page: 1,
            type: "text",
            x: 40,
            y: 60,
            width: 300,
            height: 32,
            text: "Alias Font äöüß€",
            fontFamily: "open-sans",
            fontSize: 16,
          },
          {
            op: "add_component",
            page: 1,
            type: "text",
            x: 40,
            y: 110,
            width: 300,
            height: 32,
            text: "Standard Alias",
            fontFamily: "Arial",
          },
        ],
      },
    })) as ToolCallResult;
    assert.ok(!addRes.isError, firstText(addRes));
    const addResults = addRes.structuredContent?.results as Array<{ ok: boolean; id?: string }>;
    assert.equal(addResults[0]?.ok, true);
    assert.equal(addResults[1]?.ok, true);
    const firstId = addResults[0]!.id!;
    const secondId = addResults[1]!.id!;

    const fetched = docStore.get(docId);
    assert.ok(fetched);
    const comp1 = fetched.pages[0]!.components.find((c) => c.id === firstId);
    const comp2 = fetched.pages[0]!.components.find((c) => c.id === secondId);
    assert.equal(comp1?.fontFamily, "OpenSans");
    assert.equal(comp2?.fontFamily, "Helvetica, Arial, sans-serif");

    const updBad = (await client.callTool({
      name: "apply_pdf_edits",
      arguments: {
        docId,
        baseVersion: 2,
        ops: [{ op: "update_component", id: firstId, fontFamily: "UnknownFont" }],
      },
    })) as ToolCallResult;
    const updBadRes = updBad.structuredContent?.results as Array<{ ok: boolean }>;
    assert.equal(updBadRes[0]?.ok, false);

    const updOk = (await client.callTool({
      name: "apply_pdf_edits",
      arguments: {
        docId,
        baseVersion: 2,
        ops: [{ op: "update_component", id: firstId, fontFamily: "JetBrains Mono", fontWeight: 700 }],
      },
    })) as ToolCallResult;
    const updOkRes = updOk.structuredContent?.results as Array<{ ok: boolean }>;
    assert.equal(updOkRes[0]?.ok, true);
    assert.equal((docStore.get(docId))?.pages[0]!.components.find((c) => c.id === firstId)?.fontFamily, "JetBrainsMono");

    const exp = (await client.callTool({ name: "export_pdf", arguments: { docId } })) as ToolCallResult;
    assert.ok(!exp.isError, firstText(exp));
    const link = (exp.content ?? []).find((c) => c.type === "resource_link");
    assert.ok(link?.uri);
    const read = await client.readResource({ uri: link!.uri! });
    const pdfBytes = new Uint8Array(Buffer.from((read.contents[0] as { blob: string }).blob!, "base64"));
    const extracted = await readPdfTextWithPdfjs(pdfBytes, 1);
    assert.match(extracted.fullText, /Alias Font äöüß€/);
    assert.match(extracted.fullText, /Standard Alias/);
  } finally {
    await close();
  }
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import { createServer } from "../server.ts";

// Chat hosts add their own bookkeeping keys (e.g. document_id) to attachment objects.
// Every tool that takes a file must accept and ignore them instead of rejecting the call.
const server = createServer("");
const client = new Client({ name: "file-attachments-test", version: "1" });
let pdfBase64 = "";
const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

before(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const pdf = await PDFDocument.create();
  pdf.addPage([595.28, 841.89]);
  pdf.addPage([595.28, 841.89]);
  pdfBase64 = Buffer.from(await pdf.save()).toString("base64");
});
after(async () => {
  await Promise.all([client.close(), server.close()]);
});

const hostFile = (extra: Record<string, unknown> = {}) => ({
  fileName: "sample.pdf",
  mimeType: "application/pdf",
  base64: pdfBase64,
  size: Math.floor((pdfBase64.length * 3) / 4),
  document_id: "doc-123",
  id: "att-1",
  url: "https://files.example.com/sample.pdf",
  download_url: "https://files.example.com/sample.pdf?dl=1",
  extra_host_key: true,
  ...extra,
});

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
  assert.doesNotMatch(text, /Unrecognized key/i, `${name}: ${text}`);
  assert.equal(!!res.isError, false, `${name}: ${text}`);
  return (res.structuredContent ?? {}) as Record<string, any>;
}

test("open_pdf_editor accepts an attachment with document_id and other host keys", async () => {
  const r = await call("open_pdf_editor", { file: hostFile() });
  assert.ok(r.docId);
});

test("open_asset_editor accepts an attachment with document_id and other host keys", async () => {
  const r = await call("open_asset_editor", { file: hostFile() });
  assert.ok(r.docId);
});

test("split, merge, compress and form tools accept host attachment keys", async () => {
  await call("split_pdf", { file: hostFile(), ranges: ["1", "2"] });
  await call("merge_pdfs", { files: [hostFile(), hostFile({ document_id: "doc-456" })] });
  await call("compress_pdf", { file: hostFile() });
  await call("get_pdf_forms", { file: hostFile() });
});

test("attachment aliases and data URLs are normalized", async () => {
  const r = await call("open_pdf_editor", {
    file: { file_name: "alias.pdf", mime_type: "application/pdf", data: `data:application/pdf;base64,${pdfBase64}`, document_id: "doc-9" },
  });
  assert.ok(r.docId);
});

test("an attachment without content gets a plain-language error, not a schema dump", async () => {
  const res = await client.callTool({ name: "open_pdf_editor", arguments: { file: { fileName: "x.pdf", document_id: "doc-1" } } });
  assert.equal(res.isError, true);
  const text = (res.content as { text?: string }[])[0]?.text ?? "";
  assert.doesNotMatch(text, /Unrecognized key/);
  assert.match(text, /no content/);
});

test("apply_pdf_edits accepts image attachments with host keys", async () => {
  const opened = await call("open_pdf_editor", { file: hostFile() });
  const r = await call("apply_pdf_edits", {
    docId: opened.docId,
    baseVersion: opened.version ?? 1,
    images: [{ fileName: "dot.png", mimeType: "image/png", base64: PNG_1PX, document_id: "img-1", extra_host_key: 1 }],
    ops: [{ op: "add_component", page: 1, type: "image", x: 10, y: 10, width: 20, height: 20, image: 0 }],
  });
  assert.ok(r);
});

test("published attachment schema stays open while the tool arguments stay closed", async () => {
  const tools = (await client.listTools()).tools;
  for (const name of ["open_pdf_editor", "open_asset_editor", "split_pdf", "compress_pdf", "ocr_pdf", "get_pdf_forms"]) {
    const schema = tools.find((t) => t.name === name)!.inputSchema as any;
    assert.equal(schema.additionalProperties, false, name);
    assert.equal(schema.properties.file.format, "file", name);
    assert.equal(schema.properties.file.additionalProperties, true, name);
  }
});

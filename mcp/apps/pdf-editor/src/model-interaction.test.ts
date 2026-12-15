import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { PDFName, PDFNumber, PDFDocument, StandardFonts, degrees } from "pdf-lib";
import sharp from "sharp";
import { createServer } from "../server.ts";
import { createApp } from "../main.ts";
import { assetStore } from "./asset/store.ts";
import { docStore, VersionConflictError, MissingVersionError } from "./store.ts";
import { defaultComponent, blankPage } from "./types.ts";
import { applyTouchupOps, rotatePage } from "./touchup-ops.ts";
import { budgetToolResult } from "./model-protocol.ts";
import { findTextMatches, extractTextLines } from "./pdf-text-search.ts";
import { docToPdf } from "./pdf-export.ts";
import { diagnoseTouchupPage, diagnoseAssetPage } from "./asset/diagnostics.ts";
import { describeAsset } from "./asset/describe.ts";

const server = createServer();
const client = new Client({ name: "interaction-test", version: "1" });
before(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
});
after(async () => {
  await Promise.all([client.close(), server.close()]);
});
async function call(name: string, args: Record<string, unknown>, error = false): Promise<Record<string, any>> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as { type: string; text?: string; data?: string }[];
  assert.equal(!!res.isError, error, content[0]?.text);
  const data = res.structuredContent as Record<string, any>;
  if (!name.endsWith("_doc"))
    assert.ok(Buffer.byteLength(JSON.stringify([data, content.filter((c) => c.type === "text")])) < 48000);
  return { ...data, image: content.find((c) => c.type === "image")?.data };
}
async function sample(rotated = false) {
  const src = await PDFDocument.create();
  const page = src.addPage([400, 500]);
  page.drawText("Invoice number 12345 for December", {
    x: 40,
    y: 400,
    size: 14,
    font: await src.embedFont(StandardFonts.Helvetica),
  });
  if (rotated) {
    page.setRotation(degrees(90));
    page.setCropBox(15, 20, 350, 440);
  }
  src.addPage([400, 500]);
  return await src.save();
}
async function design() {
  const result = await assetStore.createFromPdf(
    new Uint8Array(await readFile("test/fixtures/sample-onepager.pdf")),
    "demo.pdf",
  );
  assert.ok(result.doc);
  return result.doc;
}
test("Touch-up copies, version checks, no-op, notifications and 20 revisions", () => {
  const doc = docStore.createBlank();
  const id = doc.id!;
  const edits: number[] = [];
  const off = docStore.subscribe(id, (e) => {
    edits.push(e.version);
  });
  assert.equal(docStore.save(doc, "user", { expectedVersion: 1 }).version, 1);
  assert.throws(() => docStore.save(doc, "user", { requireVersion: true }), MissingVersionError);
  docStore.get(id)!.pages.pop();
  assert.equal(docStore.get(id)!.pages.length, 1);
  for (let i = 1; i <= 21; i++)
    docStore.save({ ...doc, title: `edit ${i}` }, "user", { expectedVersion: i, clientId: "window-A" });
  assert.equal(edits.length, 21);
  off();
  assert.equal(docStore.get(id)!.lastEditedClientId, "window-A");
  assert.throws(() => docStore.save(doc, "agent", { expectedVersion: 1 }), VersionConflictError);
  assert.throws(() => docStore.rollback(id, 22, { targetVersion: 1 }));
  const undo = docStore.rollback(id, 22, { steps: 20 });
  assert.equal(undo.doc.version, 23);
  assert.equal(undo.doc.title, "edit 1");
  assert.equal(edits.length, 21);
});
test("Design rollback restores background, versions and retained snapshots", async () => {
  const { id } = await design();
  const first = assetStore.getBackground(id);
  const events: string[] = [];
  const off = assetStore.subscribe(id, (e) => events.push(e.clientId ?? e.source));
  await assetStore.mutatePages(id, { action: "add", baseVersion: 1, clientId: "window-B" });
  await call("undo_pdf", { docId: id, expectedRevision: 2 });
  assert.equal(assetStore.getBackground(id), first);
  assert.deepEqual(events, ["window-B", "agent"]);
  off();
  const text = assetStore.get(id)!.pages[0].blocks.find((b) => b.type === "text")!;
  for (let i = 3; i < 24; i++)
    assetStore.applyOps(id, i, [{ op: "set_text", block: text.name, text: `Line ${i}` }], []);
  assert.throws(() => assetStore.rollback(id, 24, { targetVersion: 3 }));
  const u = assetStore.rollback(id, 24, { steps: 20 });
  assert.equal(u.restoredFromVersion, 4);
  assert.equal(u.doc.version, 25);
});
test("Touch-up HTTP and app save require a matching baseVersion, return current document on conflict", async () => {
  const app = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => app.once("listening", resolve));
  try {
    const addr = app.address();
    assert.ok(addr && typeof addr === "object");
    const doc = docStore.createBlank();
    doc.title = "new";
    const put = (body: object) =>
      fetch(`http://127.0.0.1:${addr.port}/api/docs/${doc.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    assert.equal((await put({ doc })).status, 400);
    assert.equal((await put({ doc, expectedVersion: 1, clientId: "clientA" })).status, 200);
    const stale = await put({ doc, baseVersion: 1 });
    assert.equal(stale.status, 409);
    const conflict = await stale.json();
    assert.equal(conflict.currentVersion, 2);
    assert.equal(conflict.doc.lastEditedClientId, "clientA");
    assert.equal((await call("save_doc", { doc }, true)).code, "missing_version");
    assert.equal((await call("save_doc", { doc, baseVersion: 1 }, true)).doc.version, 2);
    doc.title = "saved via MCP";
    const saved = await call("save_doc", { doc, expectedVersion: 2, clientId: "clientB" });
    assert.equal(saved.version, 3);
    assert.deepEqual(saved.doc, docStore.get(doc.id));
    assert.equal(docStore.get(doc.id!)?.lastEditedClientId, "clientB");
    assert.equal((await call("save_doc", { doc, expectedVersion: 2 }, true)).code, "version_conflict");
  } finally {
    app.close();
  }
});
test("Tool annotations, app-only hydration, no image or pen echo, strict UTF-8 budget", async () => {
  const { tools } = await client.listTools();
  assert.ok(tools.every((t) => t.annotations?.openWorldHint === false));
  assert.equal(tools.find((t) => t.name === "read_pdf")?.annotations?.readOnlyHint, true);
  const doc = docStore.createBlank();
  const src =
    "data:image/png;base64," +
    (
      await sharp({ create: { width: 12, height: 12, channels: 3, background: "red" } })
        .png()
        .toBuffer()
    ).toString("base64");
  doc.pages[0].components.push(
    { ...defaultComponent("image", 0, 0), src, role: "signature" },
    { ...defaultComponent("pen", 20, 20), points: Array.from({ length: 5000 }, (_, i) => ({ x: i, y: 20 })) },
  );
  docStore.save(doc);
  const open = await call("open_pdf_editor", { docId: doc.id });
  assert.ok(!JSON.stringify(open).includes("base64"));
  assert.equal(open.pages[0].components[1].pointCount, 5000);
  assert.ok(open.pages[0].components[0].imageBytes > 0);
  assert.equal((await call("load_doc", { docId: doc.id })).doc.pages[0].components[0].src, src);
  const large = budgetToolResult({
    content: [{ type: "text", text: "🦉".repeat(50000) }],
    structuredContent: { docId: doc.id, pages: Array(200).fill({ text: "x".repeat(1200) }) },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < 48000);
  assert.equal(large.structuredContent?.docId, doc.id);
});
test("read_pdf: source glyph bounds with intrinsic rotation/crop, user crop, scan and component ids", async () => {
  const bytes = await sample(true);
  const matches = await findTextMatches(bytes, 1, "[0-9]+", { regex: true });
  assert.equal(matches.length, 1);
  assert.ok(Math.abs(matches[0].h - 38.92) < 0.1);
  assert.ok(matches[0].x > 360);
  const doc = await docStore.createFromPdf(bytes, "test.pdf", "user");
  const c = defaultComponent("text", 30, 50);
  doc.pages[0].components.push(c);
  docStore.save(doc);
  const r = await call("read_pdf", { docId: doc.id });
  assert.equal(r.unit, "pt");
  assert.equal(r.version, 2);
  assert.deepEqual(r.scannedPages, [2]);
  assert.equal(r.pages[0].components[0].id, c.id);
  assert.match(r.pages[0].textLines[0].text, /Invoice/);
  doc.pages[0].cropBox = { x: 0, y: 0, width: 70, height: 70 };
  assert.deepEqual(await extractTextLines(bytes, doc.pages[0]), []);
});
test("Atomic rollback, dry run with live preview, aliases and optimistic conflict in both modes", async () => {
  for (const isAsset of [false, true]) {
    const doc = isAsset ? await design() : docStore.createBlank();
    const docId = doc.id!;
    const store = isAsset ? assetStore : docStore;
    const name = isAsset ? "apply_asset_edits" : "apply_pdf_edits";
    const add = {
      op: isAsset ? "add_block" : "add_component",
      type: "text",
      page: 1,
      x: 12,
      y: 12,
      width: 100,
      height: 20,
      text: "New",
    };
    const bad = isAsset ? { op: "delete_block", block: "missing" } : { op: "delete_component", id: "missing" };
    const rejected = await call(name, { docId, baseVersion: 1, ops: [add, bad] }, true);
    assert.equal(rejected.results[1].ok, false);
    assert.deepEqual(store.get(docId), doc);
    const malformed = await call(name, { docId, baseVersion: 1, ops: [add, { op: "wrong_op" }] }, true);
    assert.equal(malformed.code, "invalid_args");
    assert.equal(malformed.opIndex, 1);
    assert.deepEqual(store.get(docId), doc);
    const dry = await call(name, { docId, ops: [add], dryRun: true, preview: true });
    assert.ok(dry.image);
    assert.equal(dry.changed, false);
    assert.deepEqual(store.get(docId), doc);
    assert.equal((await call(name, { docId, ops: [add] }, true)).code, "missing_version");
    const commit = await call(name, { docId, expectedVersion: 1, ops: [add] });
    assert.equal(commit.version, 2);
    assert.ok(commit.diagnostics);
    assert.equal((await call(name, { docId, baseVersion: 1, ops: [add] }, true)).code, "version_conflict");
    assert.equal((await call("undo_pdf", { docId, baseVersion: 2 })).version, 3);
    assert.deepEqual(store.get(docId)?.pages, doc.pages);
  }
});
test("Visual rewrites keep text searchable, security redactions remove it; anchored highlights and links", async () => {
  const bytes = await sample();
  const { id: docId } = await docStore.createFromPdf(bytes, "example.pdf", "user");
  const edit = await call("apply_pdf_edits", {
    docId,
    baseVersion: 1,
    ops: [
      { op: "rewrite_text", query: "12345", text: "54321", page: 1 },
      { op: "highlight_text", query: "Invoice", page: 1 },
      { op: "link_text", query: "December", page: 1, link: "https://example.org" },
    ],
  });
  const [cover, text, highlight, link] = edit.pages[0].components;
  assert.equal(cover.coverFor, text.id);
  assert.equal(text.replaces, "12345");
  assert.equal(highlight.role, "highlight");
  assert.equal(link.link, "https://example.org");
  const rasterizedPages: number[] = [];
  const visual = await docToPdf(docStore.get(docId)!, bytes, { rasterizedPages });
  assert.deepEqual(rasterizedPages, []);
  assert.ok((await extractTextLines(visual, 1)).some((l) => l.text.includes("12345")));
  await call("apply_pdf_edits", {
    docId,
    baseVersion: 2,
    ops: [
      { op: "redact_text", query: "Invoice", page: 1 },
      { op: "duplicate_component", id: link.id, dx: 10 },
      { op: "reorder_component", id: highlight.id, order: "front" },
    ],
  });
  assert.deepEqual((await call("export_pdf", { docId })).rasterizedPages, [1]);
  const redacted = await docToPdf(docStore.get(docId)!, bytes, { rasterizedPages });
  assert.deepEqual(rasterizedPages, [1]);
  assert.deepEqual(await extractTextLines(redacted, 1), []);
});
test("Arrow endpoints, local pen points and crop rotate and roundtrip", () => {
  const p = blankPage(300, 400);
  p.cropBox = { x: 10, y: 20, width: 200, height: 300 };
  const a = { ...defaultComponent("arrow", 40, 50), points: undefined, x2: 80, y2: 100 };
  const pen = { ...defaultComponent("pen", 20, 20), points: [{ x: 3, y: 8 }] };
  p.components.push(a, pen);
  const before = structuredClone(p);
  rotatePage(p, 90);
  assert.equal(p.components[0].x2, 300);
  assert.equal(p.components[0].y2, 80);
  assert.deepEqual(p.components[1].points, [{ x: 32, y: 3 }]);
  assert.deepEqual(p.cropBox, { x: 80, y: 10, width: 300, height: 200 });
  rotatePage(p, -90);
  assert.deepEqual(p, before);
});
test("Design: filters, outline, font resolution, replace, auto-fit, placement, table and duplicate", async () => {
  const doc = await design();
  const docId = doc.id;
  const result = await call("apply_asset_edits", {
    docId,
    baseVersion: 1,
    ops: [
      {
        op: "add_block",
        name: "heading",
        type: "text",
        x: 10,
        y: 10,
        width: 45,
        height: 2,
        page: 1,
        text: "Hello 2025",
        autoFit: "expand_height",
      },
      { op: "set_style", block: "heading", style: { fontName: "Inter Bold", rotate: 15 } },
      {
        op: "replace_text",
        page: 1,
        block: "heading",
        find: "20[0-9]+",
        replace: "2026",
        regex: true,
        autoFit: "expand_height",
      },
      {
        op: "add_block",
        type: "table",
        page: 1,
        name: "grid",
        width: 90,
        height: 60,
        place: { relativeTo: "heading", position: "below", gapMm: 5 },
        table: { body: [["1", "2", "3"]] },
      },
      { op: "update_table_cell", block: "grid", row: 1, column: 2, value: "Two" },
      { op: "add_table_row", block: "grid", values: ["4", "5", "6"] },
      { op: "delete_table_row", block: "grid", row: 2 },
      { op: "duplicate_block", block: "heading", name: "copy", dy: 30 },
      { op: "set_text", block: "copy", text: "Very long content ".repeat(4), autoFit: "shrink_font" },
      { op: "move", block: "copy", place: { relativeTo: "grid", position: "right_of", gapMm: 1 } },
    ],
  });
  assert.equal(result.version, 2);
  const read = await call("get_asset", { docId, blockNames: ["heading", "grid", "copy"], includeFonts: true });
  const [h, g, c] = read.pages[0].blocks;
  assert.equal(h.text, "Hello 2026");
  assert.equal(h.rotate, 15);
  assert.equal(h.fontName, "Inter-Bold");
  assert.ok(h.height > 2);
  assert.ok(c.fontSize < h.fontSize);
  assert.equal(g.body[0][1], "Two");
  assert.equal(g.body.length, 1);
  assert.equal(c.x, g.x + g.width + 1);
  assert.ok(Math.abs(g.y - h.y - h.height - 5) < 0.11);
  assert.ok(read.availableFonts.includes(h.fontName));
  assert.equal(read.unit, "mm");
  assert.ok(read.diagnostics);
  assert.ok(read.importWarnings);
  assert.ok(read.designTokens);
  assert.equal((await call("read_pdf", { docId })).mode, "design");
  assert.equal(
    (await call("get_asset", { docId, query: "Hello 2026", blockTypes: ["text"] })).pages[0].blocks.length,
    1,
  );
  assert.equal(describeAsset({ ...doc, pages: Array(6).fill(doc.pages[0]) }).structured.detail, "outline");
});
test("Diagnostics use large-text WCAG threshold, ignore paired layers and detect bounds, overlap, overflow", async () => {
  const p = blankPage();
  const c = { ...defaultComponent("text", 40, 40), color: "#888888" };
  p.components.push({ ...defaultComponent("whiteout", 40, 40), coverFor: c.id }, c);
  assert.deepEqual(
    diagnoseTouchupPage(p).map((d) => d.kind),
    ["low_contrast"],
  );
  c.fontSize = 18;
  assert.equal(diagnoseTouchupPage(p).length, 0);
  const page = (await design()).pages[0];
  const text = page.blocks.find((b) => b.type === "text")!;
  text.height = 0.1;
  text.position.x = -1;
  page.blocks.push({ ...text, name: "overlap" });
  const kinds = diagnoseAssetPage(page).map((d) => d.kind);
  for (const k of ["out_of_bounds", "overlap", "overflow"] as const) assert.ok(kinds.includes(k));
});
test("Live Design and Touch-up snapshots: full, region, block overlays and adaptive budget", async () => {
  const asset = await design();
  const touch = await docStore.createFromPdf(await sample(), "page.pdf", "user");
  const text = defaultComponent("text", 25, 25);
  touch.pages[0].components.push(text);
  docStore.save(touch);
  for (const [docId, selection] of [
    [asset.id, { blockNames: [asset.pages[0].blocks[0].name] }],
    [touch.id, { componentIds: [text.id] }],
  ] as const) {
    for (const opts of [
      { mode: "full" },
      { mode: "block", ...selection, overlay: "blocks", padding: 2 },
      { mode: "region", region: { x: 0, y: 0, w: 100, h: 120 }, overlay: "grid", maxImageBytes: 4000 },
    ]) {
      const r = await call("snapshot_pdf", { docId, page: 1, ...opts });
      const bytes = Buffer.from(r.image!, "base64");
      assert.equal(bytes.length, r.imageBytes);
      assert.ok(bytes.length <= (opts.maxImageBytes ?? 180000));
      assert.ok(r.diagnostics);
      const info = await sharp(bytes).metadata();
      assert.equal("image/" + info.format, r.mimeType);
      assert.equal(info.width, r.width);
      if (opts.mode === "region") assert.equal(r.clip.w, 100);
      console.log("snapshot", r.mode, opts.mode, r.mimeType, bytes.length);
    }
  }
});

test("Merge rechecks against concurrent saves and rollback restores source bytes", async () => {
  const doc = docStore.createBlank();
  const bytes = await sample();
  const id = doc.id!;
  const pending = docStore.appendPdf(id, bytes, { expectedVersion: 1 });
  docStore.save({ ...doc, title: "mine" }, "user", { expectedVersion: 1 });
  await assert.rejects(pending, VersionConflictError);
  assert.equal(docStore.getSource(id), undefined);
  await docStore.appendPdf(id, bytes, { expectedVersion: 2 });
  const undo = docStore.rollback(id, 3);
  assert.equal(undo.doc.hasSource, false);
  assert.equal(docStore.getSource(id), undefined);
  docStore.rollback(id, 4);
  assert.deepEqual(docStore.getSource(id), bytes);
});

test("Visual cover plus explicit redaction on a new page flattens staged text", async () => {
  const doc = docStore.createBlank();
  const c = { ...defaultComponent("text", 20, 20), text: "Private" };
  doc.pages[0].components.push(c, { ...defaultComponent("whiteout", 20, 20), coverFor: c.id, redact: true });
  const rasterizedPages: number[] = [];
  const bytes = await docToPdf(doc, undefined, { rasterizedPages });
  assert.deepEqual(rasterizedPages, [1]);
  assert.deepEqual(await extractTextLines(bytes, 1), []);
});

test("UserUnit 2: unscaled text coordinates and opaque server redaction despite a client raster", async () => {
  const pdf = await PDFDocument.load(await sample());
  pdf.getPage(0).node.set(PDFName.of("UserUnit"), PDFNumber.of(2));
  const source = await pdf.save();
  const doc = await docStore.createFromPdf(source, "test.pdf", "user");
  pdf.getPage(0).node.set(PDFName.of("UserUnit"), PDFNumber.of(0));
  await assert.rejects(docStore.createFromPdf(await pdf.save(), "invalid.pdf", "user"), /invalid PDF page scale/);
  const [match] = await findTextMatches(source, doc.pages[0], "Invoice");
  assert.equal(match.x, 40);
  assert.ok(match.y < 100 && match.y > 80 && match.w < 55);
  const op = { op: "redact_text", query: "Invoice", page: 1 } as const;
  const invalid = structuredClone(doc);
  invalid.pages[0].width /= 2;
  const rejected = await applyTouchupOps(invalid, [op], [], source);
  assert.equal(rejected.results[0].ok, false);
  assert.equal(rejected.nextDoc.pages[0].components.length, 0);
  const { nextDoc } = await applyTouchupOps(doc, [op], [], source);
  Object.assign(nextDoc.pages[0].components[0], { opacity: 0, background: "transparent", borderRadius: 5 });
  const render = (bytes: Uint8Array) => execFileSync("pdftoppm", ["-f","1","-l","1","-singlefile","-r","72","-png","-"], { input: bytes });
  const unredacted = render(source);
  const exported = await docToPdf(nextDoc, source, { flatten: true, redactedPagePngs: { 0: unredacted } });
  assert.deepEqual(await extractTextLines(exported, 1), []);
  const unit = (await PDFDocument.load(exported)).getPage(0).node.lookup(PDFName.of("UserUnit"), PDFNumber);
  assert.equal(unit.asNumber(), 2);
  const pixels = await sharp(render(exported)).resize(400, 500).extract({ left: 42, top: 93, width: 30, height: 5 }).raw().toBuffer();
  assert.ok(pixels.every(v => v < 15), "the entire word area must be solid black");
});

test("export resource stays byte-identical through live edits and undo", async () => {
  const doc = docStore.createBlank("Original");
  const docId = doc.id!;
  doc.pages[0].components.push({ ...defaultComponent("rect", 5, 5), redact: true });
  const saved = docStore.save(doc);
  const result = await client.callTool({ name: "export_pdf", arguments: { docId } });
  const link = (result.content as { type: string; uri: string }[]).find(c => c.type === "resource_link")!;
  const data = result.structuredContent as { snapshotId: string; version: number; rasterizedPages: number[] };
  assert.equal(link.uri, `file:///export/${data.snapshotId}.pdf`);
  assert.deepEqual(data.rasterizedPages, [1]);
  assert.equal(data.version, saved.version);
  const read = async () => {
    const file = (await client.readResource({ uri: link.uri })).contents[0];
    assert.ok("blob" in file && file.blob.length > 0);
    return file.blob;
  };
  const first = await read();
  const changed = docStore.save({ ...saved, title: "Later", pages: [blankPage()] });
  assert.equal(await read(), first);
  docStore.rollback(docId, changed.version);
  assert.equal(await read(), first);
});

test("rewrite_text checks font coverage before creating any cover", async () => {
  const source = await sample();
  const doc = await docStore.createFromPdf(source, "source.pdf", "user");
  const op = { op: "rewrite_text", page: 1, query: "Invoice", text: "東京" } as const;
  for (const text of ["東京", "🦄"]) {
    const failed = await applyTouchupOps(doc, [{ ...op, text }], [], source);
    assert.match(failed.results[0].message!, /fontFamily/);
    assert.equal(failed.nextDoc.pages[0].components.length, 0);
  }
  const r = await applyTouchupOps(doc, [{ ...op, fontFamily: "NotoSans", text: "Café" }], [], source);
  assert.equal(r.nextDoc.pages[0].components[1].fontFamily, "NotoSans");
  const lines = await extractTextLines(await docToPdf(r.nextDoc, source), 1);
  assert.ok(lines.some(l => l.text.includes("Café")));
});

test("explicit metadata scrub does not restore the editor title", async () => {
  for (const fields of [{ clear: true }, { metadata: { title: "" } }]) {
    const doc = docStore.createBlank("Sensitive name");
    await call("apply_pdf_edits", { docId: doc.id, baseVersion: 1, ops: [{ op: "set_metadata", ...fields }] });
    const current = docStore.get(doc.id)!;
    assert.equal(current.title, doc.title);
    assert.equal((await PDFDocument.load(await docToPdf(current))).getTitle() ?? "", "");
  }
});

test("budget compaction drops trailing objects without shortening target names", () => {
  const name = "東".repeat(240);
  const targets = Object.fromEntries(["id","docId","name","block","blockName","componentId","lineId","snapshotId","uri"].map(k => [k, name]));
  const compact = budgetToolResult({ content: [], structuredContent: { objects: Array(400).fill(targets) } });
  const objects = compact.structuredContent?.objects as unknown[];
  assert.ok(objects.length > 0 && objects.length < 400);
  assert.deepEqual(objects[0], targets);
});

test("fitted text above an anchor uses final height; rotated block crops match rendered bounds", async () => {
  const doc = await design();
  await call("apply_asset_edits", { docId: doc.id, baseVersion: 1, ops: [
    { op: "add_block", page: 1, type: "text", name: "anchor", text: "A", x: 30, y: 110, width: 40, height: 10, style: { rotate: 90 } },
    { op: "add_block", page: 1, type: "text", name: "above", width: 28, height: 1, text: "Text wrapping across multiple lines", autoFit: "expand_height",
      place: { relativeTo: "anchor", position: "above", gapMm: 3 } },
  ] });
  const page = assetStore.get(doc.id)!.pages[0];
  const above = page.blocks.find(b => b.name === "above")!;
  assert.ok(above.height > 1);
  assert.equal(above.position.y + above.height, 107);
  const crop = await call("snapshot_pdf", { docId: doc.id, page: 1, blockNames: ["anchor"], overlay: "blocks" });
  assert.ok(Math.abs(crop.clip.w - 10) < 0.001 && Math.abs(crop.clip.h - 40) < 0.001);
  const anchor = page.blocks.find(b => b.name === "anchor")!;
  anchor.position.y = 0;
  assert.ok(diagnoseAssetPage(page).some(d => d.block === "anchor" && d.kind === "out_of_bounds"));
});

test("arrow endpoint, shaft and arrowhead affect snapshot crops and page diagnostics", async () => {
  const doc = docStore.createBlank();
  const arrow = { ...defaultComponent("arrow", 40, 50), points: undefined, x2: 310, y2: 50, strokeWidth: 5, width: 10, height: 5 };
  doc.pages[0].components.push(arrow);
  docStore.save(doc);
  const r = await call("snapshot_pdf", { docId: doc.id, page: 1, componentIds: [arrow.id], overlay: "blocks" });
  assert.ok(r.clip.x < 40 && r.clip.x + r.clip.w >= 310 && r.clip.h > 16);
  arrow.x2 = doc.pages[0].width;
  assert.ok(diagnoseTouchupPage(doc.pages[0]).some(d => d.kind === "out_of_bounds"));
});

test("Touch-Up text overflow includes padding, wrapping and unbreakable words; contrast composites opacity", () => {
  const p = blankPage();
  const c = { ...defaultComponent("text", 20, 40), color: "#000000", background: "#fff", opacity: 0.2, padding: 3,
    width: 40, height: 18, text: "one two three" };
  p.components.push(c);
  const kinds = diagnoseTouchupPage(p).map(d => d.kind);
  assert.ok(kinds.includes("overflow") && kinds.includes("low_contrast"));
  c.text = "Unbreakable";
  c.height = 100;
  c.opacity = 1;
  assert.deepEqual(diagnoseTouchupPage(p).map(d => d.kind), ["overflow"]);
});

test("undo rejects invalid ranges in the contract and the version store", async () => {
  const doc = docStore.createBlank();
  const current = docStore.save({ ...doc, title: "Changed" });
  for (const opts of [{ steps: 0 }, { steps: -1 }, { steps: 1.2 }, { targetVersion: 2 }, { targetVersion: 3 }]) {
    assert.throws(() => docStore.rollback(doc.id!, current.version, opts), /whole number|earlier/);
    assert.equal((await call("undo_pdf", { docId: doc.id, baseVersion: 2, ...opts }, true)).code, "invalid_args");
  }
});

async function receipt(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[])[0].text;
  assert.ok(!res.isError, text);
  assert.ok(Buffer.byteLength(JSON.stringify(res)) < 48000);
  return { text, data: res.structuredContent as Record<string, any> };
}

test("160 dense blocks + QR and caption survive apply, page-only inspection, full and reopen", async () => {
  const asset = await design();
  const docId = asset.id;
  const page = asset.pages[0];
  const seed = page.blocks.find(b => b.type === "text")!;
  page.blocks = Array.from({ length: 160 }, (_, i) => ({
    ...seed, name: `label-${i}`, content: "Dense example ".repeat(8), width: 15, height: 5,
    position: { x: (i % 10) * 16, y: Math.floor(i / 10) * 6 },
  }));
  const saved = assetStore.saveFromUser(docId, 1, [page]);
  assert.ok(saved.ok, JSON.stringify(!saved.ok && saved.error));
  const { data, text } = await receipt("apply_asset_edits", { docId, baseVersion: 2, ops: [
    { op: "set_text", block: "label-73", text: "Revised" },
    { op: "add_block", page: 1, type: "qrcode", name: "scan-code", x: 25, y: 100, width: 20, height: 20, text: "https://example.org" },
    { op: "add_block", page: 1, type: "text", name: "scan-caption", x: 25, y: 122, width: 50, height: 8, text: "Scan to learn more" },
  ] });
  assert.match(text, /Verify: snapshot_pdf/);
  assert.deepEqual(data.verify, [{ tool: "snapshot_pdf", docId, page: 1 }]);
  assert.deepEqual(data.touchedBlocks.map((b: any) => b.name), ["label-73", "scan-code", "scan-caption"]);
  assert.equal(data.touchedBlocks[2].text, "Scan to learn more");
  for (const mode of [undefined, "full"]) {
    const result = await call("get_asset", { docId, pages: [1], detail: mode });
    assert.equal(result.detail, mode ?? "outline");
    const [p] = result.pages;
    assert.equal(result.blockCount, 162);
    assert.equal(p.blockCount, 162);
    assert.equal(p.total, 162);
    assert.equal(p.shown, p.blocks.length);
    assert.equal(p.shown + p.omitted, p.total);
    if (mode) assert.ok(p.omitted > 0 && p.omittedTailNames.length > 0);
    for (const b of data.touchedBlocks) assert.ok(p.blocks.some((block: any) => block.name === b.name), b.name);
  }
  const reopened = await receipt("open_asset_editor", { docId });
  assert.match(reopened.text, /scan-code/);
  assert.match(reopened.text, /scan-caption.*Scan to learn more/);
  assert.match(reopened.text, /label-73.*Revised/);
});

test("budget drops verbose metadata before blocks, preserves tail without priority and reports exact omissions", () => {
  const blocks = Array.from({ length: 500 }, (_, i) => ({ name: `block-${i}`, text: "a".repeat(250) }));
  const compact = (n: number) => budgetToolResult({ content: [], structuredContent: {
    availableFonts: Array(600).fill("font".repeat(30)), freeSlots: Array(600).fill({ x: 100 }),
    diagnostics: Array(800).fill({ message: "overflow".repeat(10) }), pages: [{ page: 1, blocks: blocks.slice(0, n) }],
  } }).structuredContent as any;
  assert.equal(compact(100).pages[0].blocks.length, 100);
  const [p] = compact(500).pages;
  assert.equal(p.total, 500);
  assert.equal(p.shown + p.omitted, 500);
  assert.equal(p.shown, p.blocks.length);
  assert.deepEqual(p.blocks.slice(-2).map((b: any) => b.name), ["block-498", "block-499"]);
});

test("both edit modes report exact viewer, scoped mismatch and disconnection without disclosing unrelated IDs", async t => {
  const asset = await design();
  const touch = docStore.createBlank();
  const block = asset.pages[0].blocks.find(b => b.type === "text")!.name;
  const designEdit = (v: number, viewerDocId?: string) => receipt("apply_asset_edits", { docId: asset.id, viewerDocId,
    baseVersion: v, ops: [{ op: "set_text", block, text: `Report ${v}` }] });
  const touchEdit = (v: number, viewerDocId?: string) => receipt("apply_pdf_edits", { docId: touch.id, viewerDocId,
    baseVersion: v, ops: [{ op: "add_component", page: 1, type: "text", x: 40, y: 40, text: `Note ${v}` }] });
  const live = /The user sees the change live/;
  const off = docStore.subscribe(touch.id!, () => {});
  assert.match((await touchEdit(1)).text, live);
  const mismatch = await designEdit(1, touch.id);
  assert.match(mismatch.text, new RegExp(`viewing Touch-Up document ${touch.id}`));
  assert.doesNotMatch(mismatch.text, live);
  assert.ok(!(await designEdit(2)).text.includes(touch.id!));
  off();
  assert.match((await touchEdit(2)).text, /Saved \(v3\). No editor window is currently connected/);
  const clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  assetStore.touchViewer(asset.id);
  assert.match((await designEdit(3)).text, live);
  assert.match((await touchEdit(3, asset.id)).text, new RegExp(`viewing Design document ${asset.id}`));
  t.mock.method(Date, "now", () => clock + 21_000);
  assert.equal(assetStore.hasActiveViewer(asset.id), false);
  assert.match((await designEdit(4)).text, /No editor window is currently connected/);
});

test("Touch-up rewrites, adds a QR and caption 3/3 in place, verifies a rendered snapshot", async () => {
  const docId = (await docStore.createFromPdf(await sample(), "invoice.pdf", "agent")).id!;
  const { text, data } = await receipt("apply_pdf_edits", { docId, baseVersion: 1, ops: [
    { op: "rewrite_text", page: 1, query: "December", text: "January" },
    { op: "add_component", type: "barcode", page: 1, x: 50, y: 160, width: 80, height: 80, barcodeValue: "https://example.org" },
    { op: "add_component", type: "text", page: 1, x: 50, y: 250, width: 160, text: "Scan for details" },
  ] });
  assert.match(text, /Accepted 3\/3/);
  assert.match(text, /Verify: snapshot_pdf/);
  assert.deepEqual(data.verify, [{ tool: "snapshot_pdf", docId, page: 1 }]);
  assert.equal(docStore.get(docId)!.pages[0].components.find(c => c.type === "barcode")?.barcodeFormat, "qrcode");
  const image = await call("snapshot_pdf", { docId, page: 1 });
  const { data: pixels, info } = await sharp(Buffer.from(image.image, "base64")).resize(400, 500).greyscale().raw().toBuffer({ resolveWithObject: true });
  const ink = (start: number, end: number) => pixels.subarray(start * info.width, end * info.width).filter(p => p < 100).length;
  assert.ok(ink(160, 240) > 500 && ink(250, 290) > 30, "QR and caption are visible in their respective bands");
});

test("Touch-up reopen preserves mode; explicit conversion imports current edits, switches via SSE + polling and reuses the link", async () => {
  const app = createApp().listen(0, "127.0.0.1");
  await new Promise<void>(resolve => app.once("listening", resolve));
  const controller = new AbortController();
  try {
    const addr = app.address();
    assert.ok(addr && typeof addr === "object");
    const docId = (await docStore.createFromPdf(await sample(), "test.pdf", "agent")).id!;
    const base = `http://127.0.0.1:${addr.port}/api/docs/${docId}`;
    const stream = await fetch(`${base}/events`, { signal: controller.signal });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    await reader.read();
    assert.equal((await call("open_asset_editor", { docId })).mode, "touchup");
    await call("apply_pdf_edits", { docId, baseVersion: 1, ops: [
      { op: "add_component", type: "text", page: 1, x: 50, y: 240, text: "Fresh caption" },
    ] });
    const converted = await call("open_asset_editor", { docId, convert: true });
    assert.equal(converted.mode, "design");
    assert.equal(assetStore.get(converted.docId)?.sourceDocId, docId);
    assert.equal(converted.sourceDocId, docId);
    assert.match(JSON.stringify(assetStore.get(converted.docId)?.pages), /Fresh caption/);
    let events = "";
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      while (!events.includes(converted.docId)) {
        const next = await reader.read();
        assert.ok(!next.done, "stream closed before the switch");
        events += next.value;
      }
    } finally { clearTimeout(timeout); }
    assert.match(events, /event: switched\ndata: /);
    assert.equal((await (await fetch(`${base}/version`)).json()).supersededBy, converted.docId);
    assert.equal((await call("load_doc", { docId })).doc.supersededBy, converted.docId);
    for (const name of ["open_asset_editor", "open_pdf_editor"]) assert.equal((await call(name, { docId })).docId, converted.docId);
    assert.equal((await call("open_asset_editor", { docId, convert: true })).docId, converted.docId);
    assert.throws(() => docStore.save({ ...docStore.get(docId)!, title: "Stale" }), /switched/);
    const blank = docStore.createBlank();
    assert.equal((await call("open_asset_editor", { docId: blank.id, convert: true })).docId, blank.id);
    assert.equal(docStore.get(blank.id)?.supersededBy, undefined);
  } finally { controller.abort(); app.close(); }
});

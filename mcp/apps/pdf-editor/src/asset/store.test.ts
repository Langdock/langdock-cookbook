import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { createApp } from "../../main.ts";
import { assetStore } from "./store.ts";
import type { TextBlock } from "./types.ts";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixturePath = path.join(rootDir, "test", "fixtures", "sample-onepager.pdf");

async function loadFixture(): Promise<Uint8Array> {
  return new Uint8Array(await fs.readFile(fixturePath));
}

async function blankPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([595.28, 841.89]);
  return doc.save();
}

test("createFromPdf imports fixture into design mode with 17 text blocks and 1 image", async () => {
  const bytes = await loadFixture();
  const created = await assetStore.createFromPdf(bytes, "sample-onepager.pdf");
  assert.ok(created.doc, `expected designMode true, got reason: ${created.report?.reason}`);
  assert.match(created.doc.id, /^[0-9a-f]{32}$/);
  assert.equal(created.doc.version, 1);
  assert.equal(created.doc.origin, "import");
  assert.equal(created.doc.lastEditedBy, "import");
  assert.equal(created.doc.pages.length, 1);

  const blocks = created.doc.pages[0]!.blocks;
  const textBlocks = blocks.filter((b) => b.type === "text");
  const imageBlocks = blocks.filter((b) => b.type === "image");
  assert.equal(textBlocks.length, 17);
  assert.equal(imageBlocks.length, 1);

  const bg = assetStore.getBackground(created.doc.id);
  assert.ok(bg && bg.length > 0);
  assert.equal(Buffer.from(bg.subarray(0, 5)).toString("latin1"), "%PDF-");
});

test("createFromPdf returns doc: null for a blank PDF with no text or images", async () => {
  const bytes = await blankPdfBytes();
  const created = await assetStore.createFromPdf(bytes, "blank.pdf");
  assert.equal(created.doc, null);
  assert.equal(created.report.designMode, false);
  assert.ok(created.report.reason && created.report.reason.length > 0);
});

test("version bumps once per effective change and stays unchanged on no-op", async () => {
  const created = await assetStore.createFromPdf(await loadFixture(), "sample-onepager.pdf");
  assert.ok(created.doc);
  const { id, pages } = created.doc;
  const firstText = pages[0]!.blocks.find((b): b is TextBlock => b.type === "text")!;

  // No-op saveFromUser: identical pages -> version remains 1.
  const noopUser = assetStore.saveFromUser(id, 1, pages);
  assert.equal(noopUser.ok, true);
  assert.equal(noopUser.doc.version, 1);

  // No-op applyOps: set_text to identical text + an invalid op -> version remains 1.
  const noopOps = assetStore.applyOps(
    id,
    1,
    [
      { op: "set_text", block: firstText.name, text: firstText.content },
      { op: "set_text", block: "does-not-exist", text: "ignored" },
    ],
    [],
  );
  assert.equal(noopOps.ok, true);
  assert.equal(noopOps.doc.version, 1);
  assert.equal(noopOps.results[0]!.ok, true);
  assert.equal(noopOps.results[1]!.ok, false);

  // Real applyOps change -> version bumps to 2, lastEditedBy becomes "agent".
  const agentEdit = assetStore.applyOps(
    id,
    1,
    [{ op: "set_text", block: firstText.name, text: "Updated by agent" }],
    [],
  );
  assert.equal(agentEdit.ok, true);
  assert.equal(agentEdit.doc.version, 2);
  assert.equal(agentEdit.doc.lastEditedBy, "agent");

  // Real saveFromUser change -> version bumps to 3, lastEditedBy becomes "user".
  const userPages = structuredClone(agentEdit.doc.pages);
  (userPages[0]!.blocks.find((b) => b.name === firstText.name) as TextBlock).content = "Updated by user";
  const userEdit = assetStore.saveFromUser(id, 2, userPages);
  assert.equal(userEdit.ok, true);
  assert.equal(userEdit.doc.version, 3);
  assert.equal(userEdit.doc.lastEditedBy, "user");
});

test("stale baseVersion returns conflict for both saveFromUser and applyOps", async () => {
  const created = await assetStore.createFromPdf(await loadFixture(), "sample-onepager.pdf");
  assert.ok(created.doc);
  const { id, pages } = created.doc;
  const firstText = pages[0]!.blocks.find((b): b is TextBlock => b.type === "text")!;

  const edited = assetStore.applyOps(
    id,
    1,
    [{ op: "set_text", block: firstText.name, text: "Version 2" }],
    [],
  );
  assert.equal(edited.ok, true);
  assert.equal(edited.doc.version, 2);

  const staleOps = assetStore.applyOps(
    id,
    1,
    [{ op: "set_text", block: firstText.name, text: "Stale op" }],
    [],
  );
  assert.equal(staleOps.ok, false);
  assert.equal(staleOps.reason, "conflict");
  assert.equal(staleOps.doc?.version, 2);

  const staleUser = assetStore.saveFromUser(id, 1, pages);
  assert.equal(staleUser.ok, false);
  assert.equal(staleUser.reason, "conflict");
  assert.equal(staleUser.doc?.version, 2);

  // Confirm stored text was untouched by rejected writes.
  const current = assetStore.get(id)!;
  assert.equal((current.pages[0]!.blocks.find((b) => b.name === firstText.name) as TextBlock).content, "Version 2");
});

test("exportPdf embeds source and createFromPdf restores blocks and background losslessly", async () => {
  const created = await assetStore.createFromPdf(await loadFixture(), "sample-onepager.pdf");
  assert.ok(created.doc);
  const firstText = created.doc.pages[0]!.blocks.find((b): b is TextBlock => b.type === "text")!;

  const edited = assetStore.applyOps(
    created.doc.id,
    1,
    [
      { op: "set_text", block: firstText.name, text: "Präzise schneiden für 100 €" },
      { op: "add_block", page: 1, type: "text", x: 20, y: 270, width: 120, height: 10, text: "Added footnote" },
    ],
    [],
  );
  assert.equal(edited.ok, true);

  const exportedBytes = await assetStore.exportPdf(created.doc.id);
  assert.equal(Buffer.from(exportedBytes.subarray(0, 5)).toString("latin1"), "%PDF-");

  const reopened = await assetStore.createFromPdf(exportedBytes, "reopened.pdf");
  assert.ok(reopened.doc);
  assert.equal(reopened.doc.origin, "embedded-source");
  assert.equal(reopened.doc.version, edited.doc.version);
  assert.deepEqual(reopened.doc.pages, edited.doc.pages);

  const origBg = assetStore.getBackground(created.doc.id)!;
  const restoredBg = assetStore.getBackground(reopened.doc.id)!;
  assert.deepEqual(restoredBg, origBg);
});

test("unknown asset id is handled cleanly across all store methods", async () => {
  const bogus = "nonexistent-asset-id";
  assert.equal(assetStore.get(bogus), undefined);
  assert.equal(assetStore.getBackground(bogus), undefined);
  assert.deepEqual(assetStore.saveFromUser(bogus, 1, []), { ok: false, reason: "unknown" });
  assert.deepEqual(assetStore.applyOps(bogus, 1, [], []), { ok: false, reason: "unknown" });
  await assert.rejects(() => assetStore.exportPdf(bogus), /Unknown asset/);
});

const PT2MM = 25.4 / 72;

async function multiPageDesignPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const p0 = doc.addPage([400, 600]);
  p0.drawText("Page Zero", { x: 40, y: 500, font, size: 18, color: rgb(0, 0, 0) });

  const p1 = doc.addPage([595.28, 841.89]);
  p1.drawText("Page One", { x: 40, y: 740, font, size: 18, color: rgb(0, 0, 0) });

  return doc.save();
}

test("mutatePages add inserts blank page with matching size at end or after pageIndex", async () => {
  const created = await assetStore.createFromPdf(await multiPageDesignPdf(), "multi.pdf");
  assert.ok(created.doc);
  const { id } = created.doc;
  assert.equal(created.doc.pages.length, 2);
  const p0Size = { width: created.doc.pages[0]!.width, height: created.doc.pages[0]!.height };
  const p1Size = { width: created.doc.pages[1]!.width, height: created.doc.pages[1]!.height };

  // Add after page 0 -> inserted at index 1 with page 0 dimensions
  const addedMid = await assetStore.mutatePages(id, { baseVersion: 1, action: "add", pageIndex: 0 });
  assert.equal(addedMid.ok, true);
  assert.equal(addedMid.doc.version, 2);
  assert.equal(addedMid.doc.pages.length, 3);
  assert.deepEqual(addedMid.doc.pages[1]!.blocks, []);
  assert.ok(Math.abs(addedMid.doc.pages[1]!.width - p0Size.width) < 0.01);
  assert.ok(Math.abs(addedMid.doc.pages[1]!.height - p0Size.height) < 0.01);

  // Add at end (pageIndex omitted) -> inserted at index 3 with last page (p1) dimensions
  const addedEnd = await assetStore.mutatePages(id, { baseVersion: 2, action: "add" });
  assert.equal(addedEnd.ok, true);
  assert.equal(addedEnd.doc.version, 3);
  assert.equal(addedEnd.doc.pages.length, 4);
  assert.deepEqual(addedEnd.doc.pages[3]!.blocks, []);
  assert.ok(Math.abs(addedEnd.doc.pages[3]!.width - p1Size.width) < 0.01);
  assert.ok(Math.abs(addedEnd.doc.pages[3]!.height - p1Size.height) < 0.01);

  // Verify background PDF matches 4 pages with expected sizes
  const bgDoc = await PDFDocument.load(assetStore.getBackground(id)!);
  assert.equal(bgDoc.getPageCount(), 4);
  const bgSizes = bgDoc.getPages().map((p) => ({
    width: p.getSize().width * PT2MM,
    height: p.getSize().height * PT2MM,
  }));
  assert.ok(Math.abs(bgSizes[1]!.width - p0Size.width) < 0.05);
  assert.ok(Math.abs(bgSizes[3]!.width - p1Size.width) < 0.05);
});

test("mutatePages duplicate clones blocks with unique names and copies background page", async () => {
  const created = await assetStore.createFromPdf(await loadFixture(), "sample-onepager.pdf");
  assert.ok(created.doc);
  const { id } = created.doc;
  const origCount = created.doc.pages[0]!.blocks.length;
  assert.ok(origCount > 0);

  // Duplicate with default pageIndex (0)
  const dup1 = await assetStore.mutatePages(id, { baseVersion: 1, action: "duplicate" });
  assert.equal(dup1.ok, true);
  assert.equal(dup1.doc.version, 2);
  assert.equal(dup1.doc.pages.length, 2);
  assert.equal(dup1.doc.pages[1]!.blocks.length, origCount);

  // All block names across doc must be unique
  const names1 = dup1.doc.pages.flatMap((p) => p.blocks.map((b) => b.name));
  assert.equal(new Set(names1).size, names1.length);

  // Duplicate again at pageIndex 1
  const dup2 = await assetStore.mutatePages(id, { baseVersion: 2, action: "duplicate", pageIndex: 1 });
  assert.equal(dup2.ok, true);
  assert.equal(dup2.doc.pages.length, 3);
  const names2 = dup2.doc.pages.flatMap((p) => p.blocks.map((b) => b.name));
  assert.equal(new Set(names2).size, names2.length);

  const bgDoc = await PDFDocument.load(assetStore.getBackground(id)!);
  assert.equal(bgDoc.getPageCount(), 3);
});

test("mutatePages delete removes page and rejects deleting the last remaining page", async () => {
  const created = await assetStore.createFromPdf(await multiPageDesignPdf(), "multi.pdf");
  assert.ok(created.doc);
  const { id } = created.doc;
  const p1Width = created.doc.pages[1]!.width;

  const del = await assetStore.mutatePages(id, { baseVersion: 1, action: "delete", pageIndex: 0 });
  assert.equal(del.ok, true);
  assert.equal(del.doc.version, 2);
  assert.equal(del.doc.pages.length, 1);
  assert.ok(Math.abs(del.doc.pages[0]!.width - p1Width) < 0.01);

  const bgDoc = await PDFDocument.load(assetStore.getBackground(id)!);
  assert.equal(bgDoc.getPageCount(), 1);
  assert.ok(Math.abs(bgDoc.getPage(0).getSize().width * PT2MM - p1Width) < 0.05);

  const delLast = await assetStore.mutatePages(id, { baseVersion: 2, action: "delete", pageIndex: 0 });
  assert.equal(delLast.ok, false);
  assert.equal(delLast.reason, "invalid");
  assert.equal(assetStore.get(id)!.pages.length, 1);
});

test("mutatePages move reorders doc pages and background PDF pages", async () => {
  const created = await assetStore.createFromPdf(await multiPageDesignPdf(), "multi.pdf");
  assert.ok(created.doc);
  const { id } = created.doc;
  // Add a third page with page 0 size (400pt) after page 1 so sizes are [400pt, 595pt, 595pt] -> wait let us duplicate page 0 at end
  const added = await assetStore.mutatePages(id, { baseVersion: 1, action: "add", pageIndex: 0 });
  assert.equal(added.ok, true);
  // Now pages are [p0 (400pt, has text), blank (400pt), p1 (595pt, has text)]
  // Move page 2 (595pt) to index 0
  const moved = await assetStore.mutatePages(id, { baseVersion: 2, action: "move", pageIndex: 2, toIndex: 0 });
  assert.equal(moved.ok, true);
  assert.equal(moved.doc.version, 3);
  assert.equal(moved.doc.pages.length, 3);
  assert.ok(Math.abs(moved.doc.pages[0]!.width - 595.28 * PT2MM) < 0.1);
  assert.equal((moved.doc.pages[0]!.blocks[0] as TextBlock).content, "Page One");
  assert.equal((moved.doc.pages[1]!.blocks[0] as TextBlock).content, "Page Zero");
  assert.equal(moved.doc.pages[2]!.blocks.length, 0);

  const bgDoc = await PDFDocument.load(assetStore.getBackground(id)!);
  assert.equal(bgDoc.getPageCount(), 3);
  assert.ok(Math.abs(bgDoc.getPage(0).getSize().width - 595.28) < 0.5);
  assert.ok(Math.abs(bgDoc.getPage(1).getSize().width - 400) < 0.5);
  assert.ok(Math.abs(bgDoc.getPage(2).getSize().width - 400) < 0.5);

  // Move to same index is a no-op (version stays 3)
  const noop = await assetStore.mutatePages(id, { baseVersion: 3, action: "move", pageIndex: 1, toIndex: 1 });
  assert.equal(noop.ok, true);
  assert.equal(noop.doc.version, 3);
});

test("mutatePages returns conflict on stale baseVersion and unknown on missing asset", async () => {
  const created = await assetStore.createFromPdf(await multiPageDesignPdf(), "multi.pdf");
  assert.ok(created.doc);
  const { id } = created.doc;

  const bumped = await assetStore.mutatePages(id, { baseVersion: 1, action: "add" });
  assert.equal(bumped.ok, true);
  assert.equal(bumped.doc.version, 2);

  const stale = await assetStore.mutatePages(id, { baseVersion: 1, action: "delete", pageIndex: 0 });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "conflict");
  if (!stale.ok && stale.reason === "conflict") {
    assert.equal(stale.conflict, true);
    assert.equal(stale.doc.version, 2);
  }
  assert.equal(assetStore.get(id)!.pages.length, 3);

  const missing = await assetStore.mutatePages("missing-id", { baseVersion: 1, action: "add" });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "unknown");
});

test("exportPdf produces valid PDF and lossless embedded source after page mutations", async () => {
  const created = await assetStore.createFromPdf(await loadFixture(), "sample-onepager.pdf");
  assert.ok(created.doc);
  const { id } = created.doc;

  // Duplicate page 0 -> 2 pages, add blank page at end -> 3 pages, move page 2 -> 0, delete page 2
  const r1 = await assetStore.mutatePages(id, { baseVersion: 1, action: "duplicate", pageIndex: 0 });
  assert.equal(r1.ok, true);
  const r2 = await assetStore.mutatePages(id, { baseVersion: 2, action: "add" });
  assert.equal(r2.ok, true);
  const r3 = await assetStore.mutatePages(id, { baseVersion: 3, action: "move", pageIndex: 2, toIndex: 0 });
  assert.equal(r3.ok, true);
  const r4 = await assetStore.mutatePages(id, { baseVersion: 4, action: "delete", pageIndex: 2 });
  assert.equal(r4.ok, true);
  assert.equal(r4.doc.pages.length, 2);
  assert.equal(r4.doc.pages[0]!.blocks.length, 0);

  const exportedBytes = await assetStore.exportPdf(id);
  const exportedPdf = await PDFDocument.load(exportedBytes);
  assert.equal(exportedPdf.getPageCount(), 2);

  const cleanBytes = await assetStore.exportPdf(id, { includeSource: false });
  const cleanPdf = await PDFDocument.load(cleanBytes);
  assert.equal(cleanPdf.getPageCount(), 2);

  const reopened = await assetStore.createFromPdf(exportedBytes, "mutated-reopened.pdf");
  assert.ok(reopened.doc);
  assert.equal(reopened.doc.origin, "embedded-source");
  assert.equal(reopened.doc.version, r4.doc.version);
  assert.deepEqual(reopened.doc.pages, r4.doc.pages);
});

test("POST /api/assets/:id/pages returns 200, 409, 404, and 400 as expected", async () => {
  const created = await assetStore.createFromPdf(await multiPageDesignPdf(), "http-pages.pdf");
  assert.ok(created.doc);
  const { id } = created.doc;

  const app = createApp();
  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 200 on valid add
    const resAdd = await fetch(`${baseUrl}/api/assets/${id}/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, action: "add" }),
    });
    assert.equal(resAdd.status, 200);
    const bodyAdd = (await resAdd.json()) as { ok: boolean; doc: { version: number; pages: unknown[] } };
    assert.equal(bodyAdd.ok, true);
    assert.equal(bodyAdd.doc.version, 2);
    assert.equal(bodyAdd.doc.pages.length, 3);

    // 409 on version conflict
    const resConflict = await fetch(`${baseUrl}/api/assets/${id}/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, action: "duplicate", pageIndex: 0 }),
    });
    assert.equal(resConflict.status, 409);
    const bodyConflict = (await resConflict.json()) as { ok: boolean; error: string; doc: { version: number } };
    assert.equal(bodyConflict.ok, false);
    assert.equal(bodyConflict.error, "version_conflict");
    assert.equal(bodyConflict.doc.version, 2);

    // 404 on unknown asset
    const resUnknown = await fetch(`${baseUrl}/api/assets/does-not-exist/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, action: "add" }),
    });
    assert.equal(resUnknown.status, 404);

    // 400 on invalid action
    const resBadAction = await fetch(`${baseUrl}/api/assets/${id}/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 2, action: "rotate" }),
    });
    assert.equal(resBadAction.status, 400);

    // 400 on out-of-bounds index
    const resBadBounds = await fetch(`${baseUrl}/api/assets/${id}/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 2, action: "move", pageIndex: 0, toIndex: 99 }),
    });
    assert.equal(resBadBounds.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("applyEdits supports atomic block and page ops with background PDF sync and lossless export", async () => {
  const created = await assetStore.createFromPdf(await multiPageDesignPdf(), "edits-pages.pdf");
  assert.ok(created.doc);
  const { id } = created.doc;

  // Batch: add blank page after page 1, add block to that new page 2, duplicate page 1 -> page 2, move page 4 -> page 1, delete page 3
  const res = await assetStore.applyEdits(
    id,
    1,
    [
      { op: "add_page", afterPage: 1, width: 150, height: 200 },
      { op: "add_block", page: 2, type: "text", name: "p2-note", x: 10, y: 15, width: 100, height: 12, text: "Blank page note" },
      { op: "duplicate_page", page: 1 },
      { op: "move_page", page: 4, toPage: 1 },
      { op: "delete_page", page: 3 },
    ],
    [],
  );

  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.doc.version, 2);
  assert.equal(res.doc.lastEditedBy, "agent");
  assert.ok(res.results.every((r) => r.ok), JSON.stringify(res.results));
  assert.equal(res.doc.pages.length, 3);
  // Page 0 is moved original page 1 (595.28pt -> ~210mm)
  assert.ok(Math.abs(res.doc.pages[0]!.width - 595.28 * PT2MM) < 0.1);
  // Page 1 is original page 0 (400pt -> ~141.1mm)
  assert.ok(Math.abs(res.doc.pages[1]!.width - 400 * PT2MM) < 0.1);
  // Page 2 is the added blank 150x200 mm page with the added block
  assert.ok(Math.abs(res.doc.pages[2]!.width - 150) < 0.1);
  assert.ok(Math.abs(res.doc.pages[2]!.height - 200) < 0.1);
  assert.equal(res.doc.pages[2]!.blocks[0]?.name, "p2-note");
  const allNames = res.doc.pages.flatMap((p) => p.blocks.map((b) => b.name));
  assert.equal(new Set(allNames).size, allNames.length);

  const bgDoc = await PDFDocument.load(assetStore.getBackground(id)!);
  assert.equal(bgDoc.getPageCount(), 3);
  assert.ok(Math.abs(bgDoc.getPage(0).getSize().width - 595.28) < 0.5);
  assert.ok(Math.abs(bgDoc.getPage(1).getSize().width - 400) < 0.5);
  assert.ok(Math.abs(bgDoc.getPage(2).getSize().width * PT2MM - 150) < 0.5);

  const exported = await assetStore.exportPdf(id);
  const reopened = await assetStore.createFromPdf(exported, "edits-reopened.pdf");
  assert.ok(reopened.doc);
  assert.equal(reopened.doc.version, 2);
  assert.deepEqual(reopened.doc.pages, res.doc.pages);
});

test("applyEdits handles no-op, unknown id, stale baseVersion, concurrent conflict, and sync applyOps rejects page ops", async () => {
  const created = await assetStore.createFromPdf(await multiPageDesignPdf(), "edits-edge.pdf");
  assert.ok(created.doc);
  const { id, pages } = created.doc;
  const firstText = pages[0]!.blocks.find((b): b is TextBlock => b.type === "text")!;

  // Unknown id
  assert.deepEqual(await assetStore.applyEdits("missing-doc", 1, [], []), { ok: false, reason: "unknown" });

  // No-op keeps version 1
  const noop = await assetStore.applyEdits(
    id,
    1,
    [
      { op: "set_text", block: firstText.name, text: firstText.content },
      { op: "move_page", page: 1, toPage: 1 },
    ],
    [],
  );
  assert.equal(noop.ok, true);
  if (noop.ok) assert.equal(noop.doc.version, 1);

  // Sync applyOps rejects page ops without modifying pages or background
  const syncPageOp = assetStore.applyOps(id, 1, [{ op: "add_page" }], []);
  assert.equal(syncPageOp.ok, true);
  if (syncPageOp.ok) {
    assert.equal(syncPageOp.results[0]!.ok, false);
    assert.match(syncPageOp.results[0]!.message!, /applyEdits/);
    assert.equal(syncPageOp.doc.version, 1);
    assert.equal(syncPageOp.doc.pages.length, 2);
  }

  // Concurrent modification while applyEdits awaits PDF rebuild triggers conflict check after await
  const pendingEdit = assetStore.applyEdits(id, 1, [{ op: "add_page" }], []);
  const syncWin = assetStore.applyOps(id, 1, [{ op: "set_text", block: firstText.name, text: "Sync wins" }], []);
  assert.equal(syncWin.ok, true);
  if (syncWin.ok) assert.equal(syncWin.doc.version, 2);

  const raceResult = await pendingEdit;
  assert.equal(raceResult.ok, false);
  if (!raceResult.ok) {
    assert.equal(raceResult.reason, "conflict");
    assert.equal(raceResult.doc?.version, 2);
  }
  assert.equal(assetStore.get(id)!.pages.length, 2);

  // Stale baseVersion before work also returns conflict
  const stale = await assetStore.applyEdits(id, 1, [{ op: "add_page" }], []);
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.reason, "conflict");
    assert.equal(stale.doc?.version, 2);
  }
});

import { createHash } from "node:crypto";
import { assembleFile, type FileChunk } from "./hydration.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { activeSseStreamCount, closeAllSseStreams, createApp, gracefulShutdown } from "../main.ts";
import { createServer } from "../server.ts";
import { assetStore } from "./asset/store.ts";
import type { AssetDoc, AssetPage, TextBlock } from "./asset/types.ts";
import {
  MODEL_CONTEXT_MAX_BYTES,
  ModelContextGuard,
  buildModelContext,
  stripBase64,
  utf8ByteLength,
} from "./model-context.ts";
import { docStore } from "./store.ts";
import {
  EditingQueue,
  MAX_CONFLICT_RETRIES,
  SYNC_COPY,
  mergeAssetDocsThreeWay,
  mergeAssetPagesThreeWay,
  mergePdfDocsThreeWay,
  pdfDocsEditableEqual,
  rebaseAssetHistory,
  rebasePdfHistory,
  runWithConflictRetry,
} from "./sync-merge.ts";
import { blankPage, defaultComponent, emptyDoc, type PdfDoc } from "./types.ts";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = path.join(rootDir, "test", "fixtures", "sample-onepager.pdf");

function textBlock(name: string, content: string, extra?: Partial<TextBlock>): TextBlock {
  return {
    type: "text",
    name,
    content,
    position: { x: 10, y: 20 },
    width: 80,
    height: 14,
    fontName: "Inter-Regular",
    fontSize: 12,
    fontColor: "#111111",
    lineHeight: 1.2,
    alignment: "left",
    verticalAlignment: "top",
    opacity: 1,
    ...extra,
  };
}

function assetPage(blocks: TextBlock[], width = 210, height = 297): AssetPage {
  return { width, height, blocks };
}

function makeAssetDoc(pages: AssetPage[], overrides?: Partial<AssetDoc>): AssetDoc {
  return {
    id: "asset-test-id",
    title: "Test Asset",
    version: 1,
    updatedAt: "2026-12-14T00:00:00.000Z",
    lastEditedBy: "import",
    origin: "import",
    pages,
    ...overrides,
  };
}

function makeTouchupDoc(overrides?: Partial<PdfDoc>): PdfDoc {
  const base = emptyDoc("Test PDF");
  const page = blankPage(595.28, 841.89);
  page.id = "p-1";
  const compA = { ...defaultComponent("text", 50, 60), id: "c-a", text: "Original A", color: "#111111" };
  const compB = { ...defaultComponent("text", 50, 120), id: "c-b", text: "Original B", color: "#222222" };
  page.components = [compA, compB];
  base.id = "doc-test-id";
  base.version = 1;
  base.pages = [page];
  return { ...base, ...overrides };
}

async function samplePdfBytes(label = "Hello Sync"): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([595.28, 841.89]);
  page.drawText(label, { x: 48, y: 760, size: 18, font });
  return pdf.save();
}

async function readNextSseEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  bufferRef: { buf: string },
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const sep = bufferRef.buf.indexOf("\n\n");
    if (sep !== -1) {
      const frame = bufferRef.buf.slice(0, sep);
      bufferRef.buf = bufferRef.buf.slice(sep + 2);
      const dataLine = frame
        .split("\n")
        .find((line) => line.startsWith("data:"));
      if (dataLine) {
        return JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
      }
      continue;
    }
    const remaining = Math.max(50, deadline - Date.now());
    const next = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE read timed out")), remaining)),
    ]);
    if (next.done) throw new Error("SSE stream closed before event arrived");
    bufferRef.buf += decoder.decode(next.value, { stream: true });
  }
  throw new Error("SSE read timed out");
}

// ---------------------------------------------------------------------------
// 1. Design-mode 3-way merge
// ---------------------------------------------------------------------------

test("Design 3-way merge combines non-overlapping block fields, adds, deletes, and conflicts", () => {
  const base = [assetPage([textBlock("title", "Q1 Report"), textBlock("subtitle", "Draft"), textBlock("keep", "Keep")])];

  // User edits title content & color, deletes subtitle, adds user_note
  const local = [
    assetPage([
      textBlock("title", "Q1 Revenue Report", { fontColor: "#003399" }),
      textBlock("keep", "Keep"),
      textBlock("user_note", "User added"),
    ]),
  ];

  // Assistant moves title & changes fontSize, edits keep, adds ai_callout
  const remote = [
    assetPage([
      textBlock("title", "Q1 Report", { position: { x: 24, y: 32 }, fontSize: 18 }),
      textBlock("subtitle", "Draft"),
      textBlock("keep", "Keep updated by AI"),
      textBlock("ai_callout", "AI added"),
    ]),
  ];

  const merged = mergeAssetPagesThreeWay(base, local, remote, { preferLocalOnConflict: true });
  assert.equal(merged.hadLocalChanges, true);
  assert.equal(merged.hadRemoteChanges, true);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(merged.pageStructureChanged, false);

  const blocks = merged.pages[0]!.blocks as TextBlock[];
  const byName = new Map(blocks.map((b) => [b.name, b]));
  assert.equal(byName.get("title")?.content, "Q1 Revenue Report");
  assert.equal(byName.get("title")?.fontColor, "#003399");
  assert.equal(byName.get("title")?.position.x, 24);
  assert.equal(byName.get("title")?.position.y, 32);
  assert.equal(byName.get("title")?.fontSize, 18);
  assert.equal(byName.has("subtitle"), false, "local delete should be preserved");
  assert.equal(byName.get("keep")?.content, "Keep updated by AI");
  assert.equal(byName.get("user_note")?.content, "User added");
  assert.equal(byName.get("ai_callout")?.content, "AI added");

  // Same-field conflict respects preferLocalOnConflict true vs false
  const localConflict = [assetPage([textBlock("title", "Local Title"), textBlock("subtitle", "Draft"), textBlock("keep", "Keep")])];
  const remoteConflict = [assetPage([textBlock("title", "Remote Title"), textBlock("subtitle", "Draft"), textBlock("keep", "Keep")])];

  const preferLocal = mergeAssetPagesThreeWay(base, localConflict, remoteConflict, { preferLocalOnConflict: true });
  assert.equal((preferLocal.pages[0]!.blocks[0] as TextBlock).content, "Local Title");
  assert.ok(preferLocal.conflicts.length > 0);

  const preferRemote = mergeAssetPagesThreeWay(base, localConflict, remoteConflict, { preferLocalOnConflict: false });
  assert.equal((preferRemote.pages[0]!.blocks[0] as TextBlock).content, "Remote Title");
  assert.ok(preferRemote.conflicts.length > 0);
});

test("Design 3-way merge handles page add/delete/reorder and doc-level metadata", () => {
  const basePages = [
    assetPage([textBlock("p1_h", "Page 1")]),
    assetPage([textBlock("p2_h", "Page 2")]),
  ];
  const localPages = [
    assetPage([textBlock("p1_h", "Page 1 Local Edit")]),
    assetPage([textBlock("p2_h", "Page 2")]),
  ];
  // Remote reorders pages and appends page 3
  const remotePages = [
    assetPage([textBlock("p2_h", "Page 2 AI Edit")]),
    assetPage([textBlock("p1_h", "Page 1")]),
    assetPage([textBlock("p3_h", "Page 3 AI Added")]),
  ];

  const baseDoc = makeAssetDoc(basePages, { title: "Deck", version: 1 });
  const localDoc = makeAssetDoc(localPages, { title: "Deck (Local)", version: 1 });
  const remoteDoc = makeAssetDoc(remotePages, { title: "Deck", version: 2, lastEditedBy: "agent" });

  const merged = mergeAssetDocsThreeWay(baseDoc, localDoc, remoteDoc, { preferLocalOnConflict: true });
  assert.equal(merged.pageStructureChanged, true);
  assert.equal(merged.doc.version, 2);
  assert.equal(merged.doc.title, "Deck (Local)");
  assert.equal(merged.doc.pages.length, 3);

  const allBlocks = merged.doc.pages.flatMap((p) => p.blocks as TextBlock[]);
  assert.equal(allBlocks.find((b) => b.name === "p1_h")?.content, "Page 1 Local Edit");
  assert.equal(allBlocks.find((b) => b.name === "p2_h")?.content, "Page 2 AI Edit");
  assert.equal(allBlocks.find((b) => b.name === "p3_h")?.content, "Page 3 AI Added");
});

test("Design rebaseAssetHistory preserves assistant edits when user presses Undo", () => {
  const base = [assetPage([textBlock("user_box", "Start"), textBlock("ai_box", "Before AI")])];
  const step1 = [assetPage([textBlock("user_box", "Edit 1"), textBlock("ai_box", "Before AI")])];
  const step2 = [assetPage([textBlock("user_box", "Edit 2"), textBlock("ai_box", "Before AI")])];
  const remote = [assetPage([textBlock("user_box", "Start"), textBlock("ai_box", "After AI")])];

  const rebased = rebaseAssetHistory([base, step1, step2], 2, base, remote);
  assert.equal(rebased.history.length, 3);
  assert.equal(rebased.cursor, 2);

  // Every historical snapshot keeps the assistant's edit intact while preserving user Undo steps
  assert.equal((rebased.history[2]![0]!.blocks[0] as TextBlock).content, "Edit 2");
  assert.equal((rebased.history[2]![0]!.blocks[1] as TextBlock).content, "After AI");

  // Undo once -> reverts user_box to "Edit 1", ai_box stays "After AI"!
  assert.equal((rebased.history[1]![0]!.blocks[0] as TextBlock).content, "Edit 1");
  assert.equal((rebased.history[1]![0]!.blocks[1] as TextBlock).content, "After AI");

  // Undo twice -> reverts user_box to "Start", ai_box STILL stays "After AI"!
  assert.equal((rebased.history[0]![0]!.blocks[0] as TextBlock).content, "Start");
  assert.equal((rebased.history[0]![0]!.blocks[1] as TextBlock).content, "After AI");
});

// ---------------------------------------------------------------------------
// 2. Touch-Up 3-way merge & Undo rebase
// ---------------------------------------------------------------------------

test("Touch-Up 3-way merge combines component, page, and doc-level edits and rebases Undo/Redo", () => {
  const base = makeTouchupDoc();
  const local = structuredClone(base);
  local.pages[0]!.components[0]!.text = "User edited A";
  local.pages[0]!.components.push({ ...defaultComponent("text", 80, 200), id: "c-user", text: "User note" });
  local.watermark = { text: "DRAFT", opacity: 0.2 };

  const remote = structuredClone(base);
  remote.version = 2;
  remote.lastEditedBy = "agent";
  remote.pages[0]!.components[0]!.x = 140; // non-overlapping field on same component
  remote.pages[0]!.components[1]!.text = "AI edited B";
  remote.pages[0]!.components.push({ ...defaultComponent("text", 80, 260), id: "c-ai", text: "AI note" });
  remote.headerFooter = { headerCenter: "Confidential" };

  const merged = mergePdfDocsThreeWay(base, local, remote, { preferLocalOnConflict: true });
  assert.equal(merged.hadLocalChanges, true);
  assert.equal(merged.hadRemoteChanges, true);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(merged.doc.version, 2);
  assert.equal(merged.doc.watermark?.text, "DRAFT");
  assert.equal(merged.doc.headerFooter?.headerCenter, "Confidential");

  const comps = new Map(merged.doc.pages[0]!.components.map((c) => [c.id, c]));
  assert.equal(comps.get("c-a")?.text, "User edited A");
  assert.equal(comps.get("c-a")?.x, 140);
  assert.equal(comps.get("c-b")?.text, "AI edited B");
  assert.equal(comps.get("c-user")?.text, "User note");
  assert.equal(comps.get("c-ai")?.text, "AI note");
  assert.equal(pdfDocsEditableEqual(merged.doc, remote), false);

  // Undo/Redo history rebase: user did step1 -> step2 (committed), plus one redo step3
  const step1 = structuredClone(base);
  step1.pages[0]!.components[0]!.text = "Step 1";
  const step2 = structuredClone(base);
  step2.pages[0]!.components[0]!.text = "Step 2";
  const step3 = structuredClone(base);
  step3.pages[0]!.components[0]!.text = "Step 3";

  const rebased = rebasePdfHistory([base, step1], [step3], step2, base, remote);
  assert.equal(rebased.committed.pages[0]!.components.find((c) => c.id === "c-a")?.text, "Step 2");
  assert.equal(rebased.committed.pages[0]!.components.find((c) => c.id === "c-b")?.text, "AI edited B");

  // Ctrl+Z pops history[1] (step1) and history[0] (base) — AI edit survives every Undo!
  assert.equal(rebased.history.length, 2);
  assert.equal(rebased.history[1]!.pages[0]!.components.find((c) => c.id === "c-a")?.text, "Step 1");
  assert.equal(rebased.history[1]!.pages[0]!.components.find((c) => c.id === "c-b")?.text, "AI edited B");
  assert.equal(rebased.history[0]!.pages[0]!.components.find((c) => c.id === "c-a")?.text, "Original A");
  assert.equal(rebased.history[0]!.pages[0]!.components.find((c) => c.id === "c-b")?.text, "AI edited B");

  // Redo stack also retains AI edit
  assert.equal(rebased.future.length, 1);
  assert.equal(rebased.future[0]!.pages[0]!.components.find((c) => c.id === "c-a")?.text, "Step 3");
  assert.equal(rebased.future[0]!.pages[0]!.components.find((c) => c.id === "c-b")?.text, "AI edited B");
});

// ---------------------------------------------------------------------------
// 3. runWithConflictRetry (1..3 retries + exhaustion)
// ---------------------------------------------------------------------------

test("runWithConflictRetry retries up to MAX_CONFLICT_RETRIES and reports exhaustion cleanly", async () => {
  // Succeeds on 3rd retry (attempt index 3)
  let attempts = 0;
  let conflictCallbacks = 0;
  const okOutcome = await runWithConflictRetry<{ version: number }>(
    async (idx) => {
      attempts += 1;
      if (idx < 3) return { kind: "conflict", currentVersion: idx + 2, remoteDoc: { version: idx + 2 } };
      return { kind: "saved", doc: { version: 5 } };
    },
    async () => {
      conflictCallbacks += 1;
      return { retry: true };
    },
  );
  assert.equal(okOutcome.ok, true);
  if (okOutcome.ok) {
    assert.equal(okOutcome.doc.version, 5);
    assert.equal(okOutcome.retries, 3);
  }
  assert.equal(attempts, 4);
  assert.equal(conflictCallbacks, 3);

  // Exhausts after MAX_CONFLICT_RETRIES (3) conflicts
  let exhaustedAttempts = 0;
  const failOutcome = await runWithConflictRetry<{ version: number }>(
    async (idx) => {
      exhaustedAttempts += 1;
      return { kind: "conflict", currentVersion: idx + 2, remoteDoc: { version: idx + 2 } };
    },
    async () => ({ retry: true }),
    MAX_CONFLICT_RETRIES,
  );
  assert.equal(failOutcome.ok, false);
  if (!failOutcome.ok) {
    assert.equal(failOutcome.exhausted, true);
    assert.equal(failOutcome.retries, MAX_CONFLICT_RETRIES);
    assert.equal(failOutcome.lastRemoteDoc.version, MAX_CONFLICT_RETRIES + 2);
  }
  assert.equal(exhaustedAttempts, MAX_CONFLICT_RETRIES + 1);
});

// ---------------------------------------------------------------------------
// 4. Live HTTP SSE, /api/docs/:id/version, X-Client-Id, 409 retry, & shutdown
// ---------------------------------------------------------------------------

test("HTTP SSE streams, /api/docs/:id/version, X-Client-Id propagation, 409 retry, and gracefulShutdown", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const imported = await assetStore.createFromPdf(fixtureBytes, "sample-onepager.pdf", "SSE Asset");
  assert.ok(imported.doc, "fixture should import into Design mode");
  const assetId = imported.doc.id;

  const pdfBytes = await samplePdfBytes("Touchup SSE");
  const createdDoc = await docStore.createFromPdf(pdfBytes, "touchup-sse.pdf", "agent", "Touchup SSE");
  const docId = createdDoc.id!;

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 404 on unknown IDs
    assert.equal((await fetch(`${baseUrl}/api/assets/missing-id/events`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/docs/missing-id/events`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/docs/missing-id/version`)).status, 404);

    // Open Asset SSE stream
    const assetSseController = new AbortController();
    const assetSseRes = await fetch(`${baseUrl}/api/assets/${assetId}/events`, { signal: assetSseController.signal });
    assert.equal(assetSseRes.status, 200);
    assert.match(assetSseRes.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.match(assetSseRes.headers.get("cache-control") ?? "", /no-cache/);
    assert.equal(assetSseRes.headers.get("x-accel-buffering"), "no");

    const assetReader = assetSseRes.body!.getReader();
    const assetBuf = { buf: "" };
    const initialAssetEvent = await readNextSseEvent(assetReader, assetBuf);
    assert.equal(initialAssetEvent.docId, assetId);
    assert.equal(initialAssetEvent.version, 1);
    assert.ok(activeSseStreamCount() >= 1);

    // Save asset with X-Client-Id header ONLY (no clientId in body) -> SSE pushes clientId
    const assetV1 = assetStore.get(assetId)!;
    const editedAssetPages = structuredClone(assetV1.pages);
    const textBlocks = editedAssetPages[0]!.blocks.filter((b): b is TextBlock => b.type === "text");
    const firstText = textBlocks[0]!;
    const secondText = textBlocks[1]!;
    firstText.content = "Edited via X-Client-Id";

    const putAsset = await fetch(`${baseUrl}/api/assets/${assetId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Client-Id": "tab-alpha" },
      body: JSON.stringify({ baseVersion: 1, pages: editedAssetPages }),
    });
    assert.equal(putAsset.status, 200);

    const liveAssetEvent = await readNextSseEvent(assetReader, assetBuf);
    assert.equal(liveAssetEvent.version, 2);
    assert.equal(liveAssetEvent.clientId, "tab-alpha");

    // Live 409 conflict retry on PUT /api/assets/:id: stale tab-beta (baseVersion 1) edits secondText
    let betaVersion = 1;
    let betaBase = structuredClone(assetV1.pages);
    let betaLocal = structuredClone(assetV1.pages);
    const betaTarget = betaLocal[0]!.blocks.find((b): b is TextBlock => b.name === secondText.name && b.type === "text")!;
    betaTarget.content = "Beta concurrent edit";

    const assetRetryOutcome = await runWithConflictRetry<AssetDoc>(
      async () => {
        const res = await fetch(`${baseUrl}/api/assets/${assetId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Client-Id": "tab-beta" },
          body: JSON.stringify({ baseVersion: betaVersion, pages: betaLocal }),
        });
        if (res.status === 409) {
          const { doc } = (await res.json()) as { doc: AssetDoc };
          return { kind: "conflict", currentVersion: doc.version, remoteDoc: doc };
        }
        assert.equal(res.status, 200);
        const { doc } = (await res.json()) as { doc: AssetDoc };
        return { kind: "saved", doc };
      },
      async (remoteDoc) => {
        const merged = mergeAssetPagesThreeWay(betaBase, betaLocal, remoteDoc.pages, { preferLocalOnConflict: true });
        betaBase = structuredClone(remoteDoc.pages);
        betaLocal = merged.pages;
        betaVersion = remoteDoc.version;
        return { retry: merged.hadLocalChanges };
      },
    );
    assert.equal(assetRetryOutcome.ok, true);
    if (assetRetryOutcome.ok) {
      assert.equal(assetRetryOutcome.retries, 1);
      assert.equal(assetRetryOutcome.doc.version, 3);
      const b1 = assetRetryOutcome.doc.pages[0]!.blocks.find((b) => b.name === firstText.name) as TextBlock;
      const b2 = assetRetryOutcome.doc.pages[0]!.blocks.find((b) => b.name === secondText.name) as TextBlock;
      assert.equal(b1.content, "Edited via X-Client-Id");
      assert.equal(b2.content, "Beta concurrent edit");
    }

    // Open Touch-Up SSE stream + check GET /api/docs/:id/version
    const verRes1 = await fetch(`${baseUrl}/api/docs/${docId}/version`);
    assert.equal(verRes1.status, 200);
    const verJson1 = (await verRes1.json()) as { version: number; lastEditedBy: string };
    assert.equal(verJson1.version, 1);

    const docSseController = new AbortController();
    const docSseRes = await fetch(`${baseUrl}/api/docs/${docId}/events`, { signal: docSseController.signal });
    assert.equal(docSseRes.status, 200);
    const docReader = docSseRes.body!.getReader();
    const docBuf = { buf: "" };
    const initialDocEvent = await readNextSseEvent(docReader, docBuf);
    assert.equal(initialDocEvent.docId, docId);
    assert.equal(initialDocEvent.version, 1);
    assert.ok(activeSseStreamCount() >= 2);

    // Mutate Touch-Up doc with X-Client-Id header
    const docV1 = docStore.get(docId)!;
    const aiDoc = structuredClone(docV1);
    aiDoc.pages[0]!.components.push({ ...defaultComponent("text", 40, 40), id: "ai-c1", text: "AI line" });
    const putDoc1 = await fetch(`${baseUrl}/api/docs/${docId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Client-Id": "agent-tab" },
      body: JSON.stringify({ doc: aiDoc, baseVersion: 1 }),
    });
    assert.equal(putDoc1.status, 200);

    const liveDocEvent = await readNextSseEvent(docReader, docBuf);
    assert.equal(liveDocEvent.version, 2);
    assert.equal(liveDocEvent.clientId, "agent-tab");

    const verRes2 = await fetch(`${baseUrl}/api/docs/${docId}/version`);
    const verJson2 = (await verRes2.json()) as { version: number; lastEditedClientId?: string };
    assert.equal(verJson2.version, 2);
    assert.equal(verJson2.lastEditedClientId, "agent-tab");

    // Live 409 conflict retry on PUT /api/docs/:id: stale user (baseVersion 1) adds user-c1
    let userBase = structuredClone(docV1);
    let userLocal = structuredClone(docV1);
    userLocal.pages[0]!.components.push({ ...defaultComponent("text", 40, 100), id: "user-c1", text: "User line" });

    const docRetryOutcome = await runWithConflictRetry<PdfDoc>(
      async () => {
        const res = await fetch(`${baseUrl}/api/docs/${docId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Client-Id": "user-tab" },
          body: JSON.stringify({ doc: userLocal, baseVersion: userLocal.version }),
        });
        if (res.status === 409) {
          const { doc } = (await res.json()) as { doc: PdfDoc };
          return { kind: "conflict", currentVersion: doc.version, remoteDoc: doc };
        }
        assert.equal(res.status, 200);
        const saved = (await res.json()) as PdfDoc;
        return { kind: "saved", doc: saved };
      },
      async (remoteDoc) => {
        const merged = mergePdfDocsThreeWay(userBase, userLocal, remoteDoc, { preferLocalOnConflict: true });
        userBase = structuredClone(remoteDoc);
        userLocal = merged.doc;
        return { retry: merged.hadLocalChanges };
      },
    );
    assert.equal(docRetryOutcome.ok, true);
    if (docRetryOutcome.ok) {
      assert.equal(docRetryOutcome.retries, 1);
      assert.equal(docRetryOutcome.doc.version, 3);
      const ids = docRetryOutcome.doc.pages[0]!.components.map((c) => c.id);
      assert.ok(ids.includes("ai-c1"), "AI component must survive 409 merge retry");
      assert.ok(ids.includes("user-c1"), "User component must survive 409 merge retry");
    }

    // closeAllSseStreams drops active stream count to 0
    closeAllSseStreams();
    assert.equal(activeSseStreamCount(), 0);
    assetSseController.abort();
    docSseController.abort();
    await assetReader.cancel().catch(() => undefined);
    await docReader.cancel().catch(() => undefined);
  } finally {
    await gracefulShutdown(server, 2_000);
    assert.equal(activeSseStreamCount(), 0);
  }
});

// ---------------------------------------------------------------------------
// 5. App-only MCP hydration tools, PUBLIC_URL CSP fallback, & HTTP CSP headers
// ---------------------------------------------------------------------------

test("App-only load_asset/load_doc/load_doc_file, PUBLIC_URL connectDomains, and HTTP CSP headers", async () => {
  const prevPublicUrl = process.env.PUBLIC_URL;
  process.env.PUBLIC_URL = "https://canvas.example.com/nested/path";

  const server = createServer("");
  const client = new Client({ name: "sync-test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // PUBLIC_URL populates connectDomains when baseUrl is empty
    const resources = await client.listResources();
    const editorRes = resources.resources.find((r) => r.uri === "ui://pdf-editor/editor.html") as
      | { _meta?: { ui?: { csp?: { connectDomains?: string[]; resourceDomains?: string[] } } } }
      | undefined;
    assert.ok(editorRes);
    assert.deepEqual(editorRes._meta?.ui?.csp?.connectDomains, ["https://canvas.example.com"]);
    assert.ok(editorRes._meta?.ui?.csp?.resourceDomains?.includes("https://canvas.example.com"));

    // Verify app-only visibility on all four editor tools
    const listedTools = await client.listTools();
    for (const toolName of ["load_doc", "load_doc_file", "load_asset", "save_doc"]) {
      const tool = listedTools.tools.find((t) => t.name === toolName) as
        | { name: string; _meta?: { ui?: { visibility?: string[] } } }
        | undefined;
      assert.ok(tool, `expected tool ${toolName}`);
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"]);
    }

    // Create a Touch-Up doc and verify load_doc + load_doc_file
    const pdfBytes = await samplePdfBytes("App hydration PDF");
    const doc = await docStore.createFromPdf(pdfBytes, "hydration.pdf", "agent", "Hydration Doc");

    const loadedDoc = (await client.callTool({
      name: "load_doc",
      arguments: { docId: doc.id! },
    })) as { isError?: boolean; structuredContent?: { doc?: PdfDoc; version?: number } };
    assert.ok(!loadedDoc.isError);
    assert.equal(loadedDoc.structuredContent?.version, 1);
    assert.equal(loadedDoc.structuredContent?.doc?.id, doc.id);

    const loadedFile = (await client.callTool({
      name: "load_doc_file",
      arguments: { docId: doc.id! },
    })) as {
      isError?: boolean;
      structuredContent?: { docId?: string; mimeType?: string; base64?: string; byteLength?: number };
    };
    assert.ok(!loadedFile.isError);
    assert.equal(loadedFile.structuredContent?.mimeType, "application/pdf");
    assert.equal(loadedFile.structuredContent?.byteLength, pdfBytes.byteLength);
    const decodedPdf = Buffer.from(loadedFile.structuredContent?.base64 ?? "", "base64");
    assert.equal(decodedPdf.subarray(0, 5).toString("latin1"), "%PDF-");

    // Create a Design asset and verify load_asset (without and with background)
    const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
    const imported = await assetStore.createFromPdf(fixtureBytes, "sample-onepager.pdf", "Hydration Asset");
    assert.ok(imported.doc);

    const loadedAssetNoBg = (await client.callTool({
      name: "load_asset",
      arguments: { docId: imported.doc.id, includeBackground: false },
    })) as { isError?: boolean; structuredContent?: { doc?: AssetDoc; version?: number; backgroundBase64?: string } };
    assert.ok(!loadedAssetNoBg.isError);
    assert.equal(loadedAssetNoBg.structuredContent?.version, 1);
    assert.equal(loadedAssetNoBg.structuredContent?.backgroundBase64, undefined);

    const loadedAssetWithBg = (await client.callTool({
      name: "load_asset",
      arguments: { docId: imported.doc.id, includeBackground: true },
    })) as { isError?: boolean; structuredContent?: { doc?: AssetDoc; version?: number; backgroundBase64?: string } };
    assert.ok(!loadedAssetWithBg.isError);
    assert.ok(loadedAssetWithBg.structuredContent?.backgroundBase64);
    const decodedBg = Buffer.from(loadedAssetWithBg.structuredContent!.backgroundBase64!, "base64");
    assert.equal(decodedBg.subarray(0, 5).toString("latin1"), "%PDF-");
  } finally {
    await client.close();
    await server.close();
    if (prevPublicUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = prevPublicUrl;
  }

  // HTTP CSP headers on /editor and /api + CORS X-Client-Id preflight
  const app = createApp({ requireEditorHtml: true });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  try {
    const editorRes = await fetch(`${baseUrl}/editor`);
    assert.equal(editorRes.status, 200);
    const html = await editorRes.text();
    const built = await fs.readFile(path.join(rootDir, "dist/mcp-app.html"), "utf8");
    const inline = built.match(/<script>([^<]+)<\/script>/)?.[1];
    assert.ok(inline && html.includes(`<script>${inline}</script>`));
    const hash = createHash("sha256").update(inline).digest("base64");
    assert.ok(editorRes.headers.get("content-security-policy")?.includes(`'sha256-${hash}'`));
    const editorCsp = editorRes.headers.get("content-security-policy") ?? "";
    assert.ok(editorCsp.includes("connect-src 'self' blob:;"));
    assert.match(editorCsp, /script-src 'self'/);
    assert.match(editorCsp, /'sha256-/);
    assert.doesNotMatch(editorCsp, /frame-ancestors 'none'/);
    assert.notEqual(editorRes.headers.get("x-frame-options"), "DENY");

    const apiRes = await fetch(`${baseUrl}/api/fonts`);
    assert.equal(apiRes.status, 200);
    await apiRes.text();
    assert.equal(apiRes.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'");

    const preflight = await fetch(`${baseUrl}/api/fonts`, {
      method: "OPTIONS",
      headers: {
        Origin: baseUrl,
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "Content-Type, X-Client-Id",
      },
    });
    assert.ok(preflight.status === 204 || preflight.status === 200);
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /X-Client-Id/i);
  } finally {
    await gracefulShutdown(httpServer, 2_000);
  }
});

// ---------------------------------------------------------------------------
// 6. Model Context budget (< 4 KB), base64 stripping, & ModelContextGuard
// ---------------------------------------------------------------------------

test("buildModelContext enforces <4 KB UTF-8 budget, strips base64, and ModelContextGuard blocks stale updates", () => {
  const fakeDataUrl = `data:image/png;base64,${"A".repeat(400)}`;
  const rawBase64Blob = "B".repeat(300);
  const cleaned = stripBase64(`prefix ${fakeDataUrl} middle ${rawBase64Blob} suffix`);
  assert.doesNotMatch(cleaned, /data:image/);
  assert.doesNotMatch(cleaned, /[A-Za-z0-9+/]{120,}/);

  const built = buildModelContext(
    {
      mode: "design",
      docId: "doc-123",
      version: 7,
      activePage: 2,
      pageCount: 4,
      hasUnsavedChanges: true,
      syncError: null,
      selection: { kind: "image", id: "hero_img", page: 2, preview: `Image ${fakeDataUrl}` },
      recentEdits: `User edited ${rawBase64Blob} ` + "lots of edits ".repeat(400),
    },
    ["extra note ".repeat(300)],
  );

  assert.ok(
    built.byteLength <= MODEL_CONTEXT_MAX_BYTES,
    `expected <= ${MODEL_CONTEXT_MAX_BYTES} bytes, got ${built.byteLength}`,
  );
  const combinedBytes = utf8ByteLength(built.text) + utf8ByteLength(JSON.stringify(built.structuredContent));
  assert.equal(combinedBytes, built.byteLength);
  assert.doesNotMatch(built.text, /data:image/);
  assert.doesNotMatch(built.text, /[A-Za-z0-9+/]{120,}/);
  assert.doesNotMatch(JSON.stringify(built.structuredContent), /data:image/);
  assert.doesNotMatch(JSON.stringify(built.structuredContent), /[A-Za-z0-9+/]{120,}/);

  // ModelContextGuard: deduplication + cross-mode / cross-doc epoch fencing
  const guard = new ModelContextGuard();
  const epoch1 = guard.activate("touchup", "doc-1");
  assert.equal(guard.shouldSend("touchup", "doc-1", "k1", epoch1), true);
  assert.equal(guard.shouldSend("touchup", "doc-1", "k1", epoch1), false, "duplicate payload must be skipped");
  assert.equal(guard.shouldSend("touchup", "doc-1", "k2", epoch1), true, "changed payload must be sent");
  assert.equal(guard.shouldSend("design", "doc-1", "k3", epoch1), false, "wrong mode must be blocked");

  // Switch to design mode on doc-2 -> old epoch & old doc are dropped
  const epoch2 = guard.activate("design", "doc-2");
  assert.ok(epoch2 > epoch1);
  assert.equal(guard.shouldSend("touchup", "doc-1", "k4", epoch1), false, "stale mode/epoch must be dropped");
  assert.equal(guard.shouldSend("design", "doc-2", "k1", epoch2), true, "new active mode/doc must pass");
});

// ---------------------------------------------------------------------------
// 7. Plain-language status copy regression scan
// ---------------------------------------------------------------------------

test("User-facing status copy contains no forbidden technical jargon", async () => {
  const FORBIDDEN_RE = /\b(409|404|500|HTTP|version|revision|conflict|CSS|DOM|SSE|JSON|base64|API)\b/i;

  for (const [key, value] of Object.entries(SYNC_COPY)) {
    assert.doesNotMatch(value, FORBIDDEN_RE, `SYNC_COPY.${key} contains technical jargon: "${value}"`);
  }

  const picker = await fs.readFile(path.join(rootDir, "src/color-picker.ts"), "utf8");
  assert.match(picker, /hexInput.setAttribute\("aria-label", "Color"\)/);
  const designer = await fs.readFile(path.join(rootDir, "src/asset-editor.ts"), "utf8");
  assert.doesNotMatch(designer, /body\.error|setStatus\([^\n]*error\.message|(?:textContent = |showErr\()check(?:ed)?\.message/);
  const files = ["src/sync-merge.ts", "src/mcp-app.ts", "src/asset-editor.ts", "src/editor.ts"];
  const literalCallRe = /(?:setStatus\(\s*|editor\.status\s*=\s*|this\.status\s*=\s*)(["'`])([^"'`\n]+)\1/g;

  for (const rel of files) {
    const content = await fs.readFile(path.join(rootDir, rel), "utf8");
    let match: RegExpExecArray | null;
    while ((match = literalCallRe.exec(content)) !== null) {
      const literal = match[2]!;
      assert.doesNotMatch(literal, FORBIDDEN_RE, `${rel} status literal contains technical jargon: "${literal}"`);
    }
  }
});

test("Touch-Up serializes pending remote merges behind saves and resumes after typing or dragging", async () => {
  let busy = false;
  const queue = new EditingQueue(() => busy);
  const versions = [5];
  let finishSave!: () => void;
  const saving = new Promise<void>(resolve => { finishSave = resolve; });
  const first = queue.run(async () => {
    await saving;
    versions.push(6);
  });
  await new Promise(resolve => setImmediate(resolve));
  busy = true;
  const remote = queue.run(async () => { versions.push(7); });
  finishSave();
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(versions, [5, 6]);
  busy = false;
  queue.idle();
  await remote;
  assert.deepEqual(versions, [5, 6, 7]);
  const app = await fs.readFile(path.join(rootDir, "src/mcp-app.ts"), "utf8");
  assert.match(app.slice(app.indexOf("app.ontoolresult")), /queueRemoteTouchup\(doc.id, doc.version, doc\)/);
  assert.doesNotMatch(app, /saved\?\.version \?\? doc.version \+ 1/);
});

test("app-only hydration caps large files and reassembles source and background chunks without mixing versions", async () => {
  const server = createServer("");
  const client = new Client({ name: "hydration-chunks", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    const cap = 4 * 1024 * 1024;
    const bytes = new Uint8Array(cap + 11);
    bytes.set(await samplePdfBytes("Large"));
    bytes[cap + 10] = 7;
    const doc = await docStore.createFromPdf(bytes, "large.pdf", "user");
    const asset = (await assetStore.createFromPdf(new Uint8Array(await fs.readFile(fixturePath)), "design.pdf")).doc!;
    for (const [name, docId, length, original] of [
      ["load_doc_file", doc.id!, undefined, bytes],
      ["load_asset", asset.id, 257, assetStore.getBackground(asset.id)!],
    ] as const) {
      const load = async (offset: number) => {
        const r = await client.callTool({ name, arguments: { docId, offset, length } });
        assert.ok(!r.isError);
        const part = r.structuredContent as FileChunk & { doc?: AssetDoc };
        assert.equal(part.offset, offset);
        if (offset) assert.equal(part.doc, undefined);
        return part;
      };
      const first = await load(0);
      assert.equal(first.length, length ?? cap);
      assert.equal(first.hasMore, true);
      assert.deepEqual(await assembleFile(first, load), Uint8Array.from(original));
      await assert.rejects(assembleFile(first, async n => ({ ...await load(n), version: 99 })), /changed/);
    }
    const bad = await client.callTool({ name: "load_doc_file", arguments: { docId: doc.id, offset: -1 } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("both SSE routes share the stream cap and send gone on eviction or expiry", { timeout: 20000 }, async () => {
  const prevCap = process.env.DOC_STORE_MAX_BYTES;
  const app = createApp().listen(0, "127.0.0.1");
  await new Promise<void>(resolve => app.once("listening", resolve));
  const now = Date.now;
  try {
    const prefix = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api`;
    const doc = docStore.createBlank();
    const asset = (await assetStore.createFromPdf(new Uint8Array(await fs.readFile(fixturePath)), "design.pdf")).doc!;
    const urls = [`${prefix}/docs/${doc.id}/events`, `${prefix}/assets/${asset.id}/events`];
    const streams = await Promise.all(Array.from({length: 20}, (_, i) => fetch(urls[i % 2])));
    assert.equal(activeSseStreamCount(), 20);
    for (const url of urls) assert.equal((await fetch(url)).status, 429);
    process.env.DOC_STORE_MAX_BYTES = "1";
    docStore.createBlank("Evict");
    assert.equal(activeSseStreamCount(), 10);
    Date.now = () => now() + 8 * 86400000;
    assert.equal(assetStore.get(asset.id), undefined);
    Date.now = now;
    assert.equal(activeSseStreamCount(), 0);
    for (const s of streams) assert.match(await s.text(), /event: gone\ndata: .*"gone":true/);
  } finally {
    Date.now = now;
    if (prevCap === undefined) delete process.env.DOC_STORE_MAX_BYTES;
    else process.env.DOC_STORE_MAX_BYTES = prevCap;
    closeAllSseStreams();
    app.close();
  }
});

test("Design group and Touch-Up ungroup merge with unrelated edits in either direction", async () => {
  const { validatePages } = await import("./asset/validate.ts");
  const pages = [assetPage([textBlock("a", "A"), textBlock("b", "B")])];
  const grouped = structuredClone(pages);
  grouped[0].blocks.forEach((b) => (b.groupId = "pair"));
  const expect = { pageSizes: pages, fonts: new Set(["Inter-Regular"]) };
  assert.ok(validatePages(grouped, expect).ok);
  const changed = structuredClone(pages);
  changed[0].blocks[0].position.x = 36;
  for (const [local, remote] of [
    [grouped, changed],
    [changed, grouped],
  ]) {
    const m = mergeAssetPagesThreeWay(pages, local, remote, { preferLocalOnConflict: true });
    assert.deepEqual(m.conflicts, []);
    assert.equal(m.pages[0].blocks[0].position.x, 36);
    assert.ok(m.pages[0].blocks.every((b) => b.groupId === "pair"));
  }
  grouped[0].blocks[0].groupId = "";
  assert.equal(validatePages(grouped, expect).ok, false);
  const base = makeTouchupDoc();
  base.pages[0].components.forEach((c) => (c.groupId = "pair"));
  const ungrouped = structuredClone(base),
    edited = structuredClone(base);
  ungrouped.pages[0].components.forEach((c) => delete c.groupId);
  edited.pages[0].components[0].text = "Updated";
  for (const [local, remote] of [
    [ungrouped, edited],
    [edited, ungrouped],
  ]) {
    const m = mergePdfDocsThreeWay(base, local, remote, { preferLocalOnConflict: true });
    assert.deepEqual(m.conflicts, []);
    assert.equal(m.doc.pages[0].components[0].text, "Updated");
    assert.ok(m.doc.pages[0].components.every((c) => !("groupId" in c)));
  }
});

import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import express from "express";
import puppeteer, { type Page } from "puppeteer-core";
import { CanvasUnavailableError } from "./canvas-unavailable.ts";
import { createApp } from "../main.ts";
import { createServer } from "../server.ts";
import { mergeDecksThreeWay, mergeStatusMessage, saveHostedDeck } from "./hosted-bridge.ts";
import { findChromiumExecutable } from "./pdf.ts";
import { RevisionConflictError, RevisionRequiredError, deckStore, retentionConfig } from "./store.ts";
import { emptyDeck, emptySlide, type Deck, type SlideComponent } from "./types.ts";

const CHROMIUM = findChromiumExecutable();
const browserOnly = CHROMIUM ? {} : { skip: "Chromium binary not installed" };

function text(id: string, value: string, x: number, y: number): SlideComponent {
  return {
    id, type: "text", name: id, x, y, width: 400, height: 40, text: value, fontSize: 18,
    fontFamily: "Inter", opacity: 1, color: "#1f2937",
  } as SlideComponent;
}

function twoPageDeck(): Deck {
  const deck = emptyDeck("Safety Demo");
  deck.mode = "free";
  deck.width = 1280;
  deck.height = 900;
  const one = emptySlide("Page 1");
  one.id = "page-one";
  one.background = "#f8fafc";
  one.components = [text("comp-a", "Original A", 60, 80), text("comp-b", "Original B", 60, 180)];
  const two = emptySlide("Page 2");
  two.id = "page-two";
  two.components = [text("comp-c", "Original C", 60, 80)];
  deck.slides = [one, two];
  return deck;
}

async function connect(t: TestContext, baseUrl = "") {
  const server = createServer(baseUrl);
  const client = new Client({ name: "sync-safety", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => {
    await Promise.all([server.close(), client.close()]);
  });
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  return { client, call };
}

async function listen(t: TestContext, app = createApp()) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${addr.port}`;
}

// ---------------------------------------------------------------------------
// #2 No write path bypasses optimistic locking
// ---------------------------------------------------------------------------

test("PUT /api/decks/:id, save_deck and open_slide_canvas reject missing and stale revisions", async (t) => {
  const base = await listen(t);
  const { call } = await connect(t, "http://localhost:8788");
  const deck = deckStore.create(twoPageDeck(), "user");
  const id = deck.id!;

  // HTTP PUT
  const put = (body: Record<string, unknown>) =>
    fetch(`${base}/api/decks/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const missing = await put({ ...deck, title: "No revision" });
  assert.equal(missing.status, 400);
  const missingBody = (await missing.json()) as { error: string; currentRevision: number };
  assert.equal(missingBody.error, "revision_required");
  assert.equal(missingBody.currentRevision, 1);
  assert.equal(deckStore.get(id)!.title, "Safety Demo", "a refused write must not change the deck");

  deckStore.save(id, { ...deckStore.get(id)!, title: "Moved on" }, { source: "agent", expectedRevision: 1 });
  const stale = await put({ ...deck, title: "Stale", expectedRevision: 1 });
  assert.equal(stale.status, 409);
  const staleBody = (await stale.json()) as { error: string; currentRevision: number; deck: Deck };
  assert.equal(staleBody.error, "revision_conflict");
  assert.equal(staleBody.currentRevision, 2);
  assert.equal(staleBody.deck.title, "Moved on");

  const unknownId = "brand-new-deck-id";
  const first = await fetch(`${base}/api/decks/${unknownId}`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...twoPageDeck(), id: unknownId }),
  });
  assert.equal(first.status, 404, "saving an unknown ID cannot recreate it");
  assert.equal((await first.json()).error, "not_found");
  assert.equal(deckStore.get(unknownId), undefined);

  // save_deck
  const current = deckStore.get(id)!;
  const noRev = await call("save_deck", { deck: { ...current, title: "Tool no revision" } });
  assert.equal(noRev.isError, true);
  assert.equal((noRev.structuredContent as { error: string }).error, "revision_required");
  const staleTool = await call("save_deck", { deck: { ...current, title: "Tool stale" }, expectedRevision: 1 });
  assert.equal(staleTool.isError, true);
  const staleStructured = staleTool.structuredContent as { code: string; currentRevision: number; deck: Deck };
  assert.equal(staleStructured.code, "revision_conflict");
  assert.equal(staleStructured.currentRevision, 2);
  assert.equal(staleStructured.deck.id, id);
  assert.equal(deckStore.get(id)!.title, "Moved on");
  const okTool = await call("save_deck", { deck: { ...current, title: "Tool ok" }, expectedRevision: 2, clientId: "client-abcdef" });
  assert.ok(!okTool.isError);
  assert.equal(deckStore.get(id)!.revision, 3);

  // open_slide_canvas with an existing deckId
  const html = `<section class="slide"><h1>New</h1></section>`;
  const open = await call("open_slide_canvas", { deckId: id, html });
  assert.equal(open.isError, true);
  assert.match(JSON.stringify(open.structuredContent ?? open.content), /missing_expected_revision/);
  const openStale = await call("open_slide_canvas", { deckId: id, html, expectedRevision: 1 });
  assert.equal(openStale.isError, true);
  assert.match(JSON.stringify(openStale.structuredContent ?? openStale.content), /revision_conflict/);
  const renamed = await call("open_slide_canvas", { deckId: id, title: "Renamed again" });
  assert.equal(renamed.isError, true, "a rename is a write and needs a revision");
  assert.equal(deckStore.get(id)!.revision, 3, "no refused call may bump the revision");
  const reopen = await call("open_slide_canvas", { deckId: id });
  assert.ok(!reopen.isError, "a plain reopen is read-only");
  const sameTitle = await call("open_slide_canvas", { deckId: id, title: deckStore.get(id)!.title });
  assert.ok(!sameTitle.isError, "repeating the current title changes nothing");
  assert.equal(deckStore.get(id)!.revision, 3);
  const okOpen = await call("open_slide_canvas", { deckId: id, html, expectedRevision: 3 });
  assert.ok(!okOpen.isError);

  // The store itself
  assert.throws(() => deckStore.save(id, deckStore.get(id)!, { requireRevision: true }), RevisionRequiredError);
  assert.throws(() => deckStore.save(id, deckStore.get(id)!, { expectedRevision: 1 }), RevisionConflictError);
});

test("expired saves fail over HTTP and MCP; explicit recovery separately stores a new canvas", async (t) => {
  const base = await listen(t);
  const { call } = await connect(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const old = deckStore.create(twoPageDeck(), "user");
  const draft = { ...old, title: "Unsaved edits" };
  t.mock.timers.tick(retentionConfig.documentRetentionMs - 1);
  const preview = await call("patch_canvas", {
    deckId: old.id, expectedRevision: 1, dryRun: true,
    ops: [{ op: "update_element", id: "comp-a", text: "Preview only" }],
  });
  assert.ok(!preview.isError);
  assert.equal(deckStore.get(old.id)?.revision, 1);
  t.mock.timers.tick(1);
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).retention.documentMs, retentionConfig.documentRetentionMs);
  const put = await fetch(`${base}/api/decks/${old.id}`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...draft, expectedRevision: 1 }),
  });
  assert.equal(put.status, 410);
  assert.deepEqual(await put.json(), { error: "expired", message: "This canvas has expired." });
  const mcpSave = await call("save_deck", { deck: draft, expectedRevision: 1 });
  assert.equal(mcpSave.isError, true);
  assert.equal(mcpSave.structuredContent?.code, "expired");
  const bridgeOptions = {
    deck: draft, hostConnected: true, serverBase: "",
    putDeck: async () => { throw new CanvasUnavailableError("expired"); },
    callSaveTool: async () => mcpSave,
  };
  await assert.rejects(saveHostedDeck(bridgeOptions), { code: "expired" });
  await assert.rejects(saveHostedDeck({ ...bridgeOptions, serverBase: base, callSaveTool: async () => {
    assert.fail("a deliberate unavailable response should not try the other transport");
  } }), { code: "expired" });

  const posted = await fetch(`${base}/api/decks`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deck: draft }),
  });
  assert.equal(posted.status, 200);
  const recoveredHttp = await posted.json() as Deck;
  assert.notEqual(recoveredHttp.id, old.id);
  assert.equal(recoveredHttp.title, draft.title);
  assert.deepEqual(recoveredHttp.slides, draft.slides);
  const { id: _oldId, ...newDraft } = draft;
  const recoveredMcp = await call("save_deck", { deck: newDraft });
  assert.ok(!recoveredMcp.isError);
  const newId = String(recoveredMcp.structuredContent?.deckId);
  assert.notEqual(newId, old.id);
  assert.equal(deckStore.get(newId)?.title, draft.title);
  assert.equal(deckStore.get(old.id), undefined);
});

test("store change events carry the writing client id and CORS allows the header", async (t) => {
  const deck = deckStore.create(twoPageDeck(), "user");
  const seen: Array<string | undefined> = [];
  const unsubscribe = deckStore.subscribe(deck.id!, (_d, change) => seen.push(change.clientId));
  deckStore.save(deck.id!, { ...deck, title: "Client title" }, { source: "user", expectedRevision: 1, clientId: "tab-aaaaaa" });
  deckStore.save(deck.id!, { ...deckStore.get(deck.id!)!, title: "Assistant title" }, { source: "agent", expectedRevision: 2 });
  unsubscribe();
  assert.deepEqual(seen, ["tab-aaaaaa", undefined]);

  const base = await listen(t);
  const preflight = await fetch(`${base}/api/decks/${deck.id}`, { method: "OPTIONS", headers: { Origin: "null" } });
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /X-Client-Id/i);
  const response = await fetch(`${base}/api/decks/${deck.id}`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-client-id": "tab-bbbbbb" },
    body: JSON.stringify({ ...deckStore.get(deck.id!)!, expectedRevision: 3 }),
  });
  assert.equal(response.status, 200);
  const saved = (await response.json()) as Deck & { clientId?: string };
  assert.equal(saved.clientId, undefined, "client ids are never persisted");
});

// ---------------------------------------------------------------------------
// #3 Complete 3-way merge
// ---------------------------------------------------------------------------

test("3-way merge keeps a local page background together with a remote title change", () => {
  const base = twoPageDeck();
  const local = structuredClone(base);
  local.slides[0]!.background = "#ffeeee";
  const remote = structuredClone(base);
  remote.title = "Remote title";
  const merged = mergeDecksThreeWay({ baseDeck: base, localDeck: local, remoteDeck: remote });
  assert.equal(merged.deck.title, "Remote title");
  assert.equal(merged.deck.slides[0]!.background, "#ffeeee");
  assert.equal(merged.hasPreservedLocalChanges, true);
  assert.deepEqual(merged.conflicts, []);

  const both = structuredClone(base);
  both.title = "Local title";
  both.width = 1000;
  const remoteWidth = structuredClone(base);
  remoteWidth.title = "Other title";
  const deckMerge = mergeDecksThreeWay({ baseDeck: base, localDeck: both, remoteDeck: remoteWidth });
  assert.equal(deckMerge.deck.title, "Other title");
  assert.equal(deckMerge.deck.width, 1000);
  assert.deepEqual(deckMerge.conflicts, [{ scope: "deck", fields: ["title"], reason: "both_changed" }]);
});

test("3-way merge combines different fields of the same layer and reports the same field edited twice", () => {
  const base = twoPageDeck();
  const local = structuredClone(base);
  const remote = structuredClone(base);
  const localA = local.slides[0]!.components.find((c) => c.id === "comp-a")!;
  const remoteA = remote.slides[0]!.components.find((c) => c.id === "comp-a")!;
  localA.x = 300; // user moved it
  (remoteA as { text?: string }).text = "Assistant rewrote"; // assistant changed words
  const localB = local.slides[0]!.components.find((c) => c.id === "comp-b")!;
  const remoteB = remote.slides[0]!.components.find((c) => c.id === "comp-b")!;
  (localB as { text?: string }).text = "Mine";
  (remoteB as { text?: string }).text = "Theirs";

  const merged = mergeDecksThreeWay({ baseDeck: base, localDeck: local, remoteDeck: remote });
  const mergedA = merged.deck.slides[0]!.components.find((c) => c.id === "comp-a")! as SlideComponent & { text?: string };
  const mergedB = merged.deck.slides[0]!.components.find((c) => c.id === "comp-b")! as SlideComponent & { text?: string };
  assert.equal(mergedA.x, 300);
  assert.equal(mergedA.text, "Assistant rewrote");
  assert.equal(mergedB.text, "Theirs", "same field changed on both sides: remote wins");
  assert.deepEqual(merged.conflicts, [{ scope: "component", id: "comp-b", slideId: "page-one", fields: ["text"], reason: "both_changed" }]);
  assert.deepEqual(merged.conflictedIds, ["comp-b"]);
  assert.deepEqual(merged.preservedLocalIds, ["comp-a"]);
  const message = mergeStatusMessage(merged, "Synced");
  assert.match(message, /Undo/);
  assert.doesNotMatch(message, /revision|merge|conflict/i);
  assert.equal(mergeStatusMessage({ conflicts: [] }, "Synced"), "Synced");
});

test("3-way merge handles added, deleted and reordered pages and layers deleted on one side", () => {
  const base = twoPageDeck();

  // Local adds a page and reorders; remote edits page text.
  const local = structuredClone(base);
  local.slides.reverse();
  const added = emptySlide("Mine");
  added.id = "page-new";
  added.components = [text("comp-new", "New", 10, 10)];
  local.slides.push(added);
  const remote = structuredClone(base);
  (remote.slides[0]!.components[0] as { text?: string }).text = "Remote edit";
  const merged = mergeDecksThreeWay({ baseDeck: base, localDeck: local, remoteDeck: remote });
  assert.deepEqual(merged.deck.slides.map((s) => s.id), ["page-two", "page-one", "page-new"]);
  assert.equal((merged.deck.slides.find((s) => s.id === "page-one")!.components[0] as { text?: string }).text, "Remote edit");

  // Local deletes untouched page: stays deleted. Local deletes a page remote changed: kept + reported.
  const localDelete = structuredClone(base);
  localDelete.slides = localDelete.slides.filter((s) => s.id !== "page-two");
  const deleted = mergeDecksThreeWay({ baseDeck: base, localDeck: localDelete, remoteDeck: structuredClone(base) });
  assert.deepEqual(deleted.deck.slides.map((s) => s.id), ["page-one"]);
  const remoteTouched = structuredClone(base);
  remoteTouched.slides[1]!.background = "#000000";
  const kept = mergeDecksThreeWay({ baseDeck: base, localDeck: localDelete, remoteDeck: remoteTouched });
  assert.deepEqual(kept.deck.slides.map((s) => s.id), ["page-one", "page-two"]);
  assert.equal(kept.conflicts[0]?.reason, "changed_remotely");

  // Remote deletes a page the user edited: dropped and reported.
  const remoteDelete = structuredClone(base);
  remoteDelete.slides = remoteDelete.slides.filter((s) => s.id !== "page-two");
  const localEdit = structuredClone(base);
  (localEdit.slides[1]!.components[0] as { text?: string }).text = "Edited by user";
  const dropped = mergeDecksThreeWay({ baseDeck: base, localDeck: localEdit, remoteDeck: remoteDelete });
  assert.deepEqual(dropped.deck.slides.map((s) => s.id), ["page-one"]);
  assert.deepEqual(dropped.conflicts, [{ scope: "slide", id: "page-two", fields: ["*"], reason: "removed_remotely" }]);

  // Layer deleted remotely but edited locally: reported.
  const remoteLayerGone = structuredClone(base);
  remoteLayerGone.slides[0]!.components = remoteLayerGone.slides[0]!.components.filter((c) => c.id !== "comp-b");
  const localLayerEdit = structuredClone(base);
  (localLayerEdit.slides[0]!.components[1] as { text?: string }).text = "Still editing";
  const layer = mergeDecksThreeWay({ baseDeck: base, localDeck: localLayerEdit, remoteDeck: remoteLayerGone });
  assert.deepEqual(layer.deck.slides[0]!.components.map((c) => c.id), ["comp-a"]);
  assert.deepEqual(layer.conflicts, [{ scope: "component", id: "comp-b", slideId: "page-one", fields: ["*"], reason: "removed_remotely" }]);
});

test("3-way merge without a base deck still keeps dirty layers and the single-page fallback", () => {
  const remote = emptyDeck("Remote");
  const slide = emptySlide("Page 1");
  slide.components = [text("comp-a", "Remote A", 0, 0), text("comp-b", "Remote B", 0, 50)];
  remote.slides = [slide];
  const local = structuredClone(remote);
  local.slides[0]!.id = "different-id";
  (local.slides[0]!.components[0] as { text?: string }).text = "Local A";
  const merged = mergeDecksThreeWay({ localDeck: local, remoteDeck: remote, dirtyComponentIds: new Set(["comp-a"]) });
  assert.equal((merged.deck.slides[0]!.components[0] as { text?: string }).text, "Local A");
  assert.equal((merged.deck.slides[0]!.components[1] as { text?: string }).text, "Remote B");
  assert.equal(merged.deck.slides.length, 1);
});

// ---------------------------------------------------------------------------
// #4 Authoritative layoutState
// ---------------------------------------------------------------------------

test("layoutState is derived by the store: provisional for raw HTML until a flattened save", async (t) => {
  const { client, call } = await connect(t, "http://localhost:8788");
  const html = `<!doctype html><html><body style="padding:40px"><h1>Hello</h1><p>World</p></body></html>`;
  const created = deckStore.createFromHtml(html, "agent", { title: "Fresh import", mode: "free" });
  const id = created.id!;
  assert.ok(created.rawHtml);
  assert.equal(created.layoutState, "provisional");

  const readOutline = async () => {
    const [content] = (await client.readResource({ uri: `canvas://deck/${id}/outline` })).contents;
    assert.ok("text" in content);
    return JSON.parse(content.text as string) as {
      layoutState: string;
      pages: Array<{ layoutState: string; sections: unknown[]; landmarks: unknown[] }>;
    };
  };
  const before = await readOutline();
  assert.equal(before.layoutState, "provisional");
  assert.equal(before.pages[0]!.layoutState, "provisional");
  assert.deepEqual(before.pages[0]!.sections, []);
  assert.deepEqual(before.pages[0]!.landmarks, []);
  const parserIds = created.slides.flatMap(slide => slide.components.map(c => c.id));
  assert.ok(parserIds.length > 0, "fixture contains server-parser IDs to suppress");
  for (const filters of [{}, { componentIds: parserIds }, { nearComponentId: parserIds[0], includeHtml: true }]) {
    const read = await call("read_canvas", { deckId: id, ...filters });
    assert.ok(!read.isError);
    assert.equal(read.structuredContent?.layoutState, "provisional");
    assert.equal(read.structuredContent?.returned, 0);
    assert.deepEqual(read.structuredContent?.sections, []);
    assert.deepEqual(read.structuredContent?.layers, []);
    if ("componentIds" in filters) assert.deepEqual(read.structuredContent?.components, []);
    const text = JSON.stringify(read);
    for (const parserId of parserIds) assert.ok(!text.includes(parserId));
    const header = (read.content[0] as { text: string }).text;
    assert.match(header, /layoutState: provisional/);
    assert.match(header, /wait for live context layoutState: "ready"/);
    assert.doesNotMatch(header, /patch_canvas/);
  }

  // The browser flattens and saves measured layers without the raw import.
  const { rawHtml: _drop, ...flattened } = deckStore.get(id)!;
  deckStore.save(id, { ...flattened, layoutState: "ready" }, { source: "user", expectedRevision: 1 });
  assert.equal(deckStore.get(id)!.layoutState, "ready");
  const after = await readOutline();
  assert.equal(after.layoutState, "ready");
  assert.equal(after.pages[0]!.layoutState, "ready");
  assert.ok(after.pages[0]!.landmarks.length > 0);
  const detail = await call("read_canvas", { deckId: id, componentIds: parserIds });
  assert.equal(detail.structuredContent?.layoutState, "ready");
  assert.equal(detail.structuredContent?.returned, parserIds.length);

  // A user save may honestly claim "provisional"; an assistant save never can.
  deckStore.save(id, { ...deckStore.get(id)!, layoutState: "provisional" }, { source: "user", expectedRevision: 2 });
  assert.equal(deckStore.get(id)!.layoutState, "provisional");
  deckStore.save(id, { ...deckStore.get(id)!, layoutState: "provisional" }, { source: "agent", expectedRevision: 3 });
  assert.equal(deckStore.get(id)!.layoutState, "ready");
});

// ---------------------------------------------------------------------------
// #5 Compact hydration without PUBLIC_URL + app-only load_deck
// ---------------------------------------------------------------------------

test("a huge deck is never inlined into a tool result even when no public URL is configured", async (t) => {
  const { client, call } = await connect(t, "");
  const big = "Lorem ipsum ".repeat(6000);
  const opened = await call("open_slide_canvas", {
    title: "Huge",
    html: `<!doctype html><html><body><p>${big}</p></body></html>`,
  });
  assert.ok(!opened.isError);
  const structured = opened.structuredContent as Record<string, unknown>;
  assert.equal(structured.deck, undefined, "no inline deck without a base URL either");
  assert.equal(structured.deckUrl, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(opened)) < 30_000, "result stays compact");

  const deckId = structured.deckId as string;
  const loaded = await call("load_deck", { deckId });
  const full = (loaded.structuredContent as { deck: Deck }).deck;
  assert.equal(full.id, deckId);
  assert.ok(Buffer.byteLength(JSON.stringify(full)) > 60_000);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.find((tool) => tool.name === "load_deck")!._meta?.ui, {
    resourceUri: "ui://html-canvas/editor.html",
    visibility: ["app"],
  });
  assert.match(tools.find((tool) => tool.name === "read_canvas")!.inputSchema.properties!.includeDeck ? JSON.stringify(tools.find((tool) => tool.name === "read_canvas")!.inputSchema) : "", /app recovery only/i);
});

// ---------------------------------------------------------------------------
// Chromium end-to-end
// ---------------------------------------------------------------------------

const HOST_PAGE = (deckId: string) => `<!doctype html><link rel="icon" href="data:,"><script>
  window.contexts = [];
  addEventListener('message', ({data, source}) => {
    const {method, params, id} = data || {};
    const send = payload => source.postMessage({jsonrpc:'2.0', ...payload}, location.origin);
    if (method === 'ui/initialize') send({id, result:{protocolVersion:params.protocolVersion,
      hostInfo:{name:'test',version:'1'},hostCapabilities:{updateModelContext:{text:{}}},hostContext:{displayMode:'inline'}}});
    if (method === 'ui/notifications/initialized') send({method:'ui/notifications/tool-result',params:{content:[],structuredContent:{deckId:'${deckId}'}}});
    if (method === 'ui/update-model-context') {
      window.context = params.structuredContent;
      window.contexts.push(params.structuredContent);
      send({id, result:{}});
    }
    if (method === 'tools/call') send({id, error:{code:-32000, message:'tool unavailable in test'}});
  });
</script><iframe width="1250" height="800" src="/canvas"></iframe>`;

type Hooks = { onPut?: (request: import("puppeteer-core").HTTPRequest) => Promise<boolean | void> };

async function openTab(t: TestContext, base: string, deckId: string, hooks: Hooks = {}) {
  const browser = await puppeteer.launch({ executablePath: CHROMIUM, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.setViewport({ width: 1300, height: 850 });
  await page.setRequestInterception(true);
  page.on("request", async (req) => {
    if (req.url().startsWith("https://fonts.")) return req.respond({ status: 200, contentType: "text/css", body: "/* offline */" });
    if (req.method() === "PUT" && hooks.onPut) {
      const handled = await hooks.onPut(req);
      if (handled) return;
    }
    return req.continue();
  });
  await page.goto(`${base}/host?deck=${deckId}`);
  const frame = page.frames().find((f) => f.url().endsWith("/canvas"))!;
  return { page, frame };
}

function appWithHost(options: { noEvents?: boolean } = {}) {
  const app = express();
  if (options.noEvents) app.get("/api/decks/:id/events", (_req, res) => res.status(503).end());
  app.get("/host", (req, res) => res.send(HOST_PAGE(String(req.query.deck))));
  app.use(createApp());
  return app;
}

async function typeInto(page: Page, frame: Awaited<ReturnType<typeof openTab>>["frame"], compId: string, value: string) {
  await frame.click(`#slide [data-id="${compId}"]`, { count: 2 });
  await frame.waitForSelector(`#slide [data-id="${compId}"].editing`);
  await page.keyboard.down("Control");
  await page.keyboard.press("KeyA");
  await page.keyboard.up("Control");
  await page.keyboard.type(value);
  await page.keyboard.press("Escape");
  await frame.waitForFunction(
    `document.querySelector('#slide [data-id="${compId}"]')?.textContent?.includes(${JSON.stringify(value)})`,
  );
}

const componentText = (deckId: string, compId: string) =>
  (deckStore.get(deckId)!.slides[0]!.components.find((c) => c.id === compId) as { text?: string } | undefined)?.text;

test("Chromium E2E: another window's save during a pending autosave is merged, never overwritten", browserOnly, async (t) => {
  const deck = deckStore.create(twoPageDeck(), "user");
  const id = deck.id!;
  const base = await listen(t, appWithHost());
  const a = await openTab(t, base, id);
  await a.frame.waitForSelector('#slide [data-id="comp-a"]');
  await a.page.waitForFunction('window.context?.layoutState === "ready" && window.context?.revision === 1');

  // Window A edits comp-a: its 800 ms autosave is still pending.
  await typeInto(a.page, a.frame, "comp-a", "Edit from window A");
  assert.equal(deckStore.get(id)!.revision, 1);

  // Window B (another editor session) saves a different layer as a user edit.
  const other = structuredClone(deckStore.get(id)!);
  (other.slides[0]!.components.find((c) => c.id === "comp-b") as { text?: string }).text = "Edit from window B";
  deckStore.save(id, other, { source: "user", expectedRevision: 1, clientId: "window-b-0001" });

  // A shows B's change right away, keeps its own, and its autosave then stores both.
  await a.frame.waitForFunction(
    'document.querySelector(\'#slide [data-id="comp-b"]\')?.textContent?.includes("Edit from window B")',
  );
  await a.page.waitForFunction('window.context?.revision >= 3');
  assert.equal(componentText(id, "comp-a"), "Edit from window A");
  assert.equal(componentText(id, "comp-b"), "Edit from window B", "A's autosave must not overwrite B");
});

test("Chromium E2E: an edit made while a save is in flight survives the conflict merge and retry", browserOnly, async (t) => {
  const deck = deckStore.create(twoPageDeck(), "user");
  const id = deck.id!;
  const base = await listen(t, appWithHost({ noEvents: true }));

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  let saw409 = false;
  const tab = await openTab(t, base, id, {
    onPut: async (req) => {
      if (held) return false;
      held = true;
      await gate;
      return false;
    },
  });
  tab.page.on("response", (res) => {
    if (res.request().method() === "PUT" && res.status() === 409) saw409 = true;
  });
  await tab.frame.waitForSelector('#slide [data-id="comp-a"]');
  await tab.page.waitForFunction('window.context?.layoutState === "ready" && window.context?.revision === 1');

  // The assistant moves the server to revision 2 (the window cannot hear about it).
  const remote = structuredClone(deckStore.get(id)!);
  (remote.slides[0]!.components.find((c) => c.id === "comp-b") as { text?: string }).text = "Assistant B";
  deckStore.save(id, remote, { source: "agent", expectedRevision: 1 });

  // First edit starts a save that we hold in flight; a second edit lands meanwhile.
  await typeInto(tab.page, tab.frame, "comp-a", "First edit");
  await tab.page.waitForFunction(() => true);
  await new Promise((resolve) => setTimeout(resolve, 1200)); // debounce fires, PUT is held
  assert.equal(held, true, "the first save must be in flight");
  await typeInto(tab.page, tab.frame, "comp-a", "Second edit while saving");
  release();

  await tab.page.waitForFunction('window.context?.revision >= 3');
  await new Promise((resolve) => setTimeout(resolve, 1500)); // allow the follow-up autosave
  assert.equal(saw409, true);
  assert.equal(componentText(id, "comp-a"), "Second edit while saving", "the newest edit must not be replaced by the stale copy");
  assert.equal(componentText(id, "comp-b"), "Assistant B");
  const shown = await tab.frame.$eval('#slide [data-id="comp-a"]', (el) => el.textContent ?? "");
  assert.match(shown, /Second edit while saving/);
});

test("Chromium E2E: a queued save uses the revision acknowledged by the previous save", browserOnly, async (t) => {
  const { id } = deckStore.create(twoPageDeck(), "user");
  const base = await listen(t, appWithHost());
  const sentRevisions: Array<number | undefined> = [];
  let firstSent!: () => void;
  const first = new Promise<void>(resolve => { firstSent = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const tab = await openTab(t, base, id!, {
    onPut: async req => {
      sentRevisions.push(JSON.parse(req.postData()!).expectedRevision);
      if (sentRevisions.length === 1) {
        firstSent();
        await gate;
      }
    },
  });
  await tab.page.waitForFunction('window.context?.revision === 1');
  const clickSave = () => tab.frame.$eval("#save-btn", el => (el as HTMLButtonElement).click());
  await typeInto(tab.page, tab.frame, "comp-a", "First edit");
  await clickSave();
  await first;
  await typeInto(tab.page, tab.frame, "comp-a", "Queued edit");
  await clickSave();
  assert.deepEqual(sentRevisions, [1]);
  release();
  await tab.page.waitForFunction('window.context?.revision >= 3');
  assert.deepEqual(sentRevisions.slice(0, 2), [1, 2]);
  assert.equal(componentText(id!, "comp-a"), "Queued edit");
});

test("Chromium E2E: save as a new canvas preserves edits and Undo after expiry", browserOnly, async (t) => {
  const id = deckStore.create(twoPageDeck(), "user").id!;
  const base = await listen(t, appWithHost());
  const tab = await openTab(t, base, id);
  await tab.page.waitForFunction('window.context?.revision === 1');
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(retentionConfig.documentRetentionMs);
  await typeInto(tab.page, tab.frame, "comp-a", "Keep this edit");
  await tab.frame.$eval("#save-btn", el => (el as HTMLButtonElement).click());
  await tab.frame.waitForSelector("#save-recovery:not([hidden])");
  assert.equal(await tab.frame.$eval("#save-recovery-btn", el => el.textContent), "Save as a new canvas");
  assert.equal(deckStore.get(id), undefined, "waiting for the recovery choice must not recreate the old canvas");
  await tab.frame.click("#save-recovery-btn");
  await tab.page.waitForFunction(`window.context?.deckId && window.context.deckId !== ${JSON.stringify(id)}`);
  const newId = await tab.page.evaluate("window.context.deckId") as string;
  assert.equal(componentText(newId, "comp-a"), "Keep this edit");
  await tab.frame.waitForSelector("#save-recovery[hidden]");
  await tab.frame.$eval("#undo-btn", el => (el as HTMLButtonElement).click());
  await tab.page.waitForFunction(`window.context?.deckId === ${JSON.stringify(newId)} && window.context?.revision === 2`);
  assert.equal(componentText(newId, "comp-a"), "Original A");
});

test("Chromium E2E: editing the same field in two places keeps the newer version, says so plainly, and Undo restores the user's", browserOnly, async (t) => {
  const deck = deckStore.create(twoPageDeck(), "user");
  const id = deck.id!;
  const base = await listen(t, appWithHost());
  const tab = await openTab(t, base, id);
  await tab.frame.waitForSelector('#slide [data-id="comp-a"]');
  await tab.page.waitForFunction('window.context?.layoutState === "ready" && window.context?.revision === 1');

  await typeInto(tab.page, tab.frame, "comp-a", "Mine A");
  const remote = structuredClone(deckStore.get(id)!);
  (remote.slides[0]!.components.find((c) => c.id === "comp-a") as { text?: string }).text = "Assistant A";
  deckStore.save(id, remote, { source: "agent", expectedRevision: 1 });

  await tab.frame.waitForFunction(
    'document.querySelector(\'#slide [data-id="comp-a"]\')?.textContent?.includes("Assistant A")',
  );
  const status = await tab.frame.$eval("#status", (el) => el.textContent ?? "");
  assert.match(status, /Undo/);
  assert.doesNotMatch(status, /revision|conflict|merge|409/i);

  await tab.frame.click("#viewport");
  await tab.page.keyboard.down("Control");
  await tab.page.keyboard.press("KeyZ");
  await tab.page.keyboard.up("Control");
  await tab.frame.waitForFunction(
    'document.querySelector(\'#slide [data-id="comp-a"]\')?.textContent?.includes("Mine A")',
  );
});

test("Chromium E2E: a failed post-flatten save never publishes a ready canvas; the retry does", browserOnly, async (t) => {
  const html = `<!doctype html><html><body style="margin:0;padding:40px;font-family:sans-serif;background:#fff">
    <h1 style="font-size:36px;color:#111827">Retry Flow</h1>
    <p style="font-size:16px;color:#374151">Measured layers must be stored before they are announced.</p></body></html>`;
  const created = deckStore.createFromHtml(html, "agent", { title: "Retry flow", mode: "free" });
  const id = created.id!;
  const base = await listen(t, appWithHost());

  let failing = true;
  let refused = 0;
  const tab = await openTab(t, base, id, {
    onPut: async (req) => {
      if (!failing) return false;
      refused += 1;
      await req.abort("failed");
      return true;
    },
  });
  await tab.page.waitForFunction('window.contexts.some(c => c.layoutState === "provisional")');
  const deadline = Date.now() + 8000;
  while (refused === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(refused > 0, "the post-flatten save must have been attempted and refused");
  await new Promise((resolve) => setTimeout(resolve, 600));
  let contexts = (await tab.page.evaluate(() => Reflect.get(window, "contexts"))) as Array<{ layoutState: string; landmarks: unknown[] }>;
  assert.ok(contexts.length > 0);
  assert.ok(contexts.every((c) => c.layoutState === "provisional" && c.landmarks.length === 0), "no ready context while the save is failing");
  assert.equal(deckStore.get(id)!.layoutState, "provisional");
  assert.ok(deckStore.get(id)!.rawHtml, "the server still holds the unmeasured import");

  failing = false;
  await tab.page.waitForFunction('window.contexts.some(c => c.layoutState === "ready" && c.landmarks.length > 0)', { timeout: 15_000 });
  contexts = (await tab.page.evaluate(() => Reflect.get(window, "contexts"))) as Array<{ layoutState: string; landmarks: Array<{ id: string }> }>;
  const ready = contexts.find((c) => c.layoutState === "ready")!;
  const stored = new Set(deckStore.get(id)!.slides[0]!.components.map((c) => c.id));
  assert.equal(deckStore.get(id)!.layoutState, "ready");
  for (const landmark of (ready as { landmarks: Array<{ id: string }> }).landmarks) assert.ok(stored.has(landmark.id));
});

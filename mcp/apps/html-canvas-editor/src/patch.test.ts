import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { sampleGuide } from "../tests/fixtures/sample-guide.ts";
import { createServer } from "../server.ts";
import { applyCanvasPatch, type Layer, type PatchOp } from "./patch.ts";
import { buttonPreset, defaultComponent, emptyDeck, emptySlide, type Deck } from "./types.ts";
import { deckStore } from "./store.ts";
import { htmlToDeck } from "./html.ts";
import { resolveHostedDeckFromToolResult } from "./hosted-bridge.ts";

function fixture(n = 4) {
  const deck = emptyDeck("Quarterly report");
  deck.slides[0].components = Array.from({ length: n }, (_, i) => ({
    ...defaultComponent("text", 50, i * 100), id: `t${i}`, text: `Revenue ${i}`, color: "#ABC", name: `Heading ${i}`,
  }));
  return deck;
}
const layers = (d: Deck, page = 0) => d.slides[page].components as Layer[];
const ids = (d: Deck, page = 0) => layers(d, page).map(c => c.id);
const patch = (deck: Deck, ...ops: PatchOp[]) => applyCanvasPatch(deck, ops).deck;

test("update_element clears stale inline formatting and optional fields without dropping other metadata", () => {
  const input = fixture();
  input.rawHtml = "<h1>stale</h1>";
  Object.assign(layers(input)[0], { html: "<b>original</b>", richHtml: "<b>original</b>", href: "#a", groupId: "g", background: "red", boxShadow: "none", paddingTop: 13, custom: { keep: true } });
  const before = structuredClone(input);
  const deck = patch(input, { op: "update_element", id: "t0", set: { text: "Edited", x: 4, padding: 5, groupId: null, href: null, background: null, boxShadow: null }, delta: { dx: 8, dy: 7, dw: -20, dh: 6 } });
  const c = layers(deck)[0];
  assert.deepEqual([c.text, c.x, c.y, c.width, c.height], ["Edited", 12, 7, 420, 70]);
  for (const key of ["html", "richHtml", "background", "groupId", "href", "boxShadow", "paddingTop"]) assert.ok(!(key in c));
  assert.equal(deck.rawHtml, undefined);
  assert.deepEqual(Reflect.get(c, "custom"), { keep: true });
  assert.deepEqual(input, before);
  assert.deepEqual(layers(deck)[1], layers(input)[1]);
  const rich = patch(deck, { op: "update_element", id: "t0", set: { text: "Bold", richHtml: "<b>Bold</b>" } });
  assert.equal(layers(rich)[0].html, "<b>Bold</b>");
});

test("bulk_update combines substring, style, region and group across pages; slideIndex restricts scope", () => {
  const input = fixture();
  input.slides.push(emptySlide());
  layers(input, 1).push({ ...layers(input)[2], id: "other" });
  for (const c of input.slides.flatMap(s => s.components)) c.groupId = "g";
  const { deck, results } = applyCanvasPatch(input, [{ op: "bulk_update", where: { color: "#abc", types: ["text"], groupId: "g", minFontSize: 36, maxFontSize: 38, region: { minY: 201, maxY: 220 }, query: "REVENUE" }, set: { color: "red" }, delta: { dy: 10 } },
    { op: "bulk_update", slideIndex: 1, where: { fontFamily: layers(input)[0].fontFamily }, set: { fontSize: 40 } }]);
  assert.deepEqual(results.map(r => r.updated), [["t2", "other"], ["other"]]);
  assert.equal(layers(deck)[2].y, 210);
  assert.equal(layers(deck, 1)[0].fontSize, 40);
});

test("find_replace counts visible matches once, preserves tags, attributes and comments and escapes replacement text", () => {
  const input = fixture(2);
  const markup = '<a href="/old" title="old > old"><b>OLD</b></a> old folder<!--old-->';
  Object.assign(layers(input)[0], { text: "OLD old folder", richHtml: markup });
  layers(input)[1].text = "old";
  const { deck, results } = applyCanvasPatch(input, [{ op: "find_replace", find: "old", replace: "A&B <x>", wholeWord: true, all: true }]);
  assert.equal(results[0].matches, 3);
  assert.deepEqual(results[0].updated, ["t0", "t1"]);
  assert.equal(layers(deck)[0].richHtml, '<a href="/old" title="old > old"><b>A&amp;B &lt;x&gt;</b></a> A&amp;B &lt;x&gt; folder<!--old-->');
  assert.equal(layers(deck)[0].text, "A&B <x> A&B <x> folder");
  const regex = applyCanvasPatch(fixture(), [{ op: "find_replace", find: "Revenue ([12])", replace: "Total $1", regex: true, all: true, caseSensitive: true }]);
  assert.equal(regex.results[0].matches, 2);
  assert.equal(layers(regex.deck)[2].text, "Total 2");
});

test("add_element creates editor-native defaults, maps box and preserves requested IDs and ordering", () => {
  const { deck, results } = applyCanvasPatch(emptyDeck(), [
    { op: "add_element", element: { type: "image", src: "photo.jpg" } },
    { op: "add_element", index: 0, element: { id: "frame", type: "box", x: 12, shadow: "0 1px 5px black" } },
    { op: "add_element", element: { type: "input", placeholder: "Notes" } },
    { op: "add_element", element: { type: "html", html: "<p>OK</p><script>gone()</script>" } },
  ]);
  assert.deepEqual(layers(deck).map(c => c.type), ["container", "image", "input", "html"]);
  assert.equal(layers(deck)[0].boxShadow, "0 1px 5px black");
  assert.equal(layers(deck)[3].html, "<p>OK</p>");
  assert.equal(results[0].created![0], layers(deck)[1].id);
  assert.equal(new Set(ids(deck)).size, 4);
});

test("shift_region moves endpoints and bounds together, honors exclusions, range and free mode sizing", () => {
  const input = fixture();
  const arrow = defaultComponent("arrow", 100, 120);
  layers(input).push(arrow);
  const op: PatchOp = { op: "shift_region", fromY: 100, toY: 200, dy: 40, dx: -5, excludeIds: ["t1"] };
  const deck = patch(input, op);
  const after = layers(deck).at(-1)!;
  for (const k of ["x", "x1", "x2"] as const) assert.equal(after[k], arrow[k]! - 5);
  for (const k of ["y", "y1", "y2"] as const) assert.equal(after[k], arrow[k]! + 40);
  assert.deepEqual(layers(deck).slice(0, 4).map(c => c.y), [0, 100, 240, 300]);
  assert.equal(deck.slides[0].height, 1120);
  assert.equal(patch(input, { ...op, adjustPageHeight: false }).slides[0].height, undefined);
  assert.equal(patch({ ...input, mode: "slide" }, op).slides[0].height, undefined);
});

test("insert_html_block lays out styled grid at given origin, retains fonts, strips scripts and shifts below once", () => {
  const input = fixture();
  input.fontCss = "/* original */";
  const html = `<style>@import url("https://fonts.googleapis.com/css2?family=Inter");.band{display:grid;grid-template-columns:repeat(3,1fr);background:#123456}</style>
    <script type="application/json" id="deck-data">bad()</script><div class="band"><p>One</p><p>Two</p><p>Three</p></div><SCRIPT>bad()</SCRIPT>`;
  const { deck, results } = applyCanvasPatch(input, [{ op: "insert_html_block", x: 20, y: 100, width: 600, groupId: "band", html, shiftBelow: true }]);
  const inserted = layers(deck).slice(4);
  assert.equal(inserted.length, 4);
  assert.deepEqual([inserted[0].x, inserted[0].y, inserted[0].width], [20, 100, 600]);
  assert.ok(inserted.every(c => c.groupId === "band"));
  assert.ok(inserted[1].x < inserted[2].x && inserted[2].x < inserted[3].x);
  const shift = results[0].blockHeight! + 24;
  assert.equal(layers(deck)[0].y, 0);
  assert.equal(layers(deck)[1].y, 100 + shift);
  assert.equal(deck.slides[0].height, 1080 + shift);
  assert.match(deck.fontCss!, /family=Inter[\s\S]*original/);
  assert.doesNotMatch(JSON.stringify(deck), /bad\(\)|<script/i);
});

test("group, duplicate with remapped groups, ungroup, delete by ids/group/region", () => {
  const { deck, results } = applyCanvasPatch(fixture(), [
    { op: "group_elements", ids: ["t0", "t1"], groupId: "pair" },
    { op: "add_slide" },
    { op: "duplicate_elements", ids: ["t0", "t1", "t2"], dx: 10, dy: 20, targetSlideIndex: 1 },
    { op: "ungroup_elements", ids: ["t0"] },
    { op: "delete_elements", groupId: "pair" },
    { op: "delete_elements", region: { minY: 280 } },
    { op: "delete_elements", ids: ["t2"] },
  ]);
  assert.deepEqual(ids(deck), ["t0"]);
  assert.equal(layers(deck)[0].groupId, undefined);
  assert.deepEqual(ids(deck, 1), results[2].created);
  const [a, b, c] = layers(deck, 1);
  assert.ok(a.groupId && a.groupId !== "pair" && a.groupId === b.groupId);
  assert.equal(c.groupId, undefined);
  assert.deepEqual([b.x, b.y], [60, 120]);
});

test("reorder_elements moves runs without changing relative order", () => {
  for (const [action, order] of [["bring_forward", "0312"], ["send_backward", "1203"], ["bring_to_front", "0312"], ["send_to_back", "1203"], ["move_to", "0123"]] as const) {
    assert.deepEqual(ids(patch(fixture(), { op: "reorder_elements", ids: ["t2", "t1"], action, index: 1 })), [...order].map(i => `t${i}`));
  }
});

test("update_table edits native cells and inserts/removes at specified row and column indices", () => {
  const input = patch(emptyDeck(), { op: "add_element", element: { type: "table", id: "table1", table: [["A", "B"], [1, 2]] } });
  const changed = patch(input,
    { op: "update_table", id: "table1", action: "set_cell", row: 1, col: 1, value: 3 },
    { op: "update_table", id: "table1", action: "set_cells", cells: [{ row: 0, col: 1, value: "New" }, { row: 0, col: 0, value: "Old" }] },
    { op: "update_table", id: "table1", action: "add_row", index: 1, values: [4, 5] },
    { op: "update_table", id: "table1", action: "add_col", index: 0, values: ["First", 6, 7] });
  const read = (d: Deck) => layers(d).filter(c => c.type === "text").sort((a,b) => a.y - b.y || a.x - b.x).map(c => c.text);
  assert.deepEqual(read(changed), ["First", "Old", "New", "6", "4", "5", "7", "1", "3"]);
  const reduced = patch(changed, { op: "update_table", id: "table1", action: "remove_row", index: 1 },
    { op: "update_table", id: layers(changed)[0].groupId!, action: "remove_col", index: 0 },
    { op: "find_replace", find: "New", replace: "Total" });
  assert.deepEqual(read(reduced), ["Old", "Total", "1", "3"]);
  assert.deepEqual(ids(reduced), ids(input));
  assert.equal(layers(reduced)[0].height, layers(input)[0].height);
  assert.equal(layers(reduced)[0].width, layers(input)[0].width);
  assert.throws(() => patch(input, { op: "update_table", id: "table1", action: "set_cell", row: 2, col: 0, value: "bad" }), /outside/);
});

test("update_table supports imported HTML tables and standalone editor cell groups", () => {
  const input = htmlToDeck("<body><table><tr><td>One</td><td>Two</td></tr></table></body>");
  const [frame, a, b] = layers(input);
  const updated = patch(input, { op: "update_element", id: frame.id, set: { table: [[1,2]] } });
  assert.equal(layers(updated)[1].text, "1");
  input.slides[0].components = [a,b];
  assert.equal(layers(patch(input, { op: "update_table", id: a.id, action: "set_cell", row: 0, col: 1, value: "new" }))[1].text, "new");
});

test("slide and deck operations preserve content with fresh layer and slide IDs", () => {
  const deck = patch(fixture(), { op: "update_deck", mode: "slide", title: "Deck" },
    { op: "update_slide", name: "First", width: 1000, height: 600, background: "blue" },
    { op: "add_slide", index: 0, name: "Blank" }, { op: "duplicate_slide", slideIndex: 1, name: "Copy" },
    { op: "reorder_slides", order: [2, 0, 1] }, { op: "delete_slide", slideIndex: 1 });
  assert.equal(deck.title, "Deck");
  assert.equal(deck.mode, "slide");
  assert.deepEqual(deck.slides.map(s => s.name), ["Copy", "First"]);
  assert.notEqual(deck.slides[0].id, deck.slides[1].id);
  assert.equal(deck.slides[0].background, "blue");
  assert.equal(new Set([...ids(deck), ...ids(deck, 1)]).size, 8);
});

test("failed operations and invalid selectors roll back atomically", () => {
  const input = fixture(), before = structuredClone(input);
  const failures: PatchOp[] = [
    { op: "delete_slide", slideIndex: 0 }, { op: "delete_elements" }, { op: "add_element", element: { id: "t0", type: "text" } },
    { op: "update_element", id: "t0", delta: { dw: -999 } }, { op: "delete_elements", ids: ["t0", "missing"] },
    { op: "bulk_update", where: { ids: ["missing"] }, set: { color: "red" } }, { op: "reorder_slides", order: [0, 0] },
    { op: "find_replace", find: "[", replace: "", regex: true }, { op: "update_slide", slideIndex: 1, name: "oops" },
    { op: "reorder_elements", ids: ["t0"], action: "move_to", index: 4 },
  ];
  for (const op of failures) {
    assert.throws(() => patch(input, { op: "update_element", id: "t0", set: { text: "failed" } }, op), /ops\[1\]/);
    assert.deepEqual(input, before);
  }
  assert.throws(() => patch(input));
  assert.throws(() => applyCanvasPatch(input, Array(101).fill({ op: "update_deck", title: "Title" })));
});

async function connect(t: import("node:test").TestContext) {
  const server = createServer();
  const client = new Client({ name: "patch-tests", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await Promise.all([server.close(), client.close()]); });
  return (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }).then(result => CallToolResultSchema.parse(result));
}
const bytes = (result: unknown) => Buffer.byteLength(JSON.stringify(result));

test("MCP read_canvas stays compact and paginates 250 layers without losing records", async t => {
  const call = await connect(t);
  const input = fixture(250);
  for (const c of layers(input)) c.text += " live report ".repeat(100);
  const { id: deckId } = deckStore.create(input, "user");
  const response = await call("read_canvas", { deckId });
  assert.ok(!response.isError);
  assert.equal(response.structuredContent?.deckId, deckId);
  assert.equal(response.structuredContent?.total, 250);
  assert.equal(response.structuredContent?.lastEditedBy, "user");
  assert.equal(response.structuredContent?.nextOffset, 120);
  assert.ok(!("html" in response.structuredContent!));
  assert.ok(!("deck" in response.structuredContent!));
  assert.ok(bytes(response) < 25_000);
  t.diagnostic(`250 layers: ${bytes(response)} bytes`);
  const last = await call("read_canvas", { deckId, offset: 240, limit: 10 });
  assert.equal(last.structuredContent?.returned, 10);
  assert.equal(last.structuredContent?.nextOffset, undefined);
  assert.match(JSON.stringify(last.content), /id=t249/);
  assert.doesNotMatch(JSON.stringify(last.content), /id=t239/);
  const html = await call("read_canvas", { deckId, includeHtml: true });
  assert.ok(bytes(html) < 40_000);
  assert.equal(html.structuredContent?.htmlTruncated, true);
  assert.match(JSON.stringify(html.content), /export_slides_html/);
});

test("MCP read_canvas combines filters, returns full requested layer JSON and preserves hosted recovery", async t => {
  const call = await connect(t);
  const input = fixture();
  input.slides.push(emptySlide());
  const detail = { ...layers(input)[0], id: "precise", groupId: "chapter", text: "rich".repeat(140), richHtml: "<b>special</b>", href: "#details", interaction: { kind: "scroll" as const, targetAnchor: "details" }, borderColor: "#000", boxShadow: "0 0 1px #fff" };
  layers(input, 1).push(detail, defaultComponent("image", 10, 10));
  const deck = deckStore.create(input, "user");
  const deckId = deck.id!;
  for (const query of ["SPECIAL", "Details", "CHAPTER", "Precise"]) {
    const result = await call("read_canvas", { deckId, slideIndex: 1, types: ["text"], region: { minX: 70, minY: 20, maxY: 40 }, query, componentIds: ["precise"] });
    assert.equal(result.structuredContent?.total, 1);
    assert.deepEqual(result.structuredContent?.components, [detail]);
  }
  const miss = await call("read_canvas", { deckId, slideIndex: 1, region: { minY: 70 }, types: ["text"] });
  assert.equal(miss.structuredContent?.total, 0);
  const outcome = await resolveHostedDeckFromToolResult({
    result: { structuredContent: { deckId } }, serverBase: "", hostConnected: true,
    fetchDeckById: async () => null,
    callReadCanvasTool: async id => {
      const read = await call("read_canvas", { deckId: id, includeDeck: true });
      return { structuredContent: read.structuredContent };
    },
  });
  assert.deepEqual(outcome, { status: "loaded", deck });
});

test("MCP patch_canvas checks expectedRevision, rejects invalid batches and emits exactly one live event on success", async t => {
  const call = await connect(t);
  const initial = deckStore.create(fixture(), "user");
  const deckId = initial.id!;
  const events: Deck[] = [];
  t.after(deckStore.subscribe(deckId, deck => events.push(deck)));
  const ops = [{ op: "update_element", id: "t1", set: { text: "new text" } }];
  const stale = await call("patch_canvas", { deckId, expectedRevision: 0, ops });
  assert.equal(stale.isError, true);
  assert.match(JSON.stringify(stale.content), /current revision 1.*read_canvas/);
  for (const bad of [
    { op: "delete_elements", ids: ["missing"] }, { op: "update_slide", slideIndex: 100, name: "Oops" },
    { op: "bulk_update", where: { typo: "bad" }, set: { color: "red" } },
    { op: "update_element", id: "t1", set: { opacity: 2 } },
  ]) {
    const failed = await call("patch_canvas", { deckId, expectedRevision: 1, ops: [...ops, bad] });
    assert.equal(failed.isError, true);
    assert.strictEqual(deckStore.get(deckId), initial);
  }
  assert.equal(events.length, 0);
  const success = await call("patch_canvas", { deckId, expectedRevision: 1, ops: [...ops, { op: "find_replace", find: "new", replace: "final" }] });
  assert.ok(!success.isError, JSON.stringify(success.content));
  assert.equal(success.structuredContent?.deckId, deckId);
  assert.equal(success.structuredContent?.revision, 2);
  assert.equal(events.length, 1);
  assert.equal(events[0].source, "agent");
  assert.equal(layers(events[0])[1].text, "final text");
  assert.deepEqual(success.structuredContent?.results, [{ op: "update_element", updated: ["t1"] }, { op: "find_replace", matches: 1, updated: ["t1"] }]);
});

test("MCP patch_canvas caps a 100-operation response with 25,000 affected layer references", async t => {
  const call = await connect(t);
  const { id: deckId } = deckStore.create(fixture(250), "user");
  const ops = Array.from({ length: 100 }, () => ({ op: "bulk_update", where: {}, delta: { dy: 1 } }));
  const response = await call("patch_canvas", { deckId, expectedRevision: 1, ops });
  assert.ok(!response.isError, JSON.stringify(response.content));
  assert.ok(bytes(response) < 10_000);
  assert.equal((response.structuredContent?.results as PatchOp[]).length, 100);
  assert.equal(layers(deckStore.get(deckId)!)[0].y, 100);
  t.diagnostic(`100 operations: ${bytes(response)} bytes`);
});

test("MCP reads oversized Unicode component details without truncation or host offloading", async t => {
  const call = await connect(t);
  const input = fixture(1);
  layers(input)[0].text = '“Résumé”\n"🖼️"'.repeat(5000);
  const { id: deckId } = deckStore.create(input, "user");
  let json = "", detailOffset: unknown = 0;
  do {
    const result = await call("read_canvas", { deckId, componentIds: ["t0"], detailOffset });
    assert.ok(bytes(result) < 40_000);
    const chunk = result.structuredContent?.detailChunk;
    assert.ok(typeof chunk === "string" && chunk.length);
    json += chunk;
    detailOffset = result.structuredContent?.nextDetailOffset;
    if (detailOffset !== undefined) assert.equal(detailOffset, json.length);
  } while (detailOffset !== undefined);
  assert.deepEqual(JSON.parse(json), layers(input)[0]);
});

test("read_canvas exposes compact searchable actions and lossless details across 250 interactive layers", async t => {
  const call = await connect(t);
  const deck = fixture(250);
  const examples: Partial<Layer>[] = [
    { interaction: { kind: "link", href: "https://example.org/resource", target: "_blank" } },
    { interaction: { kind: "scroll", targetAnchor: "chapter" } },
    { interaction: { kind: "copy", text: "long copy payload".repeat(30) } },
    { interaction: { kind: "tab", tabId: "chart", tabGroup: "view", panelIds: ["t4"] } },
    { tabPanel: { tabGroup: "view", tabId: "chart" }, hidden: true },
    { interactionId: "fold", interaction: { kind: "toggle", targetIds: ["t6"] }, flow: { top: 10, height: 90 } },
    { disclosure: { toggleId: "fold", hiddenWhenClosed: true }, hidden: true },
    { interaction: { kind: "button", actionLabel: "Learn" }, anchorAliases: ["intro"], anchorId: "chapter" },
    { controlMeta: { controlKind: "select", options: ["A", "B"], optionValues: ["1", "2"], value: "2" } },
  ];
  layers(deck).forEach((c, i) => Object.assign(c, examples[i % examples.length]));
  const { id: deckId } = deckStore.create(deck, "user");
  const read = await call("read_canvas", { deckId });
  assert.equal(read.structuredContent?.total, 250);
  assert.ok(bytes(read) < 25_000);
  t.diagnostic(`250 interactive layers: ${bytes(read)} bytes; returned ${read.structuredContent?.returned}`);
  const summary = JSON.stringify(read.content);
  for (const cue of ["action=link", "to=#chapter", "action=copy", "tab=chart", "panel=chart", "action=toggle", "disclosure", "action=button", "control=select"]) {
    assert.ok(summary.includes(cue), cue);
  }
  assert.doesNotMatch(summary, /long copy payload/);
  const sample = layers(deck).slice(0, examples.length);
  const detail = await call("read_canvas", { deckId, componentIds: sample.map(c => c.id) });
  assert.deepEqual(detail.structuredContent?.components, sample);
  for (const query of ["INTRO", "resource", "select", "fold", "chart"]) {
    assert.ok((await call("read_canvas", { deckId, query })).structuredContent?.total);
  }
});

test("MCP reads the Button preset and edits its label, fill and action in place", async t => {
  const call = await connect(t);
  const deck = fixture(0);
  const button = buttonPreset();
  deck.slides[0].components.push(button);
  const { id: deckId } = deckStore.create(deck, "user");
  const read = await call("read_canvas", { deckId });
  assert.match(JSON.stringify(read.content), /action=button/);
  const set = { text: "Details", background: "#153153", href: "https://example.org/details" };
  const result = await call("patch_canvas", { deckId, expectedRevision: 1, ops: [{ op: "update_element", id: button.id, set }] });
  assert.ok(!result.isError);
  const detail = await call("read_canvas", { deckId, componentIds: [button.id] });
  const [updated] = detail.structuredContent?.components as Layer[];
  assert.equal(updated.text, set.text);
  assert.equal(updated.background, set.background);
  assert.equal(updated.interaction?.kind, "link");
  assert.equal(updated.interaction.href, set.href);
  assert.equal(updated.borderRadius, button.borderRadius);
  assert.equal(updated.verticalAlign, "middle");
});

test("patch_canvas edits painted buttons together, validates both link representations and clears stale actions", async t => {
  const call = await connect(t);
  const deck = fixture();
  for (const c of layers(deck).slice(0, 2)) Object.assign(c, { interactionId: "btn", interaction: { kind: "button" } });
  const initial = deckStore.create(deck, "user");
  const deckId = initial.id!;
  for (const href of ["javascript:bad()", "data:text/html,bad", "vbscript:bad", "file:///test"]) {
    for (const set of [{ href }, { interaction: { kind: "link", href } }]) {
      const bad = await call("patch_canvas", { deckId, expectedRevision: 1, ops: [
        { op: "update_element", id: "t0", set: { text: "Should roll back" } },
        { op: "bulk_update", where: {}, set },
      ] });
      assert.equal(bad.isError, true);
      assert.strictEqual(deckStore.get(deckId), initial);
    }
  }
  for (const href of ["http://example.org", "https://example.org", "mailto:a@example.org", "tel:+123", "#section"]) {
    const result = await call("patch_canvas", { deckId, expectedRevision: deckStore.get(deckId)!.revision, ops: [{ op: "update_element", id: "t1", set: { text: "Go", href } }] });
    assert.ok(!result.isError);
    const [frame, label] = layers(deckStore.get(deckId)!);
    assert.equal(frame.text, "Revenue 0");
    assert.equal(label.text, "Go");
    assert.equal(frame.href, href);
    assert.deepEqual(frame.interaction, label.interaction);
    assert.equal(frame.interaction?.kind, href.startsWith("#") ? "scroll" : "link");
  }
  const result = patch(deckStore.get(deckId)!,
    { op: "duplicate_elements", ids: ["t1"], set: { interaction: { kind: "link", href: "tel:123", target: "_self" } } },
    { op: "update_element", id: "t0", set: { href: null } });
  assert.equal(layers(result).at(-1)?.href, "tel:123");
  assert.equal(layers(result).at(-1)?.linkTarget, "_self");
  assert.ok(layers(result).slice(0, 2).every(c => !c.href && !c.linkTarget && !c.interaction && !c.interactionId));
});

test("interactive field sets, independent duplicates, and explicit nulls round-trip through patch operations", () => {
  const deck = patch(fixture(),
    { op: "add_element", element: { type: "text", id: "show", interactionId: "fold", anchorId: "top", anchorAliases: ["start"],
      interaction: { kind: "toggle", targetIds: ["t0"], open: false }, flow: { top: 50, height: 40, frameIds: ["t1"] } } },
    { op: "update_element", id: "t0", set: { disclosure: { toggleId: "fold" }, hidden: true } },
    { op: "update_element", id: "t2", set: { interaction: { kind: "tab", tabGroup: "g", tabId: "a", panelIds: ["t3"] } } },
    { op: "update_element", id: "t3", set: { tabPanel: { tabGroup: "g", tabId: "a" }, controlDecoration: true,
      controlMeta: { controlKind: "radio", checked: true, name: "options" } } },
    { op: "duplicate_elements", ids: ["show", "t0", "t1", "t2", "t3"], dy: 400 });
  const [body, frame, tab, panel, toggle] = layers(deck).slice(5);
  assert.equal(toggle.flow?.top, 450);
  assert.deepEqual(toggle.flow?.frameIds, [frame.id]);
  assert.notEqual(toggle.interactionId, "fold");
  assert.equal(body.disclosure?.toggleId, toggle.interactionId);
  assert.deepEqual(toggle.interaction, { kind: "toggle", open: false, targetIds: [body.id] });
  assert.equal(tab.interaction?.kind, "tab");
  assert.deepEqual(tab.interaction.panelIds, [panel.id]);
  assert.equal(tab.interaction.tabGroup, panel.tabPanel?.tabGroup);
  assert.notEqual(tab.interaction.tabGroup, "g");
  assert.equal(panel.controlMeta?.checked, true);
  const cleared = patch(deck, { op: "bulk_update", where: {}, set: { anchorId: null, anchorAliases: null, interaction: null,
    interactionId: null, hidden: null, disclosure: null, tabPanel: null, flow: null, controlMeta: null, controlDecoration: null } });
  for (const c of layers(cleared)) assert.ok(!c.interaction && !c.flow && !c.tabPanel && !c.disclosure && !c.controlMeta && !c.anchorId && !c.anchorAliases);
});

test("insert_html_block retains safe links, disclosures, tabs, copies and controls without imported scripts", () => {
  const deck = patch(fixture(0), { op: "insert_html_block", x: 50, y: 120, width: 500, html: `
    <a href="https://example.org">Read</a><button data-href="#answer">Jump</button>
    <details><summary>Question</summary><p id="answer">Answer</p></details>
    <button onclick="navigator.clipboard.writeText('Hello')">Copy</button>
    <div role="tablist"><button role="tab" aria-controls="one" aria-selected="true">First</button>
    <button role="tab" aria-controls="two">Second</button></div>
    <div id="one">Overview</div><div id="two" hidden>More</div>
    <select><option value="a">A</option><option value="b" selected>B</option></select>
    <input type="checkbox" checked><input type="password" value="sensitive"><textarea>Notes</textarea>
    <button onclick="window.__xss=1">Custom</button><script>window.__xss=2</script>
    <a href="javascript:bad()">No</a><p onmouseover="window.__xss=3">Plain</p>` });
  const list = layers(deck);
  const find = (text: string) => list.find(c => c.text === text)!;
  assert.doesNotMatch(JSON.stringify(deck), /sensitive|__xss|onclick|onmouseover|<script|javascript:/i);
  assert.equal(find("Read").href, "https://example.org");
  assert.deepEqual(find("Jump").interaction, { kind: "scroll", targetAnchor: "answer" });
  assert.equal(find("Custom").interaction?.kind, "button");
  assert.deepEqual(find("Copy").interaction, { kind: "copy", text: "Hello" });
  const toggle = find("Question");
  assert.ok(toggle.interaction?.kind === "toggle" && toggle.interaction.targetIds.includes(find("Answer").id));
  assert.ok(toggle.flow!.top > 120 && find("Answer").hidden);
  assert.equal(find("Answer").anchorId, "answer");
  const second = find("Second");
  assert.ok(second.interaction?.kind === "tab" && second.interaction.panelIds?.includes(find("More").id));
  assert.equal(find("More").y, find("Overview").y);
  assert.ok(find("More").hidden);
  const opened = patch(deck, { op: "update_element", id: toggle.id, set: { interaction: { ...toggle.interaction, open: true } } },
    { op: "update_element", id: second.id, set: { interaction: { ...second.interaction, active: true } } });
  assert.ok(layers(opened).filter(c => ["Answer", "More"].includes(c.text ?? "")).every(c => !c.hidden));
  const controls = list.map(c => c.controlMeta).filter(Boolean);
  assert.deepEqual(controls.map(c => c?.controlKind), ["select", "checkbox", "password", "textarea"]);
  assert.equal(controls[0]?.value, "b");
  assert.equal(controls[1]?.checked, true);
  assert.equal(controls[3]?.value, "Notes");
});

test("Sample guide: edit one formatted heading and fit a style-matched Visit Sample button beside the row, not over the card", () => {
  const input = sampleGuide();
  const result = applyCanvasPatch(input, [
    { op: "update_element", selector: { role: "heading", text: "Get more out of" }, replaceText: { find: "Sample Workspace Pro", replace: "Team" } },
    { op: "add_element", id: "visit", kind: "button", text: "Visit Sample ↗", matchStyleFrom: "start",
      action: { kind: "link", href: "https://example.org" }, place: { position: "right_of", relativeTo: "start" } },
  ]);
  const list = layers(result.deck), visit = list.at(-1)!;
  assert.equal(list[1].html, "Get more out of<br><strong>Team.</strong>");
  assert.equal(list[5].text, "paste it into Sample Workspace Pro.");
  assert.equal(result.replacements?.[0].after, "Get more out of\nTeam.");
  assert.deepEqual([visit.background, visit.fontSize, visit.border, visit.textAlign, visit.href], ["#fa0", 18, "1px solid white", "center", "https://example.org"]);
  // Honest direction: strictly right of Start, on its row, inside the hero and clear of the card's text.
  assert.ok(visit.x >= 440 && visit.x + visit.width <= 1000 && visit.y + visit.height <= 320 && Math.abs(visit.y - 220) < 60);
  assert.deepEqual(result.overlaps, []);
  assert.equal(result.elements.find(e => e.id === "visit")?.x, visit.x);
  const moved = patch(result.deck, { op: "move_element", id: visit.id, x: 50, y: 220 },
    { op: "update_element", id: visit.id, dx: 8, dy: 7, w: 150, h: 41, style: { fill: "green", textColor: "white" } });
  const button = layers(moved).at(-1)!;
  assert.deepEqual([button.x, button.y, button.width, button.height, button.background, button.color], [58, 227, 150, 41, "green", "white"]);
});

test("update_element preserves markup on request, including spans, line breaks, emphasis and escaping", () => {
  const guide = sampleGuide();
  layers(guide)[1].html = 'Get more out of<br><strong><span style="color:red"><em>Sample Workspace Pro.</em></span></strong>';
  const deck = patch(guide, { op: "update_element", id: "headline", set: { text: "Get more out of\nTeam & Co.", w: 430, h: 105 }, preserveFormatting: true });
  assert.equal(layers(deck)[1].html, 'Get more out of<br><strong><span style="color:red"><em>Team &amp; Co.</em></span></strong>');
  assert.deepEqual([layers(deck)[1].width, layers(deck)[1].height], [430, 105]);
});

test("move and update translate the entire composite through both group and action peers, with explicit opt-out", () => {
  const input = fixture(3);
  layers(input)[0].groupId = "pill";
  Object.assign(layers(input)[1], { groupId: "pill", interactionId: "action" });
  layers(input)[2].interactionId = "action";
  const result = applyCanvasPatch(input, [
    { op: "move_element", groupId: "pill", x: 100, y: 35 },
    { op: "update_element", selector: { exactText: "Revenue 1" }, x: 150, y: 130, text: "Go" },
    { op: "move_element", id: "t2", dx: -10, dy: 5 },
    { op: "move_element", id: "t0", includeGroup: false, dx: 4 },
  ]);
  assert.deepEqual(result.elements.map(c => [c.x, c.y, c.text]), [[144, 35, "Revenue 0"], [140, 135, "Go"], [140, 235, "Revenue 2"]]);
  assert.deepEqual(result.overlaps, []);
});

test("find_replace defaults to visible, strictly checks occurrence counts and returns actionable candidates atomically", () => {
  const guide = sampleGuide();
  layers(guide).push({ ...layers(guide)[1], id: "closed", groupId: "extra", hidden: true });
  const before = structuredClone(guide);
  const find = { op: "find_replace" as const, find: "Sample", replace: "Team" };
  for (const op of [find, { ...find, expectedMatches: 1 }, { ...find, maxMatches: 1 }]) {
    assert.throws(() => patch(guide, { op: "move_element", id: "headline", dy: 5 }, op), /ops\[1\].*2 matches.*headline.*detail/);
    assert.deepEqual(guide, before);
  }
  const result = applyCanvasPatch(guide, [{ ...find, componentIds: ["headline", "closed"], expectedMatches: 1 },
    { ...find, region: { x: 520, y: 160, width: 100, height: 40 }, maxMatches: 1 },
    { ...find, groupId: "extra", visibleOnly: false, expectedMatches: 1 }]);
  assert.deepEqual(result.matches.map(c => [c.id, c.x, c.y]), [["headline", 40, 30], ["detail", 515, 150], ["closed", 40, 30]]);
  assert.equal(layers(result.deck)[1].html, "Get more out of<br><strong>Team Workspace Pro.</strong>");
  assert.equal(layers(result.deck).at(-1)?.text, "Get more out of\nTeam Workspace Pro.");
});

test("insert_html_block normalizes absolute authored coordinates before applying the requested origin", () => {
  const result = applyCanvasPatch(emptyDeck(), [{ op: "insert_html_block", x: 340, y: 232, width: 600,
    html: '<div style="position:absolute;left:340px;top:232px">Visit Sample ↗</div>' }]);
  assert.deepEqual(result.elements.map(c => [c.x, c.y]), [[340, 232]]);
});

test("compiled blocks keep nested groups and internal links independent, merge fonts, and never mutate compiler output", () => {
  const deck = fixture(1);
  layers(deck)[0].anchorId = "chapter";
  deck.customFontUrls = ["https://example.org/a"];
  const components = layers(fixture(5));
  components.forEach(c => { c.x += 290; c.y += 232; });
  components[0].groupId = components[1].groupId = "grp-table-1";
  components[2].groupId = components[3].groupId = "grp-ctrl-2";
  components[1].anchorId = "chapter";
  Object.assign(components[2], { href: "#chapter", interaction: { kind: "scroll", targetAnchor: "chapter" } });
  const compiledBlock = { components, width: 440, height: 464, compiler: "chromium" as const, fontUrls: ["https://example.org/a", "https://example.org/b"] };
  const result = applyCanvasPatch(deck, [{ op: "insert_html_block", compiledBlock, x: 340, y: 232, groupId: "outer" }]);
  const [a, b, c, d, e] = layers(result.deck).slice(1);
  assert.deepEqual([a.x, a.y], [340, 232]);
  assert.equal(a.groupId, b.groupId); assert.match(a.groupId!, /^grp-table-/);
  assert.equal(c.groupId, d.groupId); assert.match(c.groupId!, /^grp-ctrl-/);
  assert.notEqual(a.groupId, components[0].groupId);
  assert.equal(e.groupId, "outer");
  assert.equal(b.anchorId, "chapter-2"); assert.equal(c.href, "#chapter-2");
  assert.deepEqual(c.interaction, { kind: "scroll", targetAnchor: "chapter-2" });
  assert.equal(components[2].href, "#chapter");
  assert.deepEqual(result.deck.customFontUrls, compiledBlock.fontUrls);
});

test("autoShiftBelow keeps reflow scoped to the inserted column and reports the final shifted positions", () => {
  const deck = fixture(3);
  layers(deck)[2].x = 650;
  const result = applyCanvasPatch(deck, [{ op: "insert_html_block", width: 300, height: 80,
    html: "<p>New</p>", place: { relativeTo: "t0", position: "below", autoShiftBelow: true } }]);
  assert.equal(result.elements.find(c => c.text === "New")?.y, 76);
  assert.equal(result.elements.find(c => c.id === "t1")?.y, 192);
  assert.equal(layers(result.deck)[2].y, 200);
  assert.deepEqual(result.overlaps, []);
});

test("alignment and distribution operate on actual bounds, preserve order and accept explicit gaps", () => {
  const input = fixture(3);
  layers(input).forEach((c, i) => Object.assign(c, { x: 20 + 100 * i, width: 50 + 10 * i, groupId: "row" }));
  const deck = patch(input, { op: "align_elements", groupId: "row", alignment: "middle" },
    { op: "distribute_elements", ids: ["t2", "t1", "t0"], axis: "horizontal", gap: 8 });
  assert.deepEqual(layers(deck).map(c => [c.x, c.y]), [[20, 100], [78, 100], [146, 100]]);
  const vertical = patch(input, { op: "align_elements", ids: ids(input), alignment: "right" },
    { op: "distribute_elements", ids: ids(input), axis: "vertical" });
  assert.deepEqual(layers(vertical).map(c => [c.x + c.width, c.y]), [[290, 0], [290, 100], [290, 200]]);
});

test("final diagnostics reflect explicit overlap, later corrections and deleted elements", () => {
  const deck = fixture(2);
  const op = { op: "move_element" as const, id: "t1", place: { relativeTo: "t0", position: "replace" as const } };
  const result = applyCanvasPatch(deck, [op]);
  assert.equal(result.overlaps[0].overlapsWith[0].id, "t0");
  assert.equal(result.overlaps[0].overlapsWith[0].overlapArea, 440 * 64);
  const corrected = applyCanvasPatch(deck, [op, { op: "update_element", id: "t1", place: { relativeTo: "t0", position: "below" } }]);
  assert.deepEqual(corrected.overlaps, []);
  assert.equal(corrected.elements[0].y, 76);
  assert.deepEqual(applyCanvasPatch(deck, [op, { op: "delete_elements", ids: ["t1"] }]).elements, []);
});

test("ambiguous selectors and impossible placement roll back with useful candidates", () => {
  const input = fixture(10);
  const previous = structuredClone(input);
  assert.throws(() => patch(input, { op: "update_element", selector: { text: "Revenue" }, text: "New" }), /Found 10 layers.*t0.*t7/);
  assert.throws(() => patch(input, { op: "add_element", kind: "button", w: 2500, place: { relativeTo: "t0", position: "below" } }), /No clear slot.*t1/);
  assert.deepEqual(input, previous);
});

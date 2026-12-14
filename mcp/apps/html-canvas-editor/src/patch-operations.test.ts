import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleGuide } from "../tests/fixtures/sample-guide.ts";
import { htmlToDeck } from "./html.ts";
import { applyCanvasPatch, applyPatch, type Layer, type PatchOp } from "./patch.ts";
import { defaultComponent, emptyDeck, type Deck, type SlideComponent } from "./types.ts";

const layers = (d: Deck, page = 0) => d.slides[page].components as Layer[];
const byId = (d: Deck, id: string) => layers(d).find(c => c.id === id)!;
const text = (id: string, x: number, y: number, extra: Partial<SlideComponent> = {}): SlideComponent =>
  ({ ...defaultComponent("text", x, y), id, text: id, width: 200, height: 40, ...extra });
const box = (id: string, x: number, y: number, width: number, height: number, extra: Partial<SlideComponent> = {}): SlideComponent =>
  ({ ...defaultComponent("container", x, y), id, width, height, ...extra });
const deckOf = (...components: SlideComponent[]) => { const d = emptyDeck(); d.slides[0].components = components; return d; };
const run = (deck: Deck, ...ops: PatchOp[]) => applyCanvasPatch(deck, ops);

// ── 1. Directional place honesty ───────────────────────────────────────────
test("Sample right_of lands strictly right of Start on its row and reports placement results", () => {
  const result = run(sampleGuide(), { op: "add_element", id: "visit", kind: "button", text: "Visit Sample ↗", matchStyleFrom: "start",
    place: { relativeTo: "start", position: "right_of" } });
  const visit = byId(result.deck, "visit");
  assert.ok(visit.x >= 440, `x=${visit.x}`);
  assert.ok(Math.abs(visit.y - 220) <= 48, `y=${visit.y}`);
  assert.deepEqual(result.overlaps, []);
  // Geometrically right_of (no fallback), but the 193px button cannot fit in the 60px gap before
  // the card, so it lands on the card's painted panel. That must be reported, never hidden.
  assert.equal(result.placements?.length, 1);
  assert.deepEqual({ ...result.placements![0], reason: undefined }, { id: "visit", requested: "right_of", actual: "right_of", fallback: false, reason: undefined });
  assert.match(result.placements![0].reason ?? "", /landed on top of the "card" panel/);
  assert.deepEqual(result.warnings.filter(w => /Placement fallback/.test(w)), []);
  assert.equal(result.warnings.filter(w => /^Placement surface for visit: right_of was honoured .*"card" panel/.test(w)).length, 1);
});

test("a directional place that stays on its anchor's own panel reports no surface warning", () => {
  const deck = deckOf(box("hero", 0, 0, 1000, 320, { background: "#102252" }), text("start", 40, 200, { width: 160 }));
  const result = run(deck, { op: "add_element", id: "visit", kind: "button", text: "Go", place: { relativeTo: "start", position: "right_of" } });
  assert.deepEqual(result.placements?.map(p => p.reason), [undefined]);
  assert.deepEqual(result.warnings.filter(w => /Placement/.test(w)), []);
});

test("a placement that cannot honour its direction says so in placements and warnings", () => {
  const deck = deckOf(box("page", 0, 0, 400, 300), text("anchor", 230, 100, { width: 160 }));
  deck.width = 400;
  const result = run(deck, { op: "add_element", id: "wide", kind: "text", text: "Wide", width: 200, height: 40,
    place: { relativeTo: "anchor", position: "right_of" } });
  const [placement] = result.placements!;
  assert.equal(placement.fallback, true);
  assert.equal(placement.requested, "right_of");
  assert.notEqual(placement.actual, "right_of");
  assert.ok(placement.reason);
  assert.match(result.warnings.join("\n"), /Placement fallback for wide: requested right_of but landed (above|below|left_of)/);
});

test("right_of / below that fit are honoured exactly and every direction stays in its half-plane when possible", () => {
  const deck = deckOf(text("a", 300, 300), text("blocker", 520, 300, { width: 30 }));
  for (const position of ["right_of", "left_of", "below", "above"] as const) {
    const result = run(deck, { op: "add_element", id: "n", kind: "text", text: "n", width: 100, height: 40, place: { relativeTo: "a", position } });
    const n = byId(result.deck, "n");
    const ok = { right_of: n.x >= 500, left_of: n.x + n.width <= 300, below: n.y >= 340, above: n.y + n.height <= 300 }[position];
    assert.ok(ok, `${position} -> ${n.x},${n.y}`);
    assert.equal(result.placements![0].fallback, false, position);
  }
});

test("position replace with replaceTarget removes the anchor and its structural unit", () => {
  const deck = deckOf(text("old", 100, 100), text("keep", 100, 300));
  const kept = run(deck, { op: "add_element", id: "fresh", kind: "text", text: "fresh", place: { relativeTo: "old", position: "replace" } });
  assert.deepEqual(layers(kept.deck).map(c => c.id), ["old", "keep", "fresh"]);
  const replaced = run(deck, { op: "add_element", id: "fresh", kind: "text", text: "fresh", place: { relativeTo: "old", position: "replace", replaceTarget: true } });
  assert.deepEqual(layers(replaced.deck).map(c => c.id), ["keep", "fresh"]);
  assert.deepEqual([byId(replaced.deck, "fresh").x, byId(replaced.deck, "fresh").y], [100, 100]);
  assert.deepEqual(replaced.deletedLayerIds, ["old"]);
  assert.deepEqual(replaced.results[0].deleted, ["old"]);
});

// ── 2. Safe reflow & bounds ────────────────────────────────────────────────
test("full-width reflow shifts a straddling table cleanly instead of covering it", () => {
  const table = run(emptyDeck(), { op: "add_element", kind: "table", id: "tbl", x: 100, y: 90, width: 400, height: 80, table: [["A", "B"], ["1", "2"]] }).deck;
  const cells = layers(table).filter(c => c.groupId);
  const deck = structuredClone(table);
  deck.slides[0].components.push(text("lead", 100, 20), text("after", 100, 240));
  const result = run(deck, { op: "insert_html_block", html: "<p style='margin:0;font-size:20px'>Inserted note</p>", x: 0, y: 112, width: 1500, shiftBelow: true, reflowMode: "full_width" });
  const created = result.results[0].created!;
  const block = layers(result.deck).filter(c => created.includes(c.id));
  const blockBottom = Math.max(...block.map(c => c.y + c.height));
  for (const cell of cells) {
    const moved = byId(result.deck, cell.id);
    assert.ok(moved.y >= blockBottom, `cell ${cell.id} y=${moved.y} < ${blockBottom}`);
    assert.equal(moved.y - byId(result.deck, cells[0].id).y, cell.y - cells[0].y);
  }
  assert.ok(byId(result.deck, "after").y > byId(deck, "after").y);
  assert.equal(byId(result.deck, "lead").y, 20);
  assert.deepEqual(result.overlaps, []);
});

test("a shifted full-width background carries its other-column children; frames keep their bottom padding", () => {
  const deck = deckOf(
    box("page", 0, 0, 1000, 700, { background: "#eee" }),
    text("head", 40, 40),
    box("card", 0, 300, 1000, 200, { background: "#fff" }),
    text("left", 40, 320), text("right", 700, 340),
    box("foot", 0, 560, 1000, 100, { background: "#ddd" }), text("footer", 40, 580),
  );
  const result = run(deck, { op: "insert_html_block", html: "<div style='height:60px;width:300px;background:#cde'>Note</div>", x: 20, y: 200, width: 300, height: 60,
    shiftBelow: true, reflowMode: "column", gap: 20 });
  const after = (id: string) => byId(result.deck, id).y - byId(deck, id).y;
  const dy = after("left");
  assert.ok(dy > 0);
  // The right column is outside the block's column but sits on the moving card: it must travel with it.
  assert.equal(after("right"), dy);
  assert.equal(after("card"), dy);
  assert.equal(byId(result.deck, "card").height, 200);
  // The page background contains everything and grows by the shift, keeping its 40px bottom padding.
  assert.equal(byId(result.deck, "page").height, 700 + dy);
});

test("auto reflow shifts the whole page width for wide blocks but leaves other columns for narrow ones", () => {
  const deck = deckOf(text("l", 20, 300, { width: 300 }), text("r", 1200, 300, { width: 300 }));
  deck.width = 1600;
  const wide = run(deck, { op: "insert_html_block", html: "<div style='height:50px'>W</div>", x: 0, y: 200, width: 1400, shiftBelow: true });
  assert.ok(byId(wide.deck, "r").y > 300 && byId(wide.deck, "l").y > 300);
  const narrow = run(deck, { op: "insert_html_block", html: "<div style='height:50px'>N</div>", x: 0, y: 200, width: 300, shiftBelow: true });
  assert.ok(byId(narrow.deck, "l").y > 300);
  assert.equal(byId(narrow.deck, "r").y, 300);
});

test("slide mode warns when added or shifted layers leave the slide; free mode warns on horizontal overflow", () => {
  const deck = deckOf(box("hero", 0, 0, 1920, 900), text("title", 60, 60), text("footer", 60, 1000, { height: 60 }));
  deck.mode = "slide";
  const result = run(deck, { op: "insert_section", html: "<div style='height:200px'>New section</div>", y: 300 });
  const footer = byId(result.deck, "footer");
  assert.ok(footer.y + footer.height > 1080);
  assert.match(result.warnings.join("\n"), /Out of bounds: "footer" on slide 0 — bottom edge \d+ > slide height 1080/);
  const free = run(deckOf(text("t", 10, 10)), { op: "add_element", id: "wide", kind: "text", text: "x", x: 1800, y: 10, width: 400, height: 40 });
  assert.match(free.warnings.join("\n"), /Out of bounds: "wide" on slide 0 — right edge 2200 > page width 1920/);
});

// ── 3. Structural units ────────────────────────────────────────────────────
const disclosureDeck = () => htmlToDeck(`<body style="width:800px"><div style="width:800px"><div style="background:#eee;padding:10px"><details open><summary>More info</summary><p>Hidden detail text</p></details></div><p>After</p></div></body>`);
const widgetIds = (d: Deck) => {
  const summary = layers(d).find(c => c.interaction?.kind === "toggle")!;
  const panel = layers(d).find(c => c.disclosure)!;
  const frame = layers(d).find(c => c.type === "container")!;
  return { summary, panel, frame };
};

test("moving a details summary moves its panel and exclusive frame as one widget", () => {
  const deck = disclosureDeck();
  const { summary, panel, frame } = widgetIds(deck);
  const after = layers(deck).find(c => c.text === "After")!;
  const result = run(deck, { op: "move_element", id: summary.id, dx: 30, dy: 200 });
  for (const original of [summary, panel, frame]) {
    const moved = byId(result.deck, original.id);
    assert.deepEqual([moved.x - original.x, moved.y - original.y], [30, 200], original.id);
  }
  assert.equal(byId(result.deck, summary.id).flow!.top - summary.flow!.top, 200);
  assert.equal(byId(result.deck, after.id).y, after.y);
});

test("deleting and duplicating a details summary handle the whole widget", () => {
  const deck = disclosureDeck();
  const { summary, panel, frame } = widgetIds(deck);
  const removed = run(deck, { op: "delete_elements", ids: [summary.id] });
  assert.ok(![summary.id, panel.id, frame.id].some(key => layers(removed.deck).some(c => c.id === key)));
  const copy = run(deck, { op: "duplicate_elements", ids: [summary.id], dx: 0, dy: 300 });
  assert.equal(copy.results[0].created!.length, 3);
  const added = layers(copy.deck).filter(c => copy.results[0].created!.includes(c.id));
  const toggle = added.find(c => c.interaction?.kind === "toggle")!;
  const dup = added.find(c => c.disclosure)!;
  assert.equal(dup.disclosure!.toggleId, toggle.interactionId);
  assert.deepEqual(toggle.interaction && "targetIds" in toggle.interaction ? toggle.interaction.targetIds : [], [dup.id]);
  assert.ok(toggle.interactionId !== summary.interactionId);
});

test("align and distribute treat a 2x2 table as one unit and never collapse its columns", () => {
  const made = run(emptyDeck(),
    { op: "add_element", kind: "table", id: "t1", x: 300, y: 100, width: 400, height: 100, table: [["a", "b"], ["c", "d"]] },
    { op: "add_element", kind: "table", id: "t2", x: 700, y: 400, width: 300, height: 100, table: [["e", "f"], ["g", "h"]] },
    { op: "add_element", kind: "text", id: "loose", x: 120, y: 600, width: 100, height: 40, text: "loose" });
  const group = (id: string) => layers(made.deck).find(c => c.id === id)!.groupId!;
  const [g1, g2] = ["t1", "t2"].map(group);
  const cellsOf = (d: Deck, g: string) => layers(d).filter(c => c.groupId === g);
  const shape = (d: Deck, g: string) => cellsOf(d, g).map(c => [c.x - cellsOf(d, g)[0].x, c.y - cellsOf(d, g)[0].y]);
  // Group id alone: a single table is already a unit, so nothing moves and the model is told why.
  const solo = run(made.deck, { op: "align_elements", groupId: g1, alignment: "left" });
  assert.deepEqual(layers(solo.deck), layers(made.deck));
  assert.match(solo.warnings.join("\n"), /single table, button or widget/);
  const cellIds = (g: string) => cellsOf(made.deck, g).map(c => c.id);
  const aligned = run(made.deck, { op: "align_elements", ids: [...cellIds(g1), ...cellIds(g2), "loose"], alignment: "left" });
  for (const g of [g1, g2]) {
    assert.deepEqual(shape(aligned.deck, g), shape(made.deck, g), "table keeps its column offsets");
    assert.equal(Math.min(...cellsOf(aligned.deck, g).map(c => c.x)), 120);
  }
  assert.equal(byId(aligned.deck, "loose").x, 120);
  const spread = run(made.deck, { op: "distribute_elements", ids: [...cellIds(g1), ...cellIds(g2), "loose"], axis: "vertical", gap: 20 });
  for (const g of [g1, g2]) assert.deepEqual(shape(spread.deck, g), shape(made.deck, g));
  const tops = [byId(spread.deck, "loose"), ...[g1, g2].map(g => cellsOf(spread.deck, g)[0])].sort((a, b) => a.y - b.y);
  assert.ok(tops.every(c => !Number.isNaN(c.y)));
});

test("matchStyleFrom copies the pill's fill, border and radius plus the label's type", () => {
  const pill = box("pill", 100, 100, 200, 56, { background: "#ffaa00", border: "2px solid #222", borderWidth: 2, borderStyle: "solid", borderColor: "#222", borderRadius: 28, groupId: "cta", interactionId: "act", interaction: { kind: "button" } });
  const label = text("label", 100, 100, { width: 200, height: 56, text: "Start", fontSize: 22, fontWeight: 700, color: "#111111", fontFamily: "Georgia, serif", groupId: "cta", interactionId: "act", interaction: { kind: "button" } });
  const result = run(deckOf(pill, label), { op: "add_element", id: "twin", kind: "button", text: "Next", matchStyleFrom: "label", place: { relativeTo: "pill", position: "below" } });
  const twin = byId(result.deck, "twin");
  assert.deepEqual([twin.background, twin.borderRadius, twin.borderColor, twin.borderWidth, twin.fontSize, twin.fontWeight, twin.color, twin.fontFamily],
    ["#ffaa00", 28, "#222", 2, 22, 700, "#111111", "Georgia, serif"]);
});

// ── 4. Formatting-preserving edits & quality diagnostics ───────────────────
const rich = (html: string) => { const c = text("rich", 10, 10, { html, text: html.replace(/<br>/g, "\n").replace(/<[^>]+>/g, "") }); return deckOf(c); };

test("preserveFormatting never leaves orphaned breaks or split words", () => {
  const out = run(rich("<strong>One</strong><br>Two"), { op: "update_element", id: "rich", text: "Hello", preserveFormatting: true });
  const c = byId(out.deck, "rich");
  assert.equal(c.html, "<strong>Hello</strong>");
  assert.equal(c.text, "Hello");
  const longer = run(rich("<strong>One</strong><br>Two"), { op: "update_element", id: "rich", text: "Alpha\nBeta\nGamma", preserveFormatting: true });
  assert.equal(byId(longer.deck, "rich").text, "Alpha\nBeta\nGamma");
  assert.equal(byId(longer.deck, "rich").html, "<strong>Alpha</strong><br>Beta<br>Gamma");
  const same = run(rich("A <b>B</b><br>C"), { op: "update_element", id: "rich", text: "A <B>\nC", preserveFormatting: true });
  assert.equal(byId(same.deck, "rich").text, "A <B>\nC");
});

test("scoped find_replace across a line break replaces the whole span with no trailing newline", () => {
  const out = run(rich("<strong>One</strong><br>Two"), { op: "find_replace", find: "One\nTwo", replace: "Team", componentIds: ["rich"], expectedMatches: 1 });
  const c = byId(out.deck, "rich");
  assert.equal(c.text, "Team");
  assert.equal(c.html, "<strong>Team</strong>");
  assert.equal(out.replacements![0].after, "Team");
});

test("white-on-white text and a 200px headline in a 60px box produce contrast and overflow warnings", () => {
  const deck = deckOf(box("hero", 0, 0, 800, 400, { background: "#ffffff" }));
  const result = run(deck, { op: "add_element", id: "title", kind: "text", text: "Welcome home", x: 40, y: 40, width: 600, height: 60, fontSize: 200, color: "#ffffff" });
  const joined = result.warnings.join("\n");
  assert.match(joined, /Low contrast: "title".*ratio 1\.00:1/);
  assert.match(joined, /Text may overflow: "title"/);
  const fine = run(deck, { op: "add_element", id: "ok", kind: "text", text: "Fine", x: 40, y: 40, width: 600, height: 60, fontSize: 24, color: "#111827" });
  assert.deepEqual(fine.warnings, []);
  const onDark = run(deckOf(box("hero", 0, 0, 800, 400, { background: "#102252" })), { op: "add_element", id: "dark", kind: "text", text: "Hi", x: 10, y: 10, width: 200, height: 40, fontSize: 20, color: "#102252" });
  assert.match(onDark.warnings.join("\n"), /Low contrast: "dark"/);
});

// ── 5. Truthful results, dryRun, rawHtml, sections ─────────────────────────
test("dryRun evaluates on a clone and flags the result without touching the input or its revision", () => {
  const deck = deckOf(text("a", 0, 0));
  deck.revision = 7;
  const before = structuredClone(deck);
  const result = applyPatch(deck, [{ op: "update_element", id: "a", text: "changed" }], { dryRun: true });
  assert.equal(result.dryRun, true);
  assert.equal(result.revision, 7);
  assert.deepEqual(deck, before);
  assert.equal(byId(result.deck, "a").text, "changed");
  assert.equal(result.deck.revision, 7);
  assert.equal(run(deck, { op: "update_element", id: "a", text: "x" }).dryRun, false);
});

test("bulk_update reports every edited layer and affected count; zero-match find_replace is a no-op", () => {
  const deck = deckOf(text("a", 0, 0), text("b", 0, 100), box("c", 0, 200, 50, 50));
  const bulk = run(deck, { op: "bulk_update", where: { types: ["text"] }, set: { color: "#ff0000" } });
  assert.deepEqual(bulk.editedLayerIds, ["a", "b"]);
  assert.equal(bulk.affectedCount, 2);
  assert.equal(bulk.noOp, false);
  const none = run(deck, { op: "find_replace", find: "nothing-here", replace: "x" });
  assert.equal(none.noOp, true);
  assert.equal(none.affectedCount, 0);
  assert.deepEqual(none.deck, deck);
  assert.match(none.warnings.join("\n"), /matched nothing/);
  const mixed = run(deck, { op: "find_replace", find: "nothing-here", replace: "x" }, { op: "update_element", id: "a", set: { color: "#00ff00" } });
  assert.equal(mixed.noOp, false);
  const same = run(deck, { op: "update_element", id: "a", set: { text: "a" } });
  assert.equal(same.noOp, true);
});

test("created and targeted layers are reported before 60 incidental auto-shifted rows; truncation is exact", () => {
  const rows = Array.from({ length: 60 }, (_, i) => text(`row${i}`, 40, 200 + i * 50, { width: 500, height: 40 }));
  const deck = deckOf(text("top", 40, 20), ...rows);
  const result = run(deck, { op: "update_element", id: "top", text: "Edited" },
    { op: "insert_section", html: "<div style='height:80px'>Section</div>", y: 100 });
  assert.equal(result.elements.length, 40);
  assert.equal(result.elements[0].id, "top");
  const created = result.results[1].created!;
  assert.ok(result.elements.slice(0, 1 + created.length).every(e => e.id === "top" || created.includes(e.id)));
  assert.equal(result.totalAffectedElements, 1 + created.length + 60);
  assert.equal(result.truncated, true);
  const small = run(deck, { op: "update_element", id: "top", text: "Edited" });
  assert.equal(small.truncated, false);
  assert.equal(small.totalAffectedElements, 1);
});

test("update_deck keeps rawHtml; component edits discard it", () => {
  const deck = deckOf(text("a", 0, 0));
  deck.rawHtml = "<main>rich</main>";
  assert.equal(run(deck, { op: "update_deck", title: "Renamed", mode: "slide" }).deck.rawHtml, "<main>rich</main>");
  assert.equal(run(deck, { op: "update_deck", title: "Renamed" }, { op: "update_element", id: "a", text: "x" }).deck.rawHtml, undefined);
});

test("insert_section stacks a full-width section below an anchor and grows the page", () => {
  const deck = deckOf(box("hero", 0, 0, 1920, 300, { groupId: "hero-sec" }), text("h", 60, 60, { groupId: "hero-sec" }),
    text("body", 60, 340), text("end", 60, 900));
  deck.slides[0].height = 1000;
  const result = run(deck, { op: "insert_section", below: "hero-sec", html: "<div style='height:120px;background:#def'>Pricing</div>" });
  const created = layers(result.deck).filter(c => result.results[0].created!.includes(c.id));
  const top = Math.min(...created.map(c => c.y));
  assert.equal(top, 300);
  const added = Math.max(...created.map(c => c.y + c.height)) - top;
  assert.ok(added >= 120);
  assert.equal(byId(result.deck, "hero").y, 0);
  assert.equal(byId(result.deck, "body").y, 340 + added);
  assert.equal(byId(result.deck, "end").y, 900 + added);
  assert.ok(result.deck.slides[0].height! >= 1000 + added - 1);
  assert.deepEqual(result.overlaps, []);
  const above = run(deck, { op: "insert_section", above: "body", html: "<div style='height:50px'>Quote</div>" });
  assert.ok(byId(above.deck, "body").y >= 340 + 50);
  assert.equal(byId(above.deck, "hero").y, 0);
});

test("replace_section swaps a group for a taller block and moves everything below by the exact difference", () => {
  const deck = deckOf(text("intro", 60, 20), box("old-bg", 0, 200, 1920, 150, { groupId: "feat" }), text("old-title", 60, 220, { groupId: "feat" }),
    text("after1", 60, 400), text("after2", 60, 700));
  deck.slides[0].height = 900;
  const result = run(deck, { op: "replace_section", groupId: "feat", html: "<div style='height:300px;background:#fed'>New features</div>" });
  const { deleted, created, updated } = result.results[0];
  assert.deepEqual(new Set(deleted), new Set(["old-bg", "old-title"]));
  const fresh = layers(result.deck).filter(c => created!.includes(c.id));
  const newTop = Math.min(...fresh.map(c => c.y)), newBottom = Math.max(...fresh.map(c => c.y + c.height));
  assert.equal(newTop, 200);
  const delta = (newBottom - newTop) - 150;
  assert.ok(delta > 0);
  assert.equal(byId(result.deck, "after1").y, 400 + delta);
  assert.equal(byId(result.deck, "after2").y, 700 + delta);
  assert.equal(byId(result.deck, "intro").y, 20);
  assert.ok(updated!.includes("after1"));
  assert.ok(newBottom <= byId(result.deck, "after1").y);
  // A shorter replacement pulls the rest back up with no gap, addressed by y range.
  const shrunk = run(deck, { op: "replace_section", yStart: 200, yEnd: 350, html: "<div style='height:50px'>Short</div>" });
  const small = layers(shrunk.deck).filter(c => shrunk.results[0].created!.includes(c.id));
  const h = Math.max(...small.map(c => c.y + c.height)) - Math.min(...small.map(c => c.y));
  assert.equal(byId(shrunk.deck, "after1").y, 400 + h - 150);
  assert.ok(!layers(shrunk.deck).some(c => c.id === "old-bg"));
  const byIds = run(deck, { op: "replace_section", componentIds: ["old-title"], html: "<div style='height:40px'>Tiny</div>" });
  assert.ok(!layers(byIds.deck).some(c => c.id === "old-title" || c.id === "old-bg"), "units travel together");
});

test("new ops validate their inputs", () => {
  assert.throws(() => run(deckOf(text("a", 0, 0)), { op: "insert_section", html: "<p>x</p>", below: "missing" }), /Unknown section anchor/);
  assert.throws(() => run(deckOf(text("a", 0, 0)), { op: "replace_section", html: "<p>x</p>" }), /yStart < yEnd/);
  assert.throws(() => run(deckOf(text("a", 0, 0)), { op: "insert_section", html: "<p>x</p>", y: 10, below: "a" }), /at most one/);
});

test("a tab bar moves together with every panel, and declared flow frames are absorbed", () => {
  const tab = (id: string, tabId: string, x: number, active: boolean) => text(id, x, 100, { width: 80, interactionId: `act-${tabId}`,
    interaction: { kind: "tab", tabGroup: "pricing", tabId, active, panelIds: [`panel-${tabId}`] } });
  const panel = (tabId: string, active: boolean) => text(`panel-${tabId}`, 40, 160, { width: 300, hidden: !active,
    tabPanel: { tabGroup: "pricing", tabId, active } });
  const deck = deckOf(box("shell", 20, 80, 400, 200), tab("tab-a", "a", 40, true), tab("tab-b", "b", 130, false), panel("a", true), panel("b", false), text("other", 600, 100));
  const moved = run(deck, { op: "move_element", id: "tab-b", dx: 0, dy: 300 }).deck;
  for (const key of ["shell", "tab-a", "tab-b", "panel-a", "panel-b"]) assert.equal(byId(moved, key).y - byId(deck, key).y, 300, key);
  assert.equal(byId(moved, "other").y, 100);
  const declared = deckOf(box("card", 0, 0, 500, 300), text("sum", 20, 20, { interactionId: "t1", interaction: { kind: "toggle", targetIds: ["body"], open: true }, flow: { top: 60, height: 50, frameIds: ["card"] } }),
    text("body", 20, 60, { disclosure: { toggleId: "t1", hiddenWhenClosed: true } }));
  const shifted = run(declared, { op: "move_element", id: "body", dy: 100 }).deck;
  assert.deepEqual(["card", "sum", "body"].map(key => byId(shifted, key).y), [100, 120, 160]);
});


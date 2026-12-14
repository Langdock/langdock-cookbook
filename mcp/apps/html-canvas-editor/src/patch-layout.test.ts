import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultComponent, emptySlide, type SlideComponent } from "./types.ts";
import { detectOverlaps, requiredContrast, textQualityWarnings, normalizeBlockOrigin, overlapArea, resolvePlacement, resolveSelector, shiftRegion, TargetError } from "./patch-layout.ts";

const label = (id: string, x: number, y: number, width = 100, height = 30): SlideComponent =>
  ({ ...defaultComponent("text", x, y), id, text: id, width, height });
const frame = (id: string, x: number, y: number, width: number, height: number): SlideComponent =>
  ({ ...defaultComponent("container", x, y), id, width, height });

test("selector resolves a single normalized heading, limits candidates and scopes by page and geometry", () => {
  const labels = Array.from({ length: 12 }, (_, i) => label(`Heading ${i}`, 20, 40 * i));
  const slides = [emptySlide(), { ...emptySlide(), components: labels }];
  assert.equal(resolveSelector(slides, { exactText: "HEADING   1", role: "heading", slideIndex: 1 }), labels[1]);
  assert.equal(resolveSelector(slides, { kind: "text", text: "head", region: { x: 40, y: 161, width: 10, height: 10 } }), labels[4]);
  assert.throws(() => resolveSelector(slides, { text: "head" }), e => e instanceof TargetError && e.candidates.length === 8 && e.candidates[0].width === 100);
  assert.throws(() => resolveSelector(slides, { text: "missing" }), e => e instanceof TargetError && e.candidates.length === 0);
});

test("relative slots use the combined anchor and support inside alignment and exact replacement", () => {
  const slide = { ...emptySlide(), components: [label("a", 50, 40), label("b", 160, 40)] };
  const size = { width: 50, height: 14 };
  assert.deepEqual(resolvePlacement(slide, size, { relativeTo: ["a", "b"], position: "below", align: "center" }), { ...size, x: 130, y: 82 });
  assert.deepEqual(resolvePlacement(slide, size, { relativeTo: "b", position: "replace" }), { ...size, x: 160, y: 40 });
  slide.components = [frame("box", 50, 40, 300, 200)];
  assert.deepEqual(resolvePlacement(slide, size, { relativeTo: "box", position: "inside_bottom", align: "end", gap: 10 }), { ...size, x: 290, y: 216 });
});

test("overlap diagnostics ignore full bleed, section, hidden layers and peers, and suggest clear coordinates", () => {
  const item = { ...label("item", 90, 50), interactionId: "a" }, other = label("collision", 180, 50);
  const slide = { ...emptySlide(), components: [frame("page", 0, 0, 1920, 1080), frame("hero", 20, 20, 500, 300),
    { ...item, id: "icon" }, { ...label("hidden", 90, 50), hidden: true }, other, item] };
  const [warning] = detectOverlaps(slide, [item.id]);
  assert.deepEqual(warning.overlapsWith, [{ id: "collision", text: "collision", x: 180, y: 50, width: 100, height: 30, overlapArea: 300 }]);
  assert.ok(warning.suggestedPosition);
  assert.equal(overlapArea({ ...item, ...warning.suggestedPosition }, other), 0);
});

test("normalizing foreground translates offsets, disclosure flows and arrow endpoints only once", () => {
  const back = frame("back", 300, 200, 600, 250);
  const first = { ...label("first", 340, 232), flow: { top: 270, height: 80 } };
  const arrow = { ...label("arrow", 350, 262), type: "arrow" as const, x1: 355, y1: 275 };
  const group = [back, first, arrow];
  assert.deepEqual(normalizeBlockOrigin(group), { x: 0, y: 0, width: 110, height: 60 });
  normalizeBlockOrigin(group);
  assert.deepEqual([first.x, first.y, first.flow.top, arrow.x1, arrow.y1, back.x, back.y], [0, 0, 38, 15, 43, -40, -32]);
});

test("column shifts use group minY and exclusions, move linked peers, expand the frame and leave adjacent columns alone", () => {
  const section = frame("section", 0, 0, 500, 200);
  const group = (id: string, x: number, y: number, groupId: string) => ({ ...label(id, x, y), groupId });
  const items = [section, group("a", 20, 80, "fixed"), group("b", 20, 125, "fixed"), group("c", 20, 140, "moving"),
    { ...group("d", 160, 160, "moving"), interactionId: "peer" }, { ...label("e", 270, 160), interactionId: "peer" }, label("right", 380, 140)];
  const slide = { ...emptySlide(), components: items };
  const spec = { fromY: 100, xRange: [0, 130] as [number, number], dy: 50 };
  assert.deepEqual(shiftRegion(slide, { ...spec, excludeIds: ["d"] }), []);
  assert.deepEqual(new Set(shiftRegion(slide, spec)), new Set(["section", "c", "d", "e"]));
  assert.deepEqual(items.map(c => c.y), [0, 80, 125, 190, 210, 210, 140]);
  assert.equal(section.height, 250); // original 10px bottom padding is preserved
});

test("contrast warnings follow WCAG AA: 4.5:1 for normal text, 3:1 only for large text", () => {
  const slide = { ...emptySlide(), background: "#ffffff" };
  // #858585 on white is ~3.7:1.
  const text = (id: string, fontSize: number, fontWeight?: number) =>
    ({ ...label(id, 10, 10, 400, 80), color: "#858585", fontSize, ...(fontWeight ? { fontWeight } : {}) });
  const kinds = (c: SlideComponent) => textQualityWarnings(slide, c).filter(w => w.kind === "contrast");
  assert.equal(kinds(text("small", 14)).length, 1);
  assert.match(kinds(text("small", 14))[0]!.message, /below 4\.5:1/);
  assert.equal(kinds(text("large", 24)).length, 0);
  assert.equal(kinds(text("bold-19", 19, 700)).length, 0);
  assert.equal(kinds(text("semi-19", 19, 600)).length, 1);
  assert.equal(kinds(text("bold-17", 17, 700)).length, 1);
  assert.equal(requiredContrast(24), 3);
  assert.equal(requiredContrast(18.66, "bold"), 3);
  assert.equal(requiredContrast(18.5, 700), 4.5);
  // Very low contrast still warns for large text.
  assert.equal(kinds({ ...text("faint", 40), color: "#dddddd" }).length, 1);
});

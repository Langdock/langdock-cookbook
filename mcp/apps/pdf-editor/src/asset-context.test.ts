import assert from "node:assert/strict";
import { test } from "node:test";
import { canonical, describeAssetChanges } from "./asset-context.ts";
import type { AssetPage, Block } from "./asset/types.ts";

const text = (name: string, content: string, y = 10): Block => ({
  name, type: "text", content, position: { x: 15, y }, width: 100, height: 8,
  fontName: "NotoSans-Regular", fontSize: 11, fontColor: "#000000", lineHeight: 1.2, alignment: "left", verticalAlignment: "top",
});
const page = (...blocks: Block[]): AssetPage => ({ width: 210, height: 297, blocks });

test("canonical ignores key order", () => {
  assert.equal(canonical({ a: 1, b: { d: 1, c: 2 } }), canonical({ b: { c: 2, d: 1 }, a: 1 }));
});

test("no change", () => {
  const pages = [page(text("p1-t1", "Hello"))];
  assert.match(describeAssetChanges("doc", 2, pages, structuredClone(pages)), /No changes by hand/);
});

test("text, move, resize, restyle, add, delete", () => {
  const baseline = [page(text("p1-t1", "Hello"), text("p1-t2", "Gone"), text("p1-t3", "Same"))];
  const changed = structuredClone(baseline);
  const first = changed[0]!.blocks[0]!;
  first.content = "Präzise schneiden für 100 €";
  first.position.y = 30;
  first.width = 120;
  (first as { fontSize: number }).fontSize = 14;
  changed[0]!.blocks.splice(1, 1);
  changed[0]!.blocks.push(text("p1-u1", "New", 50));
  const out = describeAssetChanges("doc", 5, baseline, changed);
  assert.match(out, /p1-t1: text is now "Präzise schneiden für 100 €"; moved to \(15, 30\) mm; resized to 120×8 mm; restyled \(fontSize 14\)/);
  assert.match(out, /p1-t2: deleted/);
  assert.match(out, /p1-u1: added on page 1, text "New"/);
  assert.doesNotMatch(out, /p1-t3/);
});

test("long text is cut and images never leak", () => {
  const baseline = [page(text("p1-t1", "x"))];
  const long = structuredClone(baseline);
  long[0]!.blocks[0]!.content = "a".repeat(500);
  long[0]!.blocks.push({ name: "p1-img1", type: "image", content: "data:image/png;base64,AAAA", position: { x: 0, y: 0 }, width: 10, height: 10 });
  const out = describeAssetChanges("doc", 2, baseline, long);
  assert.ok(out.includes(`${"a".repeat(199)}…`));
  assert.doesNotMatch(out, /base64/);
});

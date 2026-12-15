import { test } from "node:test";
import assert from "node:assert/strict";
import { paragraphAt } from "./paragraph-detect.ts";

const line = (y: number, x = 10, width = 160) => ({
  x,
  y,
  width,
  height: 10,
  fontSize: 10,
  bold: false,
  text: "An ordinary line of body text",
});
for (const [label, lines] of Object.entries({
  left: [line(0), line(13), line(26, 10, 80)],
  right: [line(0), line(13, 40, 130), line(26, 60, 110)],
  centered: [line(0), line(13, 20, 140), line(26, 35, 110)],
  indent: [line(0, 28, 138), line(13), line(26, 10, 100)],
}))
  test(`find ${label} paragraph from every member, in reading order`, () => {
    for (const l of lines) assert.deepEqual(paragraphAt([...lines].reverse(), l), lines);
  });
for (const [label, patch] of Object.entries({
  bullet: { text: "• A bullet" },
  number: { text: "1. Another item" },
  heading: { fontSize: 15 },
  bold: { bold: true },
  family: { fontFamily: "other" },
  color: { color: "#f00" },
  gap: { y: 20 },
  divider: { dividerBefore: true },
  offset: { x: 44 },
})) {
  test(`stop before ${label}`, () => {
    const a = line(0),
      b = { ...line(13), ...patch };
    assert.deepEqual(paragraphAt([a, b], a), []);
  });
}
test("do not cross column gutters or group rows of short table cells", () => {
  const left = [line(0), line(13)],
    right = [line(0, 195), line(13, 195)];
  const both = [...left, ...right];
  assert.deepEqual(paragraphAt(both, left[0]), left);
  assert.deepEqual(paragraphAt(both, right[1]), right);
  const cells = both.map((l) => ({ ...l, width: 60 }));
  for (const cell of cells) assert.deepEqual(paragraphAt(cells, cell), []);
});
test("reject isolated text, irregular third step and intervening drawn rule", () => {
  const a = line(0),
    b = line(11),
    c = line(27);
  assert.deepEqual(paragraphAt([a], a), []);
  assert.deepEqual(paragraphAt([a, b, c], a), [a, b]);
  assert.deepEqual(
    paragraphAt([a, b], a, () => true),
    [],
  );
});

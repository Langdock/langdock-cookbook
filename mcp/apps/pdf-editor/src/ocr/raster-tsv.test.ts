import assert from "node:assert/strict";
import test from "node:test";
import { chooseRenderDpi, parseImagePpi } from "./raster.ts";
import { parseTsv, tsvToLines } from "./tesseract.ts";

const LISTING = `page   num  type   width height color comp bpc  enc interp  object ID x-ppi y-ppi size ratio
--------------------------------------------------------------------------------------------
   1     0 image    1700  2200  gray    1   8  image  no         4  0   200   200 50K  1.3%
   1     1 image      50    50  rgb     3   8  image  no         5  0   72    72  1K   9%
`;

test("parseImagePpi picks the resolution of the largest image", () => {
  assert.equal(parseImagePpi(LISTING), 200);
  assert.equal(parseImagePpi("page num type\n------\n"), null);
});

test("chooseRenderDpi: native ppi clamped to 150-300, default 200, explicit dpi wins, raster capped", () => {
  const a4 = { widthPt: 595, heightPt: 842 };
  assert.equal(chooseRenderDpi({ nativePpi: 100, ...a4 }), 150);
  assert.equal(chooseRenderDpi({ nativePpi: 600, ...a4 }), 300);
  assert.equal(chooseRenderDpi({ nativePpi: 220.4, ...a4 }), 220);
  assert.equal(chooseRenderDpi({ nativePpi: null, ...a4 }), 200);
  assert.equal(chooseRenderDpi({ requested: 120, nativePpi: 300, ...a4 }), 120);
  const poster = chooseRenderDpi({ requested: 300, nativePpi: null, widthPt: 72 * 40, heightPt: 72 * 60 });
  assert.ok(poster < 300 && poster * poster * 40 * 60 <= 36_000_000);
});

const HEADER = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
const row = (...c: (string | number)[]) => c.join("\t");

test("parseTsv / tsvToLines: words become lines sharing the line's vertical extent; low confidence is dropped", () => {
  const tsv = [
    HEADER,
    row(4, 1, 1, 1, 1, 0, 10, 20, 200, 30, -1, ""),
    row(5, 1, 1, 1, 1, 1, 10, 22, 80, 26, 96, "Hello"),
    row(5, 1, 1, 1, 1, 2, 110, 21, 100, 28, 91, "world"),
    row(5, 1, 1, 1, 1, 3, 220, 21, 10, 28, 5, "junk"),
    row(4, 1, 1, 1, 2, 0, 10, 60, 100, 30, -1, ""),
    row(5, 1, 1, 1, 2, 1, 10, 60, 100, 30, 88, "Second"),
  ].join("\n");
  const parsed = parseTsv(tsv);
  assert.equal(parsed.words.length, 3);
  assert.ok(Math.abs(parsed.avgConfidence - (96 + 91 + 88) / 3) < 1e-9);
  const lines = tsvToLines(parsed);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.text, "Hello world");
  assert.deepEqual(lines[0]!.words[0]!.quad, [[10, 20], [90, 20], [90, 50], [10, 50]]);
  assert.ok(Math.abs(lines[0]!.words[0]!.conf - 0.96) < 1e-9);
});

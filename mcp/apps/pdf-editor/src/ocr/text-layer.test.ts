import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import test from "node:test";
import { PDFDocument, degrees, type PDFFont } from "@pdfme/pdf-lib";
import * as fontkit from "fontkit";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { locateNotoSans } from "./paths.ts";
import {
  BASELINE_RATIO,
  FONT_SIZE_RATIO,
  MAX_RUN_DRIFT_EM,
  displayToUser,
  drawOcrTextLayer,
  fitRun,
  placeSegment,
  segmentLine,
  splitByDrift,
  type TextPlacement,
} from "./text-layer.ts";
import type { OcrLine, OcrWord, PageRecognition, Point, Quad, Rotation } from "./types.ts";

function quadAt(x: number, y: number, w: number, h: number, angle = 0): Quad {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const p = (dx: number, dy: number): Point => [x + dx * c - dy * s, y + dx * s + dy * c];
  return [p(0, 0), p(w, 0), p(w, h), p(0, h)];
}

function lineOf(words: [string, number, number][], y: number, h: number, angle = 0): OcrLine {
  // words: [text, x offset, width]; positions are measured along the (possibly tilted) baseline direction
  const x0 = words[0]![1];
  const ws: OcrWord[] = words.map(([text, dx, w]) => {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return { text, conf: 0.9, quad: quadAt(x0 + (dx - x0) * c, y + (dx - x0) * s, w, h, angle) };
  });
  const last = words[words.length - 1]!;
  return {
    text: words.map((w) => w[0]).join(" "),
    conf: 0.9,
    quad: quadAt(x0, y, last[1] + last[2] - x0, h, angle),
    words: ws,
  };
}

async function fixture(rot: Rotation, crop?: [number, number, number, number]) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit as unknown as Parameters<PDFDocument["registerFontkit"]>[0]);
  const font = await doc.embedFont(new Uint8Array(await fsp.readFile(locateNotoSans())), { subset: true });
  const page = doc.addPage([595, 842]);
  if (crop) page.setCropBox(...crop);
  if (rot) page.setRotation(degrees(rot));
  return { doc, page, font };
}

type Shown = { str: string; m: number[] };

/** Text of the page as pdf.js sees it, with every item's matrix mapped to display space (origin top-left, y down). */
async function displayItems(bytes: Uint8Array): Promise<Shown[]> {
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    return content.items
      .filter((i): i is (typeof content.items)[number] & { str: string; transform: number[] } => "str" in i && i.str.trim() !== "")
      .map((i) => ({ str: i.str, m: pdfjs.Util.transform(vp.transform, i.transform) as number[] }));
  } finally {
    await task.destroy().catch(() => {});
  }
}

async function drawAndRead(
  rot: Rotation,
  line: OcrLine,
  placement: TextPlacement = "stair",
  crop?: [number, number, number, number],
) {
  const { doc, page, font } = await fixture(rot, crop);
  const box = page.getCropBox();
  const w = rot === 90 || rot === 270 ? box.height : box.width;
  const h = rot === 90 || rot === 270 ? box.width : box.height;
  const rec: PageRecognition = { engine: "ppocr", lines: [line], orientation: 0, width: w, height: h, ordered: true };
  const stats = drawOcrTextLayer(page, font, rec, new Map(), placement);
  return { stats, items: await displayItems(await doc.save()), w, h };
}

for (const [rot, tilt] of [0, 90, 180, 270].flatMap((r) => (["stair", "flat"] as const).map((t) => [r as Rotation, t] as const))) {
  test(`text layer lands where the word is on a page displayed with /Rotate ${rot} (${tilt})`, async () => {
    const line = lineOf([["Hello", 100, 90], ["world", 220, 90]], 200, 30);
    const { items, stats } = await drawAndRead(rot, line, tilt);
    assert.equal(stats.words, 2);
    assert.equal(items.length, 1, `one run, got ${JSON.stringify(items.map((i) => i.str))}`);
    const [it] = items;
    assert.equal(it!.str, "Hello world");
    const [a, b, c, d, e, f] = it!.m as [number, number, number, number, number, number];
    assert.ok(Math.abs(e - 100) < 0.5, `origin x ${e}`);
    assert.ok(Math.abs(f - (200 + 30 * BASELINE_RATIO)) < 0.5, `baseline y ${f}`);
    assert.ok(a > 0 && Math.abs(b) < 1e-6, `text runs left to right in display space (a=${a}, b=${b})`);
    assert.ok(Math.abs(Math.hypot(c, d) - 30 * FONT_SIZE_RATIO) < 0.5, `font size ${Math.hypot(c, d)}`);
  });
}

test("crop box offset is honoured", async () => {
  const line = lineOf([["Cropped", 40, 100]], 60, 20);
  const { items } = await drawAndRead(0, line, "stair", [50, 60, 400, 500]);
  const [a, , , , e, f] = items[0]!.m as [number, number, number, number, number, number];
  assert.ok(a > 0);
  assert.ok(Math.abs(e - 40) < 0.5 && Math.abs(f - (60 + 20 * BASELINE_RATIO)) < 0.5, `got ${e},${f}`);
});

test("run width: the fitted horizontal scale makes the run about as wide as the words it covers", async () => {
  const line = lineOf([["Hello", 100, 90], ["world", 220, 90]], 200, 30);
  const { doc, page, font } = await fixture(0);
  drawOcrTextLayer(page, font, { engine: "ppocr", lines: [line], orientation: 0, width: 595, height: 842, ordered: true }, new Map());
  const task = pdfjs.getDocument({ data: await doc.save(), verbosity: 0 });
  try {
    const content = await (await (await task.promise).getPage(1)).getTextContent();
    const item = content.items.find((i) => "width" in i && i.str.trim() !== "") as { width: number };
    assert.ok(Math.abs(item.width - 210) < 12, `run width ${item.width} vs 210`);
  } finally {
    await task.destroy().catch(() => {});
  }
});

/** A 3 degree line of eight words, 60 px wide with 10 px gaps, 30 px tall, starting at (40, 200). */
const SKEWED = ((angle) => ({
  angle,
  line: lineOf(Array.from({ length: 8 }, (_, i) => [`w${i}`, 40 + i * 70, 60] as [string, number, number]), 200, 30, angle),
}))((3 * Math.PI) / 180);

/** Baseline (display space) of the skewed line under the middle of x in [x0, x1]. */
function trueBaseline(x0: number, x1: number): number {
  const xc = (x0 + x1) / 2;
  return 200 + 30 * BASELINE_RATIO / Math.cos(SKEWED.angle) + (xc - 40) * Math.tan(SKEWED.angle);
}

for (const rot of [0, 90, 180, 270] as Rotation[]) {
  test(`stair: a skewed line becomes axis-aligned runs that sit on the ink's baseline (/Rotate ${rot})`, async () => {
    const { items } = await drawAndRead(rot, SKEWED.line, "stair");
    assert.ok(items.length >= 3, `expected several runs, got ${items.length}`);
    assert.equal(items.map((i) => i.str).join(" ").replace(/\s+/g, " ").trim(), "w0 w1 w2 w3 w4 w5 w6 w7");
    for (const it of items) {
      const [a, b, , , e, f] = it.m as [number, number, number, number, number, number];
      assert.ok(a > 0 && Math.abs(b) < 1e-6, `axis-aligned, left to right (a=${a}, b=${b})`);
      const width = it.str.split(" ").length * 70 - 10;
      const expected = trueBaseline(e, e + width);
      assert.ok(Math.abs(f - expected) < MAX_RUN_DRIFT_EM * 24, `run "${it.str}" baseline ${f} vs ink ${expected}`);
    }
    for (let i = 1; i < items.length; i++) assert.ok(items[i]!.m[5]! > items[i - 1]!.m[5]!, "runs step down the page with the skew");
  });
}

test("flat: a skewed line stays one run on its mean baseline", async () => {
  const { items } = await drawAndRead(0, SKEWED.line, "flat");
  assert.equal(items.length, 1);
  const [a, b, , , , f] = items[0]!.m as [number, number, number, number, number, number];
  assert.ok(a > 0 && Math.abs(b) < 1e-6);
  assert.ok(Math.abs(f - trueBaseline(40, 40 + 7 * 70 + 60)) < 1, `mean baseline ${f}`);
});

test("splitByDrift cuts only where the baselines spread by more than the allowed share of the font size", () => {
  const straight = lineOf(Array.from({ length: 8 }, (_, i) => [`w${i}`, i * 70, 60] as [string, number, number]), 0, 30);
  assert.equal(splitByDrift(straight.words, 1, 1, MAX_RUN_DRIFT_EM).length, 1);
  const skewed = SKEWED.line.words;
  const runs = splitByDrift(skewed, 1, 1, MAX_RUN_DRIFT_EM);
  assert.ok(runs.length >= 3 && runs.length < skewed.length, `${runs.length} runs`);
  assert.deepEqual(runs.flat().map((w) => w.text), skewed.map((w) => w.text));
  assert.equal(splitByDrift(skewed, 1, 1, Infinity).length, 1);
  assert.equal(splitByDrift(skewed, 1, 1, 0.01).length, skewed.length);
  // a vertical line (text running down the page) is handled in its own frame
  const vertical: OcrWord[] = [0, 1, 2].map((i) => ({ text: `v${i}`, conf: 1, quad: quadAt(100 - 30, 100 + i * 70, 60, 30, Math.PI / 2) }));
  assert.equal(splitByDrift(vertical, 1, 1, MAX_RUN_DRIFT_EM).length, 1);
});

test("displayToUser maps the displayed top-left corner to the right user-space corner", () => {
  const box = { x: 10, y: 20, width: 100, height: 200 };
  const apply = (m: ReturnType<typeof displayToUser>, x: number, y: number) => [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
  assert.deepEqual(apply(displayToUser(0, box), 0, 0), [10, 220]); // top-left of upright page
  assert.deepEqual(apply(displayToUser(90, box), 0, 0), [10, 20]); // /Rotate 90: displayed top-left is the bottom-left
  assert.deepEqual(apply(displayToUser(180, box), 0, 0), [110, 20]);
  assert.deepEqual(apply(displayToUser(270, box), 0, 0), [110, 220]);
});

test("segmentLine splits at wide gaps only", () => {
  const near = lineOf([["a", 0, 40], ["b", 50, 40], ["c", 100, 40]], 0, 20);
  assert.equal(segmentLine(near).length, 1);
  const far = lineOf([["a", 0, 40], ["b", 50, 40], ["c", 400, 40]], 0, 20);
  assert.deepEqual(segmentLine(far).map((g) => g.map((w) => w.text)), [["a", "b"], ["c"]]);
});

test("fitRun recovers the scale that makes natural positions match the measured ones", () => {
  const words = [0, 1, 2, 3].map((i) => ({ prefix: i * 60, natural: 50, start: 1.2 * i * 60, end: 1.2 * (i * 60 + 50) }));
  assert.ok(Math.abs(fitRun(words).scale - 1.2) < 1e-9);
  assert.equal(fitRun([]).scale, 1);
});

test("placeSegment drops characters the font cannot encode and returns null for nothing left", () => {
  const font = {
    widthOfTextAtSize: (t: string, s: number) => t.length * s * 0.5,
    encodeText: (t: string) => {
      if (/[^\x20-\x7e]/.test(t)) throw new Error("no glyph");
      return t as never;
    },
  } as unknown as PDFFont;
  const line = lineOf([["ok", 0, 20], ["日本", 30, 30]], 0, 20);
  const seg = placeSegment(line.words, 1, 1, font, new Map(), font);
  assert.equal(seg!.text, "ok");
  const only = lineOf([["日本", 0, 30]], 0, 20);
  assert.equal(placeSegment(only.words, 1, 1, font, new Map(), font), null);
});

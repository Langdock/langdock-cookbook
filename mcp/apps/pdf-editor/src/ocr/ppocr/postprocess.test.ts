import assert from "node:assert/strict";
import test from "node:test";
import { ctcDecode, splitWords } from "./ctc.ts";
import { dbPostprocess } from "./db.ts";

function mapWith(W: number, H: number, paint: (x: number, y: number) => number): Float32Array {
  const m = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) m[y * W + x] = paint(x, y);
  return m;
}

test("dbPostprocess: one horizontal bar becomes one box with the long side as w", () => {
  const prob = mapWith(100, 40, (x, y) => (x >= 10 && x < 70 && y >= 15 && y < 25 ? 0.9 : 0));
  const boxes = dbPostprocess(prob, 100, 40);
  assert.equal(boxes.length, 1);
  const b = boxes[0]!;
  assert.ok(b.w > b.h, "long side is w");
  assert.ok(Math.abs(b.angle) < 0.05, `axis-aligned, got angle ${b.angle}`);
  assert.ok(Math.abs(b.cx - 40) < 1.5 && Math.abs(b.cy - 20) < 1.5, `centre ${b.cx},${b.cy}`);
  // unclip grows the kernel: the box is larger than the painted bar (60 x 10)
  assert.ok(b.w > 60 && b.h > 10);
});

test("dbPostprocess: separate components give separate boxes", () => {
  const prob = mapWith(100, 60, (x, y) => {
    if (x >= 10 && x < 80 && y >= 8 && y < 16) return 0.9;
    if (x >= 10 && x < 60 && y >= 40 && y < 48) return 0.9;
    return 0;
  });
  const boxes = dbPostprocess(prob, 100, 60);
  assert.equal(boxes.length, 2);
});

test("dbPostprocess: a tilted bar gives a tilted box", () => {
  const slope = Math.tan((10 * Math.PI) / 180);
  const prob = mapWith(200, 100, (x, y) => {
    const centre = 30 + (x - 20) * slope;
    return x >= 20 && x < 180 && Math.abs(y - centre) < 5 ? 0.9 : 0;
  });
  const boxes = dbPostprocess(prob, 200, 100);
  assert.equal(boxes.length, 1);
  assert.ok(Math.abs(boxes[0]!.angle - (10 * Math.PI) / 180) < 0.04, `angle ${boxes[0]!.angle}`);
});

test("dbPostprocess: low-score and tiny components are dropped", () => {
  const faint = mapWith(100, 40, (x, y) => (x >= 10 && x < 70 && y >= 15 && y < 25 ? 0.4 : 0));
  assert.equal(dbPostprocess(faint, 100, 40).length, 0, "mean probability under boxThresh");
  const speck = mapWith(100, 40, (x, y) => (x >= 10 && x < 13 && y >= 15 && y < 17 ? 0.95 : 0));
  assert.equal(dbPostprocess(speck, 100, 40).length, 0, "component too small");
});

// Class 0 is the blank; classes 1..4 are 'a', 'b', ' ', 'c'.
const CHARS = ["", "a", "b", " ", "c"];

function stepsOf(seq: number[], p = 0.9): Float32Array {
  const classes = CHARS.length;
  const out = new Float32Array(seq.length * classes);
  seq.forEach((cls, t) => {
    for (let c = 0; c < classes; c++) out[t * classes + c] = c === cls ? p : (1 - p) / (classes - 1);
  });
  return out;
}

test("ctcDecode collapses repeats and blanks and keeps the time span of each character", () => {
  const seq = [0, 1, 1, 0, 1, 2, 2, 0];
  const dec = ctcDecode(stepsOf(seq), 0, seq.length, CHARS.length, (c) => CHARS[c]!, null);
  assert.deepEqual(
    dec.chars.map((c) => c.ch),
    ["a", "a", "b"],
  );
  assert.deepEqual([dec.chars[0]!.t0, dec.chars[0]!.t1], [1, 2]);
  assert.deepEqual([dec.chars[2]!.t0, dec.chars[2]!.t1], [5, 6]);
});

test("ctcDecode honours the allowed class set", () => {
  const probs = stepsOf([2, 2]);
  const dec = ctcDecode(probs, 0, 2, CHARS.length, (c) => CHARS[c]!, Int32Array.from([0, 1]));
  assert.ok(dec.chars.every((c) => c.ch !== "b"));
});

test("splitWords: word spans end shortly after the word (regression: f1 was clamped to 1/steps)", () => {
  // 'a' 'b' <space> 'c' on a 20-step line
  const seq = [0, 0, 1, 1, 2, 2, 0, 3, 0, 0, 4, 4, 0, 0, 0, 0, 0, 0, 0, 0];
  const dec = ctcDecode(stepsOf(seq), 0, seq.length, CHARS.length, (c) => CHARS[c]!, null);
  const line = splitWords(dec);
  assert.equal(line.text, "ab c");
  assert.equal(line.words.length, 2);
  const [w0, w1] = line.words as [(typeof line.words)[0], (typeof line.words)[0]];
  assert.equal(w0.text, "ab");
  assert.equal(w1.text, "c");
  // first word covers time steps 2..5 -> [1.5, 6.5] / 20
  assert.ok(Math.abs(w0.f0 - 1.5 / 20) < 1e-9);
  assert.ok(Math.abs(w0.f1 - 6.5 / 20) < 1e-9);
  assert.ok(w1.f0 >= w0.f1 && w1.f1 > w1.f0 && w1.f1 <= 1);
  assert.ok(Math.abs(line.conf - 0.9) < 1e-6);
});

test("splitWords: an empty decode gives an empty line", () => {
  const line = splitWords({ chars: [], steps: 10 });
  assert.equal(line.text, "");
  assert.equal(line.words.length, 0);
  assert.equal(line.conf, 0);
});

import assert from "node:assert/strict";
import test from "node:test";
import { autoLevels, encodePnm, parsePnm, rotateRaw, rotatePoint } from "./image.ts";
import type { RawImage } from "./types.ts";

function page(w: number, h: number, ink: number, inkShare: number, paper = 250): RawImage {
  const data = new Uint8Array(w * h).fill(paper);
  const rows = Math.max(1, Math.round(h * inkShare));
  for (let y = 100; y < 100 + rows; y++) for (let x = 20; x < w - 20; x++) data[y * w + x] = ink;
  return { data, width: w, height: h, channels: 1 };
}

test("autoLevels leaves a normal page alone, including a sparse one-line page", async () => {
  assert.equal((await autoLevels(page(400, 600, 20, 0.2))).applied, false);
  assert.equal((await autoLevels(page(400, 600, 20, 0.004))).applied, false, "a page with little ink is not a faint page");
});

test("autoLevels rescues a page whose darkest ink is light grey", async () => {
  const faint = await autoLevels(page(400, 600, 170, 0.05, 235));
  assert.equal(faint.applied, true);
  const darkest = Math.min(...faint.image.data.subarray(0, 400 * 600).filter((_, i) => i % 11 === 0));
  assert.ok(darkest < 100, `ink stretched towards black, got ${darkest}`);
});

test("PNM round trip and rotation by quarter turns", () => {
  const img: RawImage = { data: Uint8Array.from([1, 2, 3, 4, 5, 6]), width: 3, height: 2, channels: 1 };
  assert.deepEqual([...parsePnm(encodePnm(img)).data], [...img.data]);
  const r90 = rotateRaw(img, 90);
  assert.deepEqual([r90.width, r90.height], [2, 3]);
  assert.deepEqual([...r90.data], [4, 1, 5, 2, 6, 3], "clockwise");
  assert.deepEqual([...rotateRaw(rotateRaw(img, 90), 270).data], [...img.data]);
  assert.deepEqual([...rotateRaw(img, 180).data], [6, 5, 4, 3, 2, 1]);
  const [x, y] = rotatePoint(0, 0, 90, 3, 2);
  assert.deepEqual([x, y], [2, 0], "the top-left corner goes to the top-right corner (continuous coordinates)");
});

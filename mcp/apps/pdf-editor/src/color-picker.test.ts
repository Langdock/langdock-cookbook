import assert from "node:assert/strict";
import test from "node:test";
import {
  extractDocumentColors,
  hexToHsv,
  hexToRgb,
  hsvToHex,
  hsvToRgb,
  normalizeHexColor,
  parseHexColor,
  rgbToHex,
  rgbToHsv,
} from "./color-picker.ts";
import type { PdfDoc } from "./types.ts";

test("parseHexColor and normalizeHexColor accept #rrggbb, #rgb, with or without #", () => {
  assert.equal(parseHexColor("#FF00aa"), "#ff00aa");
  assert.equal(parseHexColor("1a2B3c"), "#1a2b3c");
  assert.equal(parseHexColor("#abc"), "#aabbcc");
  assert.equal(parseHexColor("0f8"), "#00ff88");
  assert.equal(parseHexColor("  #123456  "), "#123456");
  assert.equal(parseHexColor("transparent"), null);
  assert.equal(parseHexColor("#12"), null);
  assert.equal(parseHexColor("#zzzzzz"), null);
  assert.equal(normalizeHexColor("not-a-color", "#4469fc"), "#4469fc");
  assert.equal(normalizeHexColor("#ABC", "#000000"), "#aabbcc");
});

test("rgbToHex and hexToRgb roundtrip and clamp values", () => {
  assert.equal(rgbToHex(255, 0, 128), "#ff0080");
  assert.equal(rgbToHex(-10, 300, 12.6), "#00ff0d");
  assert.deepEqual(hexToRgb("#4469fc"), { r: 68, g: 105, b: 252 });
  assert.deepEqual(hexToRgb("#abc"), { r: 170, g: 187, b: 204 });
});

test("hsvToRgb / rgbToHsv / hsvToHex / hexToHsv handle primary colors, neutrals, and roundtrips", () => {
  assert.deepEqual(hsvToRgb(0, 1, 1), { r: 255, g: 0, b: 0 });
  assert.deepEqual(hsvToRgb(120, 1, 1), { r: 0, g: 255, b: 0 });
  assert.deepEqual(hsvToRgb(240, 1, 1), { r: 0, g: 0, b: 255 });
  assert.deepEqual(hsvToRgb(180, 1, 1), { r: 0, g: 255, b: 255 });
  assert.deepEqual(hsvToRgb(0, 0, 0), { r: 0, g: 0, b: 0 });
  assert.deepEqual(hsvToRgb(200, 0, 1), { r: 255, g: 255, b: 255 });

  assert.equal(hsvToHex(0, 1, 1), "#ff0000");
  assert.equal(hsvToHex(360, 1, 1), "#ff0000");
  assert.equal(hsvToHex(60, 1, 1), "#ffff00");

  for (const hex of ["#000000", "#ffffff", "#808080", "#ff0000", "#00ff00", "#0000ff", "#4469fc", "#ffe066", "#15803d", "#dc2626"]) {
    const hsv = hexToHsv(hex);
    assert.equal(hsvToHex(hsv.h, hsv.s, hsv.v), hex, `roundtrip failed for ${hex}`);
  }

  const grayHsv = rgbToHsv(128, 128, 128);
  assert.equal(grayHsv.s, 0);
  assert.ok(Math.abs(grayHsv.v - 128 / 255) < 1e-6);
});

test("extractDocumentColors collects unique normalized colors in order and skips transparent", () => {
  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    title: "Test",
    source: "user",
    updatedAt: "2026-01-01T00:00:00Z",
    watermark: { text: "DRAFT", color: "#64748B" },
    headerFooter: { color: "#111111" },
    pages: [
      {
        id: "p1",
        name: "Page 1",
        sourceIndex: -1,
        width: 595,
        height: 842,
        rotation: 0,
        background: "#FFFFFF",
        components: [
          {
            id: "c1",
            type: "text",
            name: "Heading",
            x: 10,
            y: 10,
            width: 100,
            height: 20,
            opacity: 1,
            color: "#111",
          },
          {
            id: "c2",
            type: "rect",
            name: "Box",
            x: 10,
            y: 40,
            width: 100,
            height: 40,
            opacity: 1,
            background: "rgba(68, 105, 252, 0.12)",
            border: "1.5px solid #4469FC",
          },
          {
            id: "c3",
            type: "barcode",
            name: "QR",
            x: 10,
            y: 90,
            width: 80,
            height: 80,
            opacity: 1,
            color: "#DC2626",
            background: "transparent",
          },
        ],
      },
    ],
  };

  assert.deepEqual(extractDocumentColors(doc), [
    "#ffffff",
    "#111111",
    "#4469fc",
    "#dc2626",
    "#64748b",
  ]);
});

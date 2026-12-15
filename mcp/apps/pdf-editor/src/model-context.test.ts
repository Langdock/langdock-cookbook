import assert from "node:assert/strict";
import { test } from "node:test";
import { captureBaseline, describeChanges } from "./model-context.ts";
import type { Component, Page, PdfDoc } from "./types.ts";

function page(sourceIndex: number, components: Component[] = [], rotation: Page["rotation"] = 0): Page {
  return { id: `p${sourceIndex}`, name: "Page", sourceIndex, width: 595, height: 842, rotation, background: "#ffffff", components };
}

function doc(pages: Page[]): PdfDoc {
  return { version: 1, lastEditedBy: "user", id: "doc-1", title: "Contract.pdf", pages, source: "agent", updatedAt: "" };
}

const base = { opacity: 1, width: 100, height: 14 };

test("an untouched doc reports no changes", () => {
  const original = doc([page(0), page(1)]);
  assert.match(describeChanges(original, captureBaseline(original)), /No changes yet\./);
});

test("a rewritten line shows the old and new text, not its cover", () => {
  const text: Component = { ...base, id: "t1", type: "text", name: "t", x: 72.4, y: 140.6, text: "Net 60 days", replaces: "Net 30 days" };
  const cover: Component = { ...base, id: "c1", type: "rect", name: "Cover", role: "whiteout", x: 71, y: 139, coverFor: "t1" };
  const edited = doc([page(0, [cover, text])]);
  const out = describeChanges(edited, captureBaseline(edited));
  assert.match(out, /page 1: rewrote "Net 30 days" → "Net 60 days" at \(72, 141\)/);
  assert.doesNotMatch(out, /whited out/);
});

test("an opened but unchanged line edit is not reported", () => {
  const text: Component = { ...base, id: "t1", type: "text", name: "t", x: 0, y: 0, text: "Same", replaces: "Same" };
  const cover: Component = { ...base, id: "c1", type: "rect", name: "Cover", role: "whiteout", x: 0, y: 0, coverFor: "t1" };
  const edited = doc([page(0, [cover, text])]);
  assert.match(describeChanges(edited, captureBaseline(edited)), /No changes yet\./);
});

test("page deletions, reordering, rotation and additions are listed", () => {
  const baseline = captureBaseline(doc([page(0), page(1), page(2)]));
  const out = describeChanges(doc([page(2), page(0, [], 90), page(-1)]), baseline);
  assert.match(out, /deleted original page 2/);
  assert.match(out, /page order is now: original 3, original 1, new blank/);
  assert.match(out, /page 2 rotated 90°/);
});

test("annotations are summarised without image data", () => {
  const edited = doc([
    page(0, [
      { ...base, id: "h", type: "rect", name: "Highlight", role: "highlight", blend: "multiply", x: 10, y: 20 },
      { ...base, id: "i", type: "image", name: "Image", x: 30, y: 40, src: "data:image/png;base64,AAAA" },
      { ...base, id: "a", type: "text", name: "Text", x: 50, y: 60, text: "Approved" },
    ]),
  ]);
  const out = describeChanges(edited, captureBaseline(edited));
  assert.match(out, /highlighted an area at \(10, 20\), 100×14/);
  assert.match(out, /added an image at \(30, 40\)/);
  assert.match(out, /added text "Approved" at \(50, 60\)/);
  assert.doesNotMatch(out, /base64/);
});

test("barcode components are described with format, value, position, and size", () => {
  const edited = doc([
    page(0, [
      {
        ...base,
        id: "qr1",
        type: "barcode",
        name: "Barcode",
        x: 40,
        y: 50,
        width: 100,
        height: 100,
        barcodeFormat: "qrcode",
        barcodeValue: "https://langdock.com",
      },
      {
        ...base,
        id: "bc1",
        type: "barcode",
        name: "Barcode",
        x: 20,
        y: 30,
        width: 180,
        height: 72,
        barcodeFormat: "code128",
        barcodeValue: "INV-001",
      },
    ]),
  ]);
  const out = describeChanges(edited, captureBaseline(edited));
  assert.match(out, /added a QR code "https:\/\/langdock\.com" at \(40, 50\), 100×100/);
  assert.match(out, /added a code128 barcode "INV-001" at \(20, 30\), 180×72/);
});

test("non-default text font is shown while default Helvetica font is omitted", () => {
  const edited = doc([
    page(0, [
      { ...base, id: "t-def", type: "text", name: "Text", x: 10, y: 20, text: "Default", fontFamily: "Helvetica, Arial, sans-serif" },
      { ...base, id: "t-os", type: "text", name: "Text", x: 10, y: 50, text: "Modern", fontFamily: "OpenSans" },
      {
        ...base,
        id: "t-rw",
        type: "text",
        name: "Text",
        x: 10,
        y: 80,
        text: "Updated",
        replaces: "Original",
        fontFamily: "jet-brains-mono",
      },
    ]),
  ]);
  const out = describeChanges(edited, captureBaseline(edited));
  assert.match(out, /added text "Default" at \(10, 20\)\n/);
  assert.match(out, /added text "Modern" at \(10, 50\) in Open Sans/);
  assert.match(out, /rewrote "Original" → "Updated" at \(10, 80\) in JetBrains Mono/);
});

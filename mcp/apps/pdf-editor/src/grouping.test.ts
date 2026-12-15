import type { AssetPage } from "./asset/types.ts";
import { preserveGroupPositions } from "./grouping.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { expandGroups, freshGroups, removeSelection, setGroup, translation, visibleSelection } from "./grouping.ts";
import { blankPage, defaultComponent, emptyDoc, type Component } from "./types.ts";
import { validatePdfDoc } from "./store.ts";
import { docToPdf } from "./pdf-export.ts";
import { PDFDocument } from "pdf-lib";

test("Design selections expand, duplicate independently and ungroup without affecting radio names", () => {
  const blocks = ["a", "b", "c", "d"].map((name) => ({
    name,
    group: "radio",
    groupId: undefined as string | undefined,
  }));
  assert.ok(setGroup(blocks.slice(0, 2), "pair"));
  const members = expandGroups(blocks, [blocks[1]]);
  assert.deepEqual(members, blocks.slice(0, 2));
  assert.equal(setGroup(members, "other"), false);
  const copies = structuredClone(members);
  freshGroups(copies, () => "copy");
  assert.deepEqual(
    copies.map((c) => c.groupId),
    ["copy", "copy"],
  );
  assert.deepEqual(
    [...blocks, ...copies].filter((b) => !members.includes(b)),
    [...blocks.slice(2), ...copies],
  );
  assert.ok(setGroup(members));
  assert.ok(blocks.every((b) => b.group === "radio" && !b.groupId));
});

test("Touch-Up moves rigidly, pins both covers, exports and deletes paired items only", async () => {
  const doc = emptyDoc("Pair");
  const page = blankPage(300, 400);
  doc.pages = [page];
  const texts: Component[] = [10, 40].map((y) => ({
    ...defaultComponent("text", 12, y),
    width: 150,
    height: 18,
    text: `Line ${y}`,
    replaces: `Line ${y}`,
  }));
  const covers = texts.map((t) => ({ ...defaultComponent("whiteout", t.x, t.y), coverFor: t.id }));
  const other = defaultComponent("rect", 10, 120);
  page.components = [...covers, ...texts, other];
  const before = structuredClone(covers);
  assert.ok(setGroup(texts, "paired"));
  const selected = visibleSelection(page.components, new Set([texts[0].id, covers[1].id]));
  assert.deepEqual(selected, texts);
  const { dx, dy } = translation(selected, page, -30, 380);
  for (const c of selected) {
    c.x += dx;
    c.y += dy;
  }
  assert.deepEqual(
    texts.map((c) => [c.x, c.y]),
    [
      [0, 352],
      [0, 382],
    ],
  );
  assert.deepEqual(covers, before);
  validatePdfDoc(doc);
  assert.equal((await PDFDocument.load(await docToPdf(doc))).getPageCount(), 1);
  assert.deepEqual(removeSelection(page.components, new Set([texts[1].id])), [other]);
  assert.ok(setGroup(texts));
  assert.deepEqual(covers, before);
  texts[0].groupId = "   ";
  assert.throws(() => validatePdfDoc(doc));
});

test("first Design drag moves unselected peers too and respects page edges", () => {
  const page: AssetPage = {
    width: 100,
    height: 150,
    blocks: [10, 50, 80].map((x, i) => ({
      type: "rectangle",
      name: `box${i}`,
      position: { x, y: 10 },
      width: 20,
      height: 20,
      groupId: i < 2 ? "pair" : undefined,
      color: "#000000",
      borderColor: "#000000",
      borderWidth: 0,
    })),
  };
  const next = structuredClone(page);
  next.blocks[0].position = { x: 90, y: 14 };
  assert.ok(preserveGroupPositions([page], [next]));
  assert.deepEqual(
    next.blocks.map((b) => b.position),
    [
      { x: 40, y: 14 },
      { x: 80, y: 14 },
      { x: 80, y: 10 },
    ],
  );
  assert.equal(preserveGroupPositions([page], [next]), false);
});

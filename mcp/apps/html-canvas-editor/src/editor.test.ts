import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adjustNoWrapControlWidth,
  analyzeTableMembers,
  createCoalescedTextController,
  reconcileInlineHtmlStyle,
  selectTemplateTableRow,
} from "./editor-helpers.ts";
import { defaultComponent, type SlideComponent } from "./types.ts";

test("reconcileInlineHtmlStyle strips full-text wrapper overrides and scales partial inline font-size proportionally", () => {
  const fullWrap = "<span style=\"font-family: Georgia; color: #ff0000; font-size: 20px\">Hello world</span>";
  const updated = reconcileInlineHtmlStyle(
    fullWrap,
    { fontFamily: "Inter", color: "#111827", fontSize: 30 },
    20,
    "Hello world".length,
  );
  assert.ok(updated);
  assert.ok(!updated.includes("Georgia"), "full-text font-family override removed");
  assert.ok(!updated.includes("#ff0000"), "full-text color override removed");
  assert.ok(updated.includes("font-size:30px"), "inline font-size scaled to 30px");

  const partial = "Lead <span style=\"font-size: 16px; color: #2563eb\">tag</span> body";
  const scaled = reconcileInlineHtmlStyle(partial, { fontSize: 40, color: "#000000" }, 20, "Lead tag body".length);
  assert.ok(scaled);
  assert.ok(scaled.includes("font-size:32px"), "partial inline font-size scaled proportionally (16 * 40 / 20 = 32)");
  assert.ok(scaled.includes("#2563eb"), "partial accent color preserved");
});

test("adjustNoWrapControlWidth widens nowrap label, expands enclosing control container, and shifts right chevron", () => {
  const bg = defaultComponent("container", 100, 50);
  bg.id = "bg";
  bg.width = 160;
  bg.height = 40;
  bg.groupId = "grp-ctrl-1";

  const label = defaultComponent("text", 112, 58);
  label.id = "lbl";
  label.width = 100;
  label.height = 24;
  label.whiteSpace = "nowrap";
  label.groupId = "grp-ctrl-1";

  const chevron = defaultComponent("image", 232, 60);
  chevron.id = "chev";
  chevron.width = 16;
  chevron.height = 16;
  chevron.groupId = "grp-ctrl-1";

  const comps = [bg, label, chevron];
  const res = adjustNoWrapControlWidth(comps, label, 150);
  assert.equal(res.deltaW, 50);
  assert.equal(label.width, 150);
  assert.equal(bg.width, 210);
  assert.equal(chevron.x, 282);
});

test("analyzeTableMembers separates outer table wrapper and nested cell badges from grid cells, and selectTemplateTableRow picks modal row", () => {
  const mkCell = (id: string, x: number, y: number, w = 150, h = 44): SlideComponent => {
    const c = defaultComponent("text", x, y);
    c.id = id;
    c.width = w;
    c.height = h;
    c.groupId = "grp-tbl-1";
    return c;
  };
  const wrapper = defaultComponent("container", 40, 40);
  wrapper.id = "tbl-bg";
  wrapper.width = 450;
  wrapper.height = 132;
  wrapper.groupId = "grp-tbl-1";

  const badge = defaultComponent("container", 50, 96);
  badge.id = "status-dot";
  badge.width = 12;
  badge.height = 12;
  badge.groupId = "grp-tbl-1";

  const r1c1 = mkCell("r1c1", 40, 40, 150, 44);
  const r1c2 = mkCell("r1c2", 190, 40, 150, 44);
  const r1c3 = mkCell("r1c3", 340, 40, 150, 44);
  const r2c1 = mkCell("r2c1", 40, 84, 150, 44);
  const r2c2 = mkCell("r2c2", 190, 84, 150, 44);
  const r2c3 = mkCell("r2c3", 340, 84, 150, 44);
  const r3c1 = mkCell("r3c1", 40, 128, 300, 44); // merged summary row (colspan 2)
  const r3c2 = mkCell("r3c2", 340, 128, 150, 44);

  const analyzed = analyzeTableMembers([wrapper, badge, r1c1, r1c2, r1c3, r2c1, r2c2, r2c3, r3c1, r3c2]);
  assert.ok(analyzed);
  assert.deepEqual(analyzed.bgContainers.map((c) => c.id), ["tbl-bg"]);
  assert.deepEqual(analyzed.nestedDecorations.map((c) => c.id), ["status-dot"]);
  assert.equal(analyzed.cells.length, 8);
  assert.equal(analyzed.rows.length, 3);

  const templateRow = selectTemplateTableRow(analyzed.rows);
  assert.deepEqual(templateRow.map((c) => c.id), ["r2c1", "r2c2", "r2c3"]);
});

test("createCoalescedTextController pushes one undo entry across multiple keystrokes and skips commit when unchanged", () => {
  let text = "Hello";
  const committed: string[] = [];
  const ctrl = createCoalescedTextController({
    getBaseDeck: () => text,
    getText: () => text,
    applyLiveText: (v) => {
      text = v;
    },
    commitHistory: (base) => {
      committed.push(base);
    },
  });

  ctrl.onFocus();
  ctrl.onInput("Hello ");
  ctrl.onInput("Hello W");
  ctrl.onInput("Hello World");
  assert.equal(committed.length, 0);
  ctrl.onCommit();
  assert.deepEqual(committed, ["Hello"]);
  assert.equal(text, "Hello World");

  // Re-focus, edit and revert back to initial text: should not push a no-op undo entry
  ctrl.onFocus();
  ctrl.onInput("Hello World!");
  ctrl.onInput("Hello World");
  ctrl.onCommit();
  assert.equal(committed.length, 1);
});

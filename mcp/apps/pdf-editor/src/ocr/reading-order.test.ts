import assert from "node:assert/strict";
import test from "node:test";
import { estimateSkew, orderItems, orderLines, type OrderItem } from "./reading-order.ts";
import type { OcrLine, Quad } from "./types.ts";

function line(text: string, x: number, y: number, w: number, h = 20, angle = 0): OcrLine {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const p = (dx: number, dy: number): [number, number] => [x + dx * c - dy * s, y + dx * s + dy * c];
  const quad: Quad = [p(0, 0), p(w, 0), p(w, h), p(0, h)];
  const words = text.split(" ").map((t) => ({ text: t, conf: 0.9, quad }));
  return { text, conf: 0.9, quad, words };
}

const texts = (lines: OcrLine[]) => lines.map((l) => l.text);

test("two text columns are read one after the other, below a full-width header", () => {
  const lines: OcrLine[] = [line("Title of the whole page header", 50, 20, 500)];
  for (let i = 0; i < 4; i++) {
    lines.push(line(`left ${i} aa bb cc`, 50, 100 + i * 30, 220));
    lines.push(line(`right ${i} aa bb cc`, 330, 100 + i * 30, 220));
  }
  const out = texts(orderLines(lines));
  assert.equal(out[0], "Title of the whole page header");
  assert.deepEqual(out.slice(1, 5), ["left 0 aa bb cc", "left 1 aa bb cc", "left 2 aa bb cc", "left 3 aa bb cc"]);
  assert.deepEqual(out.slice(5), ["right 0 aa bb cc", "right 1 aa bb cc", "right 2 aa bb cc", "right 3 aa bb cc"]);
});

test("table-like cells (short, few words) are read across, row by row", () => {
  const lines: OcrLine[] = [];
  for (let r = 0; r < 4; r++) {
    lines.push(line(`item${r}`, 50, 100 + r * 30, 80));
    lines.push(line(`${r}.00`, 400, 100 + r * 30, 60));
  }
  const out = texts(orderLines(lines));
  assert.deepEqual(out, ["item0", "0.00", "item1", "1.00", "item2", "2.00", "item3", "3.00"]);
});

test("label/value pairs stay together even when the value column is long text", () => {
  const lines = [
    line("Name", 50, 100, 60),
    line("John Smith lives here", 300, 100, 200),
    line("Address", 50, 130, 80),
    line("Main Street 12 Springfield", 300, 130, 200),
  ];
  assert.deepEqual(texts(orderLines(lines)), ["Name", "John Smith lives here", "Address", "Main Street 12 Springfield"]);
});

test("a skewed page is ordered in its deskewed frame", () => {
  const a = (5 * Math.PI) / 180;
  const lines: OcrLine[] = [];
  for (let i = 0; i < 5; i++) {
    // lines stacked perpendicular to the baseline direction
    lines.push(line(`row ${i} one two three`, 50 - Math.sin(a) * i * 40, 80 + Math.cos(a) * i * 40, 400, 20, a));
  }
  const shuffled = [lines[3]!, lines[0]!, lines[4]!, lines[2]!, lines[1]!];
  assert.deepEqual(
    texts(orderLines(shuffled)),
    [0, 1, 2, 3, 4].map((i) => `row ${i} one two three`),
  );
  assert.ok(Math.abs(estimateSkew(lines) - a) < 1e-6);
});

test("zero and one line are returned unchanged", () => {
  assert.deepEqual(orderLines([]), []);
  const one = line("only", 0, 0, 40);
  assert.deepEqual(texts(orderLines([one])), ["only"]);
});

// ---- short-line columns (lists, indexes) versus cells of a table
const names = (n: number, k: string) => Array.from({ length: n }, (_, i) => `${k}${String(i).padStart(2, "0")}, Ann`);

test("a shorter last column on the same leading is a tie: read across, like a table with blank cells at the bottom", () => {
  const lines: OcrLine[] = [];
  for (let i = 0; i < 20; i++) {
    lines.push(line(`A${i}, Ann`, 50, 100 + i * 14, 70, 12));
    if (i < 14) lines.push(line(`B${i}, Bob`, 330, 100 + i * 14, 70, 12));
  }
  assert.deepEqual(texts(orderLines(lines.slice().reverse())), lines.map((l) => l.text));
});

test("independent lists whose last column is shorter and has its own breaks are read column by column", () => {
  const lines: OcrLine[] = [];
  for (let i = 0; i < 20; i++) lines.push(line(`A${i}, Ann`, 50, 100 + i * 14, 70, 12));
  for (let i = 0; i < 14; i++) lines.push(line(`B${i}, Bob`, 330, 107 + i * 14 + (i > 5 ? 14 : 0), 70, 12)); // starts between rows, a blank line inside
  assert.deepEqual(texts(orderLines(lines.slice().reverse())), lines.map((l) => l.text));
});

test("lists whose breaks differ (a heading in one column only) are read column by column", () => {
  const lines: OcrLine[] = [line("A", 50, 100, 10, 12)];
  for (let i = 0; i < 16; i++) lines.push(line(`ab${i}, 12`, 50, 122 + i * 14, 70, 12)); // heading + half a line: baselines drift off the other column
  for (let i = 0; i < 17; i++) lines.push(line(`cd${i}, 34`, 330, 100 + i * 14, 70, 12));
  assert.deepEqual(texts(orderLines(lines.slice().reverse())), lines.map((l) => l.text));
});

test("equal columns on one baseline grid stay a table: geometry cannot tell, the default reads across", () => {
  const left = names(20, "A");
  const right = names(20, "B");
  const lines: OcrLine[] = [];
  for (let i = 0; i < 20; i++) {
    lines.push(line(left[i]!, 50, 100 + i * 14, 70, 12));
    lines.push(line(right[i]!, 330, 100 + i * 14, 70, 12));
  }
  const out = texts(orderLines(lines.slice().reverse()));
  assert.deepEqual(out, lines.map((l) => l.text));
});

test("table columns of different formats are read across even when the rows are uneven", () => {
  const lines: OcrLine[] = [];
  for (let r = 0; r < 20; r++) {
    lines.push(line(`item${r}`, 50, 100 + r * 14, 70, 12));
    if (r % 3 !== 2) lines.push(line(`${r}.50`, 330, 100 + r * 14, 40, 12)); // a blank price on every third row
  }
  assert.deepEqual(texts(orderLines(lines.slice().reverse())), lines.map((l) => l.text));
});

test("a heading centred above narrow columns is read first", () => {
  const lines: OcrLine[] = [line("References Cited", 230, 40, 120, 18)];
  for (let i = 0; i < 20; i++) lines.push(line(`US 1,${100 + i}`, 50, 100 + i * 14, 60, 12));
  for (let i = 0; i < 15; i++) lines.push(line(`EP 2,${100 + i}`, 330, 107 + i * 14, 60, 12));
  assert.deepEqual(texts(orderLines(lines.slice().reverse())), lines.map((l) => l.text));
});

test("a lone heading is cut off at its own gap, even if a wider gap lies inside the columns", () => {
  const lines: OcrLine[] = [line("Index of names", 230, 40, 120, 18)];
  for (let i = 0; i < 12; i++) lines.push(line(`US 1,${100 + i}`, 50, 100 + i * 14 + (i > 5 ? 50 : 0), 60, 12));
  for (let i = 0; i < 12; i++) lines.push(line(`EP 2,${100 + i}`, 330, 107 + i * 14 + (i > 5 ? 50 : 0), 60, 12));
  const out = texts(orderLines(lines.slice().reverse()));
  assert.equal(out[0], "Index of names");
  assert.deepEqual(out.slice(1), lines.slice(1).map((l) => l.text));
});

// ---- tables with blank cells must never be taken for two lists (sparse columns are common)
const words5 = ["Power cable", "Housing", "Display unit", "Battery pack", "Fan"];
function tableLines(rows: number, cell: (r: number) => string | null, x = 300, w = 60): OcrLine[] {
  const lines: OcrLine[] = [];
  for (let r = 0; r < rows; r++) {
    lines.push(line(words5[r % 5]!, 50, 100 + r * 14, 80, 12));
    const c = cell(r);
    if (c !== null) lines.push(line(c, x, 100 + r * 14, w, 12));
  }
  return lines;
}
const readAcross = (lines: OcrLine[]) => assert.deepEqual(texts(orderLines(lines.slice().reverse())), lines.map((l) => l.text));

test("a table with a sparse remarks column of words is read across", () => {
  const remarks = new Map([[1, "Replaced"], [3, "Pending"], [4, "Checked"], [8, "Missing"], [9, "Worn"], [12, "Faulty"]]);
  readAcross(tableLines(14, (r) => remarks.get(r) ?? null));
});

test("a checklist with scattered marks is read across", () => {
  const marked = new Set([0, 2, 3, 5, 6, 7, 10, 11, 13]);
  readAcross(tableLines(14, (r) => (marked.has(r) ? "X" : null), 300, 8));
});

test("a ledger with alternating debit and credit cells is read across", () => {
  const lines: OcrLine[] = [];
  for (let r = 0; r < 16; r++) {
    lines.push(line(`${words5[r % 5]} order`, 50, 100 + r * 14, 90, 12));
    lines.push(line(`${r + 1},2${r}0.00`, r % 2 ? 250 : 330, 100 + r * 14, 60, 12));
  }
  readAcross(lines);
});

test("a table whose last rows have a blank cell in one column is read across", () => {
  readAcross(tableLines(18, (r) => (r < 13 ? ["Checked", "Pending", "Ordered"][r % 3]! : null)));
});

test("a table without any text on its items keeps the old behaviour (no list test)", () => {
  const lines: OrderLineLike[] = [];
  for (let i = 0; i < 20; i++) {
    lines.push({ ref: `a${i}`, x0: 50, y0: 100 + i * 14, x1: 120, y1: 112 + i * 14, words: 2 });
    lines.push({ ref: `b${i}`, x0: 330, y0: 100 + i * 14, x1: 400, y1: 112 + i * 14, words: 2 });
  }
  const out = orderItems(lines).map((i) => i.ref);
  assert.deepEqual(out.slice(0, 4), ["a0", "b0", "a1", "b1"]);
});
type OrderLineLike = OrderItem<string>;

test("a constant offset between the sides (residual tilt) does not turn a table into two lists", () => {
  const lines: OcrLine[] = [];
  for (let i = 0; i < 20; i++) {
    lines.push(line(`word${i}`, 50, 100 + i * 14, 60, 12));
    lines.push(line(`term${i}`, 330, 100 + i * 14 + 6, 60, 12)); // 6 px lower: over 0.4 of the row pitch
  }
  assert.deepEqual(texts(orderLines(lines.slice().reverse())), lines.map((l) => l.text));
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "../server.ts";
import { assetStore } from "./asset/store.ts";
import { assetOpSchema } from "./asset/op-schema.ts";
import { docStore } from "./store.ts";
import { pdfEditOpSchema } from "./touchup-ops.ts";
import {
  DESIGN_OP_ITEM_SCHEMA,
  DESIGN_OP_NAMES,
  TOUCHUP_OP_ITEM_SCHEMA,
  TOUCHUP_OP_NAMES,
  closestName,
  levenshtein,
  normalizeDesignInput,
  normalizeTouchupInput,
  normalizeUndoInput,
} from "./edit-contract.ts";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { DESIGN_GUIDE_MD, TOUCHUP_GUIDE_MD, OP_EXAMPLES } from "./model-guides.ts";

const server = createServer();
const client = new Client({ name: "edit-contract-test", version: "1" });
type Tool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
let tools: Tool[] = [];
before(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  tools = (await client.listTools()).tools;
});
after(async () => {
  await Promise.all([client.close(), server.close()]);
});
async function call(name: string, args: Record<string, unknown>, error = false): Promise<Record<string, any>> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text?: string }[])[0]?.text;
  assert.equal(!!res.isError, error, text);
  return (res.structuredContent ?? {}) as Record<string, any>;
}
async function design() {
  const r = await assetStore.createFromPdf(new Uint8Array(await readFile("test/fixtures/sample-onepager.pdf")), "demo.pdf");
  assert.ok(r.doc);
  return r.doc;
}
const walk = (node: unknown, visit: (n: Record<string, any>, path: string) => void, path = "") => {
  if (!node || typeof node !== "object") return;
  if (!Array.isArray(node)) visit(node as Record<string, any>, path);
  for (const [k, v] of Object.entries(node)) walk(v, visit, `${path}/${k}`);
};

// ── Published schema shape ─────────────────────────────────────────────────
test("tools/list stays compact and portable (no $ref, oneOf, anyOf, allOf or const)", () => {
  const bytes = Buffer.byteLength(JSON.stringify({ tools }));
  const visible = tools.filter(t => !(t._meta?.ui as { visibility?: string[] } | undefined)?.visibility?.includes("app"));
  assert.equal(visible.length, 16);
  console.log(`tools/list: ${bytes} bytes; model-visible: ${Buffer.byteLength(JSON.stringify({ tools: visible }))} bytes`);
  assert.ok(bytes <= 22000, `tools/list is ${bytes} bytes`);
  const text = JSON.stringify(tools);
  for (const keyword of ["$ref", "oneOf", "anyOf", "allOf", "const"]) {
    assert.equal(text.includes(`"${keyword}"`), false, keyword);
  }
  assert.equal(tools.length, 20);
});
test("all published objects are closed except chat attachments, which stay open for host metadata", () => {
  let fileObjects = 0;
  for (const t of tools) {
    walk(t.inputSchema, (node, path) => {
      if (node.type !== "object") return;
      if (node.format === "file") {
        // Hosts add their own keys (e.g. document_id) to attachments; those must never be rejected.
        fileObjects++;
        assert.equal(node.additionalProperties, true, `${t.name}${path} attachment must stay open`);
        return;
      }
      assert.equal(node.additionalProperties, false, `${t.name}${path} must be closed`);
    });
  }
  assert.ok(fileObjects >= 8, `expected attachment inputs, found ${fileObjects}`);
});
test("every tool carries all four annotation hints and is closed-world", () => {
  for (const t of tools) {
    const a = t.annotations as Record<string, unknown> | undefined;
    assert.ok(a, t.name);
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      assert.equal(typeof a[hint], "boolean", `${t.name}.${hint}`);
    }
    assert.equal(a.openWorldHint, false, t.name);
  }
});
test("published op enums match the internal schemas and unpublished fields are deliberate", () => {
  const publishedOps = (item: any) => item.properties.op.enum as string[];
  assert.deepEqual(publishedOps(DESIGN_OP_ITEM_SCHEMA), DESIGN_OP_NAMES);
  assert.deepEqual(publishedOps(TOUCHUP_OP_ITEM_SCHEMA), TOUCHUP_OP_NAMES);
  for (const t of tools.filter((t) => t.name.startsWith("apply_"))) {
    const published = (t.inputSchema as any).properties.ops.items.properties.op.enum as string[];
    assert.deepEqual(published, t.name === "apply_asset_edits" ? DESIGN_OP_NAMES : TOUCHUP_OP_NAMES);
  }
  const design = (DESIGN_OP_ITEM_SCHEMA as any).properties;
  const touchup = (TOUCHUP_OP_ITEM_SCHEMA as any).properties;
  assert.equal(design.style.properties.rotate.type, "number");
  assert.equal(design.style.properties.characterSpacing.type, "number");
  assert.equal(touchup.watermark.properties.angle.type, "number");
  // Fields the server accepts but the compact schema omits on purpose (documented in the guides).
  const unpublished: Record<string, Set<string>> = {
    design: new Set(["set_table.head", "set_table.body", "set_table.showHead", "set_table.repeatHead", "set_table.headWidthPercentages", "set_table.tableStyles", "set_table.headStyles", "set_table.bodyStyles", "set_table.columnStyles"]), // published under `table`
    touchup: new Set(),
  };
  for (const [mode, schema, item] of [["design", assetOpSchema, DESIGN_OP_ITEM_SCHEMA], ["touchup", pdfEditOpSchema, TOUCHUP_OP_ITEM_SCHEMA]] as const) {
    const props = new Set(Object.keys((item as any).properties));
    for (const option of (schema as any).options) {
      for (const key of Object.keys(option.shape)) {
        const id = `${option.shape.op.value}.${key}`;
        assert.ok(props.has(key) || unpublished[mode]!.has(id), `${mode} ${id} is neither published nor listed as unpublished`);
      }
    }
  }
});

test("guide requests and every operation validate against tools/list and runtime schemas", () => {
  for (const [toolName, guide, examples, normalize, schema] of [
    ["apply_asset_edits", DESIGN_GUIDE_MD, OP_EXAMPLES.design, normalizeDesignInput, assetOpSchema],
    ["apply_pdf_edits", TOUCHUP_GUIDE_MD, OP_EXAMPLES.touchup, normalizeTouchupInput, pdfEditOpSchema],
  ] as const) {
    const published = tools.find(t => t.name === toolName)!.inputSchema;
    const validate = new AjvJsonSchemaValidator().getValidator(published);
    const requests = [{ docId: "x", baseVersion: 1, ops: examples }];
    for (const [, lang, body] of guide.matchAll(/```(jsonl?)\n([\s\S]+?)\n```/g))
      requests.push(lang === "json" ? JSON.parse(body) : { docId: "x", baseVersion: 1, ops: body.split("\n").map(line => JSON.parse(line)) });
    for (const input of requests) {
      const check = validate(input);
      assert.ok(check.valid, check.errorMessage);
      const normalized = normalize(input);
      assert.ok("request" in normalized, JSON.stringify(normalized));
      for (const op of normalized.request.ops) schema.parse(op);
    }
    assert.equal(validate({ docId: "x", ops: [{ ...examples[0], unknownField: true }] }).valid, false);
  }
});

// ── Normalization ──────────────────────────────────────────────────────────
test("every OP_EXAMPLES entry passes the normalize → strict-validate pipeline", () => {
  assert.deepEqual(OP_EXAMPLES.design.map((o) => o.op).filter((o, i, a) => a.indexOf(o) === i).sort(), [...DESIGN_OP_NAMES].sort());
  assert.deepEqual(OP_EXAMPLES.touchup.map((o) => o.op).filter((o, i, a) => a.indexOf(o) === i).sort(), [...TOUCHUP_OP_NAMES].sort());
  const d = normalizeDesignInput({ docId: "x", baseVersion: 1, ops: OP_EXAMPLES.design });
  assert.ok("request" in d, JSON.stringify(d));
  assert.equal(d.request.ops.length, OP_EXAMPLES.design.length);
  const t = normalizeTouchupInput({ docId: "x", baseVersion: 1, ops: OP_EXAMPLES.touchup });
  assert.ok("request" in t, JSON.stringify(t));
  assert.equal(t.request.ops.length, OP_EXAMPLES.touchup.length);
});
test("version and docId aliases map to baseVersion and docId; undo too", () => {
  for (const key of ["version", "expectedVersion", "expectedRevision", "baseRevision", "base_version"]) {
    const r = normalizeDesignInput({ docId: "x", [key]: "3", ops: [{ op: "delete_page", page: 2 }] });
    assert.ok("request" in r, key);
    assert.equal(r.request.baseVersion, 3, key);
  }
  const r = normalizeTouchupInput({ document_id: "d", operations: [{ op: "delete_page", page: 1 }], dry_run: "true" });
  assert.ok("request" in r);
  assert.equal(r.request.docId, "d");
  assert.equal(r.request.dryRun, true);
  const u = normalizeUndoInput({ docId: "d", expectedRevision: 4, back: 2 });
  assert.ok("request" in u);
  assert.deepEqual(u.request, { docId: "d", baseVersion: 4, steps: 2 });
});
test("design op aliases: block/blockName, operation/type → op, nested component, bbox, colour, bg, style hoisting", () => {
  const r = normalizeDesignInput({
    docId: "x",
    ops: [
      { operation: "set_text", blockName: "p1-t1", content: "Hi" },
      { type: "edit_text", block_name: "p1-t1", text: "Hi" },
      { op: "add", component: { type: "text", page: 1, bbox: { x: 1, y: 2, width: 30, height: 8 }, text: "A", colour: "#112233", fontSize: 11, bg: "#ffffff" } },
      { op: "update_table_cell", block: "t", row: "2", column: "1", value: 5 },
    ],
  });
  assert.ok("request" in r, JSON.stringify(r));
  const [a, b, add, move] = r.request.ops as any[];
  assert.deepEqual([a.op, a.block, a.text], ["set_text", "p1-t1", "Hi"]);
  assert.deepEqual([b.op, b.block], ["set_text", "p1-t1"]);
  assert.equal(add.op, "add_block");
  assert.deepEqual([add.x, add.y, add.width, add.height], [1, 2, 30, 8]);
  assert.equal(add.style.color ?? add.style.fontColor, "#112233");
  assert.equal(add.style.fontSize, 11);
  assert.equal(add.style.backgroundColor, "#ffffff");
  assert.deepEqual([move.row, move.column, move.value], [2, 1, "5"]);
});
test("touch-up aliases: colour, bg → background, id aliases, bbox, single op, JSON-string ops, numeric strings", () => {
  const r = normalizeTouchupInput({
    docId: "x",
    ops: [{ op: "add", type: "rect", page: "1", bbox: { x: 10, y: 20, width: 50, height: 30 }, colour: "#ff0000", bg: "#00ff00" }],
  });
  assert.ok("request" in r, JSON.stringify(r));
  const op = r.request.ops[0] as any;
  assert.equal(op.op, "add_component");
  assert.equal(op.page, 1);
  assert.deepEqual([op.x, op.y, op.width, op.height], [10, 20, 50, 30]);
  assert.equal(op.color, "#ff0000");
  assert.equal(op.background, "#00ff00");
  const single = normalizeTouchupInput({ docId: "x", ops: { op: "delete_component", componentId: "c1" } });
  assert.ok("request" in single && (single.request.ops[0] as any).id === "c1");
  const str = normalizeTouchupInput({ docId: "x", ops: JSON.stringify([{ op: "delete_page", page: 2 }]) });
  assert.ok("request" in str && str.request.ops.length === 1);
  const clear = normalizeTouchupInput({ docId: "x", ops: [{ op: "set_watermark", clear: true }] });
  assert.ok("request" in clear, JSON.stringify(clear));
});
test("unknown names are rejected with a structured 'Did you mean' payload", () => {
  const topKey = normalizeDesignInput({ docId: "x", baseVerion: 1, ops: [{ op: "delete_page", page: 1 }] });
  assert.ok("issue" in topKey);
  assert.equal(topKey.issue.field, "baseVerion");
  assert.equal(topKey.issue.suggestion, "baseVersion");
  const op = normalizeDesignInput({ docId: "x", ops: [{ op: "replace_txt", find: "a", replace: "b" }] });
  assert.ok("issue" in op);
  assert.equal(op.issue.opIndex, 0);
  assert.equal(op.issue.suggestion, "replace_text");
  assert.ok(op.issue.validValues?.includes("replace_text"));
  assert.ok(op.issue.example);
  const field = normalizeTouchupInput({ docId: "x", ops: [{ op: "delete_page", page: 1 }, { op: "rewrite_text", query: "a", text: "b", pag: 1 }] });
  assert.ok("issue" in field);
  assert.equal(field.issue.opIndex, 1);
  assert.equal(field.issue.suggestion, "page");
  assert.ok(field.issue.validValues?.includes("query"));
  const nested = normalizeDesignInput({ docId: "x", ops: [{ op: "set_style", block: "p1-t1", style: { fontSise: 12 } }] });
  assert.ok("issue" in nested);
  assert.match(nested.issue.field, /style/);
  assert.equal(nested.issue.suggestion, "fontSize");
  const missing = normalizeDesignInput({ docId: "x", ops: [{ op: "set_text", block: "p1-t1" }] });
  assert.ok("issue" in missing);
  assert.match(missing.issue.field, /text/);
});
test("levenshtein and closestName helpers", () => {
  assert.equal(levenshtein("kitten", "sitting"), 3);
  assert.equal(closestName("baseVerion", ["docId", "baseVersion", "ops"]), "baseVersion");
  assert.equal(closestName("zzzzzzzz", ["docId", "ops"]), undefined);
});

// ── End to end through the MCP client ──────────────────────────────────────
test("unknown fields reject the whole call without saving, with invalid_args", async () => {
  const doc = await design();
  for (const args of [
    { docId: doc.id, baseVersion: 1, opps: [] },
    { docId: doc.id, baseVersion: 1, ops: [{ op: "set_text", block: "p1-t1", text: "x", colorr: "#fff" }] },
    { docId: doc.id, baseVersion: 1, ops: [{ op: "set_tex", block: "p1-t1", text: "x" }] },
  ]) {
    const r = await call("apply_asset_edits", args as Record<string, unknown>, true);
    assert.equal(r.code, "invalid_args");
    assert.ok(r.hint);
  }
  assert.equal(assetStore.get(doc.id!)!.version, 1);
  const undo = await call("undo_pdf", { docId: doc.id, baseVersion: 1, stepz: 1 }, true);
  assert.equal(undo.code, "invalid_args");
});
test("Design: every operation runs end to end, including aliased input", async () => {
  const doc = await design();
  const docId = doc.id!;
  let version = 1;
  const apply = async (ops: unknown[], extra: Record<string, unknown> = {}) => {
    const r = await call("apply_asset_edits", { docId, baseVersion: version, ops, ...extra });
    assert.ok(r.results.every((x: any) => x.ok), JSON.stringify(r.results));
    version = r.version;
    return r;
  };
  await apply([
    { op: "replace_text", find: "100.000", replace: "99.000", all: true },
    { op: "set_text", block: "p1-t1", text: "Neu gedacht", autoFit: "shrink_font" },
    { op: "set_style", block: "p1-t2", style: { fontSize: 9, fontColor: "#222222", alignment: "left" } },
    { op: "set_link", block: "p1-t3", link: "https://example.com" },
    { op: "move", block: "p1-t4", dy: 2 },
    { op: "resize", block: "p1-t4", width: 170 },
    { op: "add_block", page: 1, type: "text", x: 15, y: 250, width: 90, height: 8, text: "Gültig bis 31. März", style: { fontSize: 9 } },
    { op: "add_block", page: 1, type: "table", x: 15, y: 200, width: 120, height: 30, table: { head: ["Plan", "Preis"], body: [["Basic", "9"], ["Plus", "24"]] } },
  ]);
  const tableName = (await call("get_asset", { docId, blockTypes: ["table"] })).pages[0].blocks[0]?.name as string | undefined;
  assert.ok(tableName, "table block created");
  await apply([
    { op: "update_table_cell", block: tableName, row: 2, column: 2, value: "26" },
    { op: "add_table_row", block: tableName, values: ["Pro", "49"] },
    { op: "delete_table_row", block: tableName, row: 1 },
    { op: "set_table", block: tableName, table: { headStyles: { backgroundColor: "#e8eef7", fontColor: "#10243f" } } },
    { op: "duplicate_block", block: "p1-t4", name: "note-copy", dy: 10 },
    { op: "align", blocks: ["p1-t5", "p1-t6"], alignment: "left" },
    { op: "distribute", blocks: ["p1-t5", "p1-t6", "p1-t7"], axis: "vertical" },
    { op: "reorder_block", block: "p1-t5", order: "front" },
    { op: "delete_block", block: "note-copy" },
  ]);
  await apply([
    { op: "add_page", afterPage: 1, width: 210, height: 297 },
    { op: "duplicate_page", page: 1 },
    { op: "move_page", page: 3, toPage: 1 },
    { op: "delete_page", page: 3 },
  ]);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64").toString("base64");
  await apply([{ op: "set_image", block: "p1-img1", image: 0 }], { images: [{ fileName: "px.png", mimeType: "image/png", base64: png }] });
  // aliases: expectedRevision, operations, blockName, replace_with
  const aliased = await call("apply_asset_edits", {
    docId,
    expectedRevision: version,
    operations: [{ operation: "edit_text", blockName: "p1-t1", content: "Alias works" }],
  });
  assert.equal(aliased.version, version + 1);
  const dry = await call("apply_asset_edits", { docId, ops: [{ op: "set_text", block: "p1-t1", text: "Nope" }], dryRun: true });
  assert.equal(dry.changed, false);
});
test("Touch-up: every operation runs end to end, including aliased input", async () => {
  const doc = docStore.createBlank();
  const docId = doc.id!;
  let version = 1;
  const apply = async (ops: unknown[], extra: Record<string, unknown> = {}) => {
    const r = await call("apply_pdf_edits", { docId, baseVersion: version, ops, ...extra });
    assert.ok(r.results.every((x: any) => x.ok), JSON.stringify(r.results));
    version = r.version;
    return r;
  };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64").toString("base64");
  let r = await apply(
    [
      { op: "add_component", page: 1, type: "text", x: 72, y: 100, width: 220, height: 24, text: "Approved", fontSize: 14, color: "#0b6b2e" },
      { op: "add_component", page: 1, type: "rect", x: 72, y: 140, width: 100, height: 40, background: "#eeeeee", border: "1px solid #999999" },
      { op: "add_component", page: 1, type: "arrow", x: 72, y: 200, x2: 200, y2: 240, color: "#cc0000", strokeWidth: 2 },
      { op: "add_component", page: 1, type: "barcode", x: 72, y: 260, width: 120, height: 60, barcodeFormat: "code128", barcodeValue: "ABC-123" },
      { op: "add_component", page: 1, type: "image", role: "signature", x: 300, y: 600, width: 140, height: 50, image: 0 },
    ],
    { images: [{ fileName: "sig.png", mimeType: "image/png", base64: png }] },
  );
  const ids: string[] = r.pages[0].components.map((c: any) => c.id);
  assert.ok(ids.length >= 5);
  r = await apply([
    { op: "update_component", id: ids[0], x: 80, text: "Approved ✓" },
    { op: "duplicate_component", id: ids[1], dx: 0, dy: 60 },
    { op: "reorder_component", id: ids[1], order: "front" },
    { op: "delete_component", id: ids[2] },
    { op: "set_watermark", watermark: { text: "DRAFT", opacity: 0.15 } },
    { op: "set_metadata", metadata: { title: "Test", author: "Team" } },
    { op: "set_header_footer", headerFooter: { footerCenter: "Confidential", pageNumbers: true } },
    { op: "set_form_values", values: { name: "Ada" } },
    { op: "set_flatten_forms", flatten: true },
    { op: "add_page", afterPage: 1 },
    { op: "rotate_page", page: 2, by: 90 },
    { op: "crop_page", page: 1, cropBox: { x: 10, y: 10, width: 500, height: 700 } },
    { op: "move_page", page: 2, toPage: 1 },
  ]);
  await apply([
    { op: "set_watermark", clear: true },
    { op: "set_header_footer", clear: true },
    { op: "crop_page", page: 1, clear: true },
    { op: "delete_page", page: 2 },
  ]);
  // Text-anchored ops need real text: build a one-line PDF.
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const src = await PDFDocument.create();
  const page = src.addPage([400, 500]);
  page.drawText("Invoice 1001 total due on request", { x: 40, y: 400, size: 14, font: await src.embedFont(StandardFonts.Helvetica) });
  const text = await docStore.createFromPdf(await src.save(), "t.pdf", "user");
  const textId = text.id!;
  const t = await call("apply_pdf_edits", {
    docId: textId,
    version: 1,
    operations: [
      { op: "rewrite_text", page: 1, query: "1001", text: "1002" },
      { op: "highlight_text", page: 1, query: "total due", colour: "#fff176" },
      { op: "link_text", page: 1, query: "Invoice", link: "https://example.com" },
      { op: "redact_text", page: 1, query: "request" },
    ],
  });
  assert.ok(t.results.every((x: any) => x.ok), JSON.stringify(t.results));
  const undone = await call("undo_pdf", { docId: textId, expectedVersion: t.version, back: 1 });
  assert.equal(undone.version, t.version + 1);
});

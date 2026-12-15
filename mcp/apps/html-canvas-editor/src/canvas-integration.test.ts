import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { build } from "vite";
import { createServer } from "../server.ts";
import { noisePng } from "../tests/fixtures/noise-png.ts";
import { sampleGuide } from "../tests/fixtures/sample-guide.ts";
import { closeBlockCompiler } from "./block-compiler.ts";
import { fitResult, resultBytes, RESULT_BUDGET_BYTES } from "./mcp-budget.ts";
import { applyCanvasPatch, patchOpsSchema, type PatchOp } from "./patch.ts";
import { inheritedStyleFor, normalizePatchInput, patchResult, prepareBlocks, UNPUBLISHED_OP_FIELDS } from "./patch-contract.ts";
import { OP_EXAMPLES } from "./model-guides.ts";
import { findChromiumExecutable } from "./pdf.ts";
import { deckStore } from "./store.ts";
import { defaultComponent, emptyDeck, emptySlide, type Deck } from "./types.ts";

const hasChromium = (() => { try { return Boolean(findChromiumExecutable()); } catch { return false; } })();
const browserOnly = { skip: hasChromium ? false : "Chromium not installed" };
const PNG = "89504e470d0a1a0a";

before(async () => {
  if (hasChromium && !existsSync("dist/block-compiler.iife.js")) {
    await build({ configFile: "vite.config.block-compiler.ts", logLevel: "silent" });
  }
});
after(closeBlockCompiler);

async function connect(t: TestContext) {
  const server = createServer();
  const client = new Client({ name: "canvas-tests", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await Promise.all([server.close(), client.close()]); });
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  return { client, call };
}
const sc = (result: { structuredContent?: Record<string, unknown> }) => result.structuredContent as Record<string, any>;
const sampleCanvas = () => deckStore.create(sampleGuide(), "user");

test("patch normalizes both region shapes for replacement, deletion and bulk selectors", () => {
  const rect = { x: -5, y: 30, width: 25, height: 40 };
  const bounds = { minX: -5, maxX: 20, minY: 30, maxY: 70 };
  const find = { op: "find_replace", find: "old", replace: "new" };
  const remove = { op: "delete_elements" };
  const bulk = { op: "bulk_update", set: { color: "red" } };
  const normalized = normalizePatchInput({ ops: [
    { ...find, region: bounds }, { ...remove, region: rect }, { ...bulk, where: { region: rect } },
    { ...find, region: rect }, { ...remove, region: { minY: 30 } },
  ] });
  assert.ok("request" in normalized);
  assert.deepEqual(patchOpsSchema.parse(normalized.request.ops), [
    { ...find, region: rect }, { ...remove, region: bounds }, { ...bulk, where: { region: bounds } },
    { ...find, region: rect }, { ...remove, region: { minY: 30 } },
  ]);
});

// ── Step 2: compact discovery schema ─────────────────────────────────────────
/** Minimal validator for the portable JSON Schema subset the published schema uses. */
function validate(schema: any, value: unknown, path: string): string[] {
  const type = schema.type;
  const fail = (m: string) => [`${path}: ${m}`];
  if (type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return fail("expected object");
    const errors: string[] = [];
    for (const key of schema.required ?? []) if (!(key in (value as object))) errors.push(`${path}.${key}: required`);
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (!schema.properties?.[key]) { if (schema.additionalProperties === false) errors.push(`${path}.${key}: not allowed`); continue; }
      errors.push(...validate(schema.properties[key], child, `${path}.${key}`));
    }
    return errors;
  }
  if (type === "array") {
    if (!Array.isArray(value)) return fail("expected array");
    return value.flatMap((item, i) => validate(schema.items ?? {}, item, `${path}[${i}]`));
  }
  if (type === "integer" ? !Number.isInteger(value) : type && typeof value !== type) return fail(`expected ${type}`);
  if (schema.enum && !schema.enum.includes(value)) return fail(`${JSON.stringify(value)} not in enum`);
  return [];
}

test("published patch_canvas schema is strictly closed, typed and in sync with the validator", async t => {
  const { client } = await connect(t);
  const schema = (await client.listTools()).tools.find(tool => tool.name === "patch_canvas")!.inputSchema as any;
  // Every object that declares properties is closed; nothing is free-form.
  const open: string[] = [];
  const walk = (node: any, path: string) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "object") {
      if (!node.properties || node.additionalProperties !== false) open.push(path);
      for (const [key, child] of Object.entries(node.properties ?? {})) walk(child, `${path}.${key}`);
    }
    if (node.items) walk(node.items, `${path}[]`);
  };
  walk(schema, "$");
  assert.deepEqual(open, []);
  const item = schema.properties.ops.items;
  assert.equal(item.additionalProperties, false);
  for (const key of ["place", "selector", "set", "style", "where", "region", "replaceText", "interaction"]) {
    assert.equal(item.properties[key].additionalProperties, false, key);
    assert.ok(Object.keys(item.properties[key].properties).length > 1, key);
  }
  for (const region of [{ x: 5, y: 10, width: 15, height: 20 }, { minX: 5, maxX: 20, minY: 10, maxY: 30 }]) {
    assert.deepEqual(validate(item, { op: "bulk_update", where: { region }, set: { color: "red" } }, "$"), []);
  }
  // Every field the server accepts is published, or deliberately listed as unpublished.
  const options = (patchOpsSchema.element as unknown as { options: Array<{ shape: Record<string, unknown> }> }).options;
  const accepted = new Set(options.flatMap(o => Object.keys(o.shape)));
  const missing = [...accepted].filter(k => !item.properties[k] && !UNPUBLISHED_OP_FIELDS.has(k));
  assert.deepEqual(missing, []);
  for (const key of Object.keys(item.properties)) assert.ok(accepted.has(key), `${key} is published but not accepted`);
  // Every published field has a type and the documented examples validate against the published schema.
  for (const [key, prop] of Object.entries<any>(item.properties)) assert.ok(prop.type, `${key} needs a type`);
  for (const example of OP_EXAMPLES) assert.deepEqual(validate(item, example, "$"), [], JSON.stringify(example));
  const request = { deckId: "deck-12345", expectedRevision: 3, ops: OP_EXAMPLES };
  assert.deepEqual(validate(schema, request, "$"), []);
  // Strict validators now reject typos and wrong types that the old free-form objects let through.
  assert.match(validate(schema, { ...request, bogus: 1 }, "$").join(), /bogus: not allowed/);
  assert.match(validate(schema, { deckId: "d", ops: [{ op: "add_element", place: { relativeTo: "a", position: "right_of", gapp: 1 } }] }, "$").join(), /gapp: not allowed/);
  assert.match(validate(schema, { deckId: "d", ops: [{ op: "update_element", id: "a", set: { colour: "#fff" } }] }, "$").join(), /colour: not allowed/);
  assert.match(validate(schema, { deckId: "d", ops: [{ op: "update_element", id: "a", style: { fontSize: "big" } }] }, "$").join(), /expected number/);
  assert.match(validate(schema, { deckId: "d", ops: [{ op: "update_element", id: "a", selector: { txt: "x" } }] }, "$").join(), /txt: not allowed/);
});

test("patch_canvas publishes a compact, portable schema without internal fields", async t => {
  const { client } = await connect(t);
  const { tools } = await client.listTools();
  const schema = tools.find(tool => tool.name === "patch_canvas")!.inputSchema;
  const json = JSON.stringify(schema);
  t.diagnostic(`patch_canvas.inputSchema: ${json.length} chars ≈ ${Math.ceil(json.length / 4)} tokens`);
  assert.ok(json.length < 10_000, `${json.length} chars`);
  assert.ok(Math.ceil(json.length / 4) < 2_500);
  assert.doesNotMatch(json, /compiledBlock/);
  // Strict-validator friendly: no refs, combinators, const or tuple items.
  assert.doesNotMatch(json, /"\$ref"|"oneOf"|"anyOf"|"allOf"|"const"|"prefixItems"|"\$defs"/);
  assert.deepEqual(schema.required, ["deckId", "ops"]);
  assert.equal((schema as { additionalProperties?: unknown }).additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties!).sort(), ["deckId", "dryRun", "expectedRevision", "ops", "preview", "slideIndex", "summary"]);
  for (const name of ["read_canvas", "update_canvas", "snapshot_canvas", "undo_canvas"]) {
    const s = tools.find(tool => tool.name === name)!.inputSchema;
    assert.ok(s.required?.includes("deckId"), name);
    assert.ok(JSON.stringify(s).length < 6_000, name);
  }
  assert.deepEqual(tools.find(tool => tool.name === "undo_canvas")!.inputSchema.required, ["deckId", "expectedRevision"]);
});

test("unknown top-level parameters are rejected with a named field; aliases self-heal", async t => {
  const { call } = await connect(t);
  const deck = sampleCanvas();
  const typo = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, dryRunn: true, ops: [{ op: "move_element", id: "start", dx: 1 }] });
  assert.equal(typo.isError, true);
  assert.equal(sc(typo).code, "invalid_input");
  assert.equal(sc(typo).field, "dryRunn");
  assert.match(sc(typo).retryHint, /Did you mean "dryRun"/);
  assert.equal(deckStore.get(deck.id!)!.revision, 1);

  const healed = await call("patch_canvas", { deck_id: deck.id, revision: 1,
    operations: [{ op: "update", componentId: "next", content: "Start here" }, { op: "update_element", id: "detail", styles: { color: "#163b61" } }] });
  assert.ok(!healed.isError, JSON.stringify(healed.content));
  assert.equal(sc(healed).revision, 2);
  assert.ok((sc(healed).normalized as string[]).some(n => /componentId → id/.test(n)));
  const layers = deckStore.get(deck.id!)!.slides[0].components;
  assert.equal(layers.find(c => c.id === "next")!.text, "Start here");
  assert.equal(layers.find(c => c.id === "detail")!.color, "#163b61");
});

test("invalid ops name the exact field with a valid example", async t => {
  const { call } = await connect(t);
  const deck = sampleCanvas();
  const position = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1,
    ops: [{ op: "add_element", kind: "button", text: "Go", place: { relativeTo: "start", position: "rightof" } }] });
  assert.equal(sc(position).code, "invalid_operation");
  assert.equal(sc(position).field, "ops[0].place.position");
  assert.match(sc(position).message, /right_of/);
  assert.equal(patchOpsSchema.parse([sc(position).example])[0].op, "add_element");
  const colour = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, ops: [{ op: "update_element", id: "next", colour: "red" }] });
  assert.equal(sc(colour).field, "ops[0].colour");
  assert.match(sc(colour).message, /did you mean "color"\? put it inside set/);
  const opName = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, ops: [{ op: "update_elemnt", id: "next" }] });
  assert.equal(sc(opName).field, "ops[0].op");
  assert.match(sc(opName).message, /Did you mean "update_element"/);
});

test("target errors suggest candidates from the target page first", async t => {
  const { call } = await connect(t);
  const input = sampleGuide();
  input.slides.push({ ...emptySlide("Two"), components: [{ ...defaultComponent("text", 10, 10), id: "headline-two", text: "Second headline" }] });
  const deck = deckStore.create(input, "user");
  const result = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, ops: [{ op: "move_element", slideIndex: 1, id: "headlin", dx: 4 }] });
  assert.equal(sc(result).code, "target_error");
  assert.equal(sc(result).slideIndex, 1);
  const candidates = sc(result).candidates as Array<{ id: string; slideIndex: number }>;
  assert.equal(candidates[0].id, "headline-two");
  assert.ok(candidates.every(c => c.slideIndex === 1));
});

// ── Step 3: strict targeting and optimistic locking ─────────────────────────
test("every existing-canvas tool requires an explicit deckId and never leaks the latest canvas", async t => {
  const { call } = await connect(t);
  const other = deckStore.create(sampleGuide(), "user"); // someone else's most recent canvas
  const calls: Array<[string, Record<string, unknown>]> = [
    ["read_canvas", {}],
    ["patch_canvas", { expectedRevision: 1, ops: [{ op: "move_element", id: "start", dx: 1 }] }],
    ["update_canvas", { expectedRevision: 1, title: "Hijack" }],
    ["snapshot_canvas", {}],
    ["undo_canvas", { expectedRevision: 1 }],
    ["export_slides_pdf", {}],
  ];
  for (const [name, args] of calls) {
    const result = await call(name, args);
    assert.equal(result.isError, true, name);
    assert.equal(sc(result).code, "missing_deck_id", name);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(other.id!), name);
    const unknown = await call(name, { ...args, deckId: "0123456789abcdef0123456789abcdef" });
    assert.equal(sc(unknown).code, "unknown_deck", name);
  }
  assert.strictEqual(deckStore.get(other.id!), other);
});

test("mutating calls require and enforce expectedRevision; dryRun never mutates", async t => {
  const { call } = await connect(t);
  const deck = sampleCanvas();
  const events: Deck[] = [];
  t.after(deckStore.subscribe(deck.id!, d => events.push(d)));
  const ops = [{ op: "move_element", id: "start", dx: 10 }];
  for (const [name, args] of [["patch_canvas", { ops }], ["update_canvas", { title: "New" }], ["undo_canvas", {}]] as const) {
    const missing = await call(name, { deckId: deck.id, ...args });
    assert.equal(sc(missing).code, "missing_expected_revision", name);
    assert.equal(sc(missing).currentRevision, 1);
    assert.match(sc(missing).retryHint, /expectedRevision/);
    const stale = await call(name, { deckId: deck.id, expectedRevision: 7, ...args });
    assert.equal(sc(stale).code, "revision_conflict", name);
    assert.equal(sc(stale).currentRevision, 1);
    assert.match(sc(stale).retryHint, /expectedRevision=1/);
  }
  const dry = await call("patch_canvas", { deckId: deck.id, dryRun: true, ops: [...ops,
    { op: "add_element", id: "visit", kind: "button", text: "Visit", matchStyleFrom: "start", place: { relativeTo: "start", position: "below" } }] });
  assert.ok(!dry.isError, JSON.stringify(dry.content));
  assert.equal(sc(dry).dryRun, true);
  assert.equal(sc(dry).revision, 1);
  assert.equal(sc(dry).affectedCount, 2);
  assert.deepEqual(new Set(sc(dry).editedLayerIds), new Set(["start", "visit"]));
  assert.equal(sc(dry).placements[0].requested, "below");
  assert.ok(Array.isArray(sc(dry).warnings) && Array.isArray(sc(dry).overlaps));
  assert.match(JSON.stringify(dry.content), /DRY RUN/);
  assert.strictEqual(deckStore.get(deck.id!), deck);
  assert.equal(events.length, 0);
  const staleDry = await call("patch_canvas", { deckId: deck.id, dryRun: true, expectedRevision: 0, ops });
  assert.equal(sc(staleDry).code, "revision_conflict");

  const noOp = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, ops: [{ op: "find_replace", find: "zzz-missing", replace: "x" }] });
  assert.equal(sc(noOp).noOp, true);
  assert.equal(deckStore.get(deck.id!)!.revision, 1);
  const applied = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, summary: "Nudged Start", ops });
  assert.equal(sc(applied).revision, 2);
  assert.equal(sc(applied).summary, "Nudged Start");
  assert.equal(events.length, 1);
  const updated = await call("update_canvas", { deckId: deck.id, expectedRevision: 2, title: "Renamed" });
  assert.ok(!updated.isError);
  assert.equal(deckStore.get(deck.id!)!.title, "Renamed");
});

test("dryRun with preview returns a picture of the simulated result", browserOnly, async t => {
  const { call } = await connect(t);
  const deck = sampleCanvas();
  const result = await call("patch_canvas", { deckId: deck.id, dryRun: true, preview: true,
    ops: [{ op: "update_element", id: "next", text: "Preview me" }] });
  assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 400));
  const image = result.content.find(c => c.type === "image") as { data: string; mimeType: string };
  assert.equal(image.mimeType, "image/png");
  assert.equal(Buffer.from(image.data, "base64").subarray(0, 8).toString("hex"), PNG);
  assert.equal(sc(result).preview.revision, 1);
  assert.strictEqual(deckStore.get(deck.id!), deck);
});

// ── Step 4: snapshot, undo, compilation, budget ─────────────────────────────
test("snapshot_canvas returns a real PNG plus overflow, contrast and bounds diagnostics", browserOnly, async t => {
  const { call } = await connect(t);
  const input = emptyDeck("Snapshot");
  input.width = 1000; input.height = 600; input.mode = "slide";
  input.slides[0].background = "#ffffff";
  input.slides[0].components = [
    { ...defaultComponent("text", 40, 40), id: "faint", text: "Barely visible", width: 300, height: 40, fontSize: 24, color: "#f4f4f4" },
    { ...defaultComponent("text", 40, 120), id: "squeezed", text: "This sentence is far too long for its tiny box ".repeat(4), width: 120, height: 20, fontSize: 18, color: "#111", whiteSpace: "nowrap" },
    { ...defaultComponent("container", 900, 500), id: "offpage", width: 300, height: 200, background: "#08f" },
  ];
  const deck = deckStore.create(input, "user");
  const full = await call("snapshot_canvas", { deckId: deck.id });
  assert.ok(!full.isError, JSON.stringify(full.content).slice(0, 400));
  const image = full.content.find(c => c.type === "image") as { data: string; mimeType: string };
  assert.equal(image.mimeType, "image/png");
  assert.equal(Buffer.from(image.data, "base64").subarray(0, 8).toString("hex"), PNG);
  const d = sc(full).diagnostics;
  t.diagnostic(JSON.stringify(d.counts));
  assert.ok(d.lowContrast.some((c: { id: string }) => c.id === "faint"));
  assert.ok(d.outOfBounds.some((c: { id: string }) => c.id === "offpage"));
  assert.ok(d.overflows.some((c: { id: string }) => c.id === "squeezed"));
  assert.deepEqual(sc(full).dimensions, { width: 1000, height: 600 });
  assert.equal(sc(full).revision, 1);
  assert.match(JSON.stringify(full.content), /low contrast/);
  assert.ok(resultBytes(full as never) < RESULT_BUDGET_BYTES);
  const component = await call("snapshot_canvas", { deckId: deck.id, componentId: "faint", maxWidth: 400 });
  assert.equal(sc(component).mode, "component");
  assert.ok(sc(component).image.width <= 400);
  const region = await call("snapshot_canvas", { deckId: deck.id, region: { x: 0, y: 0, width: 500, height: 300 } });
  assert.deepEqual(sc(region).image.clip, { x: 0, y: 0, w: 500, h: 300 });
  const missing = await call("snapshot_canvas", { deckId: deck.id, componentId: "nope" });
  assert.equal(sc(missing).code, "target_error");
  assert.strictEqual(deckStore.get(deck.id!), deck);
});

test("snapshot_canvas on a tall photo-heavy multi-section page stays under 300 KB serialized", browserOnly, async t => {
  const { call } = await connect(t);
  const input = emptyDeck("Tall report");
  input.width = 1200; input.height = 6000; input.mode = "free";
  const png = noisePng(700);
  input.slides[0].components = Array.from({ length: 6 }, (_, i) =>
    ({ ...defaultComponent("image", 100, 100 + i * 950), id: `photo-${i}`, width: 1000, height: 900, src: png }));
  const deck = deckStore.create(input, "user");
  const result = await call("snapshot_canvas", { deckId: deck.id });
  assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 400));
  const serialized = Buffer.byteLength(JSON.stringify(result));
  t.diagnostic(`tall snapshot_canvas serialized payload: ${serialized} bytes`);
  assert.ok(serialized < 300_000, `${serialized} bytes`);
  assert.ok(resultBytes(result as never) < RESULT_BUDGET_BYTES);
  const image = sc(result).image;
  assert.ok(image.imageBytes <= 180_000 && image.reducedToFit === true);
  assert.equal(image.clippedHeight, 6000);
  assert.match(JSON.stringify(result.content), /Picture: (PNG|JPEG), \d+ bytes, scale/);
});

test("undo_canvas rolls back monotonically and notifies the live editor", async t => {
  const { call } = await connect(t);
  const deck = sampleCanvas();
  const events: Deck[] = [];
  t.after(deckStore.subscribe(deck.id!, d => events.push(d)));
  await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, ops: [{ op: "update_element", id: "next", text: "Two" }] });
  await call("patch_canvas", { deckId: deck.id, expectedRevision: 2, ops: [{ op: "update_element", id: "next", text: "Three" }] });
  const undo = await call("undo_canvas", { deckId: deck.id, expectedRevision: 3 });
  assert.ok(!undo.isError, JSON.stringify(undo.content));
  assert.equal(sc(undo).revision, 4);
  assert.equal(sc(undo).restoredFromRevision, 2);
  assert.ok((sc(undo).history as Array<{ revision: number }>).some(h => h.revision === 1));
  const now = deckStore.get(deck.id!)!;
  assert.equal(now.revision, 4);
  assert.equal(now.slides[0].components.find(c => c.id === "next")!.text, "Two");
  assert.deepEqual(events.map(e => e.revision), [2, 3, 4]);
  const original = await call("undo_canvas", { deckId: deck.id, expectedRevision: 4, targetRevision: 1 });
  assert.equal(sc(original).revision, 5);
  assert.equal(deckStore.get(deck.id!)!.slides[0].components.find(c => c.id === "next")!.text, "Before you start");
  const unavailable = await call("undo_canvas", { deckId: deck.id, expectedRevision: 5, targetRevision: 99 });
  assert.equal(sc(unavailable).code, "rollback_unavailable");
  assert.ok((sc(unavailable).availableRevisions as number[]).includes(4));
  const stale = await call("undo_canvas", { deckId: deck.id, expectedRevision: 3 });
  assert.equal(sc(stale).code, "revision_conflict");
  assert.equal(sc(stale).currentRevision, 5);
});

function themedDeck() {
  const input = sampleGuide();
  input.fontCss = ":root{--brand:#c0ffee;--ink:#14213d}";
  input.slides[0].components.push({ ...defaultComponent("container", 0, 330), id: "feat-bg", width: 1000, height: 200, groupId: "features", background: "#f5f5f5" },
    { ...defaultComponent("text", 40, 360), id: "feat-title", text: "Features", groupId: "features" });
  return deckStore.create(input, "user");
}

test("inherited style carries sanitized theme variables, fonts and colours", () => {
  const deck = themedDeck();
  const style = inheritedStyleFor({ ...deck, fontCss: deck.fontCss + ";--evil: url(javascript:alert(1));--x:{}" }, 0);
  assert.equal(style.cssVariables?.["--brand"], "#c0ffee");
  assert.equal(style.cssVariables?.["--evil"], undefined);
  assert.ok(style.color && style.fontFamily);
});

test("insert_section and replace_section compile in Chromium with inherited theme and report provenance", browserOnly, async t => {
  const { call } = await connect(t);
  const deck = themedDeck();
  const inserted = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, ops: [
    { op: "insert_section", below: "hero", html: "<section style='padding:24px;background:var(--brand)'><h2 style='color:var(--ink)'>Pricing</h2><p>Plans</p></section>" },
  ] });
  assert.ok(!inserted.isError, JSON.stringify(inserted.content).slice(0, 600));
  assert.deepEqual((sc(inserted).compiler as Array<{ op: string; compiler: string }>).map(c => [c.op, c.compiler]), [["insert_section", "chromium"]]);
  assert.match(JSON.stringify(inserted.content), /HTML layout: ops\[0\] chromium/);
  const after = deckStore.get(deck.id!)!.slides[0].components;
  const created = after.filter(c => (sc(inserted).results[0].created as string[]).includes(c.id));
  assert.ok(created.some(c => /c0ffee|192,\s*255,\s*238/i.test(c.background ?? "")), JSON.stringify(created.map(c => c.background)));
  assert.ok(created.some(c => /14213d|20,\s*33,\s*61/i.test(c.color ?? "")));
  assert.ok(after.find(c => c.id === "feat-title")!.y > 360, "following content moved down");
  const replaced = await call("patch_canvas", { deckId: deck.id, expectedRevision: 2, ops: [
    { op: "replace_section", groupId: "features", html: "<section style='padding:16px'><h2>New features</h2></section>" },
  ] });
  assert.ok(!replaced.isError, JSON.stringify(replaced.content).slice(0, 600));
  assert.equal(sc(replaced).compiler[0].compiler, "chromium");
  assert.ok(!deckStore.get(deck.id!)!.slides[0].components.some(c => c.id === "feat-title"));
  assert.equal(typeof sc(replaced).compiler[0].elapsedMs, "number");
});

test("a user edit during HTML compilation is never overwritten", browserOnly, async t => {
  const { client } = await connect(t);
  const deck = sampleCanvas();
  const pending = client.callTool({ name: "patch_canvas", arguments: { deckId: deck.id, expectedRevision: 1,
    ops: [{ op: "insert_html_block", html: "<p>Late</p>", width: 300, x: 20, y: 400 }] } });
  await new Promise(resolve => setTimeout(resolve, 5));
  const user = deckStore.save({ ...deckStore.get(deck.id!)!, title: "User edit" }, "user");
  const result = CallToolResultSchema.parse(await pending);
  assert.equal(sc(result).code, "revision_conflict");
  assert.equal(deckStore.get(deck.id!)!.revision, user.revision);
  assert.equal(deckStore.get(deck.id!)!.title, "User edit");
});

test("compiler fallback is surfaced, never silent", async () => {
  const deck = sampleCanvas();
  const ops = patchOpsSchema.parse([{ op: "insert_html_block", html: "<p>Hi</p>", width: 200, x: 20, y: 400 }]) as PatchOp[];
  const reports = await prepareBlocks(deck, ops, async options => ({
    compiler: "fallback", warnings: ["Browser layout was unavailable. Spacing is approximate."], width: options.width ?? 200, height: 30, elapsedMs: 3,
    components: [{ ...defaultComponent("text", 0, 0), id: "fb", width: 200, height: 30, text: "Hi" }],
  }));
  assert.deepEqual(reports.map(r => [r.compiler, r.elapsedMs]), [["fallback", 3]]);
  assert.ok(!("elapsedMs" in (ops[0] as { compiledBlock: object }).compiledBlock));
  const result = patchResult(deck, applyCanvasPatch(deck, ops, { dryRun: true }), { compiler: reports });
  assert.match(result.content[0].text, /Approximate layout used/);
  assert.equal(result.structuredContent.compiler![0].warnings![0], "Browser layout was unavailable. Spacing is approximate.");
});

test("unified 48 KB budget keeps text plus structuredContent under the host payload limit", async t => {
  const huge: { content: Array<{ type: string; text: string }>; structuredContent: Record<string, unknown> } = { content: [{ type: "text", text: "x".repeat(30_000) }],
    structuredContent: { deckId: "d", elements: Array.from({ length: 2000 }, (_, i) => ({ id: `layer-${i}`, x: i })), deck: { big: "y".repeat(80_000) } } };
  const fitted = fitResult(huge, RESULT_BUDGET_BYTES, ["deck"]);
  assert.ok(resultBytes(fitted, ["deck"]) <= RESULT_BUDGET_BYTES);
  assert.equal(fitted.structuredContent.truncated, true);
  assert.equal((fitted.structuredContent.deck as { big: string }).big.length, 80_000);
  const { call } = await connect(t);
  const input = emptyDeck("Big");
  input.slides[0].components = Array.from({ length: 300 }, (_, i) => ({ ...defaultComponent("text", 10, i * 30), id: `t${i}`, text: "Long copy ".repeat(200) }));
  const deck = deckStore.create(input, "user");
  for (const args of [{ deckId: deck.id, limit: 300 }, { deckId: deck.id, componentIds: input.slides[0].components.slice(0, 40).map(c => c.id) }, { deckId: deck.id, includeHtml: true }]) {
    const read = await call("read_canvas", args);
    assert.ok(resultBytes(read as never) < RESULT_BUDGET_BYTES, JSON.stringify(args).slice(0, 80));
  }
  const patched = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1,
    ops: Array.from({ length: 100 }, (_, i) => ({ op: "find_replace", find: "Long", replace: "Short", componentIds: [`t${i}`], all: true })) });
  assert.ok(!patched.isError, JSON.stringify(patched.content).slice(0, 300));
  assert.ok(resultBytes(patched as never) < RESULT_BUDGET_BYTES);
});

test("read_canvas and the live outline expose design tokens, free slots and undoable revisions", async t => {
  const { client, call } = await connect(t);
  const deck = themedDeck();
  const read = await call("read_canvas", { deckId: deck.id });
  assert.equal(sc(read).outline.layoutState, "ready");
  assert.equal(sc(read).outline.designTokens.cssVars["--brand"], "#c0ffee");
  await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, ops: [{ op: "move_element", id: "start", dx: 2 }] });
  const [content] = (await client.readResource({ uri: `canvas://deck/${deck.id}/outline` })).contents;
  const outline = JSON.parse((content as { text: string }).text);
  assert.equal(outline.layoutState, "ready");
  assert.deepEqual(outline.undoableRevisions, [1]);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { parse } from "yaml";
import { createServer } from "../server.ts";
import { sampleGuide } from "../tests/fixtures/sample-guide.ts";
import { GUIDES, OP_EXAMPLES, SERVER_INSTRUCTIONS, WIDGETS } from "./model-guides.ts";
import { patchOpsSchema } from "./patch.ts";
import { deckStore } from "./store.ts";
import { liveCanvasContext } from "./hosted-bridge.ts";
import { findChromiumExecutable } from "./pdf.ts";
import { closeBlockCompiler } from "./block-compiler.ts";
import { htmlToDeck } from "./html.ts";

async function connect(t: TestContext) {
  const server = createServer();
  const client = new Client({ name: "protocol-tests", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await Promise.all([server.close(), client.close()]); });
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  return { client, call };
}

const toolNames = ["open_slide_canvas", "read_canvas", "patch_canvas", "update_canvas", "snapshot_canvas", "undo_canvas", "export_slides_html",
  "export_slides_pptx", "export_slides_pdf", "save_deck", "load_deck", "get_canvas_guide"];

test("initialize instructions resolve to registered tools and resources without repeating tool copy", async t => {
  const { client } = await connect(t);
  const instructions = client.getInstructions()!;
  assert.equal(instructions, SERVER_INSTRUCTIONS);
  assert.ok(instructions.length > 0 && instructions.length <= 1400);
  t.diagnostic(`Server instructions: ${instructions.length} characters`);
  const { tools } = await client.listTools();
  const nonTools = new Set<string>([...OP_EXAMPLES.map(o => o.op), "right_of", "left_of", "inside_top", "inside_bottom"]);
  for (const name of instructions.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) {
    if (!nonTools.has(name)) assert.ok(tools.some(tool => tool.name === name), name);
  }
  const uris = [...(await client.listResources()).resources.map(r => r.uri),
    ...(await client.listResourceTemplates()).resourceTemplates.map(r => r.uriTemplate)];
  for (const uri of instructions.match(/canvas:\/\/[\w/{}-]+/g) ?? []) assert.ok(uris.includes(uri), uri);
  const tokens = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9_]+/g));
  for (const line of instructions.split(/\.\s+|\n/)) {
    const sentence = tokens(line);
    for (const tool of tools) {
      const description = tokens(tool.description!);
      const common = [...sentence].filter(word => description.has(word));
      assert.ok(common.length / sentence.size < 0.8, `${tool.name}: ${line}`);
    }
  }
});

test("tools have stable order, official hints, canonical ops schema and app-only save", async t => {
  const { client, call } = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), toolNames);
  assert.deepEqual((await (await connect(t)).client.listTools()).tools, tools);
  for (const tool of tools) {
    assert.equal(tool.annotations?.title, tool.title);
    for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const)
      assert.equal(typeof tool.annotations?.[key], "boolean");
    if (["read_canvas", "snapshot_canvas", "get_canvas_guide"].includes(tool.name)) {
      assert.ok(tool.annotations?.readOnlyHint && tool.annotations.idempotentHint && !tool.annotations.destructiveHint);
    }
  }
  assert.equal(tools.find(t => t.name === "update_canvas")!.annotations?.destructiveHint, true);
  assert.deepEqual(tools.find(t => t.name === "save_deck")!._meta?.ui,
    { resourceUri: "ui://html-canvas/editor.html", visibility: ["app"] });
  const deck = deckStore.create(sampleGuide(), "user");
  assert.equal((await call("save_deck", { deck: { ...deck, title: "Saved edit" }, expectedRevision: 1 })).structuredContent?.revision, 2);
  const schema = tools.find(t => t.name === "patch_canvas")!.inputSchema;
  assert.ok(schema.required?.includes("ops"));
  assert.deepEqual(schema.required, ["deckId", "ops"]);
  const ops = schema.properties!.ops as { items: { properties: { op: { enum: string[] } } } };
  assert.deepEqual(new Set(ops.items.properties.op.enum), new Set(OP_EXAMPLES.map(op => op.op)));
  patchOpsSchema.parse(OP_EXAMPLES);
});

test("assistant resources, fallback tool and live outline expose current measured page state", async t => {
  const { client, call } = await connect(t);
  const { resources } = await client.listResources();
  const readText = async (uri: string) => {
    const [content] = (await client.readResource({ uri })).contents;
    assert.ok("text" in content);
    return content.text;
  };
  for (const [topic, text] of Object.entries(GUIDES)) {
    const uri = `canvas://guide/${topic}`;
    const resource = resources.find(r => r.uri === uri)!;
    assert.equal(resource.mimeType, "text/markdown");
    assert.deepEqual(resource.annotations, { audience: ["assistant"], priority: topic === "interactive-widgets" ? 0.7 : 0.8 });
    assert.equal(await readText(uri), text);
    assert.deepEqual((await call("get_canvas_guide", { topic })).content, [{ type: "text", text }]);
  }
  const template = (await client.listResourceTemplates()).resourceTemplates.find(r => r.uriTemplate === "canvas://deck/{deckId}/outline");
  assert.equal(template?.mimeType, "application/json");
  const guide = sampleGuide();
  guide.slides[0].components[1].fontFamily = "Brand Face";
  const deck = deckStore.create(guide, "user");
  const read = async () => JSON.parse(await readText(`canvas://deck/${deck.id}/outline`));
  const outline = await read();
  assert.equal(outline.revision, 1);
  assert.equal(outline.mode, "free");
  assert.ok(outline.customFonts.some((name: string) => /brand face/i.test(name)));
  const context = liveCanvasContext(deck, 0, ["start"]);
  const page = outline.pages[0];
  assert.equal(page.width, guide.width);
  assert.deepEqual(page.sections, context.sections);
  assert.ok(page.sections.length && page.interactive.some((c: { id: string }) => c.id === "start"));
  assert.equal(context.selected[0].bounds.x, 280);
  assert.equal(context.selected[0].action?.kind, "button");
  await call("patch_canvas", { deckId: deck.id, expectedRevision: 1, ops: [{ op: "move_element", id: "start", dx: 1 }] });
  const changed = await read();
  assert.equal(changed.revision, 2);
  assert.equal(changed.pages[0].landmarks.find((c: { id: string }) => c.id === "start").x, 281);
});

test("the four MCP prompts list, validate and interpolate their arguments", async t => {
  const { client } = await connect(t);
  const examples: Record<string, Record<string, string>> = {
    create_html_page: { topic: "Forecast", style: "Minimal", audience: "Investors" },
    create_slide_deck: { topic: "Sales", slide_count: "7" },
    add_interactive_widget: { deck_id: "deck-421", widget_type: "FAQ", placement: "below intro" },
    polish_canvas_layout: { deck_id: "deck-422", focus: "headline" },
  };
  assert.deepEqual((await client.listPrompts()).prompts.map(p => p.name), Object.keys(examples));
  for (const [name, args] of Object.entries(examples)) {
    const { messages } = await client.getPrompt({ name, arguments: args });
    assert.equal(messages[0].role, "user");
    assert.equal(messages[0].content.type, "text");
    for (const value of Object.values(args)) assert.ok(String(messages[0].content.text).includes(value));
  }
});

test("patch failures return retryable revision, typed candidates, match previews and schema examples without saving", async t => {
  const { call } = await connect(t);
  const deck = deckStore.create(sampleGuide(), "user");
  const fail = async (op: unknown, expectedRevision = 1) => {
    const response = await call("patch_canvas", { deckId: deck.id, expectedRevision,
      ops: [{ op: "update_deck", title: "Never saved" }, op] });
    assert.ok(response.isError, JSON.stringify(response.content));
    assert.strictEqual(deckStore.get(deck.id!), deck);
    return response.structuredContent!;
  };
  const conflict = await fail({ op: "move_element", id: "start", dy: 1 }, 0);
  assert.equal(conflict.code, "revision_conflict");
  assert.equal(conflict.deckId, deck.id);
  assert.equal(conflict.currentRevision, 1);
  assert.match(String(conflict.retryHint), /expectedRevision=1/);
  for (const op of [
    { op: "move_element", id: "hedline", dy: 1 },
    { op: "add_element", kind: "button", matchStyleFrom: "headlin" },
    { op: "add_element", kind: "button", place: { relativeTo: "headlin", position: "below" } },
    { op: "update_element", selector: { text: "Sample Workspace" }, text: "new" },
  ]) {
    const err = await fail(op);
    assert.equal(err.code, "target_error");
    assert.equal(err.opIndex, 1);
    const candidates = err.candidates as { id: string; bounds: { x: number } }[];
    assert.ok(candidates.length <= 5);
    if (op.selector) {
      assert.deepEqual(candidates.map(c => c.id).sort(), ["detail", "headline"]);
    } else {
      assert.equal(candidates[0].id, "headline");
      assert.equal(candidates[0].bounds.x, 40);
    }
  }
  for (const expectedMatches of [1, undefined]) {
    const mismatch = await fail({ op: "find_replace", find: "Sample Workspace Pro", replace: "Team", expectedMatches });
    assert.equal(mismatch.matchCount, 2);
    const matches = mismatch.matches as { id: string; snippet: string; visible: boolean }[];
    assert.deepEqual(matches.map(m => m.id), ["headline", "detail"]);
    assert.ok(matches.every(m => m.visible && m.snippet.includes("Sample")));
  }
  for (const op of [{ op: "move_element", id: "start", x: "right" }, { op: "add_element" }]) {
    const invalid = await fail(op);
    assert.equal(invalid.opIndex, 1);
    assert.equal(patchOpsSchema.parse([invalid.example])[0].op, op.op);
  }
});

test("companion skill has valid frontmatter, live links and synchronized recipes", () => {
  const file = (name: string) => readFileSync(new URL(`../skills/html-canvas-editor/${name}`, import.meta.url), "utf8");
  const skill = file("SKILL.md");
  const metadata = parse(skill.match(/^---\n([\s\S]+?)\n---\n/)![1]);
  assert.equal(metadata.name, "HTML Canvas Editor");
  assert.match(metadata.description, /patch_canvas/);
  assert.ok(skill.split("\n").length < 200);
  const references = Array.from(skill.matchAll(/\]\(([^)]+)\)/g), m => m[1]);
  assert.deepEqual(references.map(file), [GUIDES["html-authoring"] + "\n", GUIDES.editing + "\n"]);
});

const hasChromium = (() => { try { return !!findChromiumExecutable(); } catch { return false; } })();
test("cookbook fragments compile in patch_canvas including data-tab-target panels", { skip: !hasChromium }, async t => {
  t.after(closeBlockCompiler);
  const { call } = await connect(t);
  const deck = deckStore.create(sampleGuide(), "user");
  const html = Object.values(WIDGETS).join("\n");
  const response = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1,
    ops: [{ op: "insert_html_block", html, width: 680, x: 20, y: 380 }] });
  assert.ok(!response.isError, JSON.stringify(response.content));
  for (const page of [deckStore.get(deck.id!)!.slides[0], htmlToDeck(WIDGETS.Tabs).slides[0]]) {
    const tab = page.components.find(c => c.interaction?.kind === "tab" && c.interaction.tabId === "plus")?.interaction;
    assert.ok(tab?.kind === "tab" && tab.panelIds?.length);
  }
  const layers = deckStore.get(deck.id!)!.slides[0].components;
  for (const kind of ["toggle", "link", "copy", "scroll"]) assert.ok(layers.some(c => c.interaction?.kind === kind), kind);
  assert.ok(layers.some(c => c.controlMeta?.controlKind === "select"));
  assert.ok(layers.some(c => c.groupId?.startsWith("grp-table")));
});

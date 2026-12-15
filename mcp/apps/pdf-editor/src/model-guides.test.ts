import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "../server.ts";
import { buildModelContext } from "./model-context.ts";
import { assetStore } from "./asset/store.ts";
import { docStore } from "./store.ts";
import { GUIDES, GUIDE_TOPICS, GUIDE_URIS, PROMPTS, SKILL_FILES, SERVER_INSTRUCTIONS, guideText } from "./model-guides.ts";

const server = createServer();
const client = new Client({ name: "model-guides-test", version: "1" });
before(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
});
after(async () => {
  await Promise.all([client.close(), server.close()]);
});
const textOf = (r: { contents: object[] }) => String((r.contents[0] as { text?: string }).text);

test("server instructions are present and compact, and prompts are advertised", () => {
  const instructions = client.getInstructions() ?? "";
  assert.equal(instructions, SERVER_INSTRUCTIONS);
  const bytes = Buffer.byteLength(instructions);
  assert.ok(bytes >= 1500 && bytes <= 2600, `instructions are ${bytes} bytes`);
  const caps = client.getServerCapabilities()!;
  assert.ok(caps.prompts && caps.resources && caps.tools);
  for (const uri of Object.values(GUIDE_URIS)) assert.ok(instructions.includes(uri), uri);
});
test("three guide resources are listed and readable", async () => {
  const { resources } = await client.listResources();
  const uris = resources.map((r) => r.uri).filter((u) => u.startsWith("pdf://guide/")).sort();
  assert.deepEqual(uris, Object.values(GUIDE_URIS).sort());
  for (const [topic, uri] of Object.entries(GUIDE_URIS)) {
    const text = textOf(await client.readResource({ uri }));
    assert.equal(text, GUIDES[topic as keyof typeof GUIDES]);
    assert.ok(Buffer.byteLength(text) < 16000);
  }
});
test("get_pdf_guide serves every topic and rejects unknown topics", async () => {
  for (const topic of GUIDE_TOPICS) {
    const res = await client.callTool({ name: "get_pdf_guide", arguments: { topic } });
    assert.ok(!res.isError);
    assert.equal((res.content as { text: string }[])[0]!.text, guideText(topic));
  }
  const bad = await client.callTool({ name: "get_pdf_guide", arguments: { topic: "nope" } });
  assert.ok(bad.isError);
  const extra = await client.callTool({ name: "get_pdf_guide", arguments: { topic: "overview", extra: 1 } });
  assert.ok(extra.isError);
});
test("outline resource template covers Design and Touch-up documents and unknown ids fail", async () => {
  const { resourceTemplates } = await client.listResourceTemplates();
  assert.ok(resourceTemplates.some((t) => t.uriTemplate === "pdf://doc/{docId}/outline"));
  const touchup = docStore.createBlank();
  const t = JSON.parse(textOf(await client.readResource({ uri: `pdf://doc/${touchup.id}/outline` })));
  assert.equal(t.mode, "touchup");
  assert.equal(t.version, 1);
  assert.equal(t.pageCount, 1);
  const created = await assetStore.createFromPdf(new Uint8Array(await readFile("test/fixtures/sample-onepager.pdf")), "demo.pdf");
  const raw = textOf(await client.readResource({ uri: `pdf://doc/${created.doc!.id}/outline` }));
  assert.ok(Buffer.byteLength(raw) < 48000);
  const d = JSON.parse(raw);
  assert.equal(d.mode, "design");
  assert.equal(d.version, 1);
  assert.equal(d.pageCount, 1);
  await assert.rejects(client.readResource({ uri: "pdf://doc/doesnotexist/outline" }));
});
test("four prompts are listed and render", async () => {
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), Object.keys(PROMPTS).sort());
  assert.equal(prompts.length, 4);
  const args: Record<string, Record<string, string>> = {
    edit_pdf_asset: { doc_id: "abc", instruction: "change the title" },
    fill_and_sign_pdf: { doc_id: "abc" },
    prepare_pdf_for_sharing: { doc_id: "abc" },
    ocr_and_extract: { doc_id: "abc" },
  };
  for (const p of prompts) {
    const r = await client.getPrompt({ name: p.name, arguments: args[p.name] });
    const text = (r.messages[0]!.content as { text: string }).text;
    assert.ok(text.length > 100, p.name);
    assert.ok(text.includes("abc"), p.name);
  }
});
test("companion skill is generated from the guides and in sync", async () => {
  assert.deepEqual(Object.keys(SKILL_FILES).sort(), ["SKILL.md", "references/design-editing.md", "references/file-operations.md", "references/touchup-editing.md"]);
  const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/sync-pdf-guides.ts", "--check"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  for (const [name, content] of Object.entries(SKILL_FILES)) {
    assert.equal(await readFile(`skills/pdf-editor/${name}`, "utf8"), content.endsWith("\n") ? content : content + "\n");
  }
});

test("editor guides and context keep edits on the active PDF, including QR codes, and require self-verification", async () => {
  assert.match(SERVER_INSTRUCTIONS, /^Always edit the document the user currently has open/);
  assert.match(SERVER_INSTRUCTIONS, /Never ask the user to check.*export_pdf/);
  assert.match(SKILL_FILES["SKILL.md"], /convert:true/);
  assert.match(SKILL_FILES["references/touchup-editing.md"], /"barcodeFormat":"qrcode"/);
  const { tools } = await client.listTools();
  for (const name of ["open_pdf_editor", "apply_pdf_edits"]) {
    assert.match(tools.find(t => t.name === name)!.description!, /rewrite text.*add text.*images.*QR codes.*barcodes/);
  }
  for (const mode of ["touchup", "design"] as const) {
    const context = buildModelContext({ mode, docId: "open-id", version: 2, activePage: 1, pageCount: 1,
      recentEdits: "data:image/jpeg;base64," + "A".repeat(5000) + " " + "🙂".repeat(2000) });
    assert.match(context.text, mode === "touchup" ? /Touch-up mode.*apply_pdf_edits.*open-id/ : /Design mode.*apply_asset_edits.*open-id/);
    assert.doesNotMatch(context.text, /base64/);
    assert.ok(context.byteLength < 4096);
  }
});

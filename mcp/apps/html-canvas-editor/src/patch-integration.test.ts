import assert from "node:assert/strict";
import { once } from "node:events";
import { after, test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import puppeteer from "puppeteer-core";
import { createApp } from "../main.ts";
import { createServer } from "../server.ts";
import { sampleGuide } from "../tests/fixtures/sample-guide.ts";
import { closeBlockCompiler } from "./block-compiler.ts";
import { overlapArea } from "./patch-layout.ts";
import type { PatchOp, PatchResult } from "./patch.ts";
import { findChromiumExecutable } from "./pdf.ts";
import { deckStore } from "./store.ts";
import { defaultComponent, emptyDeck } from "./types.ts";

after(closeBlockCompiler);
async function connect(t: TestContext) {
  const server = createServer();
  const client = new Client({ name: "integration", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await Promise.all([server.close(), client.close()]); });
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const patch = async (deckId: string, expectedRevision: number, ops: PatchOp[]) => {
    const result = await call("patch_canvas", { deckId, expectedRevision, ops });
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.equal(result.structuredContent?.revision, expectedRevision + 1);
    return result.structuredContent as unknown as Omit<PatchResult, "deck">;
  };
  return { client, patch, call };
}

test("MCP one-call Sample edit, precise reads and composite movement never launch Chromium", async t => {
  const launch = t.mock.method(puppeteer, "launch", () => { throw new Error("Unexpected browser"); });
  const { client, call, patch } = await connect(t);
  const tools = await client.listTools();
  assert.match(tools.tools.find(tool => tool.name === "patch_canvas")!.description!, /directly in one call/);
  const guide = sampleGuide();
  const id = deckStore.create(guide, "user").id!;
  const result = await patch(id, 1, [
    { op: "update_element", id: "headline", text: "Get more out of\nTeam.", preserveFormatting: true },
    { op: "add_element", id: "visit", kind: "button", text: "Visit Sample ↗", matchStyleFrom: "start",
      href: "https://example.com/guide", place: { relativeTo: "start", position: "right_of" } },
  ]);
  const layers = deckStore.get(id)!.slides[0].components;
  const visit = layers.at(-1)!;
  assert.equal(layers[1].html, "Get more out of<br><strong>Team.</strong>");
  assert.equal(layers[5].text, "paste it into Sample Workspace Pro.");
  assert.equal(visit.background, layers[2].background);
  assert.equal(visit.text, "Visit Sample ↗");
  assert.ok(visit.x >= 440);
  assert.ok(layers.slice(1, -1).filter(c => c.type !== "container").every(c => !overlapArea(c, visit)));
  assert.deepEqual(result.overlaps, []);
  const geometry = ({ x, y, width, height }: typeof visit | PatchResult["elements"][number]) => [x, y, width, height];
  assert.deepEqual(result.elements.map(geometry), [layers[1], visit].map(geometry));
  const read = await call("read_canvas", { deckId: id, nearComponentId: "start", role: "button", region: { minY: 190 } });
  assert.ok((read.structuredContent?.sections as unknown[]).length);
  assert.match(JSON.stringify(read.content), /id=start x=280 y=220 w=160 .*bg=#fa0.*fontSize=18.*radius=/);
  const edit = await patch(id, 2, [{ op: "move_element", id: "visit", x: 40.5, y: 226 },
    { op: "find_replace", componentIds: ["visit"], find: "Sample", replace: "Team", expectedMatches: 1 }]);
  assert.equal(edit.elements[0].x, 40.5);
  assert.equal(edit.replacements![0].after, "Visit Team ↗");
  assert.deepEqual(edit.matches, edit.replacements);
  const group = emptyDeck();
  group.slides[0].components = (["container", "text", "image"] as const).map((type, i) => ({
    ...defaultComponent(type, 10 + i * 5, 20 + i), id: `p${i}`, groupId: "cta" }));
  const groupId = deckStore.create(group, "user").id!;
  const move = await patch(groupId, 1, [{ op: "move_element", id: "p0", x: 100, y: 200 }]);
  assert.deepEqual(move.elements.map(c => [c.x, c.y]), [[100, 200], [105, 201], [110, 202]]);
  const update = await patch(groupId, 2, [{ op: "update_element", id: "p1", x: 40, y: 30 }]);
  assert.deepEqual(update.elements.map(c => [c.x, c.y]), [[35, 29], [40, 30], [45, 31]]);
  await patch(groupId, 3, [{ op: "insert_html_block", x: 700, y: 400, compiledBlock: {
    compiler: "chromium", width: 120, height: 40,
    components: [{ ...defaultComponent("text", 0, 0), width: 120, height: 40 }],
  } }]);
  assert.equal(launch.mock.callCount(), 0);
});

const rich = `<style>
[role=tablist]{display:flex;gap:10px;margin:12px 0}
section{display:grid;grid-template-columns:1fr 1fr;gap:14px}article{display:flex;align-items:center;padding:12px;background:#ddd;border-radius:12px}
a{display:inline-flex;background:navy;padding:10px;color:white;gap:8px}table{width:100%;border-collapse:collapse}
th,td{padding:8px;border:1px solid #ccc}th{background:#ddd}details,form{margin:12px 0}
</style><section><article>Starter</article><article><a href="https://example.org">Visit<svg width="16" height="16"><circle cx="8" cy="8" r="6" fill="white"/></svg></a></article></section>
<div role="tablist"><button role="tab" aria-selected="true" aria-controls="a">One</button><button role="tab" aria-selected="false" aria-controls="b">Two</button></div>
<div role="tabpanel" id="a">First panel</div><div role="tabpanel" id="b" hidden>Second panel</div>
<details><summary>Question</summary><p>Answer</p></details>
<form><input value="Initial"><select><option>Yes</option><option>No</option></select></form>
<table><tr><th>Plan</th><th>Price</th></tr><tr><td>Premium</td><td>$10</td></tr></table>`;

const chromium = (() => { try { return findChromiumExecutable(); } catch { return undefined; } })();
const browserOnly = { skip: chromium ? false : "Set CHROMIUM_PATH to run browser tests" };

test("MCP rechecks the revision after real asynchronous block compilation", browserOnly, async t => {
  const { call } = await connect(t);
  const deck = deckStore.create(emptyDeck(), "user");
  const launch = puppeteer.launch.bind(puppeteer);
  t.mock.method(puppeteer, "launch", async (...args: Parameters<typeof launch>) => {
    const browser = await launch(...args);
    deckStore.save({ ...deck, title: "Concurrent change" }, "user");
    return browser;
  });
  const conflict = await call("patch_canvas", { deckId: deck.id, expectedRevision: 1,
    ops: [{ op: "insert_html_block", html: "<div>Discard</div>" }] });
  assert.equal(conflict.isError, true);
  assert.match(JSON.stringify(conflict.content), /Revision conflict: current revision 2/);
  const saved = deckStore.get(deck.id!)!;
  assert.equal(saved.title, "Concurrent change");
  assert.equal(saved.slides[0].components.length, 0);
});

test("warm Chromium → MCP → hosted editor: rich layers, live context and preview state survive SSE", browserOnly, async t => {
  const { patch } = await connect(t);
  const guide = sampleGuide();
  const id = deckStore.create(guide, "user").id!;
  const previous = process.env.EXTRA_FONT_HOSTS;
  process.env.EXTRA_FONT_HOSTS = "127.0.0.1";
  t.after(() => {
    if (previous === undefined) delete process.env.EXTRA_FONT_HOSTS;
    else process.env.EXTRA_FONT_HOSTS = previous;
  });
  const app = createApp();
  app.get("/test.css", (_, res) => res.type("css").send("/* local test stylesheet */"));
  app.get("/host", (_, res) => res.send(`<!doctype html><link rel="icon" href="data:,"><script>
    addEventListener('message', ({data,source}) => {
      const {method,params,id} = data;
      const send = payload => source.postMessage({jsonrpc:'2.0', ...payload}, location.origin);
      if (method === 'ui/initialize') send({id,result:{protocolVersion:params.protocolVersion,
        hostInfo:{name:'test',version:'1'},hostCapabilities:{updateModelContext:{text:{}}},hostContext:{displayMode:'inline'}}});
      if (method === 'ui/notifications/initialized') send({method:'ui/notifications/tool-result',params:{content:[],structuredContent:{deckId:'${id}'}}});
      if (method === 'ui/update-model-context') {window.context=params.structuredContent;send({id,result:{}})}
    });</script><iframe width="1250" height="900" src="/canvas"></iframe>`));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const browser = await puppeteer.launch({ executablePath: chromium, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.setViewport({ width: 1300, height: 950 });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  // Keep font delivery deterministic/offline; still exercise live stylesheet loading.
  await page.setRequestInterception(true);
  page.on("request", req => req.url().startsWith("https://fonts.")
    ? req.respond({ status: 200, contentType: "text/css", body: "/* offline */" }) : req.continue());
  await page.goto(`http://127.0.0.1:${address.port}/host`);
  const frame = page.frames().find(f => f.url().endsWith("/canvas"))!;
  await frame.waitForSelector('#slide [data-id="headline"]');
  await frame.click('#slide [data-id="headline"]');
  await frame.click("#inspector-toggle-btn");
  await page.waitForFunction('window.context?.selectedIds.includes("headline")');
  const context = await page.evaluate(() => Reflect.get(window, "context"));
  assert.equal(context.deckId, id);
  assert.equal(context.width, guide.width);
  assert.deepEqual(context.page, { width: guide.width, height: guide.height });
  assert.equal(context.activeSlideIndex, 0);
  assert.equal(context.slideCount, 1);
  assert.equal(context.selected[0].id, "headline");
  assert.equal(context.selected[0].bounds.x, 40);
  assert.match(context.selected[0].text, /Sample Workspace Pro/);
  assert.match(context.hint, /expectedRevision=1/);
  assert.equal(context.landmarks[0].id, "headline");
  assert.equal(context.landmarks[0].x, 40);
  const start = performance.now();
  const result = await patch(id, 1, [{ op: "insert_html_block", html: rich, width: 800, maxWidth: 640, x: 40, y: 340 }]);
  t.diagnostic(`Warm rich MCP patch ${(performance.now() - start).toFixed(1)} ms`);
  const layers = deckStore.get(id)!.slides[0].components.slice(6);
  assert.deepEqual([Math.min(...layers.map(c => c.x)), Math.min(...layers.map(c => c.y))], [40, 340]);
  assert.deepEqual(layers.filter(c => c.borderRadius === 12).map(c => c.width), [313, 313]);
  assert.ok(layers.some(c => c.type === "image" && c.interaction?.kind === "link"));
  assert.ok(layers.some(c => c.text === "Answer" && c.disclosure && c.hidden));
  assert.ok(layers.some(c => c.tabPanel && c.hidden));
  assert.ok(layers.some(c => c.controlMeta?.controlKind === "select"));
  assert.ok(layers.some(c => c.groupId?.startsWith("grp-table") && c.background === "#dddddd"));
  assert.deepEqual(result.overlaps, []);
  await page.waitForFunction('window.context?.revision === 2');
  await frame.waitForSelector('#app[data-props-expanded="true"] .sel');
  await frame.click("#present-btn");
  await frame.waitForSelector(".interactive-preview input");
  const preview = (text: string) => `.interactive-preview [data-id="${layers.find(c => c.text?.includes(text))!.id}"]`;
  await frame.click(preview("Two"));
  await frame.click(preview("Question"));
  await frame.type(".interactive-preview input", "Typed");
  const font = `http://127.0.0.1:${address.port}/test.css`;
  const absolute = await patch(id, 2, [{ op: "update_element", id: "next", text: "Updated live" },
    { op: "insert_html_block", x: 760, y: 350,
      html: `<link rel="stylesheet" href="${font}"><div style="position:absolute;left:760px;top:350px">Exact</div>` }]);
  const exact = absolute.elements.find(c => c.text === "Exact")!;
  assert.deepEqual([exact.x, exact.y], [760, 350]);
  assert.deepEqual(absolute.overlaps, []);
  await page.waitForFunction('window.context?.revision === 3 && window.context.selectedIds.includes("headline")');
  await frame.waitForFunction('document.querySelector(".interactive-preview").textContent.includes("Updated live")');
  await frame.waitForSelector(preview("Second panel"), { visible: true });
  await frame.waitForSelector(preview("Answer"), { visible: true });
  assert.match(await frame.$eval(".interactive-preview input", el => (el as HTMLInputElement).value), /Typed/);
  assert.equal(await frame.$$eval(`link[href="${font}"]`, els => els.length), 1);
  assert.ok(deckStore.get(id)!.customFontUrls?.includes(font));
  assert.deepEqual(errors, []);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, test } from "node:test";
import puppeteer from "puppeteer-core";
import { build } from "vite";
import { closeBlockCompiler, compileHtmlBlock, type CompiledHtmlBlock, type CompileHtmlBlockOptions } from "./block-compiler.ts";
import { findChromiumExecutable } from "./pdf.ts";

const chromium = (() => { try { return findChromiumExecutable(); } catch { return undefined; } })();
const browserOnly = { skip: chromium ? false : "Chromium not installed" };
after(closeBlockCompiler);

test("compiler build writes the standalone browser helper", async () => {
  await build({ configFile: "vite.config.block-compiler.ts", logLevel: "silent" });
  assert.match(readFileSync("dist/block-compiler.iife.js", "utf8"), /__compileHtmlBlock/);
});

function checkOrigin({ components, width, height }: CompiledHtmlBlock) {
  assert.ok(width > 0 && height > 0);
  assert.equal(Math.min(...components.map(c => c.x)), 0);
  assert.equal(Math.min(...components.map(c => c.y)), 0);
  assert.equal(new Set(components.map(c => c.id)).size, components.length);
  for (const c of components) {
    assert.ok(c.type && c.id && Number.isFinite(c.opacity) && c.width > 0 && c.height > 0);
    if (!c.hidden) assert.ok(c.x + c.width <= width && c.y + c.height <= height);
  }
}

async function compile(html: string, options?: Partial<CompileHtmlBlockOptions>) {
  const block = await compileHtmlBlock({ html, ...options });
  assert.equal(block.compiler, "chromium", block.warnings?.join(" "));
  checkOrigin(block);
  return block;
}

const pill = `<a href="https://www.bolton.com/" style="display:inline-flex;align-items:center;padding:12px 22px;
  gap:10px;background:navy;border-radius:100px;color:white;font:600 16px/20px Arial">Learn more<svg width="16" height="16"
  viewBox="0 0 16 16"><path d="M1 8h14m-6 -6 6 6 -6 6" stroke="currentColor" fill="none"/></svg></a>`;

test("Chromium shrink-wraps the CTA around its text and linked SVG", browserOnly, async () => {
  const { components, width, height } = await compile(pill, { timeoutMs: 8000 });
  const frame = components.find(c => c.type === "container")!;
  const icon = components.find(c => c.type === "image")!;
  assert.equal(frame.borderRadius, 100);
  assert.equal(height, 44);
  assert.ok(width > 100 && width < 240);
  assert.equal(width, frame.width);
  assert.equal(width, icon.x + icon.width + 22);
  assert.match(icon.src!, /^data:image\/svg\+xml/);
  assert.ok(components.some(c => c.text === "Learn more"));
  for (const c of components) assert.deepEqual(c.interaction, { kind: "link", href: "https://www.bolton.com/", target: "_blank" });
});

test("warm Chromium latency for calls two and three", browserOnly, async t => {
  const timings = [];
  for (let i = 0; i < 2; i++) {
    const start = performance.now();
    await compile(pill);
    timings.push(performance.now() - start);
  }
  const median = (timings[0] + timings[1]) / 2;
  t.diagnostic(`Warm calls: ${timings.map(ms => ms.toFixed(1)).join(", ")} ms; median ${median.toFixed(1)} ms`);
  assert.ok(median < 250);
});

test("Chromium lays out unequal grid tracks with flex badges, shadows and unclipped text", browserOnly, async () => {
  const text = ["Short", "This much longer explanation must wrap to a second line without clipping.", "Last"];
  const { components, width } = await compile(`<style>
    section{display:grid;grid-template-columns:1fr 2fr 1fr;gap:20px}
    article{padding:14px;display:flex;flex-direction:column;align-items:start;gap:10px;background:#fff;box-shadow:0 4px 10px #ddd;border-radius:12px}
    b{background:#ddd;padding:4px 10px;border-radius:60px}p{margin:0;font:16px/24px Arial}</style>
    <section>${text.map((x,i) => `<article><b>Tag ${i}</b><p>${x}</p></article>`).join("")}</section>`, { width: 840 });
  const cards = components.filter(c => c.boxShadow);
  assert.equal(width, 840);
  assert.deepEqual(cards.map(c => [c.x, c.width]), [[0, 200], [220, 400], [640, 200]]);
  assert.equal(components.filter(c => c.borderRadius === 60).length, 3);
  cards.forEach((card, i) => {
    assert.equal(card.borderRadius, 12);
    const label = components.find(c => c.text === text[i])!;
    assert.ok(label.x >= card.x && label.x + label.width <= card.x + card.width);
    assert.ok(label.y + label.height <= card.y + card.height);
    assert.ok(label.height >= (i === 1 ? 48 : 24));
  });
});

test("disclosure body stays hidden and its flow coordinates move with the white wrapper", browserOnly, async () => {
  const { components, height } = await compile(`<details style="margin:30px;padding:20px;background:white">
    <summary>Question</summary><p>Answer</p></details>`, { width: 500 });
  const frame = components[0];
  assert.deepEqual([frame.background, frame.x, frame.y, frame.width, frame.height], ["#ffffff", 0, 0, 440, height]);
  const summary = components.find(c => c.interaction?.kind === "toggle")!;
  const answer = components.find(c => c.text === "Answer")!;
  assert.ok(answer.hidden && answer.disclosure?.toggleId === summary.interactionId);
  assert.ok(summary.interaction?.kind === "toggle" && summary.interaction.targetIds.includes(answer.id));
  assert.equal(summary.flow?.top, height);
  assert.ok(summary.flow.height > 0);
});

test("three tabs preserve panel targets and only the selected panel is visible", browserOnly, async () => {
  const ids = ["one", "two", "three"];
  const { components } = await compile(`<div role="tablist">${ids.map(id =>
    `<button role="tab" aria-selected="${id === "one"}" aria-controls="${id}">${id}</button>`).join("")}</div>
    ${ids.map(id => `<div role="tabpanel" id="${id}" ${id !== "one" ? "hidden" : ""}>Panel ${id}</div>`).join("")}`, { width: 500 });
  for (const id of ids) {
    const panel = components.find(c => c.text === `Panel ${id}`)!;
    const tab = components.find(c => c.text === id)?.interaction;
    assert.ok(tab?.kind === "tab" && tab.panelIds?.includes(panel.id));
    assert.equal(panel.tabPanel?.tabGroup, tab.tabGroup);
    assert.equal(panel.tabPanel?.tabId, tab.tabId);
    assert.equal(panel.hidden, id !== "one");
  }
});

test("form controls keep their groups without leaking unselected option text", browserOnly, async () => {
  const { components } = await compile(`<style>form{display:flex;gap:20px}input,select,textarea,button{padding:8px;border-radius:6px}</style>
    <form><input value="One"><select><option>Two</option><option>Hidden</option></select><textarea>Three</textarea><button>Save</button></form>`, { width: 800 });
  const controls = components.filter(c => c.controlMeta);
  assert.deepEqual(controls.map(c => c.controlMeta?.controlKind), ["text", "select", "textarea"]);
  assert.deepEqual(controls[1].controlMeta?.options, ["Two", "Hidden"]);
  assert.ok(!components.some(c => c.text?.includes("Hidden")));
  const button = components.find(c => c.text === "Save")!;
  assert.equal(button.interaction?.kind, "button");
  for (const c of [...controls, button]) {
    assert.match(c.groupId!, /^grp-ctrl-/);
    assert.ok(components.some(other => c !== other && c.groupId === other.groupId));
  }
});

test("rich table cells remain aligned and editable as one table", browserOnly, async () => {
  const { components } = await compile(`<style>table{width:100%;border-collapse:collapse}td,th{padding:8px;border:1px solid #ccc}th{background:#ddd}</style>
    <table><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td><strong>Pro</strong> tier</td><td>$10</td></tr></tbody></table>`, { width: 500 });
  assert.deepEqual(components.map(c => c.text), ["Plan", "Price", "Pro tier", "$10"]);
  assert.match(components[0].groupId!, /^grp-table-/);
  assert.ok(components.every(c => c.groupId === components[0].groupId));
  assert.equal(components[0].background, "#dddddd");
  assert.equal(components[1].x, components[3].x);
  assert.ok(components[2].y >= components[0].height);
  assert.match(components[2].html!, /strong|font-weight/);
});

const unsafe = `<script>window.__pwned=true</script><img src=x onerror="window.__pwned=true"><a href="javascript:alert(1)">Bad</a>`;

test("browser entry never executes imported scripts or error handlers", browserOnly, async () => {
  const browser = await puppeteer.launch({ executablePath: chromium, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage();
    await page.evaluate(readFileSync("dist/block-compiler.iife.js", "utf8"));
    const executed = await page.evaluate(async html => {
      await window.__compileHtmlBlock({ html });
      return "__pwned" in window;
    }, unsafe);
    assert.equal(executed, false);
    const block = await page.evaluate(() => window.__compileHtmlBlock({
      html: '<div style="padding:12px;background:var(--accent)">Small</div>',
      width: 700, autoWidth: true, baseStyles: { "--accent": "#246abc", "font-family": "monospace" },
    }));
    assert.ok(block.width < 200 && block.components[0].width === block.width);
    assert.equal(block.components[0].background, "#246abc");
    assert.equal(block.components[1].fontFamily, "monospace");
  } finally {
    await browser.close();
  }
});

test("compiler blocks external requests and removes active markup and unsafe links", browserOnly, async t => {
  const hits: string[] = [];
  const server = createServer((req, res) => { hits.push(req.url!); res.end(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const html = `${unsafe}<img src="${origin}/image"><iframe src="${origin}/frame"></iframe>
    <object data="${origin}/object">Discard</object><embed src="${origin}/embed"><style>@import url("${origin}/style");</style>`;
  const block = await compile(html, { fontUrls: [`${origin}/font`] });
  assert.deepEqual(hits, []);
  assert.ok(block.components.some(c => c.text === "Bad"));
  for (const result of [block, await compileHtmlBlock({ html, disableChromium: true })]) {
    assert.doesNotMatch(JSON.stringify(result), /__pwned|onerror|javascript:|Discard|<iframe|<embed/);
    assert.ok(!result.components.some(c => c.href || c.interaction?.kind === "link"));
  }
});

test("custom font hosts are allowed but slow stylesheets share a short deadline", browserOnly, async t => {
  const previous = process.env.EXTRA_FONT_HOSTS;
  process.env.EXTRA_FONT_HOSTS = "127.0.0.1";
  let requested = false;
  const server = createServer(() => { requested = true; });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    if (previous == null) delete process.env.EXTRA_FONT_HOSTS;
    else process.env.EXTRA_FONT_HOSTS = previous;
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/slow.css`;
  const block = await compile("<p>Slow font</p>", { fontUrls: [url], timeoutMs: 2200 });
  assert.ok(requested && block.warnings?.length);
  assert.deepEqual(block.fontUrls, [url]);
});

test("timed-out work is discarded and concurrent calls isolate fonts and layout", browserOnly, async () => {
  const timeout = await compileHtmlBlock({ html: pill, timeoutMs: 1 });
  assert.equal(timeout.compiler, "fallback");
  assert.match(timeout.warnings![0], /too long/);
  const [first, second] = await Promise.all([
    compile('<div style="background:blue;padding:10px">First</div>', { width: 530, baseFontFamily: "monospace" }),
    compile('<div style="background:red;padding:10px">Second</div>', { maxWidth: 350, width: 500 }),
  ]);
  assert.equal(first.width, 530);
  assert.equal(second.width, 350);
  assert.equal(first.components.find(c => c.text === "First")?.fontFamily, "monospace");
  assert.notEqual(second.components.find(c => c.text === "Second")?.fontFamily, "monospace");
});

test("disabled browser uses normalized approximate layers with a warning", async () => {
  const block = await compileHtmlBlock({ html: '<div style="margin:25px;padding:15px;background:#eee">Fallback</div>',
    width: 500, disableChromium: true });
  checkOrigin(block);
  assert.equal(block.compiler, "fallback");
  assert.ok(block.warnings?.length);
  assert.ok(block.components.some(c => c.text === "Fallback"));
});

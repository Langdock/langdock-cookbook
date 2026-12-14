// Browser smoke test of the design-mode UI against a running server.
// Usage: [SMOKE_IMG_DIR=<dir>] node scripts/ui-smoke.mjs [baseUrl]   (default http://127.0.0.1:8789)
// Start the server first: npx tsx main.ts (or PORT=8790 npx tsx main.ts).
// Screenshots go to SMOKE_IMG_DIR, or to a temp dir that is printed at the end.
// Needs Chrome/Chromium (CHROME env or a system-installed browser) and pdftotext.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = (process.argv[2] ?? "http://127.0.0.1:8789").replace(/\/$/, "");
const imgDir = process.env.SMOKE_IMG_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), "ui-smoke-img-"));
const fixture = fs.readFileSync(path.join(root, "test/fixtures/sample-onepager.pdf"));
const HEADLINE = "Präzise schneiden für 100 €";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, fn, timeout = 15000) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
    await sleep(150);
  }
}

// ---- server helpers ----
async function createAsset() {
  const res = await fetch(`${base}/api/assets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fileName: "sample-onepager.pdf", base64: fixture.toString("base64") }),
  });
  const body = await res.json();
  if (body.mode !== "design") throw new Error(`import did not open in design mode: ${JSON.stringify(body).slice(0, 300)}`);
  return body.doc;
}
const getDoc = async (id) => (await (await fetch(`${base}/api/assets/${id}`)).json()).doc;
const blocks = (doc) => doc.pages.flatMap((p) => p.blocks);
const byText = (doc, needle) => blocks(doc).find((b) => b.type === "text" && b.content.includes(needle));
const firstImage = (doc) => blocks(doc).find((b) => b.type === "image");

/** The model's edit: a real apply_asset_edits call over /mcp. */
let mcpClient;
async function modelSetText(id, blockName, text) {
  if (!mcpClient) {
    mcpClient = new Client({ name: "ui-smoke", version: "1" });
    await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  }
  const doc = await getDoc(id);
  const result = await mcpClient.callTool({ name: "apply_asset_edits", arguments: { docId: id, baseVersion: doc.version, ops: [{ op: "set_text", block: blockName, text }] } });
  if (result.isError) throw new Error(`apply_asset_edits failed: ${JSON.stringify(result.content)}`);
}

// ---- browser helpers ----
function resolveChromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const candidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const bin of ["google-chrome", "chromium", "chromium-browser"]) {
    try {
      const found = execFileSync("which", [bin], { encoding: "utf8" }).trim();
      if (found) return found;
    } catch {
      // not on PATH
    }
  }
  throw new Error("Chrome/Chromium executable not found. Set CHROME=/path/to/chrome.");
}

const browser = await puppeteer.launch({
  executablePath: resolveChromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
});
const pageErrors = [];
async function newPage() {
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  page.on("pageerror", (e) => pageErrors.push(e.message));
  return page;
}

/** `scope` is a Page or a Frame; mouse input always goes through `page`. */
function surface(page, scope) {
  const $ = (sel) => scope.$(sel);
  const rectOf = (name) =>
    scope.evaluate((n) => {
      const el = document.querySelector(`#design-stage [title="${n}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }, name);
  return {
    page,
    scope,
    rectOf,
    status: () => scope.$eval("#design-status", (e) => e.textContent),
    domText: (name) =>
      scope.evaluate((n) => document.querySelector(`#design-stage [title="${n}"]`)?.textContent ?? null, name),
    async ready(doc) {
      await waitFor("designer blocks", () => scope.evaluate((n) => document.querySelectorAll("#design-stage [title]").length >= n, blocks(doc).length), 30000);
      await waitFor("registry fonts in document.fonts", () => scope.evaluate(() => [...document.fonts].some((f) => f.status === "loaded" && /NotoSans/.test(f.family))), 20000);
    },
    async clickBlock(name) {
      const r = await waitFor(`block ${name}`, () => rectOf(name));
      await page.mouse.click(r.x + r.w / 2, r.y + r.h / 2);
      await sleep(400);
      return r;
    },
    async typeInBlock(name, text) {
      await this.clickBlock(name);
      const r = await rectOf(name);
      await page.mouse.click(r.x + r.w / 2, r.y + r.h / 2);
      await sleep(400);
      await waitFor("contenteditable focus", () => scope.evaluate(() => document.activeElement?.isContentEditable));
      await page.keyboard.down("Control");
      await page.keyboard.press("a");
      await page.keyboard.up("Control");
      await page.keyboard.type(text);
      await sleep(200);
    },
    blur: async () => {
      await page.mouse.click(1000, 880);
      await sleep(200);
    },
    $,
  };
}

/** Focus an input, select its text and type a new value; Tab commits it (a triple click does not select inside antd inputs). */
async function replaceValue(input, value) {
  await input.focus();
  await page.keyboard.down("Control");
  await page.keyboard.press("a");
  await page.keyboard.up("Control");
  await page.keyboard.type(value);
  await page.keyboard.press("Tab");
}

const results = [];
async function step(id, name, fn) {
  try {
    const detail = await fn();
    results.push({ id, name, ok: true, detail });
    console.log(`PASS ${id}. ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    results.push({ id, name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    console.log(`FAIL ${id}. ${name} — ${results.at(-1).detail}`);
  }
}

// ---- a–f on one asset ----
let doc;
let ui;
let page;
let headline;
let image;
await step("a", "import → open in design mode, background, blocks and registry fonts", async () => {
  doc = await createAsset();
  page = await newPage();
  await page.goto(`${base}/editor?asset=${doc.id}`);
  ui = surface(page, page);
  await ui.ready(doc);
  const background = await page.evaluate(() => document.querySelectorAll("#design-stage canvas, #design-stage img").length);
  if (!background) throw new Error("no background canvas/image in the designer");
  headline = byText(doc, "Laserschneiden");
  image = firstImage(doc);
  if (!headline) throw new Error("fixture headline block not found in the imported document");
  fs.mkdirSync(imgDir, { recursive: true });
  await page.screenshot({ path: path.join(imgDir, "ui-open.png") });
  return `${blocks(doc).length} blocks, version ${doc.version}`;
});
if (!doc) {
  await browser.close();
  process.exit(1);
}
await page.evaluate(() => { window.__marker = "alive"; });

await step("b", "edit the headline → autosave with the new text", async () => {
  await ui.typeInBlock(headline.name, HEADLINE);
  await ui.blur();
  const saved = await waitFor("autosave", async () => {
    const d = await getDoc(doc.id);
    return blocks(d).find((b) => b.name === headline.name)?.content === HEADLINE ? d : null;
  });
  if (saved.version <= doc.version) throw new Error(`version did not grow (${saved.version})`);
  doc = saved;
  return `version ${saved.version}`;
});

await step("c", "drag the image block 20 mm down → server position moved by ~20 mm", async () => {
  if (!image) throw new Error("fixture has no image block");
  const r = await ui.clickBlock(image.name);
  const pxPerMm = r.h / image.height;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(cx, cy + (20 * pxPerMm * i) / 10);
    await sleep(30);
  }
  await page.mouse.up();
  const saved = await waitFor("moved image saved", async () => {
    const d = await getDoc(doc.id);
    const moved = blocks(d).find((b) => b.name === image.name);
    return moved && Math.abs(moved.position.y - image.position.y - 20) < 1.5 ? d : null;
  });
  const moved = blocks(saved).find((b) => b.name === image.name);
  const dx = Math.abs(moved.position.x - image.position.x);
  if (dx > 1) throw new Error(`x drifted by ${dx.toFixed(2)} mm`);
  doc = saved;
  return `moved ${(moved.position.y - image.position.y).toFixed(2)} mm`;
});

await step("d", "change font size and colour of a text block in the panel → saved", async () => {
  const body = byText(doc, "Die neue Generation");
  if (!body) throw new Error("body paragraph not found");
  await ui.clickBlock(body.name);
  await replaceValue(await page.$("#fontSize"), "14");
  const colorInput = await waitFor("colour input", async () => {
    for (const input of await page.$$("[class*=right-sidebar] input[type=text]")) {
      if (/^#[0-9a-f]{6}$/i.test(await input.evaluate((e) => e.value))) return input;
    }
    return null;
  });
  await replaceValue(colorInput, "#c8102e");
  const saved = await waitFor("style saved", async () => {
    const d = await getDoc(doc.id);
    const b = blocks(d).find((x) => x.name === body.name);
    return b && b.fontSize === 14 && String(b.fontColor).toLowerCase() === "#c8102e" ? d : null;
  });
  doc = saved;
  return "fontSize 14, fontColor #c8102e";
});

await step("e", "Add text → one more block with a unique name", async () => {
  const before = blocks(doc).length;
  await ui.blur();
  await page.click("#design-add-text");
  const saved = await waitFor("new block saved", async () => {
    const d = await getDoc(doc.id);
    return blocks(d).length === before + 1 ? d : null;
  });
  const names = blocks(saved).map((b) => b.name);
  if (new Set(names).size !== names.length) throw new Error(`duplicate block names: ${names.join(", ")}`);
  doc = saved;
  return `new block ${names.at(-1)}`;
});

await step("f", "model edit shows up without reload; next user edit saves without conflict", async () => {
  const sub = byText(doc, "TruLaser");
  if (!sub) throw new Error("subline block not found");
  await ui.blur();
  await modelSetText(doc.id, sub.name, "Vom Modell geändert");
  await waitFor("model text in the designer", async () => (await ui.domText(sub.name)) === "Vom Modell geändert", 10000);
  if ((await page.evaluate(() => window.__marker)) !== "alive") throw new Error("page was reloaded");
  const status = await ui.status();
  await ui.typeInBlock(headline.name, `${HEADLINE} 2`);
  await ui.blur();
  const saved = await waitFor("user edit after model edit", async () => {
    const d = await getDoc(doc.id);
    return blocks(d).find((b) => b.name === headline.name)?.content === `${HEADLINE} 2` ? d : null;
  });
  if (byText(saved, "Vom Modell")?.content !== "Vom Modell geändert") throw new Error("the model's change was overwritten");
  doc = saved;
  return `via apply_asset_edits; status "${status}"`;
});
await page.close();

// ---- g: conflict ----
await step("g", "conflict: model edit lands while a local edit is pending → one consistent state", async () => {
  const d0 = await createAsset();
  const p = await newPage();
  await p.goto(`${base}/editor?asset=${d0.id}`);
  const s = surface(p, p);
  await s.ready(d0);
  const head = byText(d0, "Laserschneiden");
  const sub = byText(d0, "TruLaser");
  await s.typeInBlock(head.name, "Lokale Änderung");
  const seen = [];
  const watcher = setInterval(() => s.status().then((t) => seen.push(t)).catch(() => {}), 100);
  await s.blur();
  await modelSetText(d0.id, sub.name, "Modell gewinnt");
  await waitFor("model text in the designer", async () => (await s.domText(sub.name)) === "Modell gewinnt", 10000);
  await sleep(3500);
  clearInterval(watcher);
  const server = await getDoc(d0.id);
  const v = server.version;
  const serverHead = byText(server, "Lokale") ? "local" : "model";
  const shownHead = await s.domText(head.name);
  const wantHead = blocks(server).find((b) => b.name === head.name).content;
  if (shownHead !== wantHead) throw new Error(`designer shows "${shownHead}" but the server has "${wantHead}"`);
  await sleep(2500);
  if ((await getDoc(d0.id)).version !== v) throw new Error("version kept changing after the conflict (save loop)");
  const notice = seen.includes("Updated by the assistant");
  await p.close();
  return `server kept the ${serverHead} headline, notice ${notice ? "shown" : "NOT seen"}, final version ${v}`;
});

// ---- h: download ----
await step("h", "Download PDF → file contains the edited headline", async () => {
  const d0 = await createAsset();
  const p = await newPage();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-smoke-dl-"));
  const cdp = await p.createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir });
  await p.goto(`${base}/editor?asset=${d0.id}`);
  const s = surface(p, p);
  await s.ready(d0);
  const head = byText(d0, "Laserschneiden");
  await s.typeInBlock(head.name, "Download Test Überschrift");
  await s.blur();
  // No wait for the autosave: Download has to flush the pending edit first.
  await p.click("#design-download");
  const file = await waitFor("downloaded pdf", () => fs.readdirSync(dir).find((f) => f.endsWith(".pdf")), 30000);
  await sleep(300);
  const text = execFileSync("pdftotext", [path.join(dir, file), "-"]).toString();
  if (!text.includes("Download Test Überschrift")) throw new Error(`headline missing in the PDF text: ${text.slice(0, 200)}`);
  await p.close();
  return `${file}, ${fs.statSync(path.join(dir, file)).size} bytes`;
});

// ---- i: sandboxed iframe (opaque origin), like a host app ----
await step("i", "inside <iframe sandbox=allow-scripts> (opaque origin): opens the asset and saves", async () => {
  const d0 = await createAsset();
  const html = (await (await fetch(`${base}/editor`)).text()).replace('window.__CANVAS_BASE__=""', `window.__CANVAS_BASE__=${JSON.stringify(base)}`);
  if (!html.includes(JSON.stringify(base))) throw new Error("could not inject __CANVAS_BASE__ into the editor html");
  const harness = http.createServer((req, res) => {
    if (req.url?.startsWith("/app")) res.setHeader("content-type", "text/html").end(html);
    else res.setHeader("content-type", "text/html").end(`<!doctype html><body style="margin:0"><iframe id="f" sandbox="allow-scripts allow-downloads" style="position:fixed;inset:0;width:100%;height:100%;border:0" src="/app?standalone=1&asset=${d0.id}"></iframe>`);
  });
  await new Promise((r) => harness.listen(0, "127.0.0.1", r));
  try {
    const p = await newPage();
    await p.goto(`http://127.0.0.1:${harness.address().port}/`);
    const frame = await waitFor("iframe", () => p.frames().find((f) => f !== p.mainFrame() && f.url().includes("/app")));
    const origin = await frame.evaluate(() => self.origin);
    if (origin !== "null") throw new Error(`iframe is not opaque (origin ${origin})`);
    const s = surface(p, frame);
    await s.ready(d0);
    const head = byText(d0, "Laserschneiden");
    await s.typeInBlock(head.name, "Aus dem Iframe");
    await s.blur();
    const saved = await waitFor("iframe edit saved", async () => {
      const d = await getDoc(d0.id);
      return blocks(d).find((b) => b.name === head.name)?.content === "Aus dem Iframe" ? d : null;
    });
    await p.screenshot({ path: path.join(imgDir, "ui-iframe.png") });
    await p.close();
    return `origin "${origin}", version ${saved.version}`;
  } finally {
    harness.close();
  }
});

// ---- j: touch-up regression ----
await step("j", "touch-up mode still opens a PDF (overlay editor)", async () => {
  const created = await fetch(`${base}/api/docs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pdfBase64: fixture.toString("base64"), fileName: "sample-onepager.pdf" }) });
  if (!created.ok) throw new Error(`POST /api/docs failed: ${created.status}`);
  const { id } = await created.json();
  const p = await newPage();
  await p.goto(`${base}/editor?doc=${id}`);
  await waitFor("overlay pages", () => p.evaluate(() => document.querySelectorAll("#pages canvas, #pages .page").length > 0), 30000);
  const hidden = await p.evaluate(() => ({ design: document.getElementById("design-app").hidden, touchup: !document.getElementById("app").hidden }));
  if (!hidden.design || !hidden.touchup) throw new Error(`wrong surface visible: ${JSON.stringify(hidden)}`);
  await sleep(800);
  await p.screenshot({ path: path.join(imgDir, "ui-touchup.png") });
  await p.close();
  return "overlay rendered, design surface hidden";
});

await browser.close();
mcpClient?.close().catch(() => {});
if (pageErrors.length) console.log(`page errors:\n  ${[...new Set(pageErrors)].join("\n  ")}`);
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} steps ok · screenshots in ${imgDir}`);
process.exit(failed.length ? 1 : 0);

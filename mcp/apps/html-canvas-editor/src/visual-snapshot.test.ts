import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, test } from "node:test";
import { build } from "vite";
import { closeBlockCompiler, compileHtmlBlockWithBrowser, withBrowserContext } from "./block-compiler.ts";
import { findChromiumExecutable } from "./pdf.ts";
import { noisePng } from "../tests/fixtures/noise-png.ts";
import { emptyDeck, type SlideComponent } from "./types.ts";
import { DEFAULT_MAX_IMAGE_BYTES, renderCanvasSnapshot, type CanvasSnapshotResult } from "./visual-snapshot.ts";

const hasChromium = (() => { try { return Boolean(findChromiumExecutable()); } catch { return false; } })();
const browserOnly = { skip: hasChromium ? false : "Chromium not installed" };
const pngSignature = "89504e470d0a1a0a";

before(async () => {
  if (hasChromium && !existsSync("dist/block-compiler.iife.js")) {
    await build({ configFile: "vite.config.block-compiler.ts", logLevel: "silent" });
  }
});
after(closeBlockCompiler);

function layer(id: string, type: SlideComponent["type"], props: Partial<SlideComponent> = {}): SlideComponent {
  return { id, type, name: id, x: 100, y: 80, width: 250, height: 100, opacity: 1, ...props };
}

function deckFixture() {
  const deck = emptyDeck("Visual snapshot test");
  deck.width = 1200;
  deck.height = 1600;
  deck.mode = "slide";
  deck.revision = 42;
  deck.slides[0].background = "#1c3556";
  deck.slides[0].components = [
    layer("hero", "container", { x: 40, y: 40, width: 900, height: 370, background: "#fff" }),
    layer("headline", "text", { text: "Invisible headline", height: 54, fontFamily: "Arial", fontSize: 200, color: "#fff" }),
    layer("caption", "text", { x: 540, y: 180, text: "A readable caption", fontFamily: "Arial", fontSize: 20, color: "#222" }),
    layer("off-page", "container", { x: 1150, width: 200, rotation: 12, background: "#5fe" }),
  ];
  return deck;
}

function assertPng(result: CanvasSnapshotResult) {
  const png = Buffer.from(result.imageBase64, "base64");
  assert.equal(result.mimeType, "image/png");
  assert.equal(png.subarray(0, 8).toString("hex"), pngSignature);
  assert.equal(png.readUInt32BE(16), result.width);
  assert.equal(png.readUInt32BE(20), result.height);
  assert.equal(png.length, result.imageBytes);
  assert.ok(png.length > 200 && png.length < 180 * 1024, `PNG size: ${png.length}`);
}

test("full PNG is bounded, compact and exercises the warm snapshot path", browserOnly, async t => {
  const deck = deckFixture();
  const original = JSON.stringify(deck);
  const cold = await renderCanvasSnapshot(deck);
  assertPng(cold);
  assert.deepEqual(cold.clip, { x: 0, y: 0, w: 1200, h: 1600 });
  assert.ok(cold.width <= 1024 && cold.height <= 1440 && cold.scale < 1);
  const timings = [];
  for (let i = 0; i < 3; i++) {
    const result = await renderCanvasSnapshot(deck);
    timings.push(result.elapsedMs);
    assertPng(result);
  }
  const median = timings.slice().sort((a, b) => a - b)[1];
  t.diagnostic(`Warm 1024px PNG: ${timings.map(n => n.toFixed(1)).join(", ")} ms; median ${median.toFixed(1)} ms; ${cold.imageBytes} bytes`);
  assert.ok(median < 4000, "Warm snapshots should stay below the browser deadline with headroom");
  assert.equal(JSON.stringify(deck), original);
});

test("snapshot crops to the rendered union and clamps a requested region", browserOnly, async () => {
  const deck = deckFixture();
  const component = await renderCanvasSnapshot(deck, { mode: "component", componentIds: ["headline", "caption", "missing"] });
  assertPng(component);
  assert.deepEqual(component.clip, { x: 52, y: 32, w: 786, h: 296 });
  assert.deepEqual([component.width, component.height], [786, 296]);
  assert.match(component.warnings.join(" "), /missing/);
  await assert.rejects(renderCanvasSnapshot(deck, { mode: "component", componentIds: ["unknown"] }), /unknown/);
  const region = await renderCanvasSnapshot(deck, { mode: "region", region: { x: 1050, y: -30, w: 500, h: 310 },
    maxWidth: 75, maxHeight: 140 });
  assertPng(region);
  assert.deepEqual(region.clip, { x: 1050, y: 0, w: 150, h: 280 });
  assert.deepEqual([region.width, region.height], [75, 140]);
});

test("rendered diagnostics find overflowing white-on-white text and rotated off-page bounds", browserOnly, async () => {
  const result = await renderCanvasSnapshot(deckFixture(), {
    mode: "region", region: { x: 60, y: 50, w: 340, h: 240 },
  });
  const overflow = result.diagnostics.overflows.find(d => d.id === "headline");
  assert.ok(overflow && overflow.scrollH > overflow.clientH + 3);
  const low = result.diagnostics.lowContrast.find(d => d.id === "headline");
  assert.deepEqual(low, { id: "headline", textColor: "rgb(255, 255, 255)", bgColor: "rgb(255, 255, 255)",
    ratio: 1, required: 3, preview: "Invisible headline" });
  assert.ok(!result.diagnostics.lowContrast.some(d => d.id === "caption"));
  assert.deepEqual(result.diagnostics.outOfBounds.map(b => b.id), ["off-page"]);
  assert.ok(result.diagnostics.outOfBounds[0].w > 200);
});

const responsive = `<style>article{background:red}@media(max-width: 300px){article{background:blue}}</style>
  <article style="width:50vw;height:20px"> </article>`;

async function compile(html: string, options: Partial<Parameters<typeof compileHtmlBlockWithBrowser>[0]> = {}) {
  const result = await compileHtmlBlockWithBrowser({ html, ...options });
  assert.equal(result.compiler, "chromium", result.warnings.join(" "));
  assert.ok(result.elapsedMs > 0);
  assert.ok(Array.isArray(result.warnings));
  return result;
}

test("compiler honors the narrow viewport and exact destination width and height independently", browserOnly, async () => {
  const narrow = await compile(responsive, { width: 240, pageWidth: 240 });
  assert.equal(narrow.width, 120);
  assert.ok(narrow.components.some(c => c.background === "#0000ff"));
  const desktop = await compile(responsive, { width: 240, pageWidth: 600 });
  assert.equal(desktop.width, 300);
  assert.ok(desktop.components.some(c => c.background === "#ff0000"));
  const tiny = await compile('<div style="width:50vw;height:25px;background:#888"></div>', { width: 40 });
  assert.equal(tiny.width, 20);
  const tall = await compile(`<style>@media(min-height: 2000px){article{background:#aaa}}</style>
    <article style="width:40px;height:10vh"></article>`, { width: 240, pageWidth: 780, pageHeight: 2400 });
  assert.equal(tall.height, 240);
  assert.ok(tall.components.some(c => c.background === "#aaaaaa"));
});

test("compiler uses inherited theme tokens and typography without inserting a backdrop layer", browserOnly, async () => {
  const block = await compile(`<div style="padding:8px;background:var(--brand)">Theme</div>
    <div style="width:20px;height:20px;background:var(--ignored,#ab12cd)"></div>`, {
    width: 240, inheritedStyle: { fontFamily: "monospace", color: "#654321", backgroundColor: "#fedcba",
      cssVariables: { "--brand": "#246abc", "--ignored": 'image-set("example.png" 1x)' } },
  });
  assert.ok(block.components.some(c => c.background === "#246abc"));
  assert.ok(block.components.some(c => c.background === "#ab12cd"));
  assert.ok(!block.components.some(c => c.background === "#fedcba"));
  const text = block.components.find(c => c.text === "Theme");
  assert.equal(text?.fontFamily, "monospace");
  assert.equal(text?.color, "#654321");
});

test("three compiler jobs share the browser while reporting provenance", browserOnly, async () => {
  const blocks = await Promise.all([240, 260, 280].map(width => compile(responsive, { width })));
  assert.deepEqual(blocks.map(b => b.width), [120, 130, 140]);
});

test("queue deadline and shutdown reject waiting jobs without taking a fourth context", browserOnly, async () => {
  let started = 0;
  let allStarted!: () => void;
  const ready = new Promise<void>(resolve => { allStarted = resolve; });
  const operations = Array.from({ length: 3 }, () => withBrowserContext(async ({ signal }) => {
    if (++started === 3) allStarted();
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  }));
  const settled = Promise.allSettled(operations);
  await Promise.race([ready, settled.then(() => assert.fail("All three leases should run concurrently"))]);
  const timedOut = await compileHtmlBlockWithBrowser({ html: "<p>Wait</p>", queueTimeoutMs: 20 });
  assert.equal(timedOut.compiler, "fallback");
  assert.match(timedOut.warnings.join(" "), /queue took too long/);
  const waiting = assert.rejects(withBrowserContext(async () => assert.fail("Unexpected fourth context")), /shutting down/);
  await Promise.all([waiting, closeBlockCompiler()]);
  assert.ok((await settled).every(result => result.status === "rejected"));
});

test("unavailable browser falls back with explicit warning and elapsed time", browserOnly, async () => {
  await closeBlockCompiler();
  const previous = process.env.CHROMIUM_PATH;
  process.env.CHROMIUM_PATH = process.execPath; // is executable, but cannot start a browser
  try {
    const result = await compileHtmlBlockWithBrowser({ html: "<p>Approximate</p>" });
    assert.equal(result.compiler, "fallback");
    assert.match(result.warnings.join(" "), /unavailable/);
    assert.ok(result.elapsedMs > 0);
    assert.ok(result.components.some(c => c.text === "Approximate"));
  } finally {
    if (previous === undefined) delete process.env.CHROMIUM_PATH;
    else process.env.CHROMIUM_PATH = previous;
  }
});

test("WCAG AA: normal 14px text at ~3.5:1 is flagged while 24px large text at the same ratio is not", browserOnly, async () => {
  const deck = emptyDeck("Contrast");
  deck.width = 800; deck.height = 400; deck.mode = "slide";
  deck.slides[0].background = "#ffffff";
  // #858585 on white is ~3.7:1: passes the 3:1 large-text bar, fails the 4.5:1 normal-text bar.
  deck.slides[0].components = [
    layer("small", "text", { x: 20, y: 20, width: 300, height: 30, text: "Normal body text", fontFamily: "Arial", fontSize: 14, color: "#858585" }),
    layer("large", "text", { x: 20, y: 80, width: 400, height: 50, text: "Large heading text", fontFamily: "Arial", fontSize: 24, color: "#858585" }),
    layer("bold", "text", { x: 20, y: 160, width: 400, height: 40, text: "Bold subheading", fontFamily: "Arial", fontSize: 19, fontWeight: 700, color: "#858585" }),
    layer("medium", "text", { x: 20, y: 220, width: 400, height: 40, text: "Medium subheading", fontFamily: "Arial", fontSize: 19, fontWeight: 600, color: "#858585" }),
  ];
  const { diagnostics } = await renderCanvasSnapshot(deck);
  const flagged = new Map(diagnostics.lowContrast.map(d => [d.id, d]));
  assert.ok(flagged.has("small") && flagged.get("small")!.required === 4.5);
  assert.ok(flagged.get("small")!.ratio > 3 && flagged.get("small")!.ratio < 4.5);
  assert.ok(!flagged.has("large"), "24px text at 3.7:1 is AA-compliant");
  assert.ok(!flagged.has("bold"), "18.66px+ bold counts as large text");
  assert.ok(flagged.has("medium"), "19px at weight 600 is normal text");
});

test("tall photo-heavy pages stay inside the picture byte budget and report honest numbers", browserOnly, async () => {
  const deck = emptyDeck("Tall page");
  deck.width = 1200; deck.height = 5000; deck.mode = "free";
  const noise = noisePng(700);
  deck.slides[0].background = "#ffffff";
  deck.slides[0].components = Array.from({ length: 5 }, (_, i) =>
    layer(`photo-${i}`, "image", { x: 100, y: 100 + i * 950, width: 1000, height: 900, src: noise }));
  const result = await renderCanvasSnapshot(deck);
  assert.ok(result.imageBytes <= DEFAULT_MAX_IMAGE_BYTES, `${result.imageBytes} bytes`);
  assert.equal(Buffer.from(result.imageBase64, "base64").length, result.imageBytes);
  assert.equal(result.clippedHeight, 5000);
  assert.ok(result.reducedToFit);
  assert.equal(result.mimeType, "image/jpeg");
  assert.ok(result.scale > 0 && result.scale < 1);
  assert.ok(result.warnings.some(w => /within 180 KB/.test(w)));
  const tight = await renderCanvasSnapshot(deck, { maxImageBytes: 30_000 });
  assert.ok(tight.imageBytes <= 30_000, `${tight.imageBytes}`);
});

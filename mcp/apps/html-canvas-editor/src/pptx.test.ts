import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import { deckToPptx, parseInlineRuns } from "./pptx.ts";
import { isPptx, pptxToDeck } from "./pptx-import.ts";
import { sampleDeck } from "./sample.ts";
import { defaultComponent, emptyDeck } from "./types.ts";

test("recognises PowerPoint files by their bytes", () => {
  assert.equal(isPptx(new TextEncoder().encode("<html></html>"), "deck.html", "text/html"), false);
  assert.equal(isPptx(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0]), "deck.pptx", "application/octet-stream"), true);
});

test("round-trips a deck through PowerPoint and keeps animations", async () => {
  const original = sampleDeck();
  const layers = original.slides[0]!.components;
  layers[0]!.animation = { effect: "fade", delay: 0, duration: 600 };
  layers[1]!.animation = { effect: "fade-up", delay: 0, duration: 500, step: 1 };
  layers[2]!.animation = { effect: "scale", delay: 300, duration: 400, step: 1 };
  const animated = layers.filter((component) => component.animation);
  assert.equal(animated.length, 3);

  const bytes = await deckToPptx(original);
  assert.equal(isPptx(bytes, "deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"), true);

  const restored = await pptxToDeck(bytes);
  assert.equal(restored.slides.length, original.slides.length);

  const texts = restored.slides[0]?.components.filter((component) => component.type === "text") ?? [];
  const originalTexts = original.slides[0]?.components.filter((component) => component.type === "text") ?? [];
  assert.equal(texts.length, originalTexts.length);
  for (const [i, component] of originalTexts.entries()) {
    const back = texts[i]!;
    assert.equal(back.text, component.text);
    assert.ok(Math.abs(back.x - component.x) < 1.5, `x ${back.x} ≈ ${component.x}`);
    assert.ok(Math.abs(back.y - component.y) < 1.5, `y ${back.y} ≈ ${component.y}`);
    // The exporter adds wrap slack to text frames, so width grows slightly.
    assert.ok(back.width >= component.width - 1.5 && back.width <= component.width * 1.07 + 13, `width ${back.width} ≈ ${component.width}`);
    assert.ok(Math.abs((back.fontSize ?? 0) - (component.fontSize ?? 0)) < 1, `fontSize ${back.fontSize} ≈ ${component.fontSize}`);
  }

  const restoredAnimated = restored.slides.flatMap((slide) => slide.components).filter((component) => component.animation);
  assert.equal(restoredAnimated.length, animated.length);
  const byText = new Map(restoredAnimated.map((component) => [component.text ?? component.name, component.animation!]));
  for (const component of animated) {
    const back = byText.get(component.text ?? component.name);
    assert.ok(back, `animation survives for ${component.name}`);
    assert.equal(back.effect, component.animation!.effect);
    assert.equal(back.step ?? undefined, component.animation!.step ?? undefined);
    assert.equal(back.delay, component.animation!.delay);
  }
});

test("exports an input field as a text box with what was typed into it", async () => {
  const deck = emptyDeck("Workshop");
  const field = defaultComponent("input", 200, 200);
  field.text = "Decision: ship it";
  deck.slides[0]!.components.push(field);

  const restored = await pptxToDeck(await deckToPptx(deck));
  const texts = restored.slides[0]?.components.filter((component) => component.type === "text") ?? [];
  assert.ok(texts.some((component) => component.text === "Decision: ship it"));
});

test("parseInlineRuns preserves bold, italic, underline, strike, color, highlight, and line breaks", () => {
  const base = {
    fontFamily: "Inter",
    fontSizePx: 24,
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    highlight: null,
    color: { hex: "111827", alpha: 1 },
  };
  const paras = parseInlineRuns(
    "Hello <strong>world</strong> and <span style=\"color:#e11d48;background:#fef08a\"><em>note</em></span><br><u>Next</u> <s>old</s>",
    base,
  );
  assert.equal(paras.length, 2);
  assert.equal(paras[0]!.find((r) => r.text === "world")?.style.bold, true);
  const noteRun = paras[0]!.find((r) => r.text === "note");
  assert.ok(noteRun);
  assert.equal(noteRun.style.italic, true);
  assert.equal(noteRun.style.color?.hex, "E11D48");
  assert.equal(noteRun.style.highlight?.hex, "FEF08A");
  assert.equal(paras[1]!.find((r) => r.text === "Next")?.style.underline, true);
  assert.equal(paras[1]!.find((r) => r.text === "old")?.style.strike, true);
});

test("deckToPptx exports dynamic A4 slide size, rich inline runs, arrow labels, borders, radial gradients, and native groups", async () => {
  const deck = emptyDeck("A4 Hardening");
  deck.width = 794;
  deck.height = 1123;
  const slide = deck.slides[0]!;
  slide.width = 794;
  slide.height = 1123;

  const richText = defaultComponent("text", 40, 40);
  richText.text = "Bold and Highlight";
  richText.html = "<strong>Bold</strong> and <mark>Highlight</mark>";
  richText.paddingTop = 10;
  richText.paddingLeft = 14;
  richText.verticalAlign = "middle";
  richText.rotation = 12;

  const card = defaultComponent("container", 40, 200);
  card.width = 300;
  card.height = 160;
  card.background = "radial-gradient(circle, #3b82f6 0%, #1e3a8a 100%)";
  card.borderWidth = 2;
  card.borderColor = "#93c5fd";
  card.groupId = "grp-card-1";

  const label = defaultComponent("text", 60, 230);
  label.text = "Grouped label";
  label.fontStyle = "italic";
  label.textDecoration = "underline";
  label.groupId = "grp-card-1";

  const arrow = defaultComponent("arrow", 400, 220);
  arrow.text = "Next step";
  arrow.x1 = 400;
  arrow.y1 = 260;
  arrow.x2 = 640;
  arrow.y2 = 260;

  slide.components.push(richText, card, label, arrow);

  const bytes = await deckToPptx(deck);
  const zip = await JSZip.loadAsync(bytes);
  const presXml = await zip.file("ppt/presentation.xml")!.async("string");
  const slideXml = await zip.file("ppt/slides/slide1.xml")!.async("string");

  // Dynamic A4 slide size: 794 * 6350 = 5041900, 1123 * 6350 = 7131050
  assert.match(presXml, /<p:sldSz cx="5041900" cy="7131050"/);
  // Rich inline runs + directional insets + vertical anchor + rotation
  assert.match(slideXml, /b="1"/);
  assert.match(slideXml, /<a:highlight>/);
  assert.match(slideXml, /anchor="ctr"/);
  assert.match(slideXml, /rot="720000"/);
  // Radial gradient + border stroke + native group + arrow pill label
  assert.match(slideXml, /<a:path path="circle">/);
  assert.match(slideXml, /<a:ln w="12700">/);
  assert.match(slideXml, /<p:grpSp>/);
  assert.match(slideXml, />Next step</);
  // Plain text component-level italic + underline
  assert.match(slideXml, /i="1"/);
  assert.match(slideXml, /u="sng"/);
});

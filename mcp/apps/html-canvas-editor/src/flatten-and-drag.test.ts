import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateMediaQuery, isVisuallyHiddenOrOffscreen, rewriteCss } from "./flatten.ts";
import { deckToHtml, htmlToDeck } from "./html.ts";
import type { SlideComponent } from "./types.ts";
import { emptyDeck, emptySlide, findEnclosedHigherZLayers } from "./types.ts";

test("evaluateMediaQuery and rewriteCss resolve responsive breakpoints against virtual desktop layout width", () => {
  // Desktop 1280px layout vs mobile/tablet breakpoints
  assert.equal(evaluateMediaQuery("(max-width: 960px)", 1280, 1080), false);
  assert.equal(evaluateMediaQuery("(max-width: 960px)", 700, 1080), true);
  assert.equal(evaluateMediaQuery("(min-width: 1024px)", 1280, 1080), true);
  assert.equal(evaluateMediaQuery("(min-width: 60rem)", 1280, 1080), true);
  assert.equal(evaluateMediaQuery("(width <= 960px)", 1280, 1080), false);
  assert.equal(evaluateMediaQuery("(width >= 1200px)", 1280, 1080), true);
  assert.equal(evaluateMediaQuery("screen and (min-width: 900px) and (max-width: 1400px)", 1280, 1080), true);
  assert.equal(evaluateMediaQuery("not screen and (max-width: 768px)", 1280, 1080), true);
  assert.equal(evaluateMediaQuery("(max-width: 600px), (min-width: 1200px)", 1280, 1080), true);
  assert.equal(evaluateMediaQuery("print", 1280, 1080), false);
  assert.equal(evaluateMediaQuery("(orientation: landscape)", 1280, 1080), true);
  assert.equal(evaluateMediaQuery("(orientation: portrait)", 1280, 1080), false);

  const sampleCss = `
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); }
    @media (max-width: 960px) {
      .grid { grid-template-columns: 1fr; }
      .nav-links { display: none; }
    }
    @media (min-width: 1024px) {
      .hero-title { font-size: 56px; }
    }
    @media print {
      .no-print { display: none; }
    }
  `;
  const desktopRewritten = rewriteCss(sampleCss, 1280, 1080);
  assert.ok(desktopRewritten.includes("grid-template-columns: repeat(4, 1fr)"));
  assert.ok(desktopRewritten.includes("font-size: 56px"), "Matching min-width block should be unwrapped");
  assert.ok(!desktopRewritten.includes("grid-template-columns: 1fr"), "Mobile max-width block must be dropped at 1280px");
  assert.ok(!desktopRewritten.includes(".nav-links"), "Mobile nav-hiding rule must be dropped at 1280px");
  assert.ok(!desktopRewritten.includes(".no-print"), "Print rules must be dropped");
  assert.ok(!desktopRewritten.includes("@media"), "Resolved viewport media queries should not remain as @media rules");

  // Nested @media blocks
  const nestedCss = `
    @media screen and (min-width: 800px) {
      .outer { color: blue; }
      @media (max-width: 1000px) {
        .inner-drop { color: red; }
      }
      @media (min-width: 1200px) {
        .inner-keep { color: green; }
      }
    }
  `;
  const nestedRewritten = rewriteCss(nestedCss, 1280, 1080);
  assert.ok(nestedRewritten.includes(".outer"));
  assert.ok(nestedRewritten.includes(".inner-keep"));
  assert.ok(!nestedRewritten.includes(".inner-drop"));
});

test("isVisuallyHiddenOrOffscreen filters skip links, sr-only boxes, and clipped accessibility helpers", () => {
  const rootRect = { left: 0, top: 0, right: 1280, bottom: 2400, width: 1280, height: 2400 };
  const baseStyle = {
    display: "block",
    visibility: "visible",
    position: "static",
    overflow: "visible",
    overflowX: "visible",
    overflowY: "visible",
    clip: "auto",
    clipPath: "none",
  };
  const visibleEl = { classList: [] } as unknown as Element;
  assert.equal(
    isVisuallyHiddenOrOffscreen(
      visibleEl,
      baseStyle,
      { left: 40, top: 40, right: 240, bottom: 80, width: 200, height: 40 },
      rootRect,
    ),
    false,
  );

  // Skip link translated above top edge (translateY(-100%))
  assert.equal(
    isVisuallyHiddenOrOffscreen(
      { classList: ["skip-link"] } as unknown as Element,
      { ...baseStyle, position: "fixed" },
      { left: 16, top: -44, right: 180, bottom: -4, width: 164, height: 40 },
      rootRect,
    ),
    true,
  );
  // Offscreen without skip-link class name
  assert.equal(
    isVisuallyHiddenOrOffscreen(
      visibleEl,
      { ...baseStyle, position: "absolute" },
      { left: 16, top: -50, right: 180, bottom: -2, width: 164, height: 48 },
      rootRect,
    ),
    true,
  );
  // 1x1 visually hidden box
  assert.equal(
    isVisuallyHiddenOrOffscreen(
      visibleEl,
      { ...baseStyle, position: "absolute", overflow: "hidden" },
      { left: 10, top: 10, right: 11, bottom: 11, width: 1, height: 1 },
      rootRect,
    ),
    true,
  );
  // clip-path inset(50%)
  assert.equal(
    isVisuallyHiddenOrOffscreen(
      visibleEl,
      { ...baseStyle, clipPath: "inset(50%)" },
      { left: 10, top: 10, right: 120, bottom: 30, width: 110, height: 20 },
      rootRect,
    ),
    true,
  );
});

test("findEnclosedHigherZLayers returns interior higher-z children and atomic group siblings", () => {
  const bgBanner: SlideComponent = { id: "bg", name: "Banner", opacity: 1, type: "container", x: 0, y: 0, width: 1280, height: 600 };
  const heroCard: SlideComponent = { id: "hero", name: "Hero", opacity: 1, type: "container", x: 80, y: 100, width: 800, height: 340 };
  const heroTitle: SlideComponent = { id: "title", name: "Title", opacity: 1, type: "text", x: 120, y: 140, width: 600, height: 60, text: "Bolton" };
  const btnBg: SlideComponent = {
    id: "btn-bg",
    name: "Button box",
    opacity: 1,
    type: "container",
    x: 120,
    y: 260,
    width: 180,
    height: 44,
    groupId: "grp-ctrl-1",
  };
  const btnLabel: SlideComponent = {
    id: "btn-label",
    name: "Button label",
    opacity: 1,
    type: "text",
    x: 132,
    y: 270,
    width: 160,
    height: 24,
    text: "Start the guide",
    groupId: "grp-ctrl-1",
  };
  const outsideCard: SlideComponent = { id: "outside", name: "Outside", opacity: 1, type: "container", x: 920, y: 100, width: 300, height: 200 };

  const components = [bgBanner, heroCard, heroTitle, btnBg, btnLabel, outsideCard];
  const enclosed = findEnclosedHigherZLayers(components, heroCard).map((c) => c.id);

  assert.deepEqual(enclosed, ["title", "btn-bg", "btn-label"]);
  // Background banner below heroCard is NOT moved when heroCard moves
  assert.ok(!enclosed.includes("bg"));
  // Sibling card outside heroCard bounds is NOT moved
  assert.ok(!enclosed.includes("outside"));
});

test("whiteSpace nowrap and inline highlight spans round-trip through HTML without deck-data script", () => {
  const deck = emptyDeck("Button Test");
  deck.mode = "free";
  const slide = emptySlide("Page 1");
  slide.components.push(
    {
      id: "btn-text",
      name: "Button text",
      opacity: 1,
      type: "text",
      x: 40,
      y: 40,
      width: 210,
      height: 32,
      text: "Copy a starter prompt",
      whiteSpace: "nowrap",
      fontSize: 14,
    },
    {
      id: "hl-prose",
      name: "Highlight prose",
      opacity: 1,
      type: "text",
      x: 40,
      y: 100,
      width: 500,
      height: 40,
      text: "Use clear prompts every day.",
      html: 'Use <span style="background-color:#dbeafe;border-bottom:2px solid #2563eb;border-radius:4px;padding:0 4px">clear prompts</span> every day.',
      fontSize: 16,
    },
  );
  deck.slides = [slide];

  const html = deckToHtml(deck).replace(/<script id="deck-data"[\s\S]*?<\/script>/i, "");
  assert.ok(html.includes("white-space:nowrap"));
  const reparsed = htmlToDeck(html);
  const btnComp = reparsed.slides[0]?.components.find((c) => c.id === "btn-text");
  assert.equal(btnComp?.whiteSpace, "nowrap");
  const hlComp = reparsed.slides[0]?.components.find((c) => c.id === "hl-prose");
  assert.ok(hlComp?.html?.includes("border-bottom:2px solid #2563eb"));
});

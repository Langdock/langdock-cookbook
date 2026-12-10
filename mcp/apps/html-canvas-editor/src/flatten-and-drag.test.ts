import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeAlignedTextBox,
  cssPaintRank,
  evaluateMediaQuery,
  isInlineHighlightBoxShadow,
  isVisuallyHiddenOrOffscreen,
  parseSvgDataUriSize,
  resolveSmallBgImageRect,
  rewriteCss,
  computeLineMetricsFromRects,
  isInsideClosedDetails,
} from "./flatten.ts";
import { sanitizeInlineStyleAttr } from "./render.ts";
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

test("computeAlignedTextBox preserves visual center and right edges when adding width slack", () => {
  // Centered button label: midpoint must stay invariant
  const centered = computeAlignedTextBox(100, 82.4, 8, "center");
  const origCenter = 100 + 82.4 / 2;
  const nextCenter = centered.x + centered.width / 2;
  assert.equal(centered.width, 91);
  assert.ok(Math.abs(nextCenter - origCenter) < 0.01, `center drifted: ${origCenter} vs ${nextCenter}`);

  // Right-aligned badge: right edge must stay invariant
  const right = computeAlignedTextBox(200, 64.2, 6, "right");
  const origRight = 200 + 64.2;
  const nextRight = right.x + right.width;
  assert.equal(right.width, 71);
  assert.ok(Math.abs(nextRight - origRight) < 0.01, `right edge drifted: ${origRight} vs ${nextRight}`);

  // Left-aligned text: left edge stays anchored
  const left = computeAlignedTextBox(50, 120.3, 6, "left");
  assert.equal(left.x, 50);
  assert.equal(left.width, 127);
});

test("parseSvgDataUriSize and resolveSmallBgImageRect size auto background SVG icons cleanly", () => {
  const chevronUrlEncoded =
    "data:image/svg+xml," +
    encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="6" viewBox="0 0 10 6"><path d="M1 1l4 4 4-4"/></svg>`);
  assert.deepEqual(parseSvgDataUriSize(chevronUrlEncoded), { width: 10, height: 6 });

  const viewBoxOnlyBase64 =
    "data:image/svg+xml;base64," +
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 12"><rect width="16" height="12"/></svg>`).toString("base64");
  assert.deepEqual(parseSvgDataUriSize(viewBoxOnlyBase64), { width: 16, height: 12 });

  const selectRect = {
    x: 1000,
    y: 16,
    left: 1000,
    top: 16,
    width: 140,
    height: 36,
    right: 1140,
    bottom: 52,
    toJSON: () => ({}),
  } as DOMRect;
  const style = {
    backgroundRepeat: "no-repeat",
    backgroundSize: "auto",
    backgroundPositionX: "calc(100% - 11px)",
    backgroundPositionY: "50%",
    backgroundPosition: "",
  } as CSSStyleDeclaration;

  const iconRect = resolveSmallBgImageRect(style, selectRect, chevronUrlEncoded);
  assert.ok(iconRect, "expected resolved small SVG chevron rect");
  assert.equal(iconRect!.width, 10);
  assert.equal(iconRect!.height, 6);
  // Placed near right edge (140 - 11 - 10 = 119 or calc(100% - 11px) = 129 -> right-aligned inside 140px box)
  assert.ok(iconRect!.left >= 1110 && iconRect!.right <= 1140);
  assert.equal(iconRect!.top, 16 + (36 - 6) / 2);

  // Full-box background images must return null (not treated as small icon)
  const bigSvg =
    "data:image/svg+xml," +
    encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="140" height="36"></svg>`);
  assert.equal(resolveSmallBgImageRect(style, selectRect, bigSvg), null);
});

test("cssPaintRank follows CSS 2.1 stacking order for positioned and static siblings", () => {
  const cmp = (a: [number, number], b: [number, number]) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]);
  const negZ = cssPaintRank("relative", "-1");
  const staticFlow = cssPaintRank("static", "auto");
  const posAuto = cssPaintRank("absolute", "auto");
  const posZero = cssPaintRank("relative", "0");
  const posOne = cssPaintRank("absolute", "1");
  const posTen = cssPaintRank("fixed", "10");

  assert.ok(cmp(negZ, staticFlow) < 0, "negative z-index paints behind static flow");
  assert.ok(cmp(staticFlow, posAuto) < 0, "positioned auto paints above static flow");
  assert.equal(cmp(posAuto, posZero), 0, "positioned auto and z-index 0 share the same paint tier");
  assert.ok(cmp(posAuto, posOne) < 0, "positive z-index paints above positioned auto");
  assert.ok(cmp(posOne, posTen) < 0, "higher positive z-index paints above lower positive z-index");
});

test("isInlineHighlightBoxShadow and sanitizeInlineStyleAttr preserve inset highlights safely", () => {
  assert.equal(isInlineHighlightBoxShadow("none"), true);
  assert.equal(isInlineHighlightBoxShadow("inset 0 -2px 0 rgba(0, 79, 159, 0.45)"), true);
  assert.equal(
    isInlineHighlightBoxShadow("inset 0 -2px 0 #004f9f, inset 0 0 0 1px rgba(0, 79, 159, 0.2)"),
    true,
  );
  assert.equal(isInlineHighlightBoxShadow("0 4px 12px rgba(0, 0, 0, 0.12)"), false);
  assert.equal(isInlineHighlightBoxShadow("inset 0 -2px 0 #004f9f, 0 2px 6px rgba(0, 0, 0, 0.1)"), false);

  const sanitized = sanitizeInlineStyleAttr(
    "background-color:rgba(0, 79, 159, 0.08);box-shadow:inset 0 -2px 0 #004f9f;border-radius:3px;box-decoration-break:clone;-webkit-box-decoration-break:clone;background-image:url(https://evil.example/x.png)",
  );
  assert.ok(sanitized.includes("box-shadow:inset 0 -2px 0 #004f9f"));
  assert.ok(sanitized.includes("box-decoration-break:clone"));
  assert.ok(sanitized.includes("-webkit-box-decoration-break:clone"));
  assert.ok(!sanitized.includes("url("), "unsafe url() must be stripped");
});

test("rewriteCss converts modern viewport units and htmlToDeck strips semicolon @import rules cleanly", () => {
  const css = ".hero { min-height: 100dvh; width: 50svw; padding: 2vmin 3vmax; }";
  const rewritten = rewriteCss(css, 1280, 900);
  assert.ok(!/\b(?:dvh|svw|vmin|vmax)\b/i.test(rewritten), `expected viewport units rewritten: ${rewritten}`);
  assert.ok(rewritten.includes("900.00px"));
  assert.ok(rewritten.includes("640.00px"));
  assert.ok(rewritten.includes("18.00px"));
  assert.ok(rewritten.includes("38.40px"));

  const html = `<!doctype html><html><head><style>
    @import url("https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap");
    .title { color: #004f9f; font-size: 32px; }
  </style></head><body><h1 class="title">Guide Title</h1></body></html>`;
  const deck = htmlToDeck(html);
  const titleComp = deck.slides[0]?.components.find((c) => c.text?.includes("Guide Title"));
  assert.ok(titleComp);
  assert.equal(titleComp!.color, "#004f9f");
});

test("computeLineMetricsFromRects clusters wrapped lines and infers line-height ratio", () => {
  const multi = computeLineMetricsFromRects(
    [
      { top: 10, bottom: 30, height: 20, width: 120 },
      { top: 11, bottom: 29, height: 18, width: 60 },
      { top: 38, bottom: 58, height: 20, width: 150 },
      { top: 66, bottom: 86, height: 20, width: 90 },
    ],
    16,
    "normal",
  );
  assert.equal(multi.lineCount, 3);
  assert.equal(multi.firstLineHeight, 20);
  assert.ok(Math.abs(multi.lineHeight - 28 / 16) < 0.001);

  const single = computeLineMetricsFromRects(
    [{ top: 10, bottom: 31, height: 21, width: 140 }],
    16,
    "normal",
  );
  assert.equal(single.lineCount, 1);
  assert.equal(single.firstLineHeight, 21);
  assert.ok(Math.abs(single.lineHeight - 21 / 16) < 0.001);

  const explicit = computeLineMetricsFromRects(
    [{ top: 10, bottom: 30, height: 20, width: 140 }],
    16,
    "24px",
  );
  assert.equal(explicit.lineCount, 1);
  assert.equal(explicit.lineHeight, 1.5);
});

test("isInsideClosedDetails hides non-summary descendants of closed details while keeping summary and open details visible", () => {
  const makeNode = (tagName: string, attrs: Record<string, string> = {}) => {
    const node: any = {
      nodeType: 1,
      tagName,
      parentElement: null,
      children: [] as any[],
      hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
    };
    return node;
  };

  const closedDetails = makeNode("DETAILS");
  const summary = makeNode("SUMMARY");
  const summarySpan = makeNode("SPAN");
  const hiddenP = makeNode("P");
  const hiddenText = { nodeType: 3, parentElement: hiddenP };
  summary.parentElement = closedDetails;
  summarySpan.parentElement = summary;
  hiddenP.parentElement = closedDetails;
  closedDetails.children = [summary, hiddenP];
  summary.children = [summarySpan];

  assert.equal(isInsideClosedDetails(closedDetails), false);
  assert.equal(isInsideClosedDetails(summary), false);
  assert.equal(isInsideClosedDetails(summarySpan), false);
  assert.equal(isInsideClosedDetails(hiddenP), true);
  assert.equal(isInsideClosedDetails(hiddenText as unknown as Node), true);

  const openDetails = makeNode("DETAILS", { open: "" });
  const visibleP = makeNode("P");
  visibleP.parentElement = openDetails;
  openDetails.children = [visibleP];
  assert.equal(isInsideClosedDetails(visibleP), false);
});

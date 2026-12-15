import assert from "node:assert/strict";
import { test } from "node:test";
import { canExportInlineHtml, decodeHtmlEntities, deckToHtml, htmlToDeck, stripInlineTags } from "./html.ts";
import { sampleDeck } from "./sample.ts";
import { arrowGeometry, defaultComponent, emptyDeck, renderArrowSvgMarkup, syncArrowBounds } from "./types.ts";

test("round-trips the sample deck through HTML", () => {
  const original = sampleDeck();
  const html = deckToHtml(original);
  const restored = htmlToDeck(html);
  assert.equal(restored.title, original.title);
  assert.equal(restored.slides.length, original.slides.length);
  assert.equal(restored.slides[0]?.components[1]?.text, original.slides[0]?.components[1]?.text);
});

test("turns uploaded slide HTML into editable text", () => {
  const restored = htmlToDeck(`
    <div class="slide" style="background:#F1F0ED">
      <h1 data-slot="title">Hello from the agent</h1>
      <p data-slot="subtitle">Move this copy without another prompt.</p>
    </div>
  `);
  assert.equal(restored.slides.length, 1);
  const texts = restored.slides[0]?.components.filter((component) => component.type === "text") ?? [];
  assert.equal(texts.length >= 2, true);
  assert.match(texts.map((component) => component.text).join(" "), /Hello from the agent/);
  assert.ok(restored.rawHtml);
});

test("exports input fields as fillable textareas that survive a re-import", () => {
  const deck = emptyDeck("Workshop");
  const field = defaultComponent("input", 200, 200);
  field.text = '\nWe said <b>yes</b> & "maybe"';
  field.placeholder = 'Your "answer"';
  deck.slides[0]!.components.push(defaultComponent("text", 80, 80), field);

  const html = deckToHtml(deck);
  assert.match(html, /<textarea data-field [^>]*placeholder="Your &quot;answer&quot;"/);
  assert.match(html, /class="save"/, "a fillable deck can save a filled-in copy");
  assert.match(html, /<main class="deck"[^>]*data-stamp="[a-z0-9]+">/);
  assert.ok(!html.includes("<b>yes</b>"), "typed text is escaped, never markup");

  // Lossless through the embedded deck JSON.
  const viaJson = htmlToDeck(html).slides[0]?.components.find((component) => component.id === field.id);
  assert.deepEqual(viaJson, field);

  // And from the markup alone, should the JSON be gone.
  const bare = html.replace(/<script type="application\/json" id="deck-data">[\s\S]*?<\/script>/, "");
  const viaMarkup = htmlToDeck(bare).slides[0]?.components.find((component) => component.id === field.id);
  assert.equal(viaMarkup?.type, "input");
  assert.equal(viaMarkup?.text, field.text);
  assert.equal(viaMarkup?.placeholder, field.placeholder);
  assert.equal(viaMarkup?.fontSize, field.fontSize);
  assert.equal(viaMarkup?.padding, field.padding);
});

test("leaves decks without input fields free of the save chrome", () => {
  const html = deckToHtml(sampleDeck());
  assert.ok(!html.includes('class="save"'));
  assert.ok(!html.includes("data-stamp="));
  assert.ok(!html.includes("<textarea"));
});

import {
  collectDeckColors,
  cssColorToHex,
  formatBorder,
  isTransparent,
  parseBorder,
  resolveComponentBorder,
} from "./color.ts";
import { clampComponent, contentBounds, slideSize } from "./types.ts";

test("clampComponent is unboxed by default and only boxes in slide mode", () => {
  const original = {
    ...defaultComponent("container", -120, 1400),
    width: 2400,
    height: 1600,
  };
  const unboxed = clampComponent(original);
  assert.equal(unboxed.x, -120);
  assert.equal(unboxed.y, 1400);
  assert.equal(unboxed.width, 2400);
  assert.equal(unboxed.height, 1600);

  const boxed = clampComponent(original, { boxed: true, maxWidth: 1920, maxHeight: 1080 });
  assert.equal(boxed.x, 0);
  assert.equal(boxed.y, 0);
  assert.equal(boxed.width, 1920);
  assert.equal(boxed.height, 1080);
});

test("arbitrary HTML documents import in unboxed free mode and preserve cards and styles", () => {
  const doc = htmlToDeck(`
    <!DOCTYPE html>
    <html>
      <head><title>Product Landing Page</title></head>
      <body style="background:#f8fafc;width:1280px;min-height:1800px">
        <main>
          <div class="hero-card" style="background:#ffffff;border:2px dashed #4469fc;border-radius:16px;padding:24px;width:960px;height:240px">
            <h1 style="color:#0f172a;font-size:48px;font-style:italic;text-decoration:underline">Unboxed HTML Canvas</h1>
            <p style="color:#475569;font-size:20px">Works with any HTML document, not just slides.</p>
          </div>
        </main>
      </body>
    </html>
  `);
  assert.equal(doc.mode, "free");
  assert.equal(doc.slides.length, 1);
  const size = slideSize(doc, doc.slides[0]);
  assert.equal(size.width, 1280);
  assert.equal(size.height, 1800);
  const card = doc.slides[0]!.components.find((c) => c.type === "container");
  assert.ok(card);
  assert.equal(card.background, "#ffffff");
  assert.equal(card.borderRadius, 16);
  const heading = doc.slides[0]!.components.find((c) => c.type === "text" && c.text?.includes("Unboxed HTML Canvas"));
  assert.ok(heading);
  assert.equal(heading.fontStyle, "italic");
  assert.equal(heading.textDecoration, "underline");
});

test("round-trips rich typography, outline, shadow, spacing, and custom page dimensions", () => {
  const deck = emptyDeck("Rich Styling");
  deck.mode = "free";
  deck.width = 1440;
  deck.height = 1080;
  deck.slides[0]!.width = 1440;
  deck.slides[0]!.height = 1080;

  const text = {
    ...defaultComponent("text", 100, 120),
    text: "Styled Headline",
    fontStyle: "italic" as const,
    textDecoration: "underline line-through",
    textAlign: "justify" as const,
    color: "#2563eb",
    background: "#eff6ff",
    borderWidth: 4,
    borderStyle: "dashed" as const,
    borderColor: "#1d4ed8",
    borderRadius: 20,
    padding: 24,
    margin: 16,
    boxShadow: "0 12px 28px rgba(15, 23, 42, 0.16)",
  };
  deck.slides[0]!.components.push(text);

  const html = deckToHtml(deck);
  const bare = html.replace(/<script type="application\/json" id="deck-data">[\s\S]*?<\/script>/, "");
  const restored = htmlToDeck(bare);
  assert.equal(restored.width, 1440);
  assert.equal(restored.height, 1080);
  const restoredText = restored.slides[0]!.components.find((c) => c.id === text.id);
  assert.ok(restoredText);
  assert.equal(restoredText.fontStyle, "italic");
  assert.equal(restoredText.textDecoration, "underline line-through");
  assert.equal(restoredText.textAlign, "justify");
  assert.equal(restoredText.color, "#2563eb");
  assert.equal(restoredText.background, "#eff6ff");
  assert.equal(restoredText.borderWidth, 4);
  assert.equal(restoredText.borderStyle, "dashed");
  assert.equal(restoredText.borderColor, "#1d4ed8");
  assert.equal(restoredText.borderRadius, 20);
  assert.equal(restoredText.padding, 24);
  assert.equal(restoredText.margin, 16);
  assert.equal(restoredText.boxShadow, "0 12px 28px rgba(15, 23, 42, 0.16)");

  const bounds = contentBounds(restored.slides[0]!, 1440, 1080);
  assert.equal(bounds.width >= 1440, true);
});

test("color and border helpers parse, format, and collect deck swatches", () => {
  assert.equal(cssColorToHex("rgb(37, 99, 235)"), "#2563eb");
  assert.equal(cssColorToHex("navy"), "#1e3a8a");
  assert.equal(isTransparent("rgba(0, 0, 0, 0)"), true);
  assert.equal(isTransparent("#2563eb"), false);

  const parsed = parseBorder("4px dotted rgb(239, 68, 68)");
  assert.deepEqual(parsed, { width: 4, style: "dotted", color: "#ef4444" });
  assert.equal(formatBorder(2, "solid", "#10b981"), "2px solid #10b981");
  assert.equal(formatBorder(0, "none", "#10b981"), undefined);

  const comp = {
    ...defaultComponent("container", 0, 0),
    borderWidth: 4,
    borderStyle: "dashed" as const,
    borderColor: "#8b5cf6",
  };
  assert.equal(resolveComponentBorder(comp), "4px dashed #8b5cf6");

  const deck = sampleDeck();
  const colors = collectDeckColors(deck);
  assert.equal(colors.length > 4, true);
});

import { stripInlineHtmlToText } from "./render.ts";

test("multi-section report and dashboard HTML stays in single-page free mode", () => {
  const reportHtml = `
    <!DOCTYPE html>
    <html>
      <head><title>Quarterly Product Brief</title></head>
      <body style="background:#f5f4ef;width:1280px;min-height:1600px">
        <section class="card" style="background:#ffffff;border-radius:12px;padding:24px">
          <p><strong>Reliability.</strong> Improve service uptime across regional deployments and edge gateways.</p>
          <p><strong>Values.</strong> deliver dependable tooling and transparent status updates across every customer workspace</p>
        </section>
        <section class="card" style="background:#ffffff;border-radius:12px;padding:24px">
          <h2>Assessment</h2>
          <p>Based on the sources reviewed</p>
          <h3>Strengths</h3>
          <ul>
            <li>Consistent adoption across product, operations, and analytics teams</li>
            <li>Modular architecture supporting pages, reports, and presentation decks</li>
          </ul>
          <h3>Open questions</h3>
          <ul>
            <li><span class="badge" style="background:#fef3c7;color:#92400e">VERIFY</span> <strong>Latency target.</strong> The latest measurement was recorded in Q3.</li>
            <li><span class="badge" style="background:#fef3c7;color:#92400e">VERIFY</span> <strong>Region count.</strong> Confirm active failover regions before launch.</li>
          </ul>
        </section>
        <section class="card" style="background:#ffffff;border-radius:12px;padding:24px">
          <h2>Sources</h2>
          <p>Pages consulted for this report</p>
        </section>
      </body>
    </html>
  `;

  const deck = htmlToDeck(reportHtml);
  assert.equal(deck.mode, "free");
  assert.equal(deck.slides.length, 1);

  const components = deck.slides[0]!.components;
  const valuesText = components.find((c) => c.type === "text" && c.text?.includes("deliver dependable tooling"));
  assert.ok(valuesText, "keeps inline bold lead-in and body copy together in one text layer");
  assert.equal(
    valuesText.text,
    "Values. deliver dependable tooling and transparent status updates across every customer workspace",
  );
  assert.match(valuesText.html ?? "", /<strong>Values\.<\/strong>/);

  const badgeText = components.find((c) => c.type === "text" && c.text === "VERIFY");
  const revenueText = components.find((c) => c.type === "text" && c.text?.includes("Latency target."));
  assert.ok(badgeText);
  assert.ok(revenueText);
  assert.ok(
    revenueText.x >= badgeText.x + badgeText.width,
    "places lead-in text to the right of its VERIFY badge without overlapping",
  );
  assert.match(revenueText.html ?? "", /<strong>Latency target\.<\/strong>/);
});

test("preserves inline HTML formatting across export and falls back cleanly when text is edited", () => {
  const deck = emptyDeck("Inline Formatting");
  const richText = {
    ...defaultComponent("text", 120, 160),
    text: "Latency target. The latest measurement was recorded in Q3.",
    html: "<strong>Latency target.</strong> The latest measurement was recorded in Q3.",
  };
  deck.slides[0]!.components.push(richText);

  const exported = deckToHtml(deck);
  assert.match(exported, /<strong>Latency target\.<\/strong> The latest measurement was recorded in Q3\./);

  const bare = exported.replace(/<script type="application\/json" id="deck-data">[\s\S]*?<\/script>/, "");
  const restored = htmlToDeck(bare);
  const restoredText = restored.slides[0]!.components.find((c) => c.id === richText.id);
  assert.ok(restoredText);
  assert.equal(restoredText.text, richText.text);
  assert.equal(restoredText.html, richText.html);
  assert.equal(stripInlineHtmlToText(restoredText.html!), restoredText.text);

  // When a user edits the plain text in the canvas, stale inline HTML is ignored on export.
  restoredText.text = "Updated latency measurement confirmed for Q4.";
  const reExported = deckToHtml(restored);
  assert.match(reExported, /Updated latency measurement confirmed for Q4\./);
  assert.ok(!reExported.includes("<strong>Latency target.</strong>"));
});

test("round-trips component groupId via data-group attribute", () => {
  const deck = emptyDeck("Grouping Test");
  const card = {
    ...defaultComponent("container", 80, 100),
    width: 360,
    height: 200,
    groupId: "grp-card-1",
  };
  const heading = {
    ...defaultComponent("text", 100, 120),
    text: "Acme Overview",
    groupId: "grp-card-1",
  };
  deck.slides[0]!.components = [card, heading];

  const exported = deckToHtml(deck);
  assert.match(exported, /data-group="grp-card-1"/);

  const bare = exported.replace(/<script type="application\/json" id="deck-data">[\s\S]*?<\/script>/, "");
  const restored = htmlToDeck(bare);
  assert.equal(restored.slides[0]!.components[0]?.groupId, "grp-card-1");
  assert.equal(restored.slides[0]!.components[1]?.groupId, "grp-card-1");
});

test("creates, bends, and round-trips arrow components through HTML", () => {
  const deck = emptyDeck("Arrow Test");
  const arrow = {
    ...defaultComponent("arrow", 200, 180),
    x1: 200,
    y1: 200,
    x2: 520,
    y2: 280,
    arrowStyle: "curved" as const,
    arrowHeads: "both" as const,
    arrowDash: "dashed" as const,
    arrowCurve: -60,
    strokeColor: "#D97706",
    strokeWidth: 4,
    text: "Key dependency",
  };
  const synced = syncArrowBounds(arrow);
  const geom = arrowGeometry(synced);
  assert.equal(geom.x1, 200);
  assert.equal(geom.x2, 520);
  assert.ok(synced.width >= 320);
  assert.match(renderArrowSvgMarkup(synced).svg, /<svg[^>]+class="arrow-svg"/);

  deck.slides[0]!.components = [arrow];
  const exported = deckToHtml(deck);
  assert.match(exported, /data-component-type="arrow"/);
  assert.match(exported, /data-arrow-style="curved"/);
  assert.match(exported, /data-arrow-heads="both"/);
  assert.match(exported, /data-arrow-dash="dashed"/);

  const bare = exported.replace(/<script type="application\/json" id="deck-data">[\s\S]*?<\/script>/, "");
  const restored = htmlToDeck(bare);
  const restoredArrow = restored.slides[0]!.components.find((c) => c.id === arrow.id);
  assert.ok(restoredArrow);
  assert.equal(restoredArrow.type, "arrow");
  assert.equal(restoredArrow.x1, 200);
  assert.equal(restoredArrow.y1, 200);
  assert.equal(restoredArrow.x2, 520);
  assert.equal(restoredArrow.y2, 280);
  assert.equal(restoredArrow.arrowStyle, "curved");
  assert.equal(restoredArrow.arrowHeads, "both");
  assert.equal(restoredArrow.arrowDash, "dashed");
  assert.equal(restoredArrow.arrowCurve, -60);
  assert.equal(restoredArrow.strokeColor, "#D97706");
  assert.equal(restoredArrow.strokeWidth, 4);
  assert.equal(restoredArrow.text, "Key dependency");
});

test("round-trips arrow label typography, rich inline HTML, and deck mode without deck-data script", () => {
  const deck = emptyDeck("Arrow Typography");
  deck.mode = "free";
  const arrow = {
    ...defaultComponent("arrow", 120, 140),
    x1: 120,
    y1: 180,
    x2: 460,
    y2: 260,
    arrowStyle: "elbow" as const,
    text: "Urgent dependency",
    html: "<strong>Urgent</strong> <em>dependency</em>",
    fontSize: 22,
    fontWeight: 700,
    fontStyle: "italic" as const,
    textDecoration: "underline",
    fontFamily: "Georgia, serif",
    color: "#be123c",
  };
  deck.slides[0]!.components = [arrow];
  const exported = deckToHtml(deck);
  assert.match(exported, /data-mode="free"/);
  assert.match(exported, /<strong>Urgent<\/strong> <em>dependency<\/em>/);

  const bare = exported.replace(/<script type="application\/json" id="deck-data">[\s\S]*?<\/script>/, "");
  const restored = htmlToDeck(bare);
  assert.equal(restored.mode, "free");
  const restoredArrow = restored.slides[0]!.components.find((c) => c.id === arrow.id);
  assert.ok(restoredArrow);
  assert.equal(restoredArrow.html, "<strong>Urgent</strong> <em>dependency</em>");
  assert.equal(restoredArrow.text, "Urgent dependency");
  assert.equal(restoredArrow.fontSize, 22);
  assert.equal(restoredArrow.fontWeight, 700);
  assert.equal(restoredArrow.fontStyle, "italic");
  assert.equal(restoredArrow.textDecoration, "underline");
  assert.equal(restoredArrow.fontFamily, "Georgia, serif");
  assert.equal(restoredArrow.color, "#be123c");
});

test("round-trips table cell components with grp-table groupId", () => {
  const deck = sampleDeck();
  const gid = "grp-table-demo";
  const cells = [
    { ...defaultComponent("text", 100, 100), id: "c-0-0", groupId: gid, text: "Metric", width: 180, height: 54, fontWeight: 700, background: "#f1f5f9", border: "1px solid #cbd5e1" },
    { ...defaultComponent("text", 280, 100), id: "c-0-1", groupId: gid, text: "Q1", width: 180, height: 54, fontWeight: 700, background: "#f1f5f9", border: "1px solid #cbd5e1" },
    { ...defaultComponent("text", 100, 154), id: "c-1-0", groupId: gid, text: "Revenue", width: 180, height: 54, fontWeight: 500, background: "#ffffff", border: "1px solid #cbd5e1" },
    { ...defaultComponent("text", 280, 154), id: "c-1-1", groupId: gid, text: "$1.2M", width: 180, height: 54, fontWeight: 500, background: "#ffffff", border: "1px solid #cbd5e1" },
  ];
  deck.slides[0]!.components = cells;
  const exported = deckToHtml(deck);
  assert.match(exported, /data-group="grp-table-demo"/);
  const bare = exported.replace(/<script type="application\/json" id="deck-data">[\s\S]*?<\/script>/, "");
  const restored = htmlToDeck(bare);
  const restoredCells = restored.slides[0]!.components.filter((c) => c.groupId === gid);
  assert.equal(restoredCells.length, 4);
  assert.equal(restoredCells[0]!.text, "Metric");
  assert.equal(restoredCells[3]!.text, "$1.2M");
});

test("auto-detects slide vs free mode from HTML markup and respects explicit data-mode", () => {
  const singleSlide = htmlToDeck(`
    <section style="width:1920px;height:1080px;background:#0f172a">
      <h1>Pitch Deck Title</h1>
    </section>
  `);
  assert.equal(singleSlide.mode, "slide");

  const pageSizeSlide = htmlToDeck(`
    <style>@page { size: 1920px 1080px; }</style>
    <div><h1>Widescreen Deck</h1></div>
  `);
  assert.equal(pageSizeSlide.mode, "slide");

  const forcedFree = htmlToDeck(`
    <main class="deck" data-mode="free">
      <div class="slide"><h1>Forced Free View</h1></div>
    </main>
  `);
  assert.equal(forcedFree.mode, "free");
});


test("parses <style> blocks with CSS variables, position:absolute, grid cards, leaf divs/spans, tables, and nested .slide divs", () => {
  const complexHtml = `
    <!DOCTYPE html>
    <html>
      <head>
        <title>Q4 Architecture & Metrics</title>
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;700&display=swap">
        <style>
          :root {
            --bg-dark: #0b1220;
            --card-bg: #1e293b;
            --accent: #38bdf8;
            --text-main: #f8fafc;
            --border-subtle: 2px solid #334155;
          }
          body {
            background: var(--bg-dark);
            color: var(--text-main);
            font-family: "Space Grotesk", sans-serif;
          }
          .slide {
            width: 1920px;
            height: 1080px;
            position: relative;
            padding: 60px;
          }
          .hero-banner {
            position: absolute;
            left: 120px;
            top: 80px;
            width: 840px;
            height: 160px;
            background: var(--card-bg);
            border: var(--border-subtle);
            border-radius: 20px;
            padding: 24px;
          }
          .hero-banner .headline {
            font-size: 44px;
            font-weight: 700;
            color: var(--accent);
          }
          .kpi-grid {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 24px;
            margin-top: 240px;
          }
          .kpi-card {
            background: var(--card-bg);
            border: 1px solid #475569;
            border-radius: 16px;
            padding: 20px;
          }
          .kpi-value {
            font-size: 36px;
            font-weight: 700;
            color: #22c55e;
          }
          .kpi-label {
            font-size: 16px;
            color: #94a3b8;
          }
          table.summary-table {
            width: 900px;
            border: 1px solid #475569;
          }
          table.summary-table th {
            background: #1e293b;
            color: #38bdf8;
          }
        </style>
      </head>
      <body>
        <div class="slide" data-name="Overview">
          <div class="hero-banner">
            <div class="headline">Platform Velocity</div>
            <span>Real-time telemetry across all regions</span>
          </div>
          <div class="kpi-grid">
            <div class="kpi-card">
              <div class="kpi-value">99.98%</div>
              <div class="kpi-label">Global Uptime</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-value">42ms</div>
              <div class="kpi-label">P95 Latency</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-value">1.8M</div>
              <div class="kpi-label">Daily Active Sessions</div>
            </div>
          </div>
          <table class="summary-table">
            <thead>
              <tr><th>Region</th><th>Status</th></tr>
            </thead>
            <tbody>
              <tr><td>EU-West</td><td>Operational</td></tr>
            </tbody>
          </table>
        </div>
        <div class="slide" data-name="Next Steps">
          <div class="kpi-card">
            <h2>Rollout Schedule</h2>
            <p>Phase 2 begins in January.</p>
          </div>
        </div>
      </body>
    </html>
  `;

  const deck = htmlToDeck(complexHtml);
  assert.equal(deck.mode, "slide");
  assert.equal(deck.slides.length, 2, "preserves both nested <div class='slide'> slides without truncating at first </div>");
  assert.match(deck.fontCss ?? "", /fonts\.googleapis\.com/);

  const slide1 = deck.slides[0]!;
  assert.equal(slide1.background, "#0b1220", "inherits :root --bg-dark background from body");

  // Verify position:absolute hero-banner container and its leaf <div>/<span> children
  const heroBox = slide1.components.find((c) => c.type === "container" && c.x === 120 && c.y === 80);
  assert.ok(heroBox, "extracts position:absolute .hero-banner container at (120, 80)");
  assert.equal(heroBox.width, 840);
  assert.equal(heroBox.height, 160);
  assert.equal(heroBox.background, "#1e293b");
  assert.equal(heroBox.borderRadius, 20);
  assert.equal(heroBox.borderWidth, 2);

  const headline = slide1.components.find((c) => c.type === "text" && c.text === "Platform Velocity");
  assert.ok(headline, "extracts leaf <div class='headline'> text");
  assert.equal(headline.fontSize, 44);
  assert.equal(headline.fontWeight, 700);
  assert.equal(headline.color, "#38bdf8");

  const subspan = slide1.components.find((c) => c.type === "text" && c.text === "Real-time telemetry across all regions");
  assert.ok(subspan, "extracts leaf <span> text inside .hero-banner");

  // Verify 3-column CSS grid KPI cards are laid out horizontally across distinct X positions
  const kpi99 = slide1.components.find((c) => c.type === "text" && c.text === "99.98%");
  const kpi42 = slide1.components.find((c) => c.type === "text" && c.text === "42ms");
  const kpi18 = slide1.components.find((c) => c.type === "text" && c.text === "1.8M");
  assert.ok(kpi99 && kpi42 && kpi18, "extracts all 3 KPI values from leaf divs");
  assert.ok(kpi42.x > kpi99.x && kpi18.x > kpi42.x, "positions grid columns horizontally left-to-right");

  // Verify <table> is extracted as interactive table group (grp-table-*)
  const tableCells = slide1.components.filter((c) => c.type === "text" && c.groupId?.startsWith("grp-table"));
  assert.equal(tableCells.length, 4, "extracts 2x2 table cells with grp-table groupId");
  assert.ok(tableCells.some((c) => c.text === "EU-West"));
  assert.ok(tableCells.some((c) => c.text === "Operational"));

  // Verify Slide 2 was not lost
  const slide2 = deck.slides[1]!;
  assert.ok(slide2.components.some((c) => c.type === "text" && c.text === "Rollout Schedule"));
});

test("parseExportedDeck preserves existing data-component layers even when an agent appends raw HTML tags inside <section>", () => {
  const deck = sampleDeck();
  const exported = deckToHtml(deck).replace(/<script type="application\/json" id="deck-data">[\s\S]*?<\/script>/, "");
  const agentEdited = exported.replace(
    /<\/section>/,
    '  <div style="background:#eef2ff;border:1px solid #6366f1;border-radius:12px;padding:16px"><h3>Agent Callout</h3><p>Added without data-component attribute</p></div>\n</section>',
  );
  const parsed = htmlToDeck(agentEdited);
  assert.ok(parsed.slides[0]!.components.length > deck.slides[0]!.components.length);
  assert.ok(parsed.slides[0]!.components.some((c) => c.type === "text" && c.text === "Agent Callout"));
  assert.ok(parsed.slides[0]!.components.some((c) => c.type === "text" && c.text === "Added without data-component attribute"));
});

import { detectDeclaredPageSize, printPageCss } from "./html.ts";

test("detectDeclaredPageSize recognizes A4/A3/Letter, physical units, and ignores max-width", () => {
  assert.deepEqual(detectDeclaredPageSize("<style>@page { size: A4; margin: 0; }</style><body>Hi</body>"), {
    width: 794,
    height: 1123,
  });
  assert.deepEqual(detectDeclaredPageSize("<style>@page { size: A4 portrait; }</style><body>Hi</body>"), {
    width: 794,
    height: 1123,
  });
  assert.deepEqual(detectDeclaredPageSize("<style>@page { size: A4 landscape; }</style><body>Hi</body>"), {
    width: 1123,
    height: 794,
  });
  assert.deepEqual(detectDeclaredPageSize("<style>@page { size: 210mm 297mm; }</style><body>Hi</body>"), {
    width: 794,
    height: 1123,
  });
  assert.deepEqual(detectDeclaredPageSize("<style>.page { width: 794px; height: 1123px; }</style><div class='page'>Hi</div>"), {
    width: 794,
    height: 1123,
  });
  // max-width and border-width must not be mistaken for page width
  assert.equal(
    detectDeclaredPageSize("<style>body { max-width: 600px; border-width: 2px; }</style><body><p>Hello</p></body>"),
    null,
  );
});

test("htmlToDeck preserves A4 dimensions in free mode and keeps 1920x1080 slide / 1280 free defaults", () => {
  const a4Portrait = htmlToDeck(`<!DOCTYPE html><html><head><style>@page { size: A4; margin: 0; }</style></head><body><h1>Datasheet</h1><p>Content</p></body></html>`);
  assert.equal(a4Portrait.mode, "free");
  assert.equal(a4Portrait.width, 794);
  assert.equal(a4Portrait.height, 1123);

  const a4Landscape = htmlToDeck(`<!DOCTYPE html><html><head><style>@page { size: A4 landscape; }</style></head><body><h1>Brochure</h1></body></html>`);
  assert.equal(a4Landscape.mode, "free");
  assert.equal(a4Landscape.width, 1123);
  assert.equal(a4Landscape.height, 794);

  const slide16x9 = htmlToDeck(`<!DOCTYPE html><html><head><style>@page { size: 1920px 1080px; }</style></head><body><section class="slide"><h1>Deck</h1></section></body></html>`);
  assert.equal(slide16x9.mode, "slide");
  assert.equal(slide16x9.width, 1920);
  assert.equal(slide16x9.height, 1080);

  const plainFree = htmlToDeck(`<!DOCTYPE html><html><body><h1>Note</h1><p>No explicit size</p></body></html>`);
  assert.equal(plainFree.mode, "free");
  assert.equal(plainFree.width, 1280);
});

test("printPageCss generates dynamic @page rules for uniform and mixed-size slides", () => {
  const deck = emptyDeck("A4 Report");
  deck.width = 794;
  deck.height = 1123;
  deck.slides = [
    { id: "s1", name: "Page 1", background: "#fff", components: [] },
    { id: "s2", name: "Page 2", background: "#fff", width: 1123, height: 794, components: [] },
  ];
  const css = printPageCss(deck);
  assert.match(css, /@page\s*\{\s*size:\s*794px 1123px;\s*margin:\s*0;\s*\}/);
  assert.match(css, /@page ld-page-2\s*\{\s*size:\s*1123px 794px;\s*margin:\s*0;\s*\}/);
  const exported = deckToHtml(deck);
  assert.match(exported, /-webkit-print-color-adjust:\s*exact/);
  assert.match(exported, /\.slide:last-child\s*\{[^}]*break-after:\s*auto/);
});

test("htmlToDeck preserves bullet and numbered list markers on leaf list items", () => {
  const deck = htmlToDeck(`<!DOCTYPE html><html><body>
    <ul><li>Laser cutting</li><li>Bending</li></ul>
    <ol><li>First step</li><li>Second step</li></ol>
  </body></html>`);
  const texts = deck.slides[0]!.components.filter((c) => c.type === "text").map((c) => c.text ?? "");
  assert.ok(texts.some((t) => t.startsWith("• ") && t.includes("Laser cutting")));
  assert.ok(texts.some((t) => t.startsWith("• ") && t.includes("Bending")));
  assert.ok(texts.some((t) => t.startsWith("1. ") && t.includes("First step")));
  assert.ok(texts.some((t) => t.startsWith("2. ") && t.includes("Second step")));
});

test("decodeHtmlEntities and stripInlineTags decode named, decimal, and hex entities without corrupting literal text", () => {
  assert.equal(decodeHtmlEntities("R&amp;D &mdash; 10 &times; 5 &euro; &#8217; &#x2192;"), "R&D — 10 × 5 € ’ →");
  assert.equal(stripInlineTags("<strong>Bold</strong> &amp; <span style=\"color:red\">accent</span><br>Line 2"), "Bold & accent\nLine 2");

  const comp = defaultComponent("text", 10, 10);
  comp.text = "A & B";
  comp.html = "<strong>A</strong> &amp; B";
  assert.equal(canExportInlineHtml(comp), true);

  comp.text = "Edited text";
  assert.equal(canExportInlineHtml(comp), false);
});

test("deckToHtml and htmlToDeck round-trip new typography, directional padding, rotation, clipInset, and backdropFilter fields", () => {
  const deck = emptyDeck("Parity Deck");
  const comp = defaultComponent("text", 100, 80);
  comp.text = "Metric 123";
  comp.wordSpacing = 2.5;
  comp.fontVariantNumeric = "tabular-nums";
  comp.wordBreak = "break-word";
  comp.verticalAlign = "middle";
  comp.textOverflow = "ellipsis";
  comp.paddingTop = 12;
  comp.paddingRight = 18;
  comp.paddingBottom = 14;
  comp.paddingLeft = 20;
  comp.clipInset = "4px 6px 4px 6px round 8px";
  comp.rotation = 15;
  comp.backdropFilter = "blur(8px)";
  deck.slides[0]!.components.push(comp);

  const html = deckToHtml(deck);
  const restored = htmlToDeck(html);
  const back = restored.slides[0]!.components[0]!;
  assert.equal(back.wordSpacing, 2.5);
  assert.equal(back.fontVariantNumeric, "tabular-nums");
  assert.equal(back.wordBreak, "break-word");
  assert.equal(back.verticalAlign, "middle");
  assert.equal(back.textOverflow, "ellipsis");
  assert.equal(back.paddingTop, 12);
  assert.equal(back.paddingRight, 18);
  assert.equal(back.paddingBottom, 14);
  assert.equal(back.paddingLeft, 20);
  assert.equal(back.clipInset, "4px 6px 4px 6px round 8px");
  assert.equal(back.rotation, 15);
  assert.equal(back.backdropFilter, "blur(8px)");
});

test("detectDeclaredPageSize ignores @media print and mobile @media blocks", () => {
  const doc = `<!DOCTYPE html><html><head><style>
    .sheet { width: 794px; min-height: 1123px; }
    @media print { .sheet { width: 210mm; } body { width: 600px; } }
    @media (max-width: 640px) { .sheet { width: 375px; } }
  </style></head><body><div class="sheet"><h1>Report</h1></div></body></html>`;
  const size = detectDeclaredPageSize(doc);
  assert.ok(size);
  assert.equal(size.width, 794);
});

test("htmlToDeck resolves nested var(), calc()/clamp(), filters hidden nodes, flattens form controls, and parses table colspan/rowspan + caption", () => {
  const doc = `<!DOCTYPE html><html><head><style>
    :root { --accent-raw: #2563eb; --accent: var(--accent-raw); --pad: 16px; }
    .card { width: calc(300px + 2 * var(--pad)); padding: clamp(8px, 12px, 24px); background: var(--accent); color: #ffffff; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
    .badge::before { content: "NEW "; color: #f59e0b; }
  </style></head><body>
    <a class="skip-link" href="#main">Skip to content</a>
    <span class="sr-only">Screen reader only</span>
    <div style="display:none">Hidden block</div>
    <details><summary>Open summary</summary><p>Closed secret body</p></details>
    <div class="card"><span class="badge">Feature</span></div>
    <select><option>Draft</option><option selected>Approved</option><option>Archived</option></select>
    <input type="text" value="Q4 Forecast" />
    <table>
      <caption>Quarterly Totals</caption>
      <tr><th colspan="2">Summary</th><th>Delta</th></tr>
      <tr><td rowspan="2">North</td><td>100</td><td>+10%</td></tr>
      <tr><td>120</td><td>+20%</td></tr>
    </table>
    <svg style="display:none">
      <defs><symbol id="ic-dot" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="currentColor"/></symbol></defs>
    </svg>
    <svg aria-label="Status dot" width="24" height="24" viewBox="0 0 24 24" style="color:#111827">
      <use href="#ic-dot" />
    </svg>
  </body></html>`;
  const deck = htmlToDeck(doc);
  const comps = deck.slides[0]!.components;
  const allText = comps.filter(c => !c.hidden).map((c) => c.text ?? "").join(" | ");
  assert.ok(comps.some(c => c.hidden && c.disclosure && c.text === "Closed secret body"));

  assert.ok(!allText.includes("Skip to content"), "skip-link excluded");
  assert.ok(!allText.includes("Screen reader only"), "sr-only excluded");
  assert.ok(!allText.includes("Hidden block"), "display:none excluded");
  assert.ok(!allText.includes("Closed secret body"), "closed details body excluded");
  assert.ok(allText.includes("Open summary"), "details summary kept");
  assert.ok(allText.includes("Approved"), "selected <option> kept");
  assert.ok(!allText.includes("Archived"), "unselected <option> excluded");
  assert.ok(allText.includes("Q4 Forecast"), "input value kept");
  assert.ok(allText.includes("Quarterly Totals"), "table caption kept");

  // Verify table cells have non-overlapping grid placement for colspan/rowspan
  const tableCells = comps.filter((c) => c.groupId?.startsWith("grp-table") && c.type === "text");
  const north = tableCells.find((c) => c.text === "North");
  const summary = tableCells.find((c) => c.text === "Summary");
  const delta = tableCells.find((c) => c.text === "Delta");
  const v100 = tableCells.find((c) => c.text === "100");
  const v120 = tableCells.find((c) => c.text === "120");
  assert.ok(north && summary && delta && v100 && v120);
  assert.ok(summary.width > delta.width, "colspan=2 header wider than single col");
  assert.ok(north.height > v100.height, "rowspan=2 cell taller than single row");
  assert.ok(v120.x >= north.x + north.width - 2, "row 3 cell shifted past rowspan=2 column");

  // Verify SVG image inlined symbol and resolved currentColor
  const svgImg = comps.find((c) => c.type === "image" && c.name === "Status dot");
  assert.ok(svgImg, "SVG exported as image");
  const decodedSvg = decodeURIComponent(svgImg.src!.split(",")[1] ?? "");
  assert.ok(decodedSvg.includes("<circle"), "<use> symbol inlined");
  assert.ok(!decodedSvg.includes("currentColor"), "currentColor resolved");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fontFamilyForWeight,
  isolateFontFacesByWeight,
  isolatedFamilyName,
  prepareDeckFonts,
} from "./flatten.ts";
import type { Deck } from "./types.ts";
import { SLIDE_HEIGHT, SLIDE_WIDTH } from "./types.ts";

test("isolates each @font-face family by weight", () => {
  const css = [
    "@font-face{font-family:BrandSans;src:url(a);font-weight:400;font-style:normal}",
    "@font-face{font-family:BrandSans;src:url(b);font-weight:500;font-style:normal}",
    "@font-face{font-family:BrandSans;src:url(c);font-weight:700;font-style:normal}",
  ].join("\n");
  const out = isolateFontFacesByWeight(css);
  assert.match(out, /font-family:"BrandSans-400"/);
  assert.match(out, /font-family:"BrandSans-500"/);
  assert.match(out, /font-family:"BrandSans-700"/);
  assert.equal(out.includes("font-family:BrandSans;"), false);
  // Idempotent.
  assert.equal(isolateFontFacesByWeight(out), out);
});

test("points text stacks at the weight-specific face", () => {
  assert.equal(isolatedFamilyName("BrandSans", 500), "BrandSans-500");
  assert.equal(isolatedFamilyName("BrandSans-500", 500), "BrandSans-500");
  assert.equal(isolatedFamilyName("Inter", 700), "Inter");
  assert.equal(
    fontFamilyForWeight("BrandSans, Arial, sans-serif", 500),
    '"BrandSans-500", Arial, sans-serif',
  );
  assert.equal(fontFamilyForWeight("Inter, system-ui, sans-serif", 600), "Inter, system-ui, sans-serif");
});

test("prepareDeckFonts remaps subsetted custom fonts on the deck", () => {
  const deck: Deck = {
    title: "Survey",
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    source: "user",
    updatedAt: new Date().toISOString(),
    fontCss:
      "@font-face{font-family:BrandSans;src:url(a);font-weight:500;font-style:normal}",
    slides: [
      {
        id: "s1",
        name: "Slide 1",
        background: "#fff",
        components: [
          {
            id: "t1",
            type: "text",
            name: "Quarterly Overview",
            x: 0,
            y: 0,
            width: 200,
            height: 24,
            opacity: 1,
            text: "Quarterly Overview",
            fontWeight: 500,
            fontFamily: "BrandSans, Arial, sans-serif",
          },
        ],
      },
    ],
  };
  prepareDeckFonts(deck);
  assert.match(deck.fontCss ?? "", /font-family:"BrandSans-500"/);
  assert.equal(deck.slides[0]?.components[0]?.fontFamily, '"BrandSans-500", Arial, sans-serif');
  prepareDeckFonts(deck);
  assert.equal(deck.slides[0]?.components[0]?.fontFamily, '"BrandSans-500", Arial, sans-serif');
});

import { rewriteInlineHtmlFonts } from "./flatten.ts";

test("isolateFontFacesByWeight maps keyword weights and preserves variable font ranges", () => {
  const css = [
    "@font-face{font-family:CorpSans;src:url(a);font-weight:normal;font-style:normal}",
    "@font-face{font-family:CorpSans;src:url(b);font-weight:bold;font-style:normal}",
    "@font-face{font-family:VarSans;src:url(c);font-weight:100 900;font-style:normal}",
  ].join("\n");
  const out = isolateFontFacesByWeight(css);
  assert.match(out, /font-family:"CorpSans-400"/);
  assert.match(out, /font-family:"CorpSans-700"/);
  assert.match(out, /font-family:VarSans;/);
  assert.equal(out.includes("VarSans-"), false);
  assert.equal(isolateFontFacesByWeight(out), out);
});

test("rewriteInlineHtmlFonts maps inline bold/weight runs to isolated weight-specific faces idempotently", () => {
  const available = new Map<string, Set<number>>([
    ["BrandSans", new Set([400, 700])],
    ["SemiOnly", new Set([400, 600])],
  ]);
  const variableFamilies = new Set(["varsans"]);

  const input = 'Regular <strong>Bold</strong> and <b>B</b> and <span style="color:#111;font-weight:700">SpanBold</span>';
  const once = rewriteInlineHtmlFonts(input, '"BrandSans-400", Arial, sans-serif', 400, available, variableFamilies);
  assert.match(once, /<strong style="font-family:'BrandSans-700', Arial, sans-serif">Bold<\/strong>/);
  assert.match(once, /<b style="font-family:'BrandSans-700', Arial, sans-serif">B<\/b>/);
  assert.match(once, /<span style="color:#111;font-weight:700;font-family:'BrandSans-700', Arial, sans-serif">SpanBold<\/span>/);
  // Idempotent on second call
  const twice = rewriteInlineHtmlFonts(once, '"BrandSans-400", Arial, sans-serif', 400, available, variableFamilies);
  assert.equal(twice, once);

  // Closest same-band weight when 700 is absent (uses 600)
  const semi = rewriteInlineHtmlFonts("Text <strong>Semi</strong>", '"SemiOnly-400", sans-serif', 400, available, variableFamilies);
  assert.match(semi, /font-family:'SemiOnly-600', sans-serif/);

  // Variable families are untouched
  const varOut = rewriteInlineHtmlFonts("Text <strong>Var</strong>", "VarSans, sans-serif", 400, available, variableFamilies);
  assert.equal(varOut, "Text <strong>Var</strong>");
});

test("prepareDeckFonts rewrites both component fontFamily and inline strong html", () => {
  const deck: Deck = {
    title: "Inline Bold Test",
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    source: "user",
    updatedAt: new Date().toISOString(),
    fontCss: [
      "@font-face{font-family:BrandSans;src:url(reg);font-weight:400;font-style:normal}",
      "@font-face{font-family:BrandSans;src:url(bold);font-weight:700;font-style:normal}",
    ].join("\n"),
    slides: [
      {
        id: "s1",
        name: "Slide 1",
        background: "#fff",
        components: [
          {
            id: "t1",
            type: "text",
            name: "Body",
            x: 20,
            y: 20,
            width: 400,
            height: 40,
            opacity: 1,
            text: "Normal Bold",
            html: "Normal <strong>Bold</strong>",
            fontWeight: 400,
            fontFamily: "BrandSans, Arial, sans-serif",
          },
        ],
      },
    ],
  };

  prepareDeckFonts(deck);
  assert.equal(deck.slides[0]?.components[0]?.fontFamily, '"BrandSans-400", Arial, sans-serif');
  assert.match(deck.slides[0]?.components[0]?.html ?? "", /font-family:'BrandSans-700', Arial, sans-serif/);
});

import {
  FONT_CATEGORIES,
  FONT_OPTIONS,
  collectDeckCustomFonts,
  ensureDeckFontImports,
  extractImportUrls,
  getCspResourceDomains,
  getCustomFontUrls,
  getExtraFontHosts,
  isAllowedFontUrl,
  isStandardOrSystemFont,
  normalizeFontCssOrder,
  resolveSelectedFontValue,
} from "./fonts.ts";
import { deckToHtml, extractFontCssFromHtml, htmlToDeck } from "./html.ts";
import { createServer } from "../server.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

test("curated open-source Google Fonts are never weight-isolated into synthetic family names", () => {
  for (const option of FONT_OPTIONS) {
    assert.equal(
      isStandardOrSystemFont(option.family),
      true,
      `Expected ${option.family} to be recognized as standard/system font`,
    );
    assert.equal(isolatedFamilyName(option.family, 700), option.family);
    assert.equal(fontFamilyForWeight(option.value, 700), option.value);
  }
  assert.equal(FONT_CATEGORIES.length, 4);
  assert.equal(FONT_OPTIONS.length >= 15, true);
});

test("ensureDeckFontImports and deckToHtml automatically inject Google Fonts @import for standard fonts", () => {
  const deck: Deck = {
    title: "Typography Showcase",
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    source: "user",
    updatedAt: new Date().toISOString(),
    fontCss: "@font-face{font-family:BrandSans;src:url(a);font-weight:500;font-style:normal}",
    slides: [
      {
        id: "s1",
        name: "Slide 1",
        background: "#ffffff",
        components: [
          {
            id: "t1",
            type: "text",
            name: "Heading",
            x: 40,
            y: 40,
            width: 600,
            height: 80,
            opacity: 1,
            text: "Editorial Title",
            fontWeight: 700,
            fontFamily: "'Playfair Display', Georgia, serif",
          },
          {
            id: "t2",
            type: "text",
            name: "Code",
            x: 40,
            y: 140,
            width: 600,
            height: 60,
            opacity: 1,
            text: "const x = 42;",
            html: 'const <span style="font-family:\'JetBrains Mono\', monospace">x = 42</span>;',
            fontWeight: 400,
            fontFamily: "'Plus Jakarta Sans', Inter, system-ui, sans-serif",
          },
        ],
      },
    ],
  };

  prepareDeckFonts(deck);
  assert.ok(deck.fontCss, "Expected deck.fontCss to be populated");
  // @import must come BEFORE @font-face so browsers do not ignore @import
  const importIdx = deck.fontCss!.indexOf("@import");
  const faceIdx = deck.fontCss!.indexOf("@font-face");
  assert.equal(importIdx >= 0, true, "Expected @import in deck.fontCss");
  assert.equal(faceIdx > importIdx, true, "Expected @import to precede @font-face");
  assert.match(deck.fontCss!, /Playfair\+Display/);
  assert.match(deck.fontCss!, /Plus\+Jakarta\+Sans/);
  assert.match(deck.fontCss!, /JetBrains\+Mono/);

  const exported = deckToHtml(deck);
  assert.match(exported, /fonts\.googleapis\.com\/css2\?[^"]*Playfair\+Display/);
});

test("collectDeckCustomFonts discovers custom fonts across @font-face and components and strips isolated weight suffixes", () => {
  const deck: Deck = {
    title: "Brand Deck",
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    source: "user",
    updatedAt: new Date().toISOString(),
    fontCss: [
      '@font-face{font-family:"Acme Brand-400";src:url(a);font-weight:400}',
      '@font-face{font-family:"Acme Brand-700";src:url(b);font-weight:700}',
      "@font-face{font-family: GlobexDisplay; src:url(c); font-weight:600}",
    ].join("\n"),
    slides: [
      {
        id: "s1",
        name: "Slide 1",
        background: "#fff",
        components: [
          {
            id: "t1",
            type: "text",
            name: "Headline",
            x: 0,
            y: 0,
            width: 300,
            height: 50,
            opacity: 1,
            text: "Hello",
            fontFamily: '"Acme Brand-700", Arial, sans-serif',
          },
          {
            id: "t2",
            type: "text",
            name: "Sub",
            x: 0,
            y: 60,
            width: 300,
            height: 50,
            opacity: 1,
            text: "World",
            fontFamily: "'Initech Serif', Georgia, serif",
          },
        ],
      },
    ],
  };

  const customFonts = collectDeckCustomFonts(deck);
  const families = customFonts.map((f) => f.baseFamily);
  assert.deepEqual(families, ["Acme Brand", "GlobexDisplay", "Initech Serif"]);
  assert.equal(customFonts[0]?.label, "Document font (Acme Brand)");

  // resolveSelectedFontValue matches weight-isolated stack back to the clean custom font option
  const resolvedAcme = resolveSelectedFontValue('"Acme Brand-700", Arial, sans-serif', customFonts);
  assert.equal(resolvedAcme, customFonts[0]?.value);

  // resolveSelectedFontValue matches standard font with slightly different fallback stack
  const resolvedRoboto = resolveSelectedFontValue("Roboto, sans-serif", customFonts);
  const robotoOption = FONT_OPTIONS.find((o) => o.family === "Roboto")!;
  assert.equal(resolvedRoboto, robotoOption.value);
});

test("CUSTOM_FONT_URLS and EXTRA_FONT_HOSTS configure allowed font hosts, imports, and MCP App CSP resourceDomains", async () => {
  const prevUrls = process.env.CUSTOM_FONT_URLS;
  const prevHosts = process.env.EXTRA_FONT_HOSTS;
  try {
    process.env.CUSTOM_FONT_URLS = "https://fonts.acme-corp.example/brand.css, https://use.typekit.net/xyz987.css";
    process.env.EXTRA_FONT_HOSTS = "cdn.customer-fonts.example";

    assert.deepEqual(getCustomFontUrls(), [
      "https://fonts.acme-corp.example/brand.css",
      "https://use.typekit.net/xyz987.css",
    ]);
    const extraHosts = getExtraFontHosts();
    assert.equal(extraHosts.includes("cdn.customer-fonts.example"), true);
    assert.equal(extraHosts.includes("fonts.acme-corp.example"), true);

    assert.equal(isAllowedFontUrl("https://cdn.customer-fonts.example/v1/font.css"), true);
    assert.equal(isAllowedFontUrl("https://evil.example.com/font.css"), false);

    const extracted = extractFontCssFromHtml(
      '<html><head><link rel="stylesheet" href="https://cdn.customer-fonts.example/v1/font.css"></head><body><h1>Hi</h1></body></html>',
    );
    assert.ok(extracted);
    assert.match(extracted!, /fonts\.acme-corp\.example\/brand\.css/);
    assert.match(extracted!, /cdn\.customer-fonts\.example\/v1\/font\.css/);

    const domains = getCspResourceDomains("https://canvas.example.com");
    assert.equal(domains.includes("https://fonts.googleapis.com"), true);
    assert.equal(domains.includes("https://fonts.gstatic.com"), true);
    assert.equal(domains.includes("https://fonts.acme-corp.example"), true);
    assert.equal(domains.includes("https://cdn.customer-fonts.example"), true);
    assert.equal(domains.includes("https://canvas.example.com"), true);

    // Verify MCP resource read includes _meta.ui.csp.resourceDomains and injects globals
    const server = createServer("https://canvas.example.com");
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const res = await client.readResource({ uri: "ui://html-canvas/editor.html" });
    const content = res.contents[0] as { text?: string; _meta?: { ui?: { csp?: { resourceDomains?: string[] } } } };
    assert.ok(content.text?.includes("__CUSTOM_FONT_URLS__"));
    assert.ok(content.text?.includes("fonts.acme-corp.example/brand.css"));
    const cspDomains = content._meta?.ui?.csp?.resourceDomains ?? [];
    assert.equal(cspDomains.includes("https://fonts.googleapis.com"), true);
    assert.equal(cspDomains.includes("https://fonts.acme-corp.example"), true);
    await client.close();
    await server.close();
  } finally {
    if (prevUrls === undefined) delete process.env.CUSTOM_FONT_URLS;
    else process.env.CUSTOM_FONT_URLS = prevUrls;
    if (prevHosts === undefined) delete process.env.EXTRA_FONT_HOSTS;
    else process.env.EXTRA_FONT_HOSTS = prevHosts;
  }
});

test("isAllowedFontUrl and extractImportUrls support Google Fonts CSS2 semicolons and reject unsafe URLs", () => {
  const poppinsUrl = "https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap";
  const multiFamilyUrl =
    "https://fonts.googleapis.com/css2?family=Lato:ital,wght@0,400;0,700;1,400&family=Merriweather:wght@300;700&display=swap";

  assert.equal(isAllowedFontUrl(poppinsUrl), true);
  assert.equal(isAllowedFontUrl(multiFamilyUrl), true);
  assert.equal(isAllowedFontUrl("https://evil.example.com/css2?family=Poppins:wght@300;400"), false);
  assert.equal(isAllowedFontUrl("https://fonts.googleapis.com/css2?family=Poppins\");body{color:red}"), false);
  assert.equal(isAllowedFontUrl("https://fonts.googleapis.com/css2?family=Poppins\nfoo"), false);

  const css = [
    `@import url("${poppinsUrl}");`,
    `@import '${multiFamilyUrl}';`,
    "@import url(https://fonts.googleapis.com/css2?family=Roboto:wght@400);",
  ].join("\n");

  assert.deepEqual(extractImportUrls(css), [
    poppinsUrl,
    multiFamilyUrl,
    "https://fonts.googleapis.com/css2?family=Roboto:wght@400",
  ]);

  const extracted = extractFontCssFromHtml(
    `<html><head><link rel="stylesheet" href="${poppinsUrl}"></head><body><h1>Hello</h1></body></html>`,
  );
  assert.ok(extracted);
  assert.ok(extracted!.includes(poppinsUrl), "extractFontCssFromHtml should preserve CSS2 semicolon URLs");
});

test("prepareDeckFonts and fontFamilyForWeight preserve @import-loaded fonts without inline @font-face blocks", () => {
  const poppinsImport =
    "@import url(\"https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap\");";
  const deck: Deck = {
    id: "import-only-font",
    title: "Import Only Font",
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    mode: "free",
    revision: 1,
    source: "user",
    updatedAt: "2026-01-01T00:00:00.000Z",
    fontCss: poppinsImport,
    slides: [
      {
        id: "s1",
        name: "Page 1",
        background: "#ffffff",
        components: [
          {
            id: "t1",
            type: "text",
            name: "Heading",
            x: 40,
            y: 40,
            width: 600,
            height: 60,
            opacity: 1,
            text: "Light heading with bold lead",
            html: "Light heading with <strong style=\"font-weight:600\">bold lead</strong>",
            fontFamily: "Poppins, Arial, sans-serif",
            fontWeight: 300,
            fontSize: 40,
          },
        ],
      },
    ],
  };

  prepareDeckFonts(deck);
  const comp = deck.slides[0]!.components[0]!;
  assert.equal(comp.fontFamily, "Poppins, Arial, sans-serif");
  assert.ok(!comp.fontFamily?.includes("Poppins-300"), "must not rewrite @import-only Google Font to synthetic weight family");
  assert.ok(!comp.html?.includes("Poppins-600"), "must not rewrite inline bold to synthetic weight family");

  // Direct call with empty availableWeightsByBase map also skips synthetic renaming
  const emptyWeights = new Map<string, Set<number>>();
  assert.equal(fontFamilyForWeight("Poppins, sans-serif", 300, emptyWeights), "Poppins, sans-serif");
  assert.equal(
    rewriteInlineHtmlFonts("<b>Hi</b>", "Poppins, sans-serif", 400, emptyWeights),
    "<b>Hi</b>",
  );
});

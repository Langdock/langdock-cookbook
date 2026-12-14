import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import JSZip from "jszip";
import puppeteer from "puppeteer-core";
import { build } from "vite";
import { detectInteraction } from "./flatten-controls.ts";
import { changePanel, deckToHtml, htmlToDeck } from "./html.ts";
import { findChromiumExecutable } from "./pdf.ts";
import { deckToPptx } from "./pptx.ts";
import { buttonPreset, emptyDeck, emptySlide, linkFields, safeHref, type Deck, type SlideComponent } from "./types.ts";

function layer(id: string, props: Partial<SlideComponent> = {}): SlideComponent {
  return { id, type: "text", name: id, x: 40, y: 50, width: 150, height: 28, opacity: 1, text: id, ...props };
}

test("Button is one editable, centered label with a click action ready to set", () => {
  const button = buttonPreset();
  assert.equal(button.type, "text");
  assert.equal(button.name, "Button");
  assert.equal(button.text, "Learn more");
  assert.equal(button.background, "#2563eb");
  assert.equal(button.color, "#ffffff");
  assert.equal(button.fontWeight, 600);
  assert.equal(button.textAlign, "center");
  assert.equal(button.verticalAlign, "middle");
  assert.equal(button.borderRadius, button.height / 2);
  assert.ok(button.padding && button.boxShadow);
  assert.deepEqual(button.interaction, { kind: "button" });
  assert.notEqual(button.id, buttonPreset().id);
});

test("Button exports a full-size clickable label on the web and one native linked PowerPoint shape", async () => {
  const deck = emptyDeck("Button");
  const button = buttonPreset();
  deck.slides[0].components = [button];
  assert.match(deckToHtml(deck), /data-click="button"[^>]+role="button"/);
  Object.assign(button, linkFields("https://example.org/start", "_blank"), { text: "Start here" });
  const html = deckToHtml(deck);
  assert.match(html, /<a href="https:\/\/example.org\/start"[^>]*data-click="link"[^>]*><div [^>]*>Start here<\/div><\/a>/);
  for (const style of ["background:#2563eb", "border-radius:26px", "justify-content:center", "text-align:center", "color:#ffffff"]) {
    assert.ok(html.includes(style), style);
  }
  assert.deepEqual(htmlToDeck(html).slides[0].components, [button]);
  const zip = await JSZip.loadAsync(await deckToPptx(deck));
  const xml = await zip.file("ppt/slides/slide1.xml")!.async("string");
  const rels = await zip.file("ppt/slides/_rels/slide1.xml.rels")!.async("string");
  assert.equal(xml.match(/<p:sp>/g)?.length, 1);
  assert.match(xml, /<a:hlinkClick /);
  assert.match(rels, /Target="https:\/\/example.org\/start" TargetMode="External"/);
  assert.match(xml, /prst="roundRect"[\s\S]*val="2563EB"[\s\S]*anchor="ctr"[\s\S]*algn="ctr"[\s\S]*val="FFFFFF"[\s\S]*<a:t>Start here<\/a:t>/i);
});

test("link allowlist is shared by links, buttons and anchors", () => {
  for (const url of ["https://example.org", "http://example.org/a", "tel:+49000", "mailto:a@example.org", "#start"]) {
    assert.equal(safeHref(url), url);
  }
  for (const url of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert()",
    "data:text/html,hello",
    "//example.org",
    "file:///tmp",
    "java\nscript:run()",
    "http://",
  ]) {
    assert.equal(safeHref(url), undefined);
    assert.equal(linkFields(url).interaction, undefined);
  }
  const deck = htmlToDeck(
    '<body><a href="https://example.org">Visit</a><h2 id="name">Hello</h2><p>See <a href="#name">here</a>.</p></body>',
  );
  const layers = deck.slides[0].components;
  assert.ok(layers.some((c) => c.href === "https://example.org"));
  assert.ok(layers.some((c) => c.anchorId === "name"));
  assert.ok(layers.some((c) => c.html?.includes('href="#name"')));
});

test("static detection only reads literals, with a friendly fallback", () => {
  const button = (onclick: string, attrs = {}) =>
    detectInteraction("button", { onclick, ...attrs }, "Try", "code block").interaction;
  assert.deepEqual(button("window.open('https://example.org','_blank')"), {
    kind: "link",
    href: "https://example.org",
    target: "_blank",
  });
  assert.equal(button("location.href='mailto:info@example.org'")?.kind, "link");
  assert.equal(button("", { formaction: "https://example.org" })?.kind, "link");
  assert.deepEqual(button("document.getElementById('section').scrollIntoView()"), {
    kind: "scroll",
    targetAnchor: "section",
  });
  assert.deepEqual(button("location.hash='#top'"), { kind: "scroll", targetAnchor: "top" });
  assert.deepEqual(button("navigator.clipboard.writeText('Hello')"), { kind: "copy", text: "Hello" });
  assert.deepEqual(button("copyCode(this)"), { kind: "copy", text: "code block" });
  assert.deepEqual(button("", { "data-clipboard-text": "literal" }), { kind: "copy", text: "literal" });
  assert.equal(button("", { role: "tab", "aria-controls": "panel" })?.kind, "tab");
  assert.equal(button("", { "aria-expanded": "true", "aria-controls": "panel" })?.kind, "toggle");
  assert.deepEqual(button("throw Error('never run')"), { kind: "button", actionLabel: "Try" });
  assert.equal(button("window.open('javascript:alert(1)')")?.kind, "button");
});

test("HTML retains metadata with and without deck-data, and uses real controls", () => {
  const deck = emptyDeck("Interactions");
  const slide = emptySlide("Page");
  deck.slides = [slide];
  slide.components = [
    layer("site", { ...linkFields("https://example.org", "_self"), anchorId: "start" }),
    layer("jump", linkFields("#start")),
    layer("next", { interaction: { kind: "slide", slideIndex: 0 } }),
    layer("copy", { interaction: { kind: "copy", text: 'a "</script>" & b', feedback: "Done" } }),
    layer("toggle", {
      interaction: { kind: "toggle", open: false, targetIds: ["inner"] },
      flow: { top: 70, height: 60 },
    }),
    layer("inner", { disclosure: { toggleId: "toggle", hiddenWhenClosed: true }, hidden: true }),
    layer("tab", { interaction: { kind: "tab", tabGroup: "g", tabId: "t", panelIds: ["panel"], active: true } }),
    layer("panel", { tabPanel: { tabGroup: "g", tabId: "t", active: true } }),
    layer("check", { type: "container", controlMeta: { controlKind: "checkbox", checked: true } }),
    layer("pick", { type: "container", controlMeta: { controlKind: "select", options: ["A", "B"], value: "B" } }),
    layer("note", { type: "container", controlMeta: { controlKind: "textarea", value: "text" } }),
  ];
  const html = deckToHtml(deck);
  assert.match(html, /<a href="https:\/\/example.org" target="_self" rel="noopener noreferrer"/);
  assert.match(html, / id="start"/);
  assert.match(html, /<input type="checkbox".* checked>/);
  assert.match(html, /<option value="B" selected>B/);
  assert.match(html, /<textarea /);
  assert.match(html, /clipboard.writeText/);
  assert.doesNotMatch(deckToHtml(emptyDeck("Plain")), /clipboard.writeText/);
  for (const file of [html, html.replace(/<script type="application\/json" id="deck-data">[\s\S]*?<\/script>/, "")]) {
    const parsed = htmlToDeck(file).slides[0].components;
    for (const [index, item] of slide.components.entries()) {
      for (const key of [
        "href",
        "anchorId",
        "linkTarget",
        "interaction",
        "disclosure",
        "tabPanel",
        "controlMeta",
        "hidden",
        "flow",
      ] as const) {
        assert.deepEqual(parsed[index][key], item[key], item.id + ":" + key);
      }
    }
  }
  const oldY = (slide.components[2].y = 90);
  changePanel(slide, slide.components[4]);
  assert.equal(slide.components[5].hidden, false);
  assert.equal(slide.components[2].y, oldY + 60);
  changePanel(slide, slide.components[4]);
  assert.equal(slide.components[2].y, oldY);
});

test("PowerPoint links use external, run and slide relationships, never hidden content", async () => {
  const deck = emptyDeck("Links");
  deck.slides = [emptySlide("First"), emptySlide("Second")];
  deck.slides[0].components = [
    layer("Open", linkFields("https://example.org/?a=1&b=2")),
    layer("Next", { type: "container", interaction: { kind: "slide", slideIndex: 1 } }),
    layer("Inline", { html: '<a href="mailto:info@example.org">Inline</a>' }),
    layer("Bad", { href: "javascript:alert()" }),
    layer("Concealed", { hidden: true }),
  ];
  const zip = await JSZip.loadAsync(await deckToPptx(deck));
  const xml = await zip.file("ppt/slides/slide1.xml")!.async("string");
  const rels = await zip.file("ppt/slides/_rels/slide1.xml.rels")!.async("string");
  assert.match(rels, /Target="https:\/\/example.org\/\?a=1&amp;b=2" TargetMode="External"/);
  assert.match(rels, /Target="mailto:info@example.org"/);
  assert.match(rels, /Target="slide2.xml"/);
  assert.match(xml, /ppaction:\/\/hlinksldjump/);
  assert.equal(xml.match(/<a:hlinkClick/g)?.length, 3);
  assert.doesNotMatch(xml + rels, /javascript|Concealed/i);
});

test("the new controls use plain language", () => {
  const editor = readFileSync("src/editor.ts", "utf8");
  const actions = editor.slice(editor.indexOf("private actionControls"), editor.indexOf("private renderProps"));
  const labels = [...actions.matchAll(/(?:>|, ")([A-Z][A-Za-z &;/]+)(?:<|"\])/g)].map((m) => m[1]);
  assert.ok(labels.includes("Click action") && labels.includes("Section name"));
  assert.doesNotMatch(labels.join(" "), /\b(?:css|dom|html|javascript|js|px|href|hex|onclick|id|url)\b/i);
  assert.match(readFileSync("mcp-app.html", "utf8"), /id="present-btn"[^>]+aria-label="Preview"/);
});

const fixture = `<body><style>body{width:800px}button,input,select{height:30px}details{padding:8px;background:#eee}</style>
  <script>document.body.dataset.executed='yes'</script>
  <img src="bad:" onerror="document.body.dataset.executed='yes'">
  <a style="display:block;padding:8px" href="https://example.org">Website</a>
  <p>Read <a href="#target">more</a></p>
  <details><summary>More information</summary><p>Hidden words</p></details>
  <button data-copy="Prompt">Copy prompt</button><button onclick="document.body.dataset.executed='yes'">Custom</button>
  <div role="tablist"><button role="tab" aria-selected="true" aria-controls="one">First</button><button role="tab" aria-controls="two">Second</button></div>
  <div role="tabpanel" id="one">Panel one</div><div id="two" hidden role="tabpanel">Panel two</div>
  <input type="checkbox"><input placeholder="Your name"><select><option>One</option><option>Two</option></select>
  <h2 style="margin-top:1400px" id="target">Destination</h2></body>`;

test("Chromium: script-free shadow import, editable disclosure, Preview, Present and downloaded HTML", async () => {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "interactions",
        resolveId: (id) => (id.endsWith("actions-test") ? id : undefined),
        load: (id) =>
          id.endsWith("actions-test")
            ? `
        export {flattenHtmlDocument} from "/src/flatten.ts";
        export {SlideEditor} from "/src/editor.ts";
        export {deckToHtml} from "/src/html.ts";`
            : undefined,
      },
    ],
    build: { write: false, lib: { entry: "actions-test", formats: ["iife"], name: "Canvas" } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok("output" in bundle);
  const js = bundle.output[0].code;
  const css = bundle.output.find((o) => o.type === "asset" && o.fileName.endsWith(".css"));
  const browser = await puppeteer.launch({
    executablePath: findChromiumExecutable(),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(String(err)));
    await page.setViewport({ width: 1240, height: 800 });
    await page.setContent(
      readFileSync("mcp-app.html", "utf8").replace(/<link[^>]*>|<script[^>]*>[\s\S]*?<\/script>/g, ""),
    );
    if (css?.type === "asset") await page.addStyleTag({ content: String(css.source) });
    await page.addScriptTag({ content: js });
    await page.addScriptTag({
      content: `
      if (!crypto.randomUUID) crypto.randomUUID = () => Math.random().toString(36).slice(2);
      window.open = (...args) => { document.body.dataset.opened = JSON.stringify(args); };
      Object.defineProperty(navigator,"clipboard",{value:{writeText:async text => document.body.dataset.copied = text}});
    `,
    });
    const deck: Deck = await page.evaluate(async (source) => {
      const { Canvas } = window as any;
      const d = await Canvas.flattenHtmlDocument(source);
      const editor = new Canvas.SlideEditor(document.getElementById("app"), d);
      (window as any).editor = editor;
      document.getElementById("present-btn")!.onclick = () => editor.present();
      return d;
    }, fixture);
    const layers = deck.slides[0].components;
    assert.ok(layers.some((c) => c.hidden && c.disclosure && c.text === "Hidden words"));
    assert.ok(layers.some((c) => c.hidden && c.tabPanel && c.text === "Panel two"));
    assert.ok(layers.some((c) => c.href === "https://example.org"));
    assert.ok(layers.some((c) => c.anchorId === "target"));
    assert.ok(layers.some((c) => c.html?.includes('href="#target"')));
    assert.equal(await page.evaluate(() => document.body.dataset.executed), undefined);
    assert.doesNotMatch(await page.$eval("#slide", (el) => (el as HTMLElement).innerText), /Hidden words|Panel two/);
    const summary = layers.find((c) => c.text?.includes("More information"))!;
    await page.click(`#slide [data-id="${summary.id}"]`);
    await page.click("#overlay button.action-badge");
    assert.match(await page.$eval("#slide", (el) => (el as HTMLElement).innerText), /Hidden words/);
    await page.click("#overlay button.action-badge");
    assert.equal(await page.$eval("#click-action", (el) => (el as HTMLSelectElement).value), "toggle");
    await page.click("#present-btn");
    await page.click('.presenter [data-click="link"][data-type="text"]');
    assert.deepEqual(JSON.parse(await page.evaluate(() => document.body.dataset.opened!)), [
      "https://example.org",
      "_blank",
      "noopener,noreferrer",
    ]);
    await page.click('.presenter [data-click="toggle"]');
    assert.match(await page.$eval(".presenter-slide", (el) => (el as HTMLElement).innerText), /Hidden words/);
    await page
      .waitForFunction(() => !document.getAnimations().some((a) => a.playState === "running"), { timeout: 1000 })
      .catch(() => {});
    await page.click('.presenter [data-click="copy"][data-type="text"]');
    assert.equal(await page.evaluate(() => document.body.dataset.copied), "Prompt");
    await page.click('.presenter [data-click="button"][data-type="text"]');
    assert.equal(await page.evaluate(() => document.body.dataset.executed), undefined);
    await page.click(".presenter input[type=checkbox]");
    assert.ok(await page.$eval(".presenter input[type=checkbox]", (el) => (el as HTMLInputElement).checked));
    await page.type(".presenter input[type=text]", "Ada");
    await page.select(".presenter select", "Two");
    assert.equal(await page.$eval(".presenter select", (el) => el.value), "Two");
    const second = layers.find((c) => c.text === "Second")!;
    await page.click(`.presenter [data-id="${second.id}"]`);
    assert.match(await page.$eval(".presenter-slide", (el) => (el as HTMLElement).innerText), /Panel two/);
    assert.doesNotMatch(await page.$eval(".presenter-slide", (el) => (el as HTMLElement).innerText), /Panel one/);
    await page.click('.presenter a[href="#target"]');
    await page.waitForFunction(() => document.querySelector(".preview-viewport")!.scrollTop > 0, { timeout: 2000 });
    await page.keyboard.press("Escape");
    assert.doesNotMatch(await page.$eval("#slide", (el) => (el as HTMLElement).innerText), /Hidden words/);
    // Exercise the actual menu and selection path, then restore the import fixture.
    await page.click("#add-menu-btn");
    await page.click('[data-insert-kind="button"]');
    const added: SlideComponent = await page.evaluate(() => {
      const { editor } = window as any;
      return editor.getDeck().slides[0].components.find((c: SlideComponent) => c.id === editor.selectedId);
    });
    assert.equal(added.text, "Learn more");
    assert.equal(added.interaction?.kind, "button");
    assert.ok(await page.$('#props [data-section="action"][open] #click-action'));
    assert.ok(await page.$("#overlay .action-badge"));
    await page.click("#undo-btn");
    assert.equal(await page.$(`#slide [data-id="${added.id}"]`), null);
    const builtExport = await page.evaluate(() => {
      const w = window as any;
      const deck = w.editor.getDeck();
      const html = w.Canvas.deckToHtml(deck);
      deck.mode = "slide";
      deck.slides.push({ ...deck.slides[0], id: "second", components: [] });
      deck.slides[0].components.push({
        type: "text",
        text: "Next",
        name: "Next",
        id: "next",
        x: 400,
        y: 20,
        width: 150,
        height: 60,
        opacity: 1,
        interaction: { kind: "slide", slideIndex: 1 },
      });
      w.editor.setDeck(deck);
      return html;
    });
    await page.click("#present-btn");
    await page.click('.presenter [data-click="slide"]');
    assert.equal(await page.$eval(".presenter-counter", (el) => el.textContent), "2 / 2");
    for (const file of [builtExport, deckToHtml(deck)]) {
      const exported = await browser.newPage();
      exported.on("pageerror", (err) => errors.push(String(err)));
      await exported.setContent(file.replace(/<link[^>]*>/g, ""));
      await exported.click('[data-click="toggle"]');
      assert.match(await exported.$eval(".slide", (el) => (el as HTMLElement).innerText), /Hidden words/);
      await exported.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
      await exported.click(`[data-id="${second.id}"]`);
      assert.match(await exported.$eval(".slide", (el) => (el as HTMLElement).innerText), /Panel two/);
      await exported.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

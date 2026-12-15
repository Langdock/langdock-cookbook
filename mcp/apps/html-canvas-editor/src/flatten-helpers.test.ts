import assert from "node:assert/strict";
import { test } from "node:test";
import {
  captureCanvasOrVideoPoster,
  encodeSvgDataUri,
  extractSvgFragmentRefs,
  replaceCurrentColorInSvgMarkup,
  resolveSvgDimensions,
  serializeSvgElement,
  splitBackgroundImageLayers,
} from "./flatten-media.ts";
import {
  computeHangingListMarker,
  describeFormControl,
  isInsideClosedDetails,
} from "./flatten-controls.ts";
import { computeClipInsetCss, type ClipBounds } from "./flatten.ts";

// ── Minimal mock DOM builder for unit-testing browser helpers in Node ────────

interface MockEl {
  tagName: string;
  attrs: Map<string, string>;
  children: MockEl[];
  parentElement: MockEl | null;
  textContent: string;
  open?: boolean;
  value?: string;
  placeholder?: string;
  type?: string;
  checked?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  min?: string | number;
  max?: string | number;
  low?: number;
  high?: number;
  optimum?: number;
  position?: number;
  poster?: string;
  width?: number;
  height?: number;
  files?: Array<{ name: string }>;
  ownerDocument?: MockDoc;
  _rect?: { width: number; height: number; left: number; top: number };
  _rootNode?: unknown;
  getAttribute(name: string): string | null;
  getAttributeNS(ns: string | null, name: string): string | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  appendChild(child: MockEl): MockEl;
  insertBefore(child: MockEl, ref: MockEl | null): MockEl;
  readonly firstChild: MockEl | null;
  cloneNode(deep?: boolean): MockEl;
  querySelector(selector: string): MockEl | null;
  querySelectorAll(selector: string): MockEl[];
  getBoundingClientRect(): { width: number; height: number; left: number; top: number };
  getRootNode(): unknown;
  readonly outerHTML: string;
}

interface MockDoc {
  baseURI: string;
  defaultView: {
    getComputedStyle(el: Element): CSSStyleDeclaration;
  };
  _root: MockEl;
  getElementById(id: string): MockEl | null;
  querySelector(selector: string): MockEl | null;
  createElement(tag: string): MockEl;
  createElementNS(_ns: string, tag: string): MockEl;
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function serializeMockEl(el: MockEl): string {
  const attrs = [...el.attrs.entries()]
    .map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`)
    .join("");
  const inner = el.children.length > 0
    ? el.children.map(serializeMockEl).join("")
    : el.textContent;
  return `<${el.tagName}${attrs}>${inner}</${el.tagName}>`;
}

function collectDescendants(el: MockEl): MockEl[] {
  const out: MockEl[] = [];
  for (const child of el.children) {
    out.push(child);
    out.push(...collectDescendants(child));
  }
  return out;
}

function matchesSimpleSelector(el: MockEl, selector: string): boolean {
  if (selector === "*") return true;
  if (selector === "[id]") return el.attrs.has("id");
  if (selector.startsWith("#")) {
    const targetId = selector.slice(1).replace(/\\/g, "");
    return el.attrs.get("id") === targetId;
  }
  return el.tagName.toLowerCase() === selector.toLowerCase();
}

function createMockEl(
  tagName: string,
  attrs: Record<string, string> = {},
  children: MockEl[] = [],
  extras: Partial<MockEl> = {},
): MockEl {
  const el: MockEl = {
    tagName,
    attrs: new Map(Object.entries(attrs)),
    children: [],
    parentElement: null,
    textContent: "",
    getAttribute(name: string) {
      return el.attrs.has(name) ? el.attrs.get(name)! : null;
    },
    getAttributeNS(_ns: string | null, name: string) {
      return el.attrs.get(`xlink:${name}`) ?? el.attrs.get(name) ?? null;
    },
    hasAttribute(name: string) {
      return el.attrs.has(name);
    },
    setAttribute(name: string, value: string) {
      el.attrs.set(name, value);
    },
    appendChild(child: MockEl) {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child: MockEl, ref: MockEl | null) {
      child.parentElement = el;
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx === -1) el.children.push(child);
      else el.children.splice(idx, 0, child);
      return child;
    },
    get firstChild() {
      return el.children[0] ?? null;
    },
    cloneNode(deep = true) {
      const clonedAttrs = Object.fromEntries(el.attrs.entries());
      const clonedChildren = deep ? el.children.map((c) => c.cloneNode(true)) : [];
      return createMockEl(el.tagName, clonedAttrs, clonedChildren, {
        textContent: el.textContent,
        _rect: el._rect,
      });
    },
    querySelector(selector: string) {
      return collectDescendants(el).find((n) => matchesSimpleSelector(n, selector)) ?? null;
    },
    querySelectorAll(selector: string) {
      return collectDescendants(el).filter((n) => matchesSimpleSelector(n, selector));
    },
    getBoundingClientRect() {
      return el._rect ?? { width: 0, height: 0, left: 0, top: 0 };
    },
    getRootNode() {
      return el._rootNode ?? el.ownerDocument ?? el;
    },
    get outerHTML() {
      return serializeMockEl(el);
    },
    ...extras,
  };
  for (const child of children) {
    el.appendChild(child);
  }
  return el;
}

function mockStyle(props: Record<string, string> = {}): CSSStyleDeclaration {
  return {
    ...props,
    getPropertyValue(name: string) {
      return props[name] ?? "";
    },
  } as unknown as CSSStyleDeclaration;
}

// ── Tests: splitBackgroundImageLayers ────────────────────────────────────────

test("splitBackgroundImageLayers handles nested parens, quoted commas, none, and reverses paint order", () => {
  assert.deepEqual(splitBackgroundImageLayers(""), []);
  assert.deepEqual(splitBackgroundImageLayers("none"), []);
  assert.deepEqual(splitBackgroundImageLayers("  NONE  "), []);

  const single = "linear-gradient(135deg, rgba(15, 23, 42, 0.9), #1e293b)";
  assert.deepEqual(splitBackgroundImageLayers(single), [single]);

  const stacked = [
    'url("data:image/svg+xml,<svg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0,0,12,12\'></svg>")',
    "radial-gradient(circle at 20% 20%, rgba(99, 102, 241, 0.35), transparent 60%)",
    "none",
    "linear-gradient(180deg, rgb(15, 23, 42) 0%, rgba(30, 41, 59, 0.95) 100%)",
  ].join(", ");

  const result = splitBackgroundImageLayers(stacked);
  assert.equal(result.length, 3, "should filter out 'none' and preserve 3 real layers");
  // CSS lists topmost first; returned array must be bottom-to-top paint order
  assert.equal(
    result[0],
    "linear-gradient(180deg, rgb(15, 23, 42) 0%, rgba(30, 41, 59, 0.95) 100%)",
  );
  assert.equal(
    result[1],
    "radial-gradient(circle at 20% 20%, rgba(99, 102, 241, 0.35), transparent 60%)",
  );
  assert.equal(
    result[2],
    'url("data:image/svg+xml,<svg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0,0,12,12\'></svg>")',
  );
});

// ── Tests: SVG pure helpers & serializeSvgElement ────────────────────────────

test("resolveSvgDimensions, extractSvgFragmentRefs, replaceCurrentColorInSvgMarkup, and encodeSvgDataUri", () => {
  assert.deepEqual(
    resolveSvgDimensions({ widthAttr: "24", heightAttr: null, viewBox: "0 0 24 48" }),
    { width: 24, height: 48, viewBox: "0 0 24 48" },
  );
  assert.deepEqual(
    resolveSvgDimensions({ rectWidth: 120, rectHeight: 60, widthAttr: "100%", heightAttr: "100%" }),
    { width: 120, height: 60, viewBox: "0 0 120 60" },
  );
  assert.equal(resolveSvgDimensions({ rectWidth: 0, rectHeight: 0 }), null);

  const refs = extractSvgFragmentRefs(
    `<svg><use href="#icon-check"/><use xlink:href="#icon-star"/><path fill="url(#grad-1)" clip-path="url('#clip-2')"/></svg>`,
  );
  assert.deepEqual(refs, ["icon-check", "icon-star", "grad-1", "clip-2"]);

  const tinted = replaceCurrentColorInSvgMarkup(
    `<svg stroke="currentColor" style="fill: CURRENTCOLOR"></svg>`,
    "rgb(37, 99, 235)",
  );
  assert.equal(
    tinted,
    `<svg stroke="rgb(37, 99, 235)" style="fill: rgb(37, 99, 235)"></svg>`,
  );

  const uri = encodeSvgDataUri(`<svg><use xlink:href="#a"/></svg>`);
  assert.ok(uri.startsWith("data:image/svg+xml;charset=utf-8,"));
  const decoded = decodeURIComponent(uri.slice("data:image/svg+xml;charset=utf-8,".length));
  assert.ok(decoded.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(decoded.includes('xmlns:xlink="http://www.w3.org/1999/xlink"'));
});

test("serializeSvgElement inlines external sprite refs, computed text/shape styles, and currentColor", () => {
  const spriteInner = createMockEl("path", { id: "inner-shape", d: "M0 0 L10 10" });
  const spriteSymbol = createMockEl("symbol", { id: "icon-badge", viewBox: "0 0 24 24" }, [
    createMockEl("use", { href: "#inner-shape" }),
  ]);
  const externalGrad = createMockEl("linearGradient", { id: "brand-grad" }, [
    createMockEl("stop", { offset: "0%", "stop-color": "#2563eb" }),
  ]);

  const useEl = createMockEl("use", { "xlink:href": "#icon-badge" });
  const barPath = createMockEl("path", { d: "M2 2 H20", fill: "url(#brand-grad)", stroke: "currentColor" });
  const labelText = createMockEl("text", { x: "4", y: "18" }, [], { textContent: "42%" });
  const svg = createMockEl("svg", { viewBox: "0 0 100 40" }, [useEl, barPath, labelText], {
    _rect: { width: 200, height: 80, left: 0, top: 0 },
  });

  const docRoot = createMockEl("div", {}, [spriteInner, spriteSymbol, externalGrad, svg]);

  const styleMap = new Map<Element, CSSStyleDeclaration>([
    [
      barPath as unknown as Element,
      mockStyle({
        color: "rgb(15, 23, 42)",
        fill: "rgb(0, 0, 0)",
        stroke: "currentColor",
        strokeWidth: "2px",
        strokeLinecap: "round",
      }),
    ],
    [
      labelText as unknown as Element,
      mockStyle({
        color: "rgb(15, 23, 42)",
        fontFamily: "Inter, sans-serif",
        fontSize: "14px",
        fontWeight: "600",
        fill: "rgb(15, 23, 42)",
        "text-anchor": "middle",
      }),
    ],
  ]);

  const doc: MockDoc = {
    baseURI: "https://example.com/",
    _root: docRoot,
    defaultView: {
      getComputedStyle(el: Element) {
        return styleMap.get(el) ?? mockStyle({ color: "rgb(15, 23, 42)" });
      },
    },
    getElementById(id: string) {
      return docRoot.querySelector(`#${id}`);
    },
    querySelector(selector: string) {
      return docRoot.querySelector(selector);
    },
    createElement(tag: string) {
      return createMockEl(tag);
    },
    createElementNS(_ns: string, tag: string) {
      return createMockEl(tag);
    },
  };
  svg.ownerDocument = doc;

  const result = serializeSvgElement(
    svg as unknown as SVGSVGElement,
    doc as unknown as Document,
    mockStyle({ color: "rgb(37, 99, 235)" }),
  );

  assert.ok(result, "serializeSvgElement should return a serialized result");
  assert.equal(result.width, 200);
  assert.equal(result.height, 80);
  assert.ok(result.dataUri.startsWith("data:image/svg+xml;charset=utf-8,"));

  const decoded = decodeURIComponent(result.dataUri.slice("data:image/svg+xml;charset=utf-8,".length));
  assert.ok(decoded.includes('width="200"'));
  assert.ok(decoded.includes('height="80"'));
  assert.ok(decoded.includes('viewBox="0 0 100 40"'));
  assert.ok(decoded.includes('id="icon-badge"'), "should pull referenced <symbol> into <defs>");
  assert.ok(decoded.includes('id="inner-shape"'), "should transitively resolve nested <use> refs");
  assert.ok(decoded.includes('id="brand-grad"'), "should pull url(#brand-grad) into <defs>");
  assert.ok(decoded.includes('fill="url(#brand-grad)"'), "must preserve url(...) paint references");
  assert.ok(decoded.includes('font-family="Inter, sans-serif"'), "should inline <text> computed font");
  assert.ok(decoded.includes('text-anchor="middle"'), "should inline text-anchor");
  assert.ok(!/currentColor/i.test(decoded), "must replace all currentColor occurrences");
});

// ── Tests: captureCanvasOrVideoPoster ────────────────────────────────────────

test("captureCanvasOrVideoPoster handles canvas, tainted canvas, and video poster safely", () => {
  const goodCanvas = {
    tagName: "CANVAS",
    width: 300,
    height: 150,
    toDataURL: () => "data:image/png;base64,iVBORw0KGgo=",
  } as unknown as Element;
  assert.equal(captureCanvasOrVideoPoster(goodCanvas), "data:image/png;base64,iVBORw0KGgo=");

  const zeroCanvas = {
    tagName: "CANVAS",
    width: 0,
    height: 150,
    toDataURL: () => "data:image/png;base64,abc",
  } as unknown as Element;
  assert.equal(captureCanvasOrVideoPoster(zeroCanvas), null);

  const taintedCanvas = {
    tagName: "CANVAS",
    width: 300,
    height: 150,
    toDataURL: () => {
      throw new Error("SecurityError: The canvas has been tainted by cross-origin data.");
    },
  } as unknown as Element;
  assert.equal(captureCanvasOrVideoPoster(taintedCanvas), null);

  const absVideo = createMockEl("video", { poster: "https://cdn.example.com/thumb.jpg" });
  assert.equal(
    captureCanvasOrVideoPoster(absVideo as unknown as Element),
    "https://cdn.example.com/thumb.jpg",
  );

  const relVideo = createMockEl("video", { poster: "assets/poster.png" });
  relVideo.ownerDocument = { baseURI: "https://example.com/app/index.html" } as MockDoc;
  assert.equal(
    captureCanvasOrVideoPoster(relVideo as unknown as Element),
    "https://example.com/app/assets/poster.png",
  );

  const unsafeVideo = createMockEl("video", { poster: "javascript:alert(1)" });
  assert.equal(captureCanvasOrVideoPoster(unsafeVideo as unknown as Element), null);

  const plainDiv = createMockEl("div");
  assert.equal(captureCanvasOrVideoPoster(plainDiv as unknown as Element), null);
});

// ── Tests: isInsideClosedDetails ─────────────────────────────────────────────

test("isInsideClosedDetails hides closed details body while keeping only the first direct summary visible", () => {
  const summaryLabel = createMockEl("span", {}, [], { textContent: "FAQ Question" });
  const firstSummary = createMockEl("summary", {}, [summaryLabel]);
  const secondSummary = createMockEl("summary", {}, [], { textContent: "Extra summary" });
  const wrappedSummary = createMockEl("summary", {}, [], { textContent: "Nested summary" });
  const answerBody = createMockEl("p", {}, [], { textContent: "Hidden answer" });
  const wrapper = createMockEl("div", {}, [wrappedSummary, answerBody]);
  const closedDetails = createMockEl("details", {}, [firstSummary, secondSummary, wrapper], {
    open: false,
  });

  assert.equal(isInsideClosedDetails(closedDetails as unknown as Element), false);
  assert.equal(isInsideClosedDetails(firstSummary as unknown as Element), false);
  assert.equal(isInsideClosedDetails(summaryLabel as unknown as Element), false);
  assert.equal(isInsideClosedDetails(secondSummary as unknown as Element), true);
  assert.equal(isInsideClosedDetails(wrappedSummary as unknown as Element), true);
  assert.equal(isInsideClosedDetails(answerBody as unknown as Element), true);

  // Open <details> reveals its body
  const openAnswer = createMockEl("p", {}, [], { textContent: "Visible answer" });
  const openDetails = createMockEl("details", { open: "" }, [createMockEl("summary"), openAnswer], {
    open: true,
  });
  assert.equal(isInsideClosedDetails(openAnswer as unknown as Element), false);

  // Nested open <details> inside a closed outer <details> must still be hidden
  const nestedInnerSummary = createMockEl("summary", {}, [], { textContent: "Inner summary" });
  const nestedOpen = createMockEl("details", { open: "" }, [nestedInnerSummary], { open: true });
  createMockEl("details", {}, [createMockEl("summary"), nestedOpen], { open: false });
  assert.equal(isInsideClosedDetails(nestedOpen as unknown as Element), true);
  assert.equal(isInsideClosedDetails(nestedInnerSummary as unknown as Element), true);
});

// ── Tests: describeFormControl ───────────────────────────────────────────────

test("describeFormControl handles password masking, hidden skip, placeholders, buttons, range, color, textarea, progress, and meter", () => {
  const defaultStyle = mockStyle({ accentColor: "#2563eb" });

  // Hidden input returns null
  const hiddenInp = createMockEl("input", { type: "hidden", value: "csrf-token" }, [], {
    type: "hidden",
    value: "csrf-token",
  });
  assert.equal(describeFormControl(hiddenInp as unknown as Element, defaultStyle), null);

  // Unsupported tag returns null
  assert.equal(describeFormControl(createMockEl("div") as unknown as Element, defaultStyle), null);

  // Password masking vs placeholder
  const pwFilled = createMockEl("input", { type: "password" }, [], {
    type: "password",
    value: "hunter2",
    placeholder: "Password",
  });
  const pwDesc = describeFormControl(pwFilled as unknown as Element, defaultStyle);
  assert.equal(pwDesc?.kind, "text-input");
  assert.equal(pwDesc?.displayText, "•••••••");
  assert.equal(pwDesc?.isPlaceholder, false);

  const pwEmpty = createMockEl("input", { type: "password", placeholder: "Enter password" }, [], {
    type: "password",
    value: "",
    placeholder: "Enter password",
  });
  const pwEmptyDesc = describeFormControl(pwEmpty as unknown as Element, defaultStyle);
  assert.equal(pwEmptyDesc?.displayText, "Enter password");
  assert.equal(pwEmptyDesc?.isPlaceholder, true);

  // Text input placeholder vs value
  const emailPh = createMockEl("input", { type: "email", placeholder: "you@company.com" }, [], {
    type: "email",
    value: "",
    placeholder: "you@company.com",
  });
  assert.deepEqual(
    {
      displayText: describeFormControl(emailPh as unknown as Element, defaultStyle)?.displayText,
      isPlaceholder: describeFormControl(emailPh as unknown as Element, defaultStyle)?.isPlaceholder,
    },
    { displayText: "you@company.com", isPlaceholder: true },
  );

  // Submit / reset / button defaults
  const submitDefault = createMockEl("input", { type: "submit" }, [], { type: "submit", value: "" });
  assert.equal(describeFormControl(submitDefault as unknown as Element, defaultStyle)?.displayText, "Submit");
  const resetDefault = createMockEl("input", { type: "reset" }, [], { type: "reset", value: "" });
  assert.equal(describeFormControl(resetDefault as unknown as Element, defaultStyle)?.displayText, "Reset");
  const customBtn = createMockEl("input", { type: "button", value: "Export PDF" }, [], {
    type: "button",
    value: "Export PDF",
  });
  const btnDesc = describeFormControl(customBtn as unknown as Element, defaultStyle);
  assert.equal(btnDesc?.kind, "button");
  assert.equal(btnDesc?.displayText, "Export PDF");

  // Checkbox / radio
  const cb = createMockEl("input", { type: "checkbox" }, [], { type: "checkbox", checked: true });
  const cbDesc = describeFormControl(cb as unknown as Element, defaultStyle);
  assert.equal(cbDesc?.kind, "checkbox");
  assert.equal(cbDesc?.checked, true);
  assert.equal(cbDesc?.accentColor, "#2563eb");

  // Range ratio
  const range = createMockEl("input", { type: "range", min: "10", max: "50", value: "30" }, [], {
    type: "range",
    min: "10",
    max: "50",
    value: "30",
  });
  const rangeDesc = describeFormControl(range as unknown as Element, defaultStyle);
  assert.equal(rangeDesc?.kind, "range");
  assert.equal(rangeDesc?.ratio, 0.5);

  // Color swatch
  const colorInp = createMockEl("input", { type: "color", value: "#0f766e" }, [], {
    type: "color",
    value: "#0f766e",
  });
  const colorDesc = describeFormControl(colorInp as unknown as Element, defaultStyle);
  assert.equal(colorDesc?.kind, "color");
  assert.equal(colorDesc?.swatchColor, "#0f766e");

  // Textarea
  const ta = createMockEl("textarea", { placeholder: "Notes..." }, [], {
    value: "Line 1\nLine 2",
    placeholder: "Notes...",
  });
  const taDesc = describeFormControl(ta as unknown as Element, defaultStyle);
  assert.equal(taDesc?.kind, "textarea");
  assert.equal(taDesc?.multiline, true);
  assert.equal(taDesc?.isPlaceholder, false);
  assert.equal(taDesc?.displayText, "Line 1\nLine 2");

  // Progress determinate & indeterminate
  const progDet = createMockEl("progress", { value: "35", max: "100" }, [], { value: "35", max: 100 });
  const progDetDesc = describeFormControl(progDet as unknown as Element, defaultStyle);
  assert.equal(progDetDesc?.kind, "progress");
  assert.equal(progDetDesc?.ratio, 0.35);
  assert.equal(progDetDesc?.indeterminate, false);

  const progIndet = createMockEl("progress", {}, [], { position: -1 });
  const progIndetDesc = describeFormControl(progIndet as unknown as Element, defaultStyle);
  assert.equal(progIndetDesc?.kind, "progress");
  assert.equal(progIndetDesc?.ratio, null);
  assert.equal(progIndetDesc?.indeterminate, true);

  // Meter regions (high optimum: >= high optimal, >= low suboptimal, < low critical)
  const meterOpt = createMockEl("meter", { min: "0", max: "100", low: "30", high: "70", optimum: "90", value: "85" });
  const meterSub = createMockEl("meter", { min: "0", max: "100", low: "30", high: "70", optimum: "90", value: "50" });
  const meterCrit = createMockEl("meter", { min: "0", max: "100", low: "30", high: "70", optimum: "90", value: "15" });
  assert.equal(describeFormControl(meterOpt as unknown as Element, defaultStyle)?.meterState, "optimal");
  assert.equal(describeFormControl(meterOpt as unknown as Element, defaultStyle)?.ratio, 0.85);
  assert.equal(describeFormControl(meterSub as unknown as Element, defaultStyle)?.meterState, "suboptimal");
  assert.equal(describeFormControl(meterCrit as unknown as Element, defaultStyle)?.meterState, "critical");
});

// ── Tests: computeHangingListMarker ──────────────────────────────────────────

test("computeHangingListMarker positions bullets and ordered markers strictly left of line-1 text", () => {
  const liRect = { left: 100, top: 200, width: 400, height: 48 };
  const textRect = { left: 100, top: 202, width: 390, height: 44 };

  const bullet = computeHangingListMarker(liRect, textRect, "•", 14, { lineHeight: 1.4 });
  assert.equal(bullet.text, "•");
  assert.equal(bullet.top, 202);
  assert.equal(bullet.textAlign, "right");
  assert.ok(bullet.left + bullet.width < textRect.left, "bullet box must not overlap line-1 text");

  const oneDigit = computeHangingListMarker(liRect, textRect, "1.", 14, { lineHeight: 1.4 });
  const twoDigit = computeHangingListMarker(liRect, textRect, "12.", 14, { lineHeight: 1.4 });
  assert.ok(twoDigit.width > oneDigit.width, "two-digit marker should allocate wider box");
  assert.equal(
    Math.round((oneDigit.left + oneDigit.width) * 100),
    Math.round((twoDigit.left + twoDigit.width) * 100),
    "right edges should align cleanly at the same gutter",
  );
  assert.ok(twoDigit.left + twoDigit.width < textRect.left, "ordered marker must not overlap text");

  // Clamping to minLeft keeps marker within page bounds without crossing textRect.left
  const clamped = computeHangingListMarker(
    { left: 16, top: 40, width: 300, height: 24 },
    { left: 18, top: 42, width: 280, height: 20 },
    "100.",
    14,
    { minLeft: 0 },
  );
  assert.ok(clamped.left >= 0, "must respect minLeft bound");
  assert.ok(clamped.left + clamped.width < 18, "clamped marker must still stay strictly left of textRect.left");

  // Null textRect falls back to liRect + padding
  const fallback = computeHangingListMarker(liRect, null, "◦", 16, {
    paddingLeft: 8,
    paddingTop: 4,
  });
  assert.equal(fallback.top, 204);
  assert.ok(fallback.left + fallback.width < 108);
});

// ── Tests: computeClipInsetCss (rounded overflow:hidden clipping) ────────────

test("computeClipInsetCss preserves rounded container corners when clipping overflowing children", () => {
  const heroClip: ClipBounds = {
    left: 40,
    top: 20,
    right: 940,
    bottom: 280,
    width: 900,
    height: 260,
    radii: [18, 18, 18, 18],
  };

  // Top-right radial blob overflowing past hero top and right edges
  const blobClip = computeClipInsetCss(
    { left: 680, top: -60, right: 1020, bottom: 200 },
    heroClip,
    1,
    1,
  );
  assert.equal(blobClip, "inset(80px 80px 0px 0px round 0px 18px 0px 0px)");

  // Full-bleed child matching container bounds still gets rounded corner clipping
  const fullBleed = computeClipInsetCss(
    { left: 40, top: 20, right: 940, bottom: 280 },
    heroClip,
    1,
    1,
  );
  assert.equal(fullBleed, "inset(0px 0px 0px 0px round 18px 18px 18px 18px)");

  // Interior child clear of all corners and edges needs no clip-path
  const interior = computeClipInsetCss(
    { left: 72, top: 52, right: 908, bottom: 248 },
    heroClip,
    1,
    1,
  );
  assert.equal(interior, undefined);

  // Straight-edge overflow:hidden without border-radius omits the round clause
  const straightClip: ClipBounds = {
    left: 0,
    top: 0,
    right: 500,
    bottom: 200,
    width: 500,
    height: 200,
  };
  const straightOverflow = computeClipInsetCss(
    { left: -20, top: 10, right: 540, bottom: 190 },
    straightClip,
    0.5,
    0.5,
  );
  assert.equal(straightOverflow, "inset(0px 20px 0px 10px)");
});

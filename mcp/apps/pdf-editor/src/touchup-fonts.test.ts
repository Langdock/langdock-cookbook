import assert from "node:assert/strict";
import { test } from "node:test";
import { getFontRegistry } from "./asset/fonts.ts";
import {
  TOUCHUP_BUNDLED_FONT_FAMILIES,
  TOUCHUP_BUNDLED_FONT_IDS,
  TOUCHUP_DEFAULT_FONT_FAMILY,
  TOUCHUP_FONT_FAMILIES,
  normalizeTouchUpFontFamily,
  parseBundledFontKey,
  resolveTouchUpPdfFont,
  touchUpCssFontFamily,
  touchUpFontLabel,
} from "./touchup-fonts.ts";

test("catalog has Helvetica plus all 19 bundled families with Regular and Bold in the font registry", () => {
  assert.equal(TOUCHUP_BUNDLED_FONT_FAMILIES.length, 19);
  assert.equal(TOUCHUP_FONT_FAMILIES.length, 20);
  assert.equal(TOUCHUP_FONT_FAMILIES[0]!.id, TOUCHUP_DEFAULT_FONT_FAMILY);
  assert.equal(TOUCHUP_BUNDLED_FONT_IDS.length, 19);

  const registry = getFontRegistry();
  const keys = new Set(registry.entries.map((entry) => entry.key));
  for (const family of TOUCHUP_BUNDLED_FONT_FAMILIES) {
    assert.ok(keys.has(`${family.id}-Regular`), `Missing ${family.id}-Regular in font registry`);
    assert.ok(keys.has(`${family.id}-Bold`), `Missing ${family.id}-Bold in font registry`);
  }
});

test("normalizeTouchUpFontFamily accepts default aliases, canonical IDs, labels, variant keys, and CSS stacks", () => {
  for (const alias of [
    "Helvetica",
    "helvetica",
    "Arial",
    "sans-serif",
    "Helvetica, Arial, sans-serif",
    "Helvetica-Bold",
    "\"Helvetica\", sans-serif",
  ]) {
    assert.equal(normalizeTouchUpFontFamily(alias), TOUCHUP_DEFAULT_FONT_FAMILY, `Alias ${alias}`);
  }

  for (const family of TOUCHUP_BUNDLED_FONT_FAMILIES) {
    assert.equal(normalizeTouchUpFontFamily(family.id), family.id);
    assert.equal(normalizeTouchUpFontFamily(family.label), family.id);
    assert.equal(normalizeTouchUpFontFamily(family.label.toLowerCase()), family.id);
    assert.equal(normalizeTouchUpFontFamily(`${family.id}-Regular`), family.id);
    assert.equal(normalizeTouchUpFontFamily(`${family.id}-Bold`), family.id);
    assert.equal(normalizeTouchUpFontFamily(`"${family.id}", ${family.generic}`), family.id);
  }

  assert.equal(normalizeTouchUpFontFamily("open-sans"), "OpenSans");
  assert.equal(normalizeTouchUpFontFamily("ibm_plex_sans"), "IBMPlexSans");
  assert.equal(normalizeTouchUpFontFamily("'Playfair Display', serif"), "PlayfairDisplay");
  assert.equal(normalizeTouchUpFontFamily("NotoSans-BoldItalic"), "NotoSans");
});

test("normalizeTouchUpFontFamily rejects empty, missing, and unknown fonts", () => {
  for (const bad of [undefined, "", "   ", "Comic Sans MS", "Times New Roman", "UnknownFont-Bold"]) {
    assert.equal(normalizeTouchUpFontFamily(bad), null);
  }
});

test("touchUpCssFontFamily and touchUpFontLabel format stacks and labels", () => {
  assert.equal(touchUpCssFontFamily(undefined), TOUCHUP_DEFAULT_FONT_FAMILY);
  assert.equal(touchUpCssFontFamily("Arial"), TOUCHUP_DEFAULT_FONT_FAMILY);
  assert.equal(touchUpCssFontFamily("OpenSans"), `"OpenSans", sans-serif`);
  assert.equal(touchUpCssFontFamily("PlayfairDisplay"), `"PlayfairDisplay", serif`);
  assert.equal(touchUpCssFontFamily("JetBrainsMono"), `"JetBrainsMono", monospace`);
  assert.equal(touchUpCssFontFamily("NonExistent"), TOUCHUP_DEFAULT_FONT_FAMILY);

  assert.equal(touchUpFontLabel(undefined), "Helvetica");
  assert.equal(touchUpFontLabel(TOUCHUP_DEFAULT_FONT_FAMILY), "Helvetica");
  assert.equal(touchUpFontLabel("open-sans"), "Open Sans");
  assert.equal(touchUpFontLabel("SourceSans3"), "Source Sans 3");
});

test("resolveTouchUpPdfFont selects standard Helvetica or bundled Regular/Bold font keys", () => {
  assert.deepEqual(resolveTouchUpPdfFont(undefined, 400), {
    kind: "standard",
    standardFont: "Helvetica",
  });
  assert.deepEqual(resolveTouchUpPdfFont("Arial", 700), {
    kind: "standard",
    standardFont: "HelveticaBold",
  });
  assert.deepEqual(resolveTouchUpPdfFont("Open Sans", 400), {
    kind: "bundled",
    familyId: "OpenSans",
    fontKey: "OpenSans-Regular",
  });
  assert.deepEqual(resolveTouchUpPdfFont("OpenSans", 600), {
    kind: "bundled",
    familyId: "OpenSans",
    fontKey: "OpenSans-Bold",
  });
});

test("parseBundledFontKey parses registry keys and ignores invalid ones", () => {
  assert.deepEqual(parseBundledFontKey("NotoSans-Regular"), {
    familyId: "NotoSans",
    weight: "400",
    style: "normal",
  });
  assert.deepEqual(parseBundledFontKey("IBMPlexSans-BoldItalic"), {
    familyId: "IBMPlexSans",
    weight: "700",
    style: "italic",
  });
  assert.equal(parseBundledFontKey("Helvetica"), null);
  assert.equal(parseBundledFontKey("NotoSans-Thin"), null);
});

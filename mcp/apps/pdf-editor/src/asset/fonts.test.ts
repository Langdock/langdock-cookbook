import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getFontRegistry, loadFontRegistry } from "./fonts.ts";

test("getFontRegistry resolves exact, subset-prefixed, bundled family, standard, and unknown PDF font names", () => {
  const reg = getFontRegistry();
  assert.equal(reg.fallbackKey, "NotoSans-Regular");
  assert.equal(reg.has("NotoSans-Regular"), true);
  assert.equal(reg.has("NotoSans-Bold"), true);
  assert.equal(reg.has("Inter-Regular"), true);
  assert.equal(reg.has("Roboto-Bold"), true);
  assert.equal(reg.has("Carlito-Regular"), true);
  assert.equal(reg.has("LiberationSerif-Regular"), true);
  assert.equal(reg.has("JetBrainsMono-Regular"), true);
  assert.equal(reg.has("DoesNotExist"), false);

  assert.deepEqual(reg.resolve("NotoSans-Regular"), { fontKey: "NotoSans-Regular", exact: true });
  assert.deepEqual(reg.resolve("NotoSans-Bold"), { fontKey: "NotoSans-Bold", exact: true });
  assert.deepEqual(reg.resolve("ABCDEF+NotoSans-Bold"), { fontKey: "NotoSans-Bold", exact: true });
  assert.deepEqual(reg.resolve("BAAAAA+NotoSans-Regular"), { fontKey: "NotoSans-Regular", exact: true });
  assert.deepEqual(reg.resolve("ABCDEF+Inter-Regular"), { fontKey: "Inter-Regular", exact: true });
  assert.deepEqual(reg.resolve("ABCDEF+Roboto-Italic"), { fontKey: "Roboto-Italic", exact: true });
  assert.deepEqual(reg.resolve("ABCDEF+Merriweather-Bold"), { fontKey: "Merriweather-Bold", exact: true });

  // Standard Helvetica / Arial aliases stay mapped to NotoSans
  for (const name of ["Helvetica", "Arial", "ArialMT", "XYZABC+ArialMT"]) {
    assert.deepEqual(reg.resolve(name), { fontKey: "NotoSans-Regular", exact: false }, name);
  }
  for (const name of ["Helvetica-Bold", "Arial-BoldMT", "Arial,Bold", "ABCDEF+Helvetica-Bold"]) {
    assert.deepEqual(reg.resolve(name), { fontKey: "NotoSans-Bold", exact: false }, name);
  }

  // Bundled open-source families & Office metric-compatible aliases
  assert.deepEqual(reg.resolve("Inter-SemiBold"), { fontKey: "Inter-Bold", exact: false });
  assert.deepEqual(reg.resolve("Roboto-Black"), { fontKey: "Roboto-Bold", exact: false });
  assert.deepEqual(reg.resolve("Open Sans"), { fontKey: "OpenSans-Regular", exact: false });
  assert.deepEqual(reg.resolve("SourceSansPro-Bold"), { fontKey: "SourceSans3-Bold", exact: false });
  assert.deepEqual(reg.resolve("Calibri"), { fontKey: "Carlito-Regular", exact: false });
  assert.deepEqual(reg.resolve("Calibri-Bold"), { fontKey: "Carlito-Bold", exact: false });
  assert.deepEqual(reg.resolve("Times-Roman"), { fontKey: "LiberationSerif-Regular", exact: false });
  assert.deepEqual(reg.resolve("TimesNewRomanPS-BoldMT"), { fontKey: "LiberationSerif-Bold", exact: false });
  assert.deepEqual(reg.resolve("Courier"), { fontKey: "LiberationMono-Regular", exact: false });

  // Unknown font families fall back to NotoSans (by weight/style or Regular)
  assert.deepEqual(reg.resolve("MyFontHeavy"), { fontKey: "NotoSans-Bold", exact: false });
  assert.deepEqual(reg.resolve("MyFont-Italic"), { fontKey: "NotoSans-Italic", exact: false });
  assert.deepEqual(reg.resolve("UnknownCustomFont"), { fontKey: "NotoSans-Regular", exact: false });
});

test("pdfmeFonts has exactly one fallback and bytes/metrics work for all shipped keys", () => {
  const reg = getFontRegistry();
  const fonts = reg.pdfmeFonts();
  const fallbacks = Object.entries(fonts).filter(([, spec]) => spec.fallback === true);
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0][0], "NotoSans-Regular");
  assert.ok(reg.entries.length >= 40, `expected >= 40 shipped fonts, got ${reg.entries.length}`);

  for (const entry of reg.entries) {
    const bytes = reg.bytes(entry.key);
    assert.ok(bytes.length > 10_000, `${entry.key} too small`);
    const m = reg.metrics(entry.key);
    assert.ok(m.ascent > 0.6 && m.ascent < 1.5, `unexpected ascent for ${entry.key}: ${m.ascent}`);
    assert.ok(m.descent > 0.05 && m.descent < 0.7, `unexpected descent for ${entry.key}: ${m.descent}`);
  }
  assert.throws(() => reg.bytes("MissingFont"), /Unknown font key/);
  assert.throws(() => reg.metrics("MissingFont"), /Unknown font key/);
});

test("adding a font to a temporary copy of fonts.json is picked up without code changes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-editor-fonts-"));
  try {
    const reg = getFontRegistry();
    fs.writeFileSync(path.join(tmpDir, "NotoSans-Regular.ttf"), reg.bytes("NotoSans-Regular"));
    fs.writeFileSync(path.join(tmpDir, "NotoSans-Bold.ttf"), reg.bytes("NotoSans-Bold"));
    fs.writeFileSync(path.join(tmpDir, "Brand-Regular.ttf"), reg.bytes("NotoSans-Regular"));
    fs.writeFileSync(path.join(tmpDir, "Brand-Bold.ttf"), reg.bytes("NotoSans-Bold"));

    const config = {
      fonts: [
        { key: "Brand-Regular", file: "Brand-Regular.ttf", fallback: true },
        { key: "Brand-Bold", file: "Brand-Bold.ttf" },
        { key: "NotoSans-Regular", file: "NotoSans-Regular.ttf" },
        { key: "NotoSans-Bold", file: "NotoSans-Bold.ttf" },
      ],
      rules: [
        { match: "BrandPS-Regular", fontKey: "Brand-Regular", exact: true },
        { pattern: "bold|black|heavy|semibold", flags: "i", fontKey: "Brand-Bold", exact: false },
      ],
    };
    fs.writeFileSync(path.join(tmpDir, "fonts.json"), JSON.stringify(config, null, 2));

    const custom = loadFontRegistry(tmpDir);
    assert.equal(custom.fallbackKey, "Brand-Regular");
    assert.equal(custom.has("Brand-Regular"), true);
    assert.equal(custom.has("Brand-Bold"), true);
    assert.deepEqual(custom.resolve("Brand-Regular"), { fontKey: "Brand-Regular", exact: true });
    assert.deepEqual(custom.resolve("ABCDEF+Brand-Bold"), { fontKey: "Brand-Bold", exact: true });
    assert.deepEqual(custom.resolve("BrandPS-Regular"), { fontKey: "Brand-Regular", exact: true });
    assert.deepEqual(custom.resolve("Unknown-Bold"), { fontKey: "Brand-Bold", exact: false });
    assert.deepEqual(custom.resolve("Unknown"), { fontKey: "Brand-Regular", exact: false });

    const pdfme = custom.pdfmeFonts();
    assert.equal(Object.values(pdfme).filter((f) => f.fallback === true).length, 1);
    assert.equal(pdfme["Brand-Regular"].fallback, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

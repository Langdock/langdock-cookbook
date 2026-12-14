# Fonts

This directory holds the static `.ttf` font files and `fonts.json`, which configures the font registry used for PDF import, the in-browser pdfme Designer, and PDF export.

> **Customer / self-hosted deployments:** This repository ships with popular open-source fonts under the SIL Open Font License 1.1 (`OFL.txt`). Because proprietary, commercial, or customer-specific corporate fonts cannot be redistributed in this repo, **customers are expected to upload/bundle their own custom or brand fonts into `fonts/` (and register them in `fonts.json`) in their own deployment wherever needed.**

## Shipped fonts

All 47 shipped font faces (19 families) are static TrueType fonts licensed under the SIL Open Font License 1.1 (`OFL.txt`):

- **Sans-serif:**
  - `NotoSans-Regular` *(fallback)*, `NotoSans-Bold`, `NotoSans-Italic`, `NotoSans-BoldItalic` (also used for `Helvetica` / `Arial` aliases)
  - `Inter-Regular`, `Inter-Bold`, `Inter-Italic`
  - `Roboto-Regular`, `Roboto-Bold`, `Roboto-Italic`
  - `OpenSans-Regular`, `OpenSans-Bold`, `OpenSans-Italic`
  - `Lato-Regular`, `Lato-Bold`, `Lato-Italic`
  - `Montserrat-Regular`, `Montserrat-Bold`
  - `Poppins-Regular`, `Poppins-Bold`
  - `SourceSans3-Regular`, `SourceSans3-Bold` (also maps `Source Sans Pro`)
  - `IBMPlexSans-Regular`, `IBMPlexSans-Bold`
  - `DMSans-Regular`, `DMSans-Bold`
  - `FiraSans-Regular`, `FiraSans-Bold`
  - `WorkSans-Regular`, `WorkSans-Bold`
  - `Carlito-Regular`, `Carlito-Bold`, `Carlito-Italic` (metric-compatible with `Calibri`)
- **Serif:**
  - `NotoSerif-Regular`, `NotoSerif-Bold`, `NotoSerif-Italic`
  - `LiberationSerif-Regular`, `LiberationSerif-Bold`, `LiberationSerif-Italic` (metric-compatible with `Times New Roman` / `Times-Roman`)
  - `Merriweather-Regular`, `Merriweather-Bold`
  - `PlayfairDisplay-Regular`, `PlayfairDisplay-Bold`
- **Monospace:**
  - `LiberationMono-Regular`, `LiberationMono-Bold` (metric-compatible with `Courier` / `Courier New`)
  - `JetBrainsMono-Regular`, `JetBrainsMono-Bold`

## Adding custom or brand fonts (customer deployment)

No code changes are needed.

1. Drop static `.ttf` files (non-variable TrueType fonts) into this `fonts/` directory (for example, `Brand-Regular.ttf` and `Brand-Bold.ttf`).
2. Add entries to `fonts` in `fonts.json` and, if PDFs embed the font under aliases or alternate PostScript names, add `match` or `pattern` rules in `rules` (place family-specific pattern rules before the generic fallback weight/style rules at the bottom).
3. Keep exactly one font marked `"fallback": true`.
4. Restart the server (or rebuild the container image) so the registry reloads `fonts.json`.

### Example (`fonts.json` snippet with comments — remove comments before saving JSON)

```jsonc
{
  "fonts": [
    // Set fallback: true on the single default font for unmapped PDFs.
    { "key": "Brand-Regular", "file": "Brand-Regular.ttf", "fallback": true },
    { "key": "Brand-Bold", "file": "Brand-Bold.ttf" },
    // Keep Noto Sans available if existing PDFs reference it.
    { "key": "NotoSans-Regular", "file": "NotoSans-Regular.ttf" },
    { "key": "NotoSans-Bold", "file": "NotoSans-Bold.ttf" }
  ],
  "rules": [
    // Exact matches (after stripping any 6-letter PDF subset prefix like ABCDEF+).
    // Keys listed in `fonts` also match themselves as exact automatically.
    { "match": "Brand-Regular", "fontKey": "Brand-Regular", "exact": true },
    { "match": "Brand-Bold", "fontKey": "Brand-Bold", "exact": true },
    // Optional PostScript alias that maps to the same face:
    { "match": "BrandSansPS-Regular", "fontKey": "Brand-Regular", "exact": true },
    { "match": "BrandSansPS-Bold", "fontKey": "Brand-Bold", "exact": true },

    // Approximate fallbacks for standard PDF fonts (exact: false triggers a warning).
    { "match": "Helvetica", "fontKey": "Brand-Regular", "exact": false },
    { "match": "Arial", "fontKey": "Brand-Regular", "exact": false },
    { "match": "ArialMT", "fontKey": "Brand-Regular", "exact": false },
    { "match": "Helvetica-Bold", "fontKey": "Brand-Bold", "exact": false },
    { "match": "Arial-BoldMT", "fontKey": "Brand-Bold", "exact": false },
    { "match": "Arial,Bold", "fontKey": "Brand-Bold", "exact": false },

    // Pattern rules run after exact matches and registered keys, in order.
    { "pattern": "bold|black|heavy|semibold", "flags": "i", "fontKey": "Brand-Bold", "exact": false }
  ]
}
```

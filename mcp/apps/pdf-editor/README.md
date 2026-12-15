# Langdock PDF Editor (MCP App)

An interactive PDF editor built as an MCP App and standalone web application. Users attach a PDF in chat (or open it in the browser), and both the user and the AI model can inspect, edit, annotate, fill forms, OCR, split, merge, compress, and export the document.

## How It Works: Two Editing Modes

- **Design mode (`open_asset_editor`)** — Imports a PDF on the server into editable blocks (text, images, shapes, QR/barcodes, tables, SVGs, form-like fields) over a cleaned vector background PDF, rendered in a full-featured Designer UI (`@pdfme/ui`). The model and user collaborate on the same versioned document with conflict detection and lossless round-trip export. If a PDF cannot be imported into design mode (for example, encrypted, rotated, scanned, or vector-only documents), it automatically falls back to touch-up mode (`mode: "touchup"` with the reason).
- **Touch-up mode (`open_pdf_editor`)** — Non-destructive overlay and page editor built on `pdf.js` and `pdf-lib`. Original pages (vectors, fonts, links) are preserved while edits, annotations, signatures, redactions, watermarks, headers/footers, form values, and page operations are applied on top.

## Features

### Design Mode
- **Lossless reopen & PDF import**: Restores previously exported PDFs via an embedded editable-source JSON attachment, or imports standard PDFs by extracting text blocks and images onto a clean background PDF (preserving vector shapes, rules, and color bars).
- **Rich block types**: Text (with font family, size, color, alignment, vertical alignment, line height, character spacing, background color), images (PNG/JPEG), rectangles, ellipses, lines, QR codes, linear barcodes (`code128`, `ean13`, `code39`, `upca`, `pdf417`), tables, SVGs, dates, times, checkboxes, radio groups, and clickable URI links (`http:`, `https:`, `mailto:`).
- **Page & layout operations**: Add, duplicate, delete, and reorder pages; align, distribute, move, resize, and reorder blocks (z-order); snap-to-grid, zoom controls, undo/redo.
- **Model + UI collaboration**: Optimistic concurrency via `version` / `expectedVersion`, live sync between the editor and the assistant (instant updates with automatic fallback to polling), and concise model context diffs on user saves (never leaking image base64 data).
- **Clean or editable export**: Exports with embedded font subsets and editable-source attachment by default, or `clean: true` to omit the source attachment.

### Touch-Up Mode
- **Edit a paragraph together**: When Touch-Up suggests a paragraph, you can select the suggestion to make its lines move together while keeping each line individually editable.
- **Inline text rewrite**: Click any original text line to cover it with a page-colored patch and edit an aligned overlay text layer (supports bundled Regular/Bold fonts as well as standard Helvetica).
- **Annotations & markup**: Text boxes, images, rectangles (with optional rounded corners), highlights (multiply blend), whiteouts, true redactions (rasterizing underlying page content via `pdftoppm` or client snapshots), stamps, arrows, freehand pen strokes, QR/barcodes, and clickable links.
- **Signatures**: Draw a signature or type your name in cursive styles (Dancing Script, Caveat, Great Vibes) in black or blue ink, saved for one-click reuse.
- **Page & document tools**: Reorder, rotate (90°/180°/270°), crop, duplicate, delete, and insert blank pages; find text; apply watermarks, headers/footers, page numbers, and PDF metadata.
- **AcroForm support**: Inspect interactive PDF form fields (`text`, `checkbox`, `radio`, `dropdown`, `list`) and fill or flatten them via the UI or `apply_pdf_edits`.
- **OCR (`ocr_pdf`)**: Detect scanned pages and run OCR (PP-OCR ONNX models in isolated worker processes, with Tesseract as fallback) to embed an invisible searchable text layer while keeping page visuals untouched (with auto-orientation support).
- **Split, merge & compress**: Split by page cut or ranges (`"1-3"`, `"4-"`), merge multiple PDFs while preserving staged edits, and compress images inside PDFs (`light`, `medium`, `strong`).

### Group items in either mode

Shift-click or drag to select multiple items on the same page. Right-click and choose **Group** to move them together, or **Ungroup** to move them separately again. Double-click to edit one line or item inside a group.

## Prerequisites

- **Node.js** `>= 20` and **pnpm** `10` (via Corepack or global install)
- **System binaries** (required for server-side OCR and true redaction fallback; also included in the provided `Dockerfile`):
  - `poppler-utils` (`pdftoppm`, `pdfimages`, `pdffonts`)
  - `tesseract-ocr` plus desired language data packages (for example `tesseract-ocr-deu`, `tesseract-ocr-fra`, `tesseract-ocr-spa`, `tesseract-ocr-ita`) as fallback OCR engine

Example installation on Debian/Ubuntu:

```sh
sudo apt-get update && sudo apt-get install -y poppler-utils tesseract-ocr
```

## Setup & Run

### Local Development

```sh
cp .env.example .env
pnpm install
pnpm ocr:models      # Optional: downloads and verifies PP-OCR ONNX models under models/ocr/
pnpm build          # Builds the single-file UI into dist/mcp-app.html
pnpm start          # Starts server at http://localhost:8789/editor and MCP at /mcp
```

Development watch mode (rebuilds UI and restarts server on changes):

```sh
pnpm dev
```

### Verification & Utility Scripts

| Command | Requirements | Description |
| --- | --- | --- |
| `./node_modules/.bin/tsc --noEmit` | | TypeScript typecheck |
| `pnpm test` | `poppler-utils`, `tesseract-ocr` (for OCR/redaction tests) | Runs unit, security, OCR, and in-memory MCP tests (`tsx --test`) |
| `pnpm ocr:models [--check]` | Network (for download) | Downloads or verifies the sha256-pinned PP-OCR ONNX models |
| `pnpm sync:guides` / `pnpm check:guides` | | Regenerates (or verifies) the companion skill in `skills/pdf-editor/` from `src/model-guides.ts` |
| `pnpm build` | | Vite single-file build into `dist/mcp-app.html` |
| `pnpm smoke:mcp [baseUrl]` | Running server (default `http://localhost:8789`) | Exercises the MCP tools end to end over `/mcp` |
| `pnpm smoke:ui [baseUrl]` | Running server (default `http://127.0.0.1:8789`), Chrome/Chromium (`CHROME` env or system browser), `pdftotext` | Drives the UI in headless Chrome across design mode, touch-up mode, sync/conflict, and sandboxed iframe |
| `pnpm fidelity <in.pdf> [outDir]` | `poppler-utils` (`pdftoppm`, `pdffonts`) | Imports and exports a PDF, rasterizes both at 100 dpi, and reports pixel diffs, blocks, and fonts |

### Docker

The included `Dockerfile` builds the app, fetches and verifies the PP-OCR models, and packages it on `node:22-slim` with `poppler-utils` and `tesseract-ocr` pre-installed (listening on port `8080` by default):

```sh
docker build -t langdock-pdf-editor .
docker run --rm -p 8080:8080 -e REQUIRE_MCP_AUTH=true -e MCP_AUTH_TOKEN=your-secret-token langdock-pdf-editor
```

## Deployment & Security Hardening

Configure behavior via environment variables (see `.env.example`):

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8789` (`8080` in Docker) | HTTP listening port |
| `PUBLIC_URL` | Derived from request host | Canonical public base URL (e.g. `https://pdf.example.com`) used for download links and CSP/CORS origin matching |
| `MCP_AUTH_TOKEN` | unset | Bearer token required on `/mcp` when set (`Authorization: Bearer <token>`) |
| `REQUIRE_MCP_AUTH` | `false` | Set to `true` to refuse startup without `MCP_AUTH_TOKEN` and return `503` if unconfigured (recommended for public deployments) |
| `DISABLE_STANDALONE_CREATE` | `false` | Set to `true` to block unauthenticated `POST /api/docs` and `POST /api/assets` with `403` (requests with a valid `MCP_AUTH_TOKEN` Bearer header still succeed) |
| `TRUST_PROXY` | `false` | Express `trust proxy` setting (`false`, `true`, hop count, or CIDR/IP). Enable behind a reverse proxy for `X-Forwarded-*` and per-client rate limiting |
| `ALLOWED_HOSTS` | unset | Comma-separated allowlist of `Host[:port]` values accepted when deriving `PUBLIC_URL` from request headers |
| `ALLOWED_ORIGINS` | unset | Comma-separated allowlist of additional CORS origins permitted for `/api` and `/mcp` (the server origin and `"null"` for sandboxed MCP iframes are always allowed) |
| `RATE_LIMIT_MAX` | `60` (`/api` heavy) / `240` (`/mcp`) | Overrides the per-IP requests-per-minute limit on rate-limited endpoints |
| `DOCUMENT_RETENTION` | `7d` | How long documents are kept after the last edit. Use a whole number followed by `m` (minutes), `h` (hours), or `d` (days), from `1m` to `365d`. Opening a document does not reset this time. Invalid values stop the server at startup. Download links expire after 15 minutes or sooner if retention is shorter |
| `DOC_STORE_MAX_BYTES` | `536870912` (512 MiB) | Max total memory for stored touch-up documents before oldest-first eviction |
| `ASSET_STORE_MAX_BYTES` | `536870912` (512 MiB) | Max total memory for stored design-mode assets before oldest-first eviction |
| `SNAPSHOT_STORE_MAX_BYTES` | `268435456` (256 MiB) | Max total memory for temporary download snapshots |
| `MAX_SNAPSHOT_COUNT` | `200` | Max number of cached download snapshots |

## OCR

`ocr_pdf` (and `POST /api/docs/:id/ocr`) makes scanned pages searchable by adding an invisible text layer. Result fields include `engine` (`ppocr`, `tesseract`, or `mixed`) and `pagesNotProcessed` when a time budget is exceeded.

### Pipeline
1. Rasterize via `pdftoppm -cropbox` (using `dpi`, or native image resolution clamped to 150–300, else 200; capped at 36 MP).
2. Auto-levels for faint scans, DB text detection, textline orientation classification, and CTC recognition (restricted to characters representable by the embedded `NotoSans` font).
3. XY-cut reading order with column/table awareness and axis-aligned invisible text runs (`stair` baseline-following or `flat` single-line mode).
4. **Tesseract fallback**: Automatically used if PP-OCR models or the ONNX runtime are unavailable, or if PP-OCR fails on a page. The `lang` parameter applies to the Tesseract fallback only.

Models (Apache-2.0, pinned URLs and sha256 checksums in `src/ocr/models.manifest.json`, ~32 MB total) are stored under `models/ocr/` (gitignored) and downloaded at Docker build time via `pnpm ocr:models`.

| Variable | Default | Description |
| --- | --- | --- |
| `OCR_WORKERS` | `min(2, cpus)`, max `8` | Worker processes |
| `OCR_THREADS` | `floor(cpus / workers)` | ONNX threads per worker |
| `OCR_DEADLINE_SEC` | `150` | Time budget per call; unfinished pages are returned in `pagesNotProcessed` |
| `OCR_PAGE_TIMEOUT_SEC` | `60` | Per-page timeout |
| `OCR_WORKER_IDLE_SEC` | `10` | Idle worker exit timeout |
| `OCR_WORKER_MAX_RSS_MB` | `1200` | Recycle workers exceeding this RSS |
| `OCR_MODELS_DIR` | `models/ocr` | Directory containing PP-OCR ONNX models |
| `OCR_MODELS_MIRROR` | unset | Alternative download base URL for `pnpm ocr:models` |
| `OCR_TEXT_PLACEMENT` | `stair` | `stair` (runs follow ink baseline) or `flat` (one run per line on mean baseline) |

## Fonts

Static `.ttf` font files live in `fonts/` and are mapped via `fonts/fonts.json`. Out of the box, 47 faces across 19 open-source families (SIL OFL 1.1, see `fonts/OFL.txt`) are bundled, including metric-compatible replacements for common office/PDF fonts (`Carlito` for Calibri, `LiberationSerif` for Times New Roman, `LiberationMono` for Courier, `NotoSans` for Helvetica/Arial).

To bundle custom or corporate brand fonts in your own deployment, add the `.ttf` files to `fonts/`, register them in `fonts/fonts.json` (keeping exactly one `"fallback": true`), and restart the server. See [fonts/README.md](fonts/README.md) for details.

## Architecture & Tools Overview

### Stack
- **Server (`main.ts`, `server.ts`)**: Express + `@modelcontextprotocol/sdk` (`StreamableHTTPServerTransport`) + `@modelcontextprotocol/ext-apps`.
- **Frontend (`mcp-app.html`, `src/mcp-app.ts`, `src/asset-editor.ts`, `src/editor.ts`)**: Bundled with Vite + `vite-plugin-singlefile` into `dist/mcp-app.html` so it works inside sandboxed MCP host iframes as well as standalone at `/editor`.
- **PDF & Image Processing**: `pdfjs-dist` (browser rendering + Node legacy build for design-mode import), `pdf-lib`, `@pdfme/ui` / `@pdfme/generator` / `@pdfme/schemas` (with `src/pdfme-converter-shim.ts`), `fontkit`, `bwip-js`, `sharp`, and `onnxruntime-node`.

### MCP Tools

| Tool | UI | Description |
| --- | --- | --- |
| `open_asset_editor` | yes | Open a PDF in design mode (`file` or `docId`). Automatically falls back to touch-up mode if the PDF cannot be imported as editable blocks |
| `get_asset` | no | Read a design-mode asset's `version`, page sizes, and all block properties (without image base64 payloads) |
| `apply_asset_edits` | no | Edit Design blocks, text, tables, styles, links and pages. Pass `expectedVersion` (the current `version`) unless using `dryRun: true`; changes are atomic by default and can be undone with `undo_pdf` |
| `export_asset` | no | Export a design-mode asset to PDF (`file:///asset/{docId}.pdf`), embedding editable source unless `clean: true` |
| `open_pdf_editor` | yes | Open a PDF (or blank A4) in touch-up mode |
| `apply_pdf_edits` | no | Edit Touch-up text, annotations, forms, settings and pages. Pass `expectedVersion` (the current `version`) unless using `dryRun: true`; changes are atomic by default and can be undone with `undo_pdf` |
| `get_pdf_forms` | no | Inspect interactive AcroForm fields, current/staged values, and widget geometry |
| `export_pdf` | no | Export a touch-up document or design-mode asset to PDF (`file:///pdf/{docId}.pdf`) |
| `split_pdf` | no | Split a PDF by `afterPage` or `ranges` (for example `["1-3", "4-"]`) into new documents and resource links |
| `merge_pdfs` | yes | Combine multiple PDFs (`files` and/or `docIds`) in order and open the merged result |
| `compress_pdf` | no | Downsample and re-encode PDF images (`light`, `medium`, `strong`) while leaving text and vectors untouched |
| `ocr_pdf` | no | Run OCR (PP-OCR with Tesseract fallback) on scanned pages to produce a searchable touch-up PDF |
| `read_pdf` / `snapshot_pdf` / `undo_pdf` | no | Read touch-up or design documents, render a page, region or object as a picture with diagnostics, and roll back to an earlier version |
| `get_pdf_guide` | no | Editing guides for hosts without MCP resource support (`overview`, `design-editing`, `touchup-editing`, `file-operations`) |
| `load_asset` | yes | App only: load the Design document and version; set `includeBackground: false` to omit the background PDF |
| `load_doc` / `load_doc_file` | yes | App only: load the Touch-up document and version or fetch its original PDF |
| `save_doc` | yes | App only: save Touch-up changes with `baseVersion` or `expectedVersion` and an optional `clientId` |

### Model guidance and strict inputs

- The server sends compact `instructions` on initialize, three guide resources (`pdf://guide/design-editing`, `pdf://guide/touchup-editing`, `pdf://guide/file-operations`), a live outline resource (`pdf://doc/{docId}/outline`) and four prompts (`edit_pdf_asset`, `fill_and_sign_pdf`, `prepare_pdf_for_sharing`, `ocr_and_extract`).
- `apply_asset_edits` and `apply_pdf_edits` publish a flat, closed schema (the whole `tools/list` stays under 22 KB with no `$ref`, `oneOf`, `anyOf`, `allOf` or `const`). Common aliases (`version`, `operations`, `blockName`, `colour`, `bbox`) are normalized; unknown fields or operations reject the whole call with a structured `invalid_args` error and a "Did you mean" suggestion, and nothing is saved.
- Guide text lives in `src/model-guides.ts`; run `pnpm sync:guides` after editing it to refresh `skills/pdf-editor/`.

### Key HTTP Routes
- `GET /health` — Health check (`status: "ok"` plus the current retention settings)
- `GET /`, `GET /editor` — Standalone editor UI (`?asset=<id>` or `?doc=<id>`)
- `POST /mcp`, `GET /mcp`, `DELETE /mcp` — MCP Streamable HTTP transport
- `/api/assets/*` — Design-mode REST API (`POST /api/assets`, `GET /api/assets/:id`, `GET /api/assets/:id/version`, `GET /api/assets/:id/events` (SSE), `GET /api/assets/:id/background.pdf`, `PUT /api/assets/:id`, `POST /api/assets/:id/pages`, `GET /api/assets/:id/export.pdf`)
- `/api/docs/*` — Touch-up REST API (`POST /api/docs`, `GET /api/docs/:id`, `GET /api/docs/:id/version`, `GET /api/docs/:id/events` (SSE), `GET /api/docs/:id/file`, `PUT /api/docs/:id`, `POST /api/docs/:id/split`, `POST /api/docs/:id/merge`, `POST /api/docs/:id/compress`, `GET /api/docs/:id/scanned`, `POST /api/docs/:id/ocr`, `GET /api/docs/:id/forms`, `POST /api/docs/:id/extract`)
- `GET /api/fonts`, `GET /fonts/:file` — Font registry and static `.ttf` files
- `POST /api/snapshots`, `GET /download/:id` — Temporary download snapshot endpoints

## Limits

- **In-memory storage**: Documents and assets expire after the configured retention period without edits (7 days by default). Download snapshots expire after 15 minutes or sooner if retention is shorter. Storage is bounded by the configured `*_MAX_BYTES` / `MAX_SNAPSHOT_COUNT` caps; restarting the server clears state.
- **File size caps**: 40 MB max per input/exported PDF; in `apply_asset_edits`, up to 10 MB per image, 20 images per call, and 40 MB total per call.
- **OCR limits**: Up to 25 pages per call (`MAX_OCR_PAGES`), up to 200 pages inspected by `detectScannedPages` (`MAX_SCAN_INSPECT_PAGES`), no handwriting, non-Latin scripts are omitted, and complex multi-column newspaper layouts may be weaker.
- **Design mode**:
  - One font, size, and color per text block (mixed inline styles are normalized to the dominant font with a warning).
  - No automatic text reflow across blocks.
  - Rotated pages, encrypted PDFs, and full-page scans fall back to touch-up mode.
  - Only registry fonts (`fonts/fonts.json`) are selectable in the Designer.
- **Touch-up mode**:
  - Rewritten original lines are covered with a page-colored rectangle and overlaid with new text (no reflow of surrounding original text).
  - Rounded rectangle corners are editor-only.

# PDF & Asset Editor (`pdf-editor`)

An interactive **PDF & Asset Editor** MCP App and standalone web application with **Design Mode** (block-level PDF import and layout editing via `@pdfme/ui`), **Touch-Up Mode** (non-destructive annotation, redaction, signatures, AcroForm filling, and page manipulation via `pdf.js` + `pdf-lib`), and **local OCR** (PP-OCR ONNX models in isolated worker processes with Tesseract fallback).

Attach a PDF in chat (or open one in the standalone browser editor at `/editor`) so both you and the AI assistant can inspect, edit, OCR, split, merge, compress, and export the document with live sync and version conflict protection.

---

## Key Capabilities

### 1. Two Complementary Editing Modes
- **Design Mode (`open_asset_editor`)**: Imports a PDF on the server into structured editable blocks (text, images, shapes, QR codes, linear barcodes, tables, SVGs, dates, times, checkboxes, radio groups, and clickable links) layered over a cleaned vector background PDF. Ideal for editing generated brochures, reports, flyers, and forms. Re-opening a PDF exported from Design Mode restores its embedded editable source losslessly; PDFs that cannot be imported cleanly (such as encrypted, rotated, scanned, or pure-vector files) automatically fall back to Touch-Up Mode with a diagnostic report.
- **Touch-Up Mode (`open_pdf_editor`)**: Non-destructive overlay and page editor built on `pdf.js` and `pdf-lib`. Original vectors, fonts, and hyperlinks remain intact while inline text rewrites, annotations, drawn/typed signatures, true redactions, watermarks, headers/footers, AcroForm values, and page reorder/rotate/crop/delete/insert operations are applied on top.

### 2. Local OCR (`ocr_pdf`)
- Detects scanned vs. digital pages (`detectScannedPages`) and runs local **PP-OCR ONNX** inference in supervised worker processes (`onnxruntime-node`), automatically falling back to **Tesseract** (`tesseract-ocr`) when ONNX models or the runtime are unavailable or fail on a page.
- Embeds an invisible, reading-order-aware searchable text layer (`NotoSans-Regular`) without altering original page visuals, with optional auto-rotation for sideways or upside-down scans.

### 3. Document Utilities & Collaboration
- **Split, Merge & Compress**: Split by page cut (`afterPage`) or ranges (`["1-3", "4-"]`), merge multiple attached PDFs and open documents while preserving staged edits, and downsample/re-encode PDF images (`light`, `medium`, `strong`).
- **AcroForm Inspection & Filling**: Inspect interactive form fields (`text`, `checkbox`, `radio`, `dropdown`, `list`) via `get_pdf_forms` and populate or flatten them via the UI or `apply_pdf_edits`.
- **Optimistic Concurrency & Live Sync**: Design-mode assets track `version` / `baseVersion` and `lastEditedBy` with 800 ms autosave and 1.5 s polling; touch-up documents persist edits via `PUT /api/docs/:id` and the app-only `save_doc` fallback tool.

---

## Prerequisites

- **Node.js** `>= 20`
- **pnpm** `10` (via Corepack or `npm install -g pnpm@10`)
- **`poppler-utils`** (`pdftoppm`, `pdfimages`, `pdffonts`) — required for server-side true redaction rasterization and OCR page rasterization
- **`tesseract-ocr`** (optional, recommended) — fallback OCR engine and language packs (for example `tesseract-ocr-deu`, `tesseract-ocr-fra`, `tesseract-ocr-spa`, `tesseract-ocr-ita`)
- **PP-OCR ONNX models** (optional, recommended for best OCR quality) — downloaded and sha256-verified into `models/ocr/` via `pnpm ocr:models` (~32 MB total)

Example system package installation on Debian/Ubuntu:

```bash
sudo apt-get update && sudo apt-get install -y poppler-utils tesseract-ocr
```

---

## Setup & Run

1. Install dependencies:

```bash
pnpm install
```

2. Configure environment variables (optional for local development):

```bash
cp .env.example .env
```

3. Download and verify the PP-OCR ONNX models (optional, needed for neural OCR):

```bash
pnpm ocr:models
```

4. Build the single-file MCP App UI (`dist/mcp-app.html`) and start the server:

```bash
pnpm build
pnpm start
```

Or run in development watch mode (rebuilds `dist/mcp-app.html` and restarts the server on changes):

```bash
pnpm dev
```

5. Run the test suite:

```bash
pnpm test
```

Additional verification scripts:
- `./node_modules/.bin/tsc --noEmit` — TypeScript typecheck
- `pnpm ocr:models -- --check` — Verify downloaded PP-OCR models against `src/ocr/models.manifest.json`
- `pnpm smoke:mcp` — End-to-end smoke test against `/mcp` on a running server
- `pnpm smoke:ui` — Headless Chromium UI smoke test across Design Mode, Touch-Up Mode, sync/conflict, and sandboxed iframe
- `pnpm fidelity <in.pdf> [outDir]` — Import/export pixel-diff check using `pdftoppm` and `pdffonts`

By default, the server listens on `http://localhost:8789`:
- **Standalone Editor**: `http://localhost:8789/editor`
- **MCP Endpoint**: `http://localhost:8789/mcp`
- **Health Check**: `http://localhost:8789/health`

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8789` (`8080` in Docker) | HTTP listening port |
| `PUBLIC_URL` | Derived from request host | Canonical public base URL (e.g. `https://pdf-editor.example.com`) used for download links and CSP/CORS origin matching behind a reverse proxy |
| `MCP_AUTH_TOKEN` | unset | Optional Bearer token; when set, `/mcp` (and standalone create routes when `DISABLE_STANDALONE_CREATE=true`) requires `Authorization: Bearer <MCP_AUTH_TOKEN>` |
| `REQUIRE_MCP_AUTH` | `false` | Set to `true` to refuse startup if `MCP_AUTH_TOKEN` is unset and reject `/mcp` requests with `503` if unconfigured |
| `DISABLE_STANDALONE_CREATE` | `false` | Set to `true` to block unauthenticated `POST /api/docs` and `POST /api/assets` with `403` (requests with a valid `MCP_AUTH_TOKEN` Bearer header remain allowed) |
| `TRUST_PROXY` | `false` | Express `trust proxy` setting (`false`, `true`, hop count, or subnet/IP); enable behind a reverse proxy for `X-Forwarded-*` headers and per-client IP rate limiting |
| `ALLOWED_HOSTS` | unset | Comma-separated allowlist of `Host[:port]` values accepted from `Host` / `X-Forwarded-Host` when `PUBLIC_URL` is unset |
| `ALLOWED_ORIGINS` | unset | Comma-separated allowlist of extra CORS origins allowed for `/api` and `/mcp` (in addition to `PUBLIC_URL` / request origin and `"null"` for sandboxed MCP iframes) |
| `RATE_LIMIT_MAX` | `60` (`/api` heavy) / `240` (`/mcp`) | Overrides the per-IP requests-per-minute limit on rate-limited endpoints |
| `DOC_STORE_MAX_BYTES` | `536870912` (512 MiB) | In-memory byte cap for touch-up documents before oldest-first eviction |
| `ASSET_STORE_MAX_BYTES` | `536870912` (512 MiB) | In-memory byte cap for design-mode assets and backgrounds before oldest-first eviction |
| `SNAPSHOT_STORE_MAX_BYTES` | `268435456` (256 MiB) | In-memory byte cap for temporary download snapshot options |
| `MAX_SNAPSHOT_COUNT` | `200` | Maximum number of cached download snapshots (15-minute TTL) |
| `OCR_WORKERS` | `min(2, cpus)` (max `8`) | Maximum concurrent PP-OCR ONNX worker processes |
| `OCR_THREADS` | `floor(cpus / workers)` | ONNX Runtime intra-op threads per worker (`1`–`16`) |
| `OCR_DEADLINE_SEC` | `150` | Wall-clock budget in seconds per `ocr_pdf` call (`5`–`3600`); unfinished pages are reported in `pagesNotProcessed` |
| `OCR_PAGE_TIMEOUT_SEC` | `60` | Per-page timeout in seconds inside an OCR worker (`5`–`3600`) |
| `OCR_WORKER_IDLE_SEC` | `10` | Seconds before an idle OCR worker exits and returns memory to the OS (`0`–`3600`) |
| `OCR_WORKER_MAX_RSS_MB` | `1200` | Recycle an OCR worker after a page if its RSS exceeds this limit in MiB (`200`–`65536`) |
| `OCR_MODELS_DIR` | `./models/ocr` | Directory holding downloaded PP-OCR ONNX model files |
| `OCR_MODELS_MIRROR` | unset | Optional alternative mirror base URL used by `pnpm ocr:models` (sha256 verification still enforced) |
| `OCR_TEXT_PLACEMENT` | `stair` | Invisible text baseline placement: `stair` (each run follows its words' baseline) or `flat` (single baseline per line) |

---

## Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/health` | `GET` | Health check (`ok`) |
| `/` or `/editor` | `GET` | Standalone visual editor (`?asset=<id>` or `?doc=<id>`) |
| `/mcp` | `GET`, `POST`, `DELETE` | Streamable HTTP MCP endpoint |
| `/api/assets` | `POST` | Import a PDF into Design Mode (or return Touch-Up Mode fallback report) |
| `/api/assets/:id` | `GET`, `PUT` | Read or save Design Mode asset pages (with `baseVersion` conflict detection) |
| `/api/assets/:id/version` | `GET` | Read current `version` and `lastEditedBy` for an asset |
| `/api/assets/:id/background.pdf` | `GET` | Fetch the cleaned vector background PDF for an asset |
| `/api/assets/:id/pages` | `POST` | Add, duplicate, delete, or reorder Design Mode pages |
| `/api/assets/:id/export.pdf` | `GET` | Export a Design Mode asset as PDF (`?clean=1` omits embedded editable source) |
| `/api/fonts` | `GET` | List registered fonts from `fonts/fonts.json` |
| `/fonts/:file` | `GET` | Serve a registered static `.ttf` font file |
| `/api/docs` | `POST` | Create a Touch-Up Mode document from `pdfBase64` or a blank A4 page |
| `/api/docs/:id` | `GET`, `PUT` | Read or save Touch-Up Mode document state |
| `/api/docs/:id/file` | `GET` | Fetch the original source PDF for a Touch-Up Mode document |
| `/api/docs/:id/split` | `POST` | Split a Touch-Up Mode document by `afterPage` or `ranges` |
| `/api/docs/:id/merge` | `POST` | Append a `pdfBase64` document onto an existing Touch-Up Mode document |
| `/api/docs/:id/compress` | `POST` | Compress images in a document (`light`, `medium`, `strong`) |
| `/api/docs/:id/scanned` | `GET` | Check OCR availability and inspect scanned vs. digital pages |
| `/api/docs/:id/ocr` | `POST` | Run local OCR on scanned pages and return a searchable Touch-Up Mode document |
| `/api/docs/:id/forms` | `GET` | Inspect interactive AcroForm fields, staged values, and `flattenForms` |
| `/api/docs/:id/extract` | `POST` | Extract specific `pages` or `ranges` into a new Touch-Up Mode document |
| `/api/snapshots` | `POST` | Create a short-lived download snapshot (`doc`, optional `redactedPagePngs`, `flatten`) |
| `/download/:id` | `GET` | Download a rendered snapshot PDF |

---

## MCP Tools & Resources

### Tools

| Tool | UI | Description |
|---|---|---|
| `open_asset_editor` | Yes (`ui://pdf-editor/editor.html`) | Open a PDF in **Design Mode** (`file` or `docId`). Restores embedded editable source losslessly if previously exported from Design Mode, or falls back to Touch-Up Mode if the PDF cannot be imported as editable blocks. |
| `get_asset` | No | Read a Design Mode asset's `version`, `lastEditedBy`, page sizes, and block definitions (coordinates/sizes in mm, typography, text, image metadata without base64 payloads). Always call before `apply_asset_edits`. |
| `apply_asset_edits` | No | Apply structured edits (`set_text`, `set_image`, `set_style`, `set_table`, `set_link`, `move`, `resize`, `add_block`, `delete_block`, `add_page`, `duplicate_page`, `delete_page`, `move_page`, `align`, `distribute`, `reorder_block`) with optimistic `baseVersion` locking. |
| `export_asset` | No | Export a Design Mode asset as a PDF resource link (`file:///asset/{docId}.pdf` or `-clean.pdf` when `clean: true` omits the embedded editable source). |
| `open_pdf_editor` | Yes (`ui://pdf-editor/editor.html`) | Open an attached PDF (`file`), reopen a `docId`, or create a blank A4 document in **Touch-Up Mode**. |
| `apply_pdf_edits` | No | Apply Touch-Up Mode operations (`set_watermark`, `set_metadata`, `set_header_footer`, `set_form_values`, `set_flatten_forms`, `rotate_page`, `crop_page`, `delete_page`, `move_page`, `add_page`, `add_component`, `update_component`, `delete_component`). |
| `get_pdf_forms` | No | Inspect interactive AcroForm fields (name, type, current value, options, `readOnly`, widget rectangles) plus staged `formValues` and `flattenForms`. |
| `export_pdf` | No | Export either a Touch-Up Mode document or a Design Mode asset as a downloadable PDF resource link (`clean: true` supported for Design Mode assets). |
| `split_pdf` | No | Split a PDF (`file` or `docId`) by `afterPage` or `ranges` (e.g. `["1-3", "4-"]`) into separate documents and resource links while preserving staged edits. |
| `merge_pdfs` | Yes (`ui://pdf-editor/editor.html`) | Combine multiple `files` and/or `docIds` (touch-up or design-mode assets) in order and open the merged document in the editor. |
| `compress_pdf` | No | Downsample and re-encode images in a PDF (`light`, `medium`, `strong`) while leaving text and vectors untouched. |
| `ocr_pdf` | No | Run local OCR (PP-OCR ONNX models, with Tesseract fallback) on scanned pages (`pages`, `lang`, `dpi`, `force`, `autoRotate`) and return a searchable Touch-Up Mode document + resource link. |
| `save_doc` | App-only | Internal tool (`_meta.ui.visibility: ["app"]`) used by the Touch-Up UI to persist edits when needed. |

### Resources

- `ui://pdf-editor/editor.html` — Single-file bundled MCP App UI (`dist/mcp-app.html`).
- `file:///pdf/{docId}.pdf` — Rendered Touch-Up Mode PDF file.
- `file:///asset/{docId}.pdf` — Exported Design Mode PDF file with embedded editable source JSON.
- `file:///asset/{docId}-clean.pdf` — Clean shareable Design Mode PDF file without embedded editable source JSON.

---

## How It Works

### Dual-Mode PDF Processing
1. **Design Mode (`src/asset/`)**: Uses `pdfjs-dist` (Node legacy build) to extract text runs, fonts, colors, images, and link annotations while stripping extracted text/images from a cleaned vector background PDF via `pdf-lib`. The UI renders blocks on top of that background using `@pdfme/ui`, and `export_asset` embeds subsetted TrueType fonts (`fontkit`) plus a compressed editable-source JSON attachment so future edits round-trip losslessly.
2. **Touch-Up Mode (`src/editor.ts`, `src/pdf-export.ts`, `src/pdf-forms.ts`)**: Renders original PDF pages client-side with `pdf.js` and keeps all vector content intact. Annotations, signatures, whiteouts, highlights, barcodes (`bwip-js`), AcroForm values, watermarks, headers/footers, and page transforms are stored as a lightweight overlay model (`PdfDoc`) and compiled on export with `pdf-lib`. True redactions rasterize underlying page regions via `pdftoppm` (or client snapshots) so removed content cannot be recovered.

### Local OCR Pipeline (`src/ocr/`)
1. Pages are scanned for existing digital text (`detectScannedPages`, up to `200` pages).
2. Scanned pages are rasterized via `pdftoppm -cropbox` (at native scan DPI clamped to `150`–`300`, or `200` DPI fallback, capped at 36 MP).
3. Isolated `onnxruntime-node` worker processes run auto-levels preprocessing, DB text detection, textline orientation classification, and CTC recognition, followed by XY-cut reading-order reconstruction and invisible text-layer embedding (`NotoSans-Regular`).
4. If PP-OCR models or `onnxruntime-node` are unavailable or fail on a page, the pipeline transparently falls back to `tesseract-ocr` for that page.

### Bundled Fonts & Attribution (`fonts/`)
Static `.ttf` files live in `fonts/` and are mapped in `fonts/fonts.json` (47 faces across 19 open-source families, including metric-compatible replacements such as `Carlito` for Calibri, `LiberationSerif` for Times New Roman, `LiberationMono` for Courier, and `NotoSans` for Helvetica/Arial). All bundled fonts are licensed under the **SIL Open Font License 1.1** — see [`fonts/OFL.txt`](fonts/OFL.txt) for license terms and [`fonts/README.md`](fonts/README.md) for instructions on adding custom or brand fonts.

### Limits
- **In-memory storage**: Documents and assets expire after **7 days** (download snapshots after **15 minutes**) and are evicted oldest-first when `DOC_STORE_MAX_BYTES`, `ASSET_STORE_MAX_BYTES`, `SNAPSHOT_STORE_MAX_BYTES`, or `MAX_SNAPSHOT_COUNT` are reached. Restarting the process clears all in-memory state.
- **File size limits**: `40 MB` maximum per input or exported PDF; `apply_asset_edits` / `apply_pdf_edits` accept up to `10 MB` per image, `20` images per call, and `40 MB` total images per call.
- **OCR limits**: Up to `25` pages per `ocr_pdf` call; `detectScannedPages` inspects up to `200` pages; PP-OCR recognizes Latin-script text representable by `NotoSans-Regular` (use Tesseract language packs for non-Latin scripts).

---

## Client Configuration

1. Run or deploy the server so `/mcp` is reachable over HTTPS (with `MCP_AUTH_TOKEN` configured for shared or public deployments).
2. Add a Streamable HTTP MCP server entry pointing at your `/mcp` endpoint:

```json
{
  "mcpServers": {
    "pdf-editor": {
      "type": "streamable-http",
      "url": "http://localhost:8789/mcp"
    }
  }
}
```

3. Example prompts to try with an attached PDF:
   - *"Open this PDF in design mode so I can edit the headline and update the table numbers."*
   - *"Open this contract in touch-up mode so I can add my signature on page 3 and redact the account number."*
   - *"Run OCR on this scanned PDF and send me back a searchable file."*
   - *"Inspect the form fields in this PDF, fill in the company name, and flatten the form."*
   - *"Split this PDF into pages 1–2 and 3–5, or compress it to reduce file size."*

---

## Deployment

### Docker

The included `Dockerfile` builds the Vite single-file UI, installs `poppler-utils` and `tesseract-ocr` (with English, German, French, Spanish, and Italian language data), downloads and sha256-verifies the PP-OCR ONNX models, and runs as the non-root `node` user on port `8080`:

```bash
docker build -t pdf-editor .
docker run --rm -p 8080:8080 \
  -e PUBLIC_URL="https://pdf-editor.example.com" \
  -e REQUIRE_MCP_AUTH=true \
  -e MCP_AUTH_TOKEN="replace-with-a-long-random-secret" \
  -e TRUST_PROXY=true \
  -e DISABLE_STANDALONE_CREATE=true \
  pdf-editor
```

### Production & Customer Hardening Recommendations
- **Authentication & origin safety**: Set `REQUIRE_MCP_AUTH=true` with a strong `MCP_AUTH_TOKEN`, set `PUBLIC_URL` to your canonical `https://...` origin, set `TRUST_PROXY=true` (or your reverse-proxy hop count) when terminating TLS at a load balancer/ingress, and set `DISABLE_STANDALONE_CREATE=true` if only authenticated MCP clients should create documents.
- **Single-replica / sticky sessions**: Document and asset state (`docStore`, `assetStore`, `snapshotOptions`) is stored in process memory keyed by `docId` / `snapshotId`. Run as a **single replica** or configure **sticky sessions** at your load balancer so UI fetches, edits, and downloads hit the same instance that created the document.
- **Memory sizing (2–4 GiB RAM recommended)**: Allocate **2–4 GiB RAM** for containers handling concurrent PDF imports, `sharp` image compression, or multi-worker PP-OCR ONNX inference (`OCR_WORKERS=2` with `OCR_WORKER_MAX_RSS_MB=1200`), and tune `DOC_STORE_MAX_BYTES` / `ASSET_STORE_MAX_BYTES` / `OCR_WORKERS` if deploying on smaller instances.

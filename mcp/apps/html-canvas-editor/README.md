# HTML & Slide Canvas Editor (`html-canvas-editor`)

An interactive **HTML & Slide Canvas Editor** MCP App that lets non-technical users visually edit any HTML document (reports, dashboards, one-pagers in unboxed **Page** mode) or 16:9 presentation decks (in **Slide** mode) directly inside chat with **bidirectional live sync**.

Attach an `.html` or `.pptx` file in chat (or ask the assistant to generate one) and open it in the visual canvas. You can click any text or table cell to edit inline, add or remove table rows and columns, drag and resize elements, draw arrows and connectors, group cards with their contents, style any selected element from the contextual **Style** side menu, and collaborate live with the AI assistant on the same canvas without spawning duplicate cards.

---

## Key Capabilities

### 1. Two Canvas Modes
- **Page Mode (`free`, default)**: Unboxed, auto-growing canvas for reports, dashboards, one-pagers, and arbitrary HTML documents (`1280px` natural layout width, automatic fit-to-width zoom for tall documents, no clipping).
- **Slide Mode (`slide`)**: Clips to 16:9 (`1920×1080`) presentation slide bounds with `24px` breathing room around the slide frame, a multi-slide filmstrip, full-screen presenter mode, and native `.pptx` PowerPoint import/export.

### 2. Friendly Visual Editing for Non-Technical Users
Designed with approachable, jargon-free controls (no CSS, DOM, or hex/px terminology required):
- **Minimal Topbar & Contextual Auto-Opening `Style` Side Menu**:
  - **Left cluster**: **Mode** pill (`Page` / `Slide`), **`+ Add ▾`** popover button, and **Undo / Redo** (with the document title hidden from the top-left bar for a distraction-free workspace).
  - **Right cluster**: **Zoom** (`−`, `%`, `+`), clearly labeled **`Layers`** and **`Style`** buttons, and **`Export ▾`** (`HTML` / `PDF (.pdf)` / `PowerPoint (.pptx)`).
  - **Contextual `Style` Inspector**: Clicking any element on the canvas automatically opens the floating right-hand **`Style`** side menu (overlaying cleanly so it never squeezes or shifts the canvas), organized into collapsible cards (`Table + Selected Cell`, `Text & Font` with 1-click `A−` / `A+` scaling, `Color & Background`, `Border, Corners & Shadow`, `Arrow & Connector`, `Layout & Size`). Clicking empty canvas or pressing `Escape` closes it automatically.
- **First-class inline text editing**: Click an already-selected text element (or double-click / press `Enter`) to type directly on the canvas with the caret placed at the exact clicked character. Includes live auto-save on every keystroke, auto-expanding height so new lines never clip, and `⌘/Ctrl+B`, `⌘/Ctrl+I`, `⌘/Ctrl+U` inline formatting.
- **First-class interactive tables**:
  - Clicking any cell in a table selects the table with that cell as the primary selection; clicking the cell again or double-clicking edits the cell text inline.
  - Selecting a table reveals a floating **`Table R×C`** action bar above the table (`+ Row`, `− Row`, `+ Column`, `− Column`), a dedicated **Table + Selected Cell** card at the top of the **`Style`** side menu, and row/column actions in the right-click context menu.
- **Expandable `+ Add ▾` menu & Viewport-Centered Placement**: Add **Text**, **Arrow**, **Box / Card**, **Picture**, **Callout note**, or **Table** (in a clean 3×2 grid) directly into the center of your current viewport, with automatic `+24, +24` cascade offset when adding multiple items.
- **Interactive Arrows & Connectors**: Point-to-point or curved connectors with draggable **Start**, **Bend**, and **End** handles on the canvas, `Straight / Curved / Corner` path styles, single or double arrowheads, solid/dashed/dotted line patterns, color/thickness controls, and inline midpoint labels.
- **Grouping & Right-Click Context Menu**: Group multiple items (`⌘/Ctrl+G`, `⇧⌘/Ctrl+G` to ungroup) or right-click a container and choose **Group card & contents** so cards and their inner text move, duplicate, and delete together. Right-click anywhere for quick actions (`Edit text`, table row/column controls, `Group items` / `Group card & contents` / `Ungroup`, `Duplicate`, `Bring to front`, `Bring forward`, `Send backward`, `Send to back`, `Style…`, `Delete`, and canvas actions).

### 3. Bidirectional MCP Sync
The assistant and user collaborate on the same live deck (`deckId`):
1. **Open once (`open_slide_canvas`)**: Opens the interactive canvas widget in chat from raw HTML, an attached `.html` or `.pptx` file, or a blank page/slide, returning a `deckId`.
2. **Patch directly (`patch_canvas`)**: The editor publishes the active page, revision, selected IDs and landmarks. Send `deckId`, `expectedRevision` and an ordered `ops` array in one call. `read_canvas` is for unlisted targets, complete copy or refreshing stale state.
3. **Stay in sync**: The editor receives the saved revision via Server-Sent Events (`GET /api/decks/:id/events`). Only new `insert_html_block` fragments need browser layout; the server checks the revision again after compilation. Reserve `update_canvas` for full replacement.

---

## Prerequisites

- **Node.js** 20+
- **pnpm**
- **Chromium** (set `CHROMIUM_PATH` for rich block layout, PDF export and browser tests; included in the provided `Dockerfile`)

---

## Setup & Run

1. Install dependencies:

```bash
pnpm install
```

2. Configure environment (optional):

```bash
cp .env.example .env
```

3. Build the single-file MCP App bundle and start the server:

```bash
pnpm build
pnpm start
```

Or run in development watch mode (rebuilds `dist/mcp-app.html` and restarts the server on changes):

```bash
pnpm dev
```

4. Run the test suite:

```bash
pnpm test
```

The server starts on `http://localhost:8788`:
- **Standalone Editor**: `http://localhost:8788/canvas`
- **MCP Endpoint**: `http://localhost:8788/mcp`
- **Health Check**: `http://localhost:8788/health`

---

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `PORT` | No | Port to listen on (default: `8788`) |
| `PUBLIC_URL` | No | Public base URL injected into the app HTML for download links and live SSE streams when running behind a reverse proxy (defaults to `X-Forwarded-Proto` / `X-Forwarded-Host` or the request host) |
| `MCP_AUTH_TOKEN` | No | Optional Bearer token; when set, `/mcp` requires `Authorization: Bearer <MCP_AUTH_TOKEN>` |
| `DATA_DIR` | No | Directory for persisted deck JSON snapshots (default: `./data`; set to `memory`, `none`, or `off` for in-memory only; `DECK_DATA_DIR` is also accepted as an alias) |
| `CHROMIUM_PATH` | No | Path to a Chromium/Chrome executable used for headless PDF export (auto-detected from common system paths if omitted) |
| `CUSTOM_FONT_URLS` | No | Comma-separated stylesheet URLs (e.g. Adobe Fonts/Typekit, Fontshare, or corporate CDN CSS URLs) automatically loaded in the editor, preserved in exported HTML/PDFs, and added to the MCP App CSP `resourceDomains` |
| `EXTRA_FONT_HOSTS` | No | Comma-separated additional hostnames permitted by the font sanitizer and MCP App CSP `resourceDomains` when importing HTML documents with external webfonts |

---

## Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/mcp` | `GET`, `POST`, `DELETE` | Streamable HTTP MCP endpoint |
| `/health` | `GET` | Health check (`ok`) |
| `/` or `/canvas` | `GET` | Standalone visual editor (`?deck=<id>` reloads a specific deck) |
| `/api/decks` | `POST` | Create a deck from HTML, PPTX (`pptxBase64`), sample, or blank |
| `/api/decks/:id` | `GET`, `PUT` | Read or save a deck by ID |
| `/api/decks/:id/events` | `GET` | Server-Sent Events (SSE) stream for live bidirectional sync on `deckId` |
| `/api/snapshots` | `POST` | Create a short-lived download snapshot from the editor |
| `/download/:id` | `GET` | Download self-contained `.html` file |
| `/api/decks/:id/export.pdf` | `GET` | Export a saved deck directly as a print-ready `.pdf` |
| `/download/:id.pptx` | `GET` | Download native `.pptx` PowerPoint file |
| `/download/:id.pdf` | `GET` | Download rendered `.pdf` file |

---

## MCP Tools & Resources

### Tools

| Tool | UI | Description |
|---|---|---|
| `open_slide_canvas` | Yes (`ui://html-canvas/editor.html`) | **Call first** to open, load, or create an HTML document, report, dashboard, or `.pptx` deck in the visual canvas. Accepts `file` (chat file attachment `.html` or `.pptx`), `html` (raw HTML markup), `deckId`, `title`, and `mode` (`"free"` default for unboxed pages, `"slide"` for 16:9 slides). |
| `read_canvas` | No | Read the latest state, layer breakdown, and HTML of an already-open canvas (`deckId`), including all inline text and visual edits made by the user in the UI. |
| `patch_canvas` | No | Apply up to 100 targeted edits atomically and return final bounds, overlaps and replacements. |
| `update_canvas` | No | Update an already-open canvas (`deckId`) live in place via SSE (`html`, `file`, `title`, or `mode`) without opening a duplicate widget card in chat. |
| `export_slides_html` | No | Export `deckId` as a self-contained HTML file and return a `resource_link` (`file:///slides/<deckId>.html`) so the MCP host attaches the downloadable `.html` file. |
| `export_slides_pptx` | No | Export `deckId` as a native, editable `.pptx` PowerPoint file and return a `resource_link` (`file:///slides/<deckId>.pptx`). |
| `export_slides_pdf` | No | Render `deckId` (or direct `html` / attached `.html`) as a print-ready `.pdf` via headless Chromium and return a `resource_link` (`file:///slides/<deckId>.pdf`). |
| `save_deck` | App-only | Internal fallback save tool (`_meta.ui.visibility: ["app"]`) used by the canvas UI when direct HTTP `PUT` is unavailable. |
| `get_canvas_guide` | No | Optional fallback for hosts without resources; request `editing`, `html-authoring` or `interactive-widgets`. |

### Resources

- `canvas://guide/editing`, `canvas://guide/html-authoring`, `canvas://guide/interactive-widgets` — assistant playbooks, available on demand.
- `canvas://deck/{deckId}/outline` — compact live revision, page dimensions, sections, landmarks, controls and custom fonts.
- `ui://html-canvas/editor.html` — The single-file bundled interactive editor UI served to the MCP host.
- `file:///slides/{deckId}.html` — Downloadable HTML file resource.
- `file:///slides/{deckId}.pptx` — Downloadable PowerPoint `.pptx` resource.
- `file:///slides/{deckId}.pdf` — Downloadable PDF file resource.

### Prompts and companion skill

Hosts can request `create_html_page`, `create_slide_deck`, `add_interactive_widget` or `polish_canvas_layout`. The [companion skill](skills/html-canvas-editor/SKILL.md) bundles the same recipes. After editing `src/model-guides.ts`, run `pnpm exec tsx scripts/sync-canvas-guides.ts` and commit both generated references.

---

## How It Works

### Browser-Based Shadow DOM Flattening (`src/flatten.ts`)
Arbitrary HTML documents and slide decks are flattened in the browser into editable visual layers (`text`, `html`, `image`, `container`, `arrow`, `input`) using computed layout inside an isolated Shadow DOM container:
- CSS variables on `:root`/`html`/`body`, `@import`/`@font-face` webfonts, gradients, shadows, borders, and inline `<svg>` graphics are preserved.
- HTML `<table>` elements are flattened into grouped cell layers (`grp-table-*`) with `hitsAt` prioritizing individual cell selection so users can click any cell to edit inline or add/remove rows and columns.
- Multi-section reports and dashboards in `free` mode flow vertically without clipping, automatically fitting to the viewport width on initial load.
- When an agent modifies HTML via `update_canvas`, `parseAgentHtml` in `server.ts` detects changes against the embedded `<script id="deck-data">` JSON so fresh agent markup is always re-flattened cleanly while preserving fonts, mode, and animations.

### Native PowerPoint Import & Export (`src/pptx-import.ts`, `src/pptx.ts`)
- **Import**: `.pptx` files passed to `open_slide_canvas` via `file`, selected via **Import**, or dropped onto the canvas are parsed directly from Office Open XML in both Node.js and the browser (resolving layout/master/theme placeholders, scheme colors, fonts, and entrance animations into editable canvas layers).
- **Export**: `export_slides_pptx` (or the **Export ▾ → PowerPoint (.pptx)** button in the top bar) writes Office Open XML directly (`jszip` + `@resvg/resvg-js` for SVG rasterization)—converting text boxes, cards, images, and arrows/connectors into native PowerPoint shapes.

### Responsive MCP App Surfaces (`src/mcp-app.ts`)
Adapts automatically to the MCP host's display mode (`data-mode` on `#app`):
- **`inline`** (chat card): Clean canvas view with zoom, mode toggle, and fullscreen expansion (`ui/request-display-mode`), plus contextual auto-opening **`Style`** side menu on element selection.
- **`pip` / `fullscreen` / standalone**: Full interactive editor with the floating **`Style`** side menu, **`Layers`** drawer, **Present** mode (`⌘/Ctrl+Enter`), and **`Export ▾`** menu.

---

## Client Configuration

1. Run or deploy the server so `/mcp` is reachable over HTTPS.
2. In your MCP host, add a Streamable HTTP MCP integration pointing at `https://<your-host>/mcp`.
3. Try prompts such as:
   - *"Create a one-page executive KPI dashboard and open it in the canvas."*
   - *"Open this attached HTML report in the canvas so I can edit the headings."*
   - *"Read my changes on the canvas and add a connecting arrow between the first two cards."*
   - *"Switch the canvas to Slide mode and export it as a PowerPoint file."*

```json
{
  "mcpServers": {
    "html-canvas-editor": {
      "type": "streamable-http",
      "url": "http://localhost:8788/mcp"
    }
  }
}
```

---

## Typography & Bring-Your-Own Fonts

### Out-of-the-Box Open-Source Fonts
The editor preloads a curated library of 15 open-source and system fonts grouped by style in the **Style → Text & Font** menu:
- **Sans-Serif**: Modern Sans (`Inter`), Geometric Sans (`Plus Jakarta Sans`), Friendly Sans (`DM Sans`), Tech Display (`Space Grotesk`), Classic Neo-Grotesque (`Roboto`), Humanist Sans (`Open Sans`), Bold Geometric (`Montserrat`)
- **Serif & Editorial**: Editorial Display (`Playfair Display`), Contemporary Serif (`Lora`), Readable Serif (`Merriweather`), Classic Serif (`Georgia`)
- **Monospace**: Code & Data (`JetBrains Mono`), Technical Mono (`Fira Code`)
- **System**: System Default (`-apple-system / Segoe UI`), Standard Sans (`Arial`)

Whenever a document uses any curated or popular Google Font, exported HTML and PDF files automatically include the corresponding `@import` rule so typography stays crisp everywhere.

### Document Fonts & Customer-Deployed Fonts
- **Automatic Document Font Discovery**: Any custom `@font-face` or `font-family` present in an imported HTML or PowerPoint document is automatically surfaced under **In this document** at the top of the **Font** selector so you can apply your document's brand font to any text element.
- **Bring Your Own Fonts When Deploying**: Set `CUSTOM_FONT_URLS` (comma-separated CSS stylesheet URLs) and/or `EXTRA_FONT_HOSTS` (comma-separated hostnames) on your container or server environment. The server automatically:
  1. Adds those origins to the MCP App UI Content-Security-Policy (`_meta.ui.csp.resourceDomains`) so the sandboxed iframe allows loading them.
  2. Preloads the stylesheets in the visual editor and injects `@import` rules into exported HTML and headless Chromium PDF renders.

---

## Deployment

This server uses Streamable HTTP (`/mcp`) and can be deployed to any Node.js or container hosting platform (Cloud Run, Fly.io, Railway, Render, AWS, Azure, etc.). Set `PORT` (default `8788`) and optionally `PUBLIC_URL` when running behind a reverse proxy, then point your MCP host at `https://<your-host>/mcp`.

### Docker

```bash
docker build -t html-canvas-editor .
docker run -p 8788:8788 -e PUBLIC_URL="https://your-public-host.example.com" html-canvas-editor
```

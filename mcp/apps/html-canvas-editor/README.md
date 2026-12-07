# HTML & Slide Canvas Editor (`html-canvas-editor`)

An interactive **HTML & Slide Canvas Editor** MCP App for Langdock that lets non-technical users visually edit any HTML document (reports, dashboards, one-pagers in unboxed **Page** mode) or 16:9 presentation decks (in **Slide** mode) directly inside Langdock chat with **bidirectional live sync**.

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
  - **Right cluster**: **Zoom** (`−`, `%`, `+`), clearly labeled **`Layers`** and **`Style`** buttons, and **`Export ▾`** (`HTML` / `PowerPoint (.pptx)`).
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
2. **Read live user edits (`read_canvas`)**: User edits auto-save immediately to the server (`PUT /api/decks/:id` and `ui/update-model-context`). Before making follow-up changes, the assistant calls `read_canvas(deckId)` to inspect the user's latest text and layout changes.
3. **Push targeted AI updates in place (`update_canvas`)**: The assistant calls `update_canvas(deckId, ...)` to update the existing deck in place. The open canvas widget subscribes to Server-Sent Events (`GET /api/decks/:id/events`) and applies the agent's update live on screen without opening a duplicate widget card.

---

## Prerequisites

- **Node.js** 20+
- **pnpm**

---

## Setup & Run

1. Install dependencies:

```bash
cd mcp/apps/html-canvas-editor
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
| `DECK_DATA_DIR` | No | Directory for persisted deck JSON snapshots (default: `./data`; set to `none` or `off` for in-memory only) |

---

## Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/mcp` | `GET`, `POST`, `DELETE` | Streamable HTTP MCP endpoint for Langdock |
| `/health` | `GET` | Health check (`ok`) |
| `/` or `/canvas` | `GET` | Standalone visual editor (`?deck=<id>` reloads a specific deck) |
| `/api/decks` | `POST` | Create a deck from HTML, PPTX (`pptxBase64`), sample, or blank |
| `/api/decks/:id` | `GET`, `PUT` | Read or save a deck by ID |
| `/api/decks/:id/events` | `GET` | Server-Sent Events (SSE) stream for live bidirectional sync on `deckId` |
| `/api/snapshots` | `POST` | Create a short-lived download snapshot from the editor |
| `/download/:id` | `GET` | Download self-contained `.html` file |
| `/download/:id.pptx` | `GET` | Download native `.pptx` PowerPoint file |

---

## MCP Tools & Resources

### Tools

| Tool | UI | Description |
|---|---|---|
| `open_slide_canvas` | Yes (`ui://html-canvas/editor.html`) | **Call first** to open, load, or create an HTML document, report, dashboard, or `.pptx` deck in the visual canvas. Accepts `file` (Langdock file attachment `.html` or `.pptx`), `html` (raw HTML markup), `deckId`, `title`, and `mode` (`"free"` default for unboxed pages, `"slide"` for 16:9 slides). |
| `read_canvas` | No | Read the latest state, layer breakdown, and HTML of an already-open canvas (`deckId`), including all inline text and visual edits made by the user in the UI. Always call before `update_canvas`. |
| `update_canvas` | No | Update an already-open canvas (`deckId`) live in place via SSE (`html`, `file`, `title`, or `mode`) without opening a duplicate widget card in chat. |
| `export_slides_html` | No | Export `deckId` as a self-contained HTML file and return a `resource_link` (`file:///slides/<deckId>.html`) so Langdock attaches the downloadable `.html` file. |
| `export_slides_pptx` | No | Export `deckId` as a native, editable `.pptx` PowerPoint file and return a `resource_link` (`file:///slides/<deckId>.pptx`). |
| `save_deck` | App-only | Internal fallback save tool (`_meta.ui.visibility: ["app"]`) used by the canvas UI when direct HTTP `PUT` is unavailable. |

### Resources

- `ui://html-canvas/editor.html` — The single-file bundled interactive editor UI served to the MCP host.
- `file:///slides/{deckId}.html` — Downloadable HTML file resource for Langdock file output.
- `file:///slides/{deckId}.pptx` — Downloadable PowerPoint `.pptx` resource for Langdock file output.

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

## Client Configuration (Langdock)

1. Run or deploy the server so `/mcp` is reachable over HTTPS.
2. In Langdock, add a custom MCP integration pointing at `https://<your-host>/mcp` (Streamable HTTP).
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

## Deployment

This server uses Streamable HTTP (`/mcp`) and can be deployed to any Node.js or container hosting platform (Cloud Run, Fly.io, Railway, Render, AWS, Azure, etc.). Set `PORT` (default `8788`) and optionally `PUBLIC_URL` when running behind a reverse proxy, then point Langdock at `https://<your-host>/mcp`.

### Docker

```bash
docker build -t html-canvas-editor .
docker run -p 8788:8788 -e PUBLIC_URL="https://your-public-host.example.com" html-canvas-editor
```

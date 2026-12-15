# HTML & Slide Canvas Editor

An MCP App for editing reports, dashboards, one-pagers, and presentations directly in Langdock chat. Open an HTML or PowerPoint file, or ask the assistant to create a canvas. You and the assistant can then work on the same document without reopening it for each change.

- **Page mode** grows with your content and also offers A4 page sizes. **Slide mode** uses 16:9 slides and includes a presentation preview.
- Edit text and tables inline, move or resize items, and use **Style** to adjust the look. The assistant can make targeted edits, preview changes, and check for clipped content, objects outside the page, or low contrast.
- Supported HTML interactions, including links, tabs, expandable FAQs, and local form fields, work in **Preview** without running scripts from the imported document. Local form entries aren't submitted anywhere.
- Export to HTML, PDF, or PowerPoint. Use the built-in open-source font selections or configure custom web fonts for your deployment.

## Prerequisites

- **Local setup:** Node.js 22.12+ and pnpm 10. Install Chromium or Chrome for PDF export, visual snapshots, browser-rendered HTML edits, and browser tests.
- **Docker setup:** Docker. The image includes Chromium and fonts.
- **Langdock:** A workspace where you can add an MCP integration and an HTTPS URL reachable by Langdock and the editor in your browser.

## Setup & run

From `mcp/apps/html-canvas-editor/`:

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm start
```

Open <http://localhost:8788/canvas> to try the standalone editor. The MCP endpoint is <http://localhost:8788/mcp> and the health check is <http://localhost:8788/health>. Run `pnpm dev` for watch mode or `pnpm test` for the test suite. PDF tests also use Poppler (`pdfinfo`, `pdftotext`, `pdffonts`) and Liberation Sans or Arial.

For local configuration, copy `.env.example` to `.env`, edit it, and export the settings before you start the server:

```bash
cp .env.example .env
# Edit .env before loading it.
set -a
. ./.env
set +a
pnpm start
```

## Deployment

To build and try the Docker image locally with persistent storage:

```bash
docker build -t html-canvas-editor .
docker run --rm -p 127.0.0.1:8080:8080 \
  -e DATA_DIR=/app/data -v canvas-data:/app/data html-canvas-editor
```

Open <http://localhost:8080/canvas>. For a hosted deployment, put the server behind HTTPS and set `PUBLIC_URL` to the external origin, such as `https://canvas.example.com` (without `/mcp`). Mount a persistent volume at `DATA_DIR` if edits should survive restarts. Use a single replica: live updates and undo history are held in process memory. Forward streaming responses without buffering so editor updates arrive live.

| Variable | Description |
|---|---|
| `PORT` | Listening port; defaults to `8788` locally and `8080` in the Docker image. |
| `PUBLIC_URL` | External base URL for opening, saving and exporting canvases behind a proxy. `PUBLIC_BASE_URL` is also supported and takes precedence when both are nonempty. |
| `DATA_DIR` | Deck storage directory, `./data` by default. Set to `memory` for temporary storage that is lost on restart. |
| `DOCUMENT_RETENTION` | How long canvases are kept after the last saved change. Defaults to `7d`; use a whole number followed by `m`, `h` or `d` (for example `15m`, `24h`, `30d`), from `1m` to `365d`. Opening, checking for updates, previewing and saving without changes do not extend it; creating a canvas, saving a change or restoring an earlier version does. Download links last up to 15 minutes, or less if retention is shorter. Restart after changing it; a shorter value also applies to canvases already saved on disk, and an invalid value stops startup. Use `DATA_DIR=memory` if canvases should not survive a restart. |
| `CHROMIUM_PATH` | Path to Chrome or Chromium if not detected automatically. Already set in the Docker image. |
| `CUSTOM_FONT_URLS` | Comma-separated web font stylesheet URLs to load in the editor and use in HTML and PDF exports. |
| `EXTRA_FONT_HOSTS` | Comma-separated hostnames to allow for fonts referenced by imported documents or stylesheets. |
| `MCP_AUTH_TOKEN` | Optional secret; if set, send `Authorization: Bearer <token>` to `/mcp`. |

**Access and data:** This recipe does not provide per-user accounts or tenant isolation. The optional token protects `/mcp` only; the editor, deck APIs and downloads use links that carry IDs, not user authentication. Treat those links as sensitive. Use a trusted deployment or add an access layer that protects the browser endpoints and works with the embedded editor before exposing the service. Serve assets and export links over HTTPS, and allow connections from the editor to the configured public origin. Fonts served by a third party must also be reachable by the browser and export renderer.

## Connect to Langdock

1. Add a **Streamable HTTP** MCP integration in Langdock with your deployed URL, for example `https://canvas.example.com/mcp`. Configure the bearer header if you enabled `MCP_AUTH_TOKEN`.
2. Enable the integration in a chat. Try **“Create a one-page project update and open it in the canvas.”** Or attach an HTML or PowerPoint file and ask to open it. After editing a heading, try **“Use my latest changes, then align the cards and check whether anything is clipped.”**
3. Optionally add the [HTML Canvas Editor companion skill](skills/html-canvas-editor/SKILL.md) with its two bundled reference files from `skills/html-canvas-editor/references/`. It gives the assistant examples for editing an open canvas and creating script-free interactive content. The MCP server already exposes the guides, so the skill isn't required.

## How it works

The editor turns imported content into editable layers. Both the assistant and the editor work on a specific canvas ID. Writes to an existing canvas check its revision so a stale edit doesn't silently overwrite newer work; a successful save updates the open editor. Use a targeted patch for small changes and a full update only when replacing the content.

### MCP tools

| Tool | Purpose |
|---|---|
| `open_slide_canvas` | Open or create a canvas from an attachment, HTML, an existing canvas ID, or a blank document. Use `free` for Page or `slide` for Slide mode. |
| `read_canvas` | Read current content, targets, and revision before editing when live context isn't enough. |
| `patch_canvas` | Apply a batch of targeted edits. Use `dryRun: true` to check the changes before saving and `preview: true` to request an image of the trial result. |
| `update_canvas` | Replace the content of an existing canvas without opening another editor. |
| `snapshot_canvas` | Inspect the current page or a selected region, with a rendered image and layout checks. |
| `undo_canvas` | Restore a previous revision as a new revision. |
| `export_slides_html`, `export_slides_pptx`, `export_slides_pdf` | Return downloadable HTML, PowerPoint or PDF files. |
| `get_canvas_guide` | Read the guides when the MCP client doesn't surface resources. |

`load_deck` and `save_deck` are reserved for the editor.

### MCP resources & prompts

- **Resources:** The editor UI (`ui://html-canvas/editor.html`), a live document outline (`canvas://deck/{deckId}/outline`), guides (`canvas://guide/editing`, `canvas://guide/html-authoring`, `canvas://guide/interactive-widgets`), and exported file resources (`file:///slides/{deckId}.{html,pptx,pdf}`).
- **Prompts:** `create_html_page`, `create_slide_deck`, `add_interactive_widget`, and `polish_canvas_layout`, for MCP clients that expose prompts.

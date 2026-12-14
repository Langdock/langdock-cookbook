# MCP Recipes

Recipes for building [Model Context Protocol](https://modelcontextprotocol.io)
servers, grouped by the problem they solve.

| Problem | Recipe | What it shows |
|---|---|---|
| **Authentication** | [`authentication/okta-dcr/`](authentication/okta-dcr/) | OAuth 2.0 delegating to **Okta**, with Dynamic Client Registration. |
| **Authentication** | [`authentication/entra-dcr/`](authentication/entra-dcr/) | OAuth 2.0 delegating to **Microsoft Entra ID**, with Dynamic Client Registration. |
| **Authentication** | [`authentication/keycloak-dcr/`](authentication/keycloak-dcr/) | OAuth 2.0 delegating to **Keycloak**, with Dynamic Client Registration. |
| **Authentication** | [`authentication/sap-btp/`](authentication/sap-btp/) | OAuth 2.0 on **SAP BTP** delegating to **XSUAA**, with both direct token forwarding and **SAP BTP Destination Service** resolution. |
| **Apps & UI** | [`apps/google-maps/`](apps/google-maps/) | Rendering an interactive, embedded UI (a live Google Map) inside the MCP client. |
| **Apps & UI** | [`apps/arcgis/`](apps/arcgis/) | Authoring **custom ArcGIS web maps** (org layers, Living Atlas, save to portal) with a live map UI on every edit. OAuth + DCR. |
| **Apps & UI** | [`apps/drawio/`](apps/drawio/) | Embedding an editable draw.io diagram editor inside the MCP client — no auth, fully client-side. |
| **Apps & UI** | [`apps/servicenow/`](apps/servicenow/) | Interactive in-chat ServiceNow records — discover task tickets with user-friendly filters, create records, edit ticket fields, state, and activity, and chat with ServiceNow Otto in the same frame — with OAuth + Dynamic Client Registration. |
| **Apps & UI** | [`apps/html-canvas-editor/`](apps/html-canvas-editor/) | Interactive **HTML & Slide Canvas Editor** — visually edit reports, dashboards, one-pagers (unboxed **Page** mode) and 16:9 slide decks (**Slide** mode with `.pptx` import/export) inline in chat with bidirectional live sync (`open_slide_canvas`, `read_canvas`, `update_canvas`). |
| **Apps & UI** | [`apps/pdf-editor/`](apps/pdf-editor/) | Interactive **PDF & Asset Editor** — dual-mode **Design Mode** (`open_asset_editor`, block-level PDF import/edit/export via `@pdfme/ui`) and **Touch-Up Mode** (`open_pdf_editor`, annotate, sign, redact, AcroForms, split/merge/compress), plus local PP-OCR ONNX / Tesseract OCR (`ocr_pdf`). |
| **File uploads** | [`file-uploads/`](file-uploads/) | Accepting file inputs and resolving Langdock file references into structured `FileData`. |
| **Private network** | [`private-network-proxy/`](private-network-proxy/) | Public IP-allowlisted hop in front of an internal Streamable HTTP MCP. |

New to OAuth + Dynamic Client Registration for MCP? Start with the shared
explainer in [`authentication/`](authentication/) before diving into the Okta or
Entra recipe.

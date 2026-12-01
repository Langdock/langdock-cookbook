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
| **Apps & UI** | [`apps/servicenow/`](apps/servicenow/) | Interactive in-chat ServiceNow records — discover task tickets with user-friendly filters, create records, edit ticket fields, state, and activity, chat with ServiceNow Otto in the same frame, and query the APM application portfolio — with OAuth + Dynamic Client Registration. |
| **File uploads** | [`file-uploads/`](file-uploads/) | Accepting file inputs and resolving Langdock file references into structured `FileData`. |
| **Private network** | [`private-network-proxy/`](private-network-proxy/) | Public IP-allowlisted hop in front of an internal Streamable HTTP MCP. |

New to OAuth + Dynamic Client Registration for MCP? Start with the shared
explainer in [`authentication/`](authentication/) before diving into the Okta or
Entra recipe.

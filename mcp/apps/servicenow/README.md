# servicenow-mcp-server

An MCP (Model Context Protocol) server for **ServiceNow** with interactive, in-chat UI for both **creating** and **working** records.

It can:

- Inspect a ServiceNow table's fields and render an editable **creation form** right inside the client (optionally pre-filled from the conversation), then submit it as a new record.
- **Search tickets** across task-derived records using user-facing filters such as state, severity, impact, assignment, and date ranges — without asking the user to identify a ServiceNow table — then open any result in the interactive ticket panel.
- **Open an existing record** (e.g. an incident) as an interactive **ticket panel** inside the client, where users can edit fields, change state, upload/download/delete attachments, and add comments or work notes — each change saved straight back to ServiceNow without leaving the chat.
- **Chat with ServiceNow Otto in the same frame.** The ticket list and the ticket panel both have an *Ask Otto* view that talks to Otto (Virtual Agent with Now Assist) as the signed-in user. Ticket numbers in Otto's answers open in the same frame, and the conversation carries over as you move between results, tickets, and chat. See [Otto chat](#otto-chat).

- **Answer application portfolio questions** from ServiceNow APM: find business applications, look one up with its capabilities and scores, count the portfolio by lifecycle or ownership, and find capabilities without an application. See [Modules](#modules).

The server acts as an OAuth 2.0 proxy with Dynamic Client Registration (DCR): MCP clients authenticate through this server, which delegates user sign-in to your ServiceNow instance and forwards the ServiceNow access token on every API call.

The ticket panel is **generic but ticket-aware**: it works for any table, and for tables that extend `task` (incident, `sc_task`, change, problem, …) it adds ticket-specific niceties — a state badge, an activity/journal stream, and a comment/work-note composer.

> **ServiceNow instance compatibility:** The discovery filters and interactive ticket fields in this recipe are configured for a standard ServiceNow Personal Developer Instance. They can be adapted to any ServiceNow instance, but teams adopting the recipe may need to customize its table and field mappings, choice values, and permissions to match their instance.

## OAuth Flow

MCP clients authenticate through this server, which delegates to ServiceNow for user authentication:

```
MCP Client                    This Server                  ServiceNow
    │                              │                           │
    ├─ Discover OAuth metadata ──► │                           │
    │  (/.well-known/oauth-        │                           │
    │   authorization-server)      │                           │
    │                              │                           │
    ├─ Register via DCR ─────────► │                           │
    │  (POST /register)            │                           │
    │                              │                           │
    ├─ Authorize (with PKCE) ────► │                           │
    │  (GET /authorize)            ├─ Redirect to ServiceNow ► │
    │                              │  (/oauth_auth.do)         │
    │                              │                           │
    │                              │  ◄── User authenticates ──┤
    │                              │                           │
    │                              │  ◄── Callback with code ──┤
    │                              │  (GET /oauth/callback)    │
    │                              │                           │
    │  ◄── Redirect with code ─────┤                           │
    │                              │                           │
    ├─ Exchange code for token ──► │                           │
    │  (POST /token)               ├─ Exchange code for ──────►│
    │                              │  ServiceNow tokens        │
    │                              │  (POST /oauth_token.do)   │
    │                              │                           │
    ├─ Use token for MCP ────────► │                           │
    │  (POST /mcp)                 ├─ Call ServiceNow Table ──►│
    │                              │  API                      │
    │                              │                           │
```

ServiceNow enforces PKCE, so the server sets `skipLocalPkceValidation` and lets ServiceNow validate the `code_verifier`.

## Prerequisites

- Node.js 18+
- pnpm
- A ServiceNow instance with an **OAuth API endpoint for external clients** (**System OAuth → Application Registry**):
  - Redirect URL set to `<BASE_URL>/oauth/callback`
  - Client ID (and Client Secret, for confidential clients)

## Setup

1. Install:

```bash
pnpm install
```

2. Configure environment:

```bash
export SERVICENOW_INSTANCE="dev12345"            # subdomain or full host (dev12345.service-now.com)
export SERVICENOW_CLIENT_ID="your-client-id"
export BASE_URL="http://localhost:3000"          # public URL; must match the OAuth redirect URL
# Optional — language used for form choice options (default: en):
# export SERVICENOW_LANGUAGE="en"
# Optional — maximum records inspected for cross-table choice filters:
# export SERVICENOW_DISCOVERY_SCAN_LIMIT="5000"
# Optional — turns on the Otto chat (see "Otto chat" below):
# export SERVICENOW_VA_CALLBACK_SECRET="long-random-string"
# export SERVICENOW_VA_TOKEN="static-message-auth-token"
# Optional — only for confidential OAuth clients:
# export SERVICENOW_CLIENT_SECRET="your-client-secret"
```

3. Build and run:

```bash
pnpm dev
```

The server starts on port `3000` and exposes the MCP endpoint at `/mcp`.

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `SERVICENOW_INSTANCE` | Yes | Instance subdomain (`dev12345`) or full host (`dev12345.service-now.com`) |
| `SERVICENOW_CLIENT_ID` | Yes | OAuth client ID from the ServiceNow Application Registry |
| `BASE_URL` | Yes | Public base URL of this server; used to build the OAuth callback URL |
| `SERVICENOW_CLIENT_SECRET` | No | OAuth client secret — set only for confidential clients |
| `SERVICENOW_LANGUAGE` | No | Language used for form choice options (default: `en`) |
| `SERVICENOW_DISCOVERY_SCAN_LIMIT` | No | Maximum candidate records inspected for cross-table choice filters (default: `5000`) |
| `SERVICENOW_VA_CALLBACK_SECRET` | No | Turns on the Otto chat. ServiceNow must send it on every reply to `/servicenow/va/callback`, as an `x-otto-callback-secret` header or a Bearer token |
| `SERVICENOW_VA_TOKEN` | No | Static Message Authentication token for the Virtual Agent API, sent as the `token` header. Without it, Virtual Agent treats every user as a guest |
| `SERVICENOW_MODULES` | No | Comma-separated modules to load: `itsm`, `apm` (default: both) |
| `PORT` | No | Port to listen on (default: `3000`) |

## Endpoints

| Endpoint | Description |
|---|---|
| `/.well-known/oauth-authorization-server` | OAuth 2.0 authorization server metadata |
| `/register` | Dynamic Client Registration (RFC 7591) |
| `/authorize` | Authorization endpoint (redirects to ServiceNow) |
| `/token` | Token endpoint |
| `/oauth/callback` | ServiceNow OAuth callback |
| `/mcp` | MCP endpoint (GET, POST, DELETE) — requires a Bearer token |
| `/servicenow/va/callback` | Virtual Agent API response endpoint for Otto replies (only when `SERVICENOW_VA_CALLBACK_SECRET` is set) |
| `/health` | Health check |

## Modules

The server is split into modules. Each module lives in its own folder under `src/`, registers its own tools, and shares only the ServiceNow connection (`src/servicenow/`) with the others.

| Module | Folder | What it covers |
|---|---|---|
| `itsm` | `src/itsm/` | Tickets and records, the create form, the ticket panel, the ticket list, the Otto chat |
| `apm` | `src/apm/` | Application Portfolio Management: business applications and business capabilities |

Both modules load by default. Set `SERVICENOW_MODULES` to a comma-separated list, for example `apm`, to load only some of them.

## MCP Tools

There are two kinds of tools:

- **Data tools** are plain tool calls. They read or write ServiceNow and return one JSON object. Nothing is rendered.
- **App tools** show something in the chat. They reuse the logic of the data tools: `render_ticket_list` runs the same search as `search_tickets`, and `render_ticket` loads the same ticket as `get_ticket`. Some app tools are **app-only**: the frames call them and the model never sees them.

### Conventions

All data tools follow the same rules:

- Tool names are `snake_case`, parameters are `camelCase`.
- Lists return `{ count, hasMore, results }`. `count`, `hasMore`, and `_notices` come before `results`. Single records return their fields as top-level keys.
- `limit` is the only paging parameter. The server follows ServiceNow's offset paging itself, and `hasMore` tells whether more matches exist.
- Fields come back as display labels. A choice or reference field whose stored value differs from its label comes back as `{ "value", "display" }`, because writes need the stored value. Empty fields are left out.
- `_notices` appears only when there is something to act on: a part of the result that could not be loaded, or an empty result with the likely cause and the parameter to change.
- Errors are returned with `isError` and read `Failed to <action> (<status>): <message>`. Every request checks the exact status it expects.
- Date filters take `YYYY-MM-DD` or `YYYY-MM-DD HH:mm:ss` and are checked before the request is sent.
- Requests that ServiceNow answers with `429` are retried up to three times.

### ITSM data tools (`src/itsm/tools.ts`)

| Tool | What it does | Parameters |
|---|---|---|
| `search_tickets` | Finds tickets of every type on the `task` table, without a table name | Filters `shortDescription`, `state`, `priority`, `impact`, `urgency`, `severity`, `category`, `relatedUser`, `caller`, `assignedTo`, `openedBy`, `assignmentGroup`, `configurationItem`, `active`, `openedAfter`/`openedBefore`, `updatedAfter`/`updatedBefore`, `closedAfter`/`closedBefore`, `additionalFilters`; plus `sortBy`, `sortDirection`, `limit` |
| `get_ticket` | Gets one ticket with its main fields, the 20 most recent comments and work notes, and its attachments | `ticket` (number or `sys_id`), `table` (optional), `includeFields` (optional) |
| `get_record` | Gets one record from any table | `table`, `record` (`sys_id` or number), `fields` (optional) |
| `list_table_fields` | Lists a table's fields with label, type, required flag, and choice values | `table` |
| `create_record` | Creates a record | `table`, `fields` |
| `update_record` | Changes field values on a record | `table`, `sysId`, `fields` |
| `add_comment` | Adds a comment or work note to a ticket | `ticket`, `type` (`comment` or `work_note`), `text` |

Notes on `search_tickets`:

- All filters are combined with AND. Most filters take one value or a list of values.
- `relatedUser` matches the caller, the opener, or the assignee. `caller`, `assignedTo`, and `openedBy` are for requests that name the role.
- `assignedTo: "me"` is the signed-in user and searches active tickets only, unless `state` or `active` is set.
- `active` is `any`, `active`, or `inactive`.
- State, priority, impact, urgency, and severity accept the label or the stored value. Their values differ between ticket types, so they are checked after reading. That check stops after `SERVICENOW_DISCOVERY_SCAN_LIMIT` tickets (default 5000) and says so in `_notices`.
- Encoded queries are not accepted. `additionalFilters` takes exact matches on other fields.

```json
{
  "assignedTo": "me",
  "priority": ["1 - Critical", "2 - High"],
  "openedAfter": "2026-03-01",
  "limit": 10
}
```

```json
{
  "count": 1,
  "hasMore": false,
  "results": [
    {
      "number": "INC0010023",
      "shortDescription": "VPN not connecting",
      "type": "Incident",
      "state": "In Progress",
      "priority": "1 - Critical",
      "assignedTo": "Beth Anglin",
      "openedAt": "2026-03-02 09:14:00",
      "url": "https://dev12345.service-now.com/nav_to.do?uri=incident.do%3Fsys_id%3D9d38...",
      "table": "incident",
      "sysId": "9d38..."
    }
  ]
}
```

### ITSM app tools (`src/itsm/app.ts`)

| Tool | What it shows | Parameters |
|---|---|---|
| `render_ticket_list` | Tickets as an interactive list; a click opens the ticket panel | The `search_tickets` parameters, plus `groupBy` (`none`, `state`, `type`, `assignmentGroup`) |
| `render_ticket` | One ticket as a panel where the user edits fields, changes the state, manages attachments, and adds comments or work notes | `ticket`, `table` (optional) |
| `render_form` | A form for creating a record, which the user completes and submits | `table`, `prefill` (optional) |
| `update_form` | Changes values in the form that is already shown | `table`, `prefill` |
| `open_otto_chat` | A chat with Otto, the ServiceNow virtual agent | `ticket`, `table`, `message` (all optional) |

App-only tools, called by the frames:

| Tool | Called by | What it does |
|---|---|---|
| `save_ticket_fields` | Ticket panel | Saves changed fields and returns the saved record |
| `add_ticket_entry` | Ticket panel | Adds a comment or work note and returns the activity |
| `upload_attachment` | Ticket panel | Attaches a file of up to 8 MB (base64) and returns the attachments |
| `delete_attachment` | Ticket panel | Deletes an attachment and returns the remaining ones |
| `otto_send` | Otto chat | Sends a message as the signed-in user |
| `otto_poll` | Otto chat | Long-polls for Otto's replies |

The create form submits through the `create_record` data tool.

### APM data tools (`src/apm/tools.ts`)

The APM module is read-only and has no app tools. It reads `cmdb_ci_business_app`, `cmdb_ci_business_capability`, `cmdb_rel_ci`, `apm_app_indicator_score`, and `task_ci` through the Table and Aggregate APIs. The instance needs the Application Portfolio Management plugin, and the user needs read access to these tables.

| Tool | What it does | Parameters |
|---|---|---|
| `search_business_applications` | Finds business applications | `search`, `capability`, the attribute filters below, `sortBy`, `sortDirection`, `limit` |
| `get_business_application` | Gets one application with its attributes, capabilities, related configuration items, latest indicator scores, and open tasks | `application` (exact name, number, or `sys_id`) |
| `summarize_application_portfolio` | Counts applications, broken down by one or more attributes | `groupBy`, plus the same filters as the search |
| `search_business_capabilities` | Finds business capabilities with parent, level, and number of related applications | `search`, `parent`, `applicationCoverage` (`any`, `with_applications`, `without_applications`), `limit` |

Attribute filters and `groupBy` values: `lifecycleStage`, `lifecycleStatus`, `installStatus`, `businessCriticality`, `businessUnit`, `department`, `businessOwner`, `itOwner`, `vendor`, `applicationType`, `architectureType`, `installType`, `platform`. Choice attributes accept the label or the stored value; reference attributes accept a name or a `sys_id`.

## Otto chat

Otto lives inside the frames the app already renders. There is no separate
chat resource:

- The **ticket list** has an *Ask Otto* button that swaps the results for the
  chat, with *← Results* to go back.
- The **ticket panel** has *Details* and *Ask Otto* tabs. Otto gets the open
  ticket as context: the first message about a ticket starts with
  “I have a question about INC0010023 ("…")”, and the ticket number, table,
  and `sys_id` are sent as `contextVariables` for topics that want them.
- **Ticket numbers** and record cards in Otto's answers open the ticket in the
  same frame. Its back link returns to the chat, and the conversation follows
  along: the frame passes the conversation ID with each in-frame navigation,
  and the transcript is kept on the server, so every view rebuilds it.

Otto talks to the
[Virtual Agent API](https://github.com/ServiceNow/ServiceNowDocs/blob/australia/markdown/api-reference/rest-apis/bot-api.md)
(`sn_va_as_service`), which only supports Otto in asynchronous mode. Replies
arrive on a callback, not in the HTTP response:

```
Frame                      This Server                       ServiceNow
  │                             │                                 │
  ├─ otto_send ───────────────► ├─ POST /api/sn_va_as_service/ ──► │
  │  ◄── your message ──────────┤  bot/integration (as the user)  │
  │                             │                                 │
  ├─ otto_poll (long poll) ───► │  ◄── POST /servicenow/va/ ───────┤
  │  ◄── AI steps, stream, ─────┤      callback (progress,        │
  │      answer, options        │      stream chunks, answer)     │
```

What the frame renders: text with citations as source chips, streamed
answers, the "View AI Steps" progress list, option pickers as buttons, links,
record cards, sanitized HTML tables, date/time and masked inputs, and
live-agent handoff with the agent's name. *Talk to a person* switches to a
live agent, and *End chat* ends the conversation. After each reply, the frame
sends the latest messages to the host with `ui/update-model-context`. Hosts
that support it can then answer “what did Otto say?” in the main chat.

Identity and security:

- **Otto acts as the signed-in user.** `userId` and `emailId` come from the
  `sys_user` record behind the caller's own OAuth token, never from tool
  input. Virtual Agent links the conversation to that ServiceNow account by
  email.
- **Conversations are private.** A conversation belongs to the ServiceNow user
  who started it. Other users get “not found”, and a refreshed token for the
  same user keeps access.
- **Callbacks are authenticated.** `/servicenow/va/callback` rejects any
  request without `SERVICENOW_VA_CALLBACK_SECRET`, and only applies a reply to
  the conversation whose user matches the reply's `userId`.
- **Untrusted content stays inert.** HTML replies go through an allowlist
  sanitizer, and links only open through the host as `http(s)` URLs.

### ServiceNow setup

Admins configure this once per instance:

1. Install the **Virtual Agent API** (`sn_va_as_service`, v4.1 or later for
   Otto streaming and AI steps).
2. **Inbound authentication.** Under *Scripted REST APIs → VA Bot Integration
   → BOT Integration*, require authentication. Then set up
   [Message Authentication](https://github.com/ServiceNow/ServiceNowDocs/blob/australia/markdown/conversational-interfaces/virtual-agent/set-up-message-auth-va-api.md)
   with a **Static token** and put that token in `SERVICENOW_VA_TOKEN`.
   OAuth alone makes every conversation a guest conversation. The server sends
   the static token and the user's own bearer token on every call.
3. **Response endpoint.** In
   [Bot to Bot Outbound Configurations → VA Bot to Bot Provider Application → Rest connection → Bot Connection](https://github.com/ServiceNow/ServiceNowDocs/blob/australia/markdown/conversational-interfaces/virtual-agent/configure-response-endpoint-auth-va-api.md),
   set the Connection URL to `<BASE_URL>/servicenow/va/callback`. Under
   *Attributes*, add the header `x-otto-callback-secret` with the value of
   `SERVICENOW_VA_CALLBACK_SECRET`.
4. **Otto.** Follow
   [Enable ServiceNow Otto experience in Virtual Agent API](https://github.com/ServiceNow/ServiceNowDocs/blob/australia/markdown/conversational-interfaces/virtual-agent/enable-now-assist-in-virtual-agent-experience-in-virtual-agent-api.md)
   to link the VA Bot to Bot provider channel to *ServiceNow Otto for Virtual
   Agent*. For streamed answers, also turn on *Allow response streaming* and
   set *Streaming Ready* for the Bot to Bot device in
   `sys_now_assist_channel_config`.

If a reply never arrives, the frame shows a notice after 90 seconds. Check
the response endpoint first: ServiceNow has to reach `BASE_URL` over HTTPS.
ServiceNow closes Bot to Bot conversations after an hour without activity,
and typing again simply starts a new one in the same thread.

## Talking to Langdock

The frames speak the [MCP Apps](https://github.com/modelcontextprotocol/ext-apps)
JSON-RPC protocol over `postMessage`, the same protocol Langdock's host
implements with `@modelcontextprotocol/ext-apps`. Each frame does the
handshake itself, without the SDK:

1. Send `ui/initialize` with `appInfo`, `appCapabilities.availableDisplayModes`
   (`inline`, `pip`, `fullscreen`), and protocol version `2026-01-26`.
2. Send `ui/notifications/initialized`. Langdock sends the tool input and
   result only after this notification. A frame that skips the handshake
   stays empty.
3. Report its height with `ui/notifications/size-changed` whenever the body
   resizes.
4. Answer `ping` and `ui/resource-teardown` from the host. Any other host
   request gets a `Method not found` error.

After the handshake, the frames use these host methods:

| Method | Used for |
|---|---|
| `tools/call` | Saving fields, posting comments, attachments, Otto messages, and opening a ticket from the list |
| `ui/request-display-mode` | Moving the form and ticket panel to the side panel (`pip`) |
| `ui/open-link` | Opening a record or attachment in ServiceNow |
| `ui/update-model-context` | Passing the form's current values and the fields the user changed, and the latest Otto messages, to the next chat turn |
| `ui/notifications/tool-result` (from the host) | Rendering the result of the tool call that opened the frame, or a later one |

### Updating an open frame

When the model calls a tool again, Langdock sends the result to the frame that
is already open in the side panel, so the user keeps working in one place.
The recipe sets this up in two ways:

- The form and the ticket panel ask for the **side panel** (`pip`) right after
  the handshake. A ticket opened from the ticket list stays where the list is.
- A follow-up tool declares the **same `_meta.ui.resourceUri`** as the frame it
  updates. `update_form` uses the form's URI.

The frame keeps its state and re-renders from the new result. The tools put
their render data in `structuredContent` or in the result's
`_meta["mcpui.dev/ui-initial-render-data"]`, and the frames read both.
`update_form` returns only `table` and `prefill`; the form fills those fields
in place and keeps everything else the user typed.

The data tools `update_record` and `add_comment` do not update an open ticket
panel. After the model changes a ticket, call `render_ticket` again to show
the new state.

## Resources

### `ui://servicenow/form`

The interactive creation form rendered by the `render_form` tool, served as an MCP App resource.

### `ui://servicenow/ticket`

The interactive ticket panel rendered by the `render_ticket` tool, served as an MCP App resource. Includes the *Ask Otto* tab when Otto is configured.

### `ui://servicenow/ticket-list`

The interactive ticket-discovery result list rendered by `render_ticket_list`, and the chat frame rendered by `open_otto_chat`. Both pages load the shared chat module from `src/ui/otto-chat.html`, which the server inlines at the `<!-- otto-chat -->` placeholder.

## Client Configuration

```json
{
  "mcpServers": {
    "servicenow": {
      "type": "streamable-http",
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

For a deployed server, replace the URL with your public endpoint, e.g. `https://your-app.up.railway.app/mcp`.

## Deployment

Deploy the built `dist/` to any HTTPS host (Railway, Fly, Render, etc.), or build the included `Dockerfile` for a container host, and set `BASE_URL` to the server's public URL so OAuth callbacks resolve. The `/authorize` route is handled directly (before `mcpAuthRouter`) to bypass the SDK's `redirect_uri` validation, which would otherwise require persistent client storage.

> **Note:** OAuth client and session state and Otto conversations are held in memory. For production, back them with a persistent store (e.g. Redis or PostgreSQL) so registrations, in-flight authorizations, and chat transcripts survive restarts. Until then, run a single replica so Otto callbacks reach the instance that owns the conversation.

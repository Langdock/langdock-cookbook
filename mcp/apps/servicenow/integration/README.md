# ServiceNow ITSM, CMDB & APM

Custom integration that ports the data tools of the ServiceNow MCP server recipe to Langdock actions and adds actions for the CMDB and a search on any table. Every action is self-contained: there is no `_shared.js`, because a custom integration import does not carry shared code. The helpers each action needs are repeated at the top of its `code.js`.

## Actions

| Action | Kind | What it does |
|---|---|---|
| `search_tickets` | view | Finds tickets of every type on the `task` table, without a table name |
| `get_ticket` | view | One ticket with its main fields, the 20 most recent comments and work notes, and its attachments |
| `get_record` | view | One record from any table |
| `list_table_fields` | view | Fields of a table with label, type, required flag and choice values |
| `create_record` | change | Creates a record |
| `update_record` | change | Changes field values on a record |
| `add_comment` | change | Adds a comment or work note to a ticket |
| `search_records` | view | Finds records in any table by exact, partial-text and empty-field filters |
| `search_configuration_items` | view | Finds configuration items by name, class, status, ownership, location or missing attributes |
| `get_configuration_item` | view | One configuration item with the fields of its class, its relationships in both directions and open tickets |
| `summarize_configuration_items` | view | Counts configuration items, broken down by attributes |
| `list_configuration_item_classes` | view | CMDB classes with table name and label |
| `create_ci_relationship` | change | Relates two configuration items |
| `search_business_applications` | view | Finds business applications in the APM portfolio |
| `get_business_application` | view | One application with capabilities, related CIs, indicator scores and open tasks |
| `summarize_application_portfolio` | view | Counts applications, broken down by attributes |
| `search_business_capabilities` | view | Business capabilities with parent, level and number of related applications |

The APM actions read `cmdb_ci_business_app`, `cmdb_ci_business_capability`, `cmdb_rel_ci`, `apm_app_indicator_score` and `task_ci`. The instance needs the Application Portfolio Management plugin and the user read access to these tables.

The CMDB actions read `cmdb_ci` and its class tables, `cmdb_rel_ci`, `cmdb_rel_type`, `task`, `task_ci`, `sys_choice` and `sys_db_object`. They are not part of the MCP server. Attributes of a configuration item are changed with `update_record`, and items are created with `create_record` on the class table. Nothing deletes records or relationships.

ServiceNow ignores a filter on a field that does not exist and returns unfiltered rows. `search_records`, `search_configuration_items` and `summarize_configuration_items` therefore check the filtered fields against a returned row and fail with a message when one is missing.

## Not ported from the MCP server

- The MCP App frames: `render_ticket_list`, `render_ticket`, `render_form`, `update_form`, and the tools only the frames call (`save_ticket_fields`, `add_ticket_entry`, `upload_attachment`, `delete_attachment`). Integration actions return data and cannot render a frame.
- The Otto chat (`open_otto_chat`, `otto_send`, `otto_poll`). Otto answers on a callback endpoint, which needs a running server.
- The server's OAuth proxy with Dynamic Client Registration. Langdock runs the OAuth flow itself with the files in `oauth/`.
- The server settings. The choice language is fixed to `en`, both modules are always present, and no custom headers are forwarded.

## Differences from the MCP server

- The search and list actions page with `limit` and `cursor` and return `nextCursor`, where the MCP server only returned `hasMore`. `search_business_applications` no longer returns the total; `summarize_application_portfolio` gives counts.
- `search_tickets` checks choice filters (state, priority, impact, urgency, severity) on at most 2,000 tickets per call instead of 5,000, because an action has a limited number of requests and 120 seconds. When it stops there, it says so in `_notices` and `nextCursor` continues the scan. `search_business_capabilities` does the same after 1,000 capabilities when filtering by application coverage.
- Filters that took one value or a list in the MCP server are lists here.
- Nothing is cached between calls. The server cached table schemas and field kinds in memory.
- `get_ticket` reports in `_notices` when comments or attachments could not be loaded. The server returned empty lists silently.

## OAuth client

Create the OAuth client in ServiceNow under **System OAuth → Application Registry** (OAuth API endpoint for external clients):

1. Set the redirect URL to the one Langdock shows for this integration.
2. Leave the scope at `useraccount`.
3. Enter the client ID and client secret in the integration's OAuth settings in Langdock. The code reads them as `env.CLIENT_ID` and `env.CLIENT_SECRET`.

Users then connect with their ServiceNow URL or subdomain. All actions run with the signed-in user's permissions.

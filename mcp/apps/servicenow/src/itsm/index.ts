import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerItsmAppTools } from "./app.js";
import { registerItsmDataTools } from "./tools.js";

/**
 * IT Service Management module: tickets, records, the create form and the
 * Otto chat. Data tools and app tools are registered separately.
 */
export function registerItsmTools(
  server: McpServer,
  token: string,
  customHeaders: Record<string, string> = {},
): void {
  registerItsmDataTools(server, token, customHeaders);
  registerItsmAppTools(server, token, customHeaders);
}

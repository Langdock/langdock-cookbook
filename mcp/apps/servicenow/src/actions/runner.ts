import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { ModuleName } from "../modules.js";
import { dataResult, errorResult } from "../toolResult.js";
import { getInstanceUrl } from "../utils/getInstanceUrl.js";

/**
 * Serves the actions of the Langdock integration in `integration/` as MCP
 * tools. Each tool runs the action's `code.js` unchanged, with `data` and `ld`
 * provided the way Langdock provides them, so the integration code can be
 * tested through this server.
 */

interface InputField {
  slug: string;
  description?: string;
  type: "TEXT" | "MULTI_LINE_TEXT" | "NUMBER" | "SELECT" | "OBJECT" | string;
  required?: boolean;
  options?: { label: string; value: string }[];
  allowMultiSelect?: boolean;
  jsonSchema?: string;
}

interface ActionManifest {
  slug: string;
  name: string;
  description: string;
  kind: "view" | "change" | string;
  inputFields: InputField[];
}

interface LdRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  params?: Record<string, unknown>;
  body?: unknown;
}

type ActionFunction = (
  data: { input: Record<string, unknown>; auth: Record<string, string> },
  ld: unknown,
  ...shadowedGlobals: undefined[]
) => Promise<unknown>;

interface LoadedAction {
  manifest: ActionManifest;
  module: ModuleName;
  inputSchema: Record<string, z.ZodType>;
  run: ActionFunction;
}

const INTEGRATION_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../integration",
);

/** Globals the action code must not reach; they are passed as undefined. */
const SHADOWED_GLOBALS = ["process", "globalThis", "global", "fetch", "require"];

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => ActionFunction;

function moduleOf(slug: string): ModuleName {
  if (slug.includes("configuration_item") || slug.includes("ci_relationship")) {
    return "cmdb";
  }
  if (slug.includes("business_") || slug.includes("application_portfolio")) {
    return "apm";
  }
  return "itsm";
}

function fieldSchema(field: InputField): z.ZodType {
  let schema: z.ZodType;
  if (field.type === "NUMBER") {
    schema = z.number();
  } else if (field.type === "SELECT" && field.options?.length) {
    const values = z.enum(field.options.map((option) => option.value) as [string, ...string[]]);
    schema = field.allowMultiSelect ? z.array(values) : values;
  } else if (field.type === "OBJECT") {
    try {
      schema = z.fromJSONSchema(JSON.parse(field.jsonSchema ?? "{}"));
    } catch {
      schema = z.any();
    }
  } else {
    schema = z.string();
  }
  if (field.description) schema = schema.describe(field.description);
  return field.required ? schema : schema.optional();
}

function loadActions(): LoadedAction[] {
  const actionsDir = path.join(INTEGRATION_DIR, "actions");
  return readdirSync(actionsDir)
    .sort()
    .map((slug) => {
      const versionDir = path.join(actionsDir, slug, "latest");
      const manifest = JSON.parse(
        readFileSync(path.join(versionDir, "action_manifest.json"), "utf8"),
      ) as ActionManifest;
      const code = readFileSync(path.join(versionDir, "code.js"), "utf8");
      return {
        manifest,
        module: moduleOf(manifest.slug),
        inputSchema: Object.fromEntries(
          manifest.inputFields.map((field) => [field.slug, fieldSchema(field)]),
        ),
        run: new AsyncFunction("data", "ld", ...SHADOWED_GLOBALS, code),
      };
    });
}

const ACTIONS = loadActions();

/** `ld` as the action code uses it: `request` and `wait`. */
function createLd(instanceUrl: string, customHeaders: Record<string, string>) {
  const instanceHost = new URL(instanceUrl).host;
  return {
    async request(options: LdRequest) {
      const url = new URL(options.url);
      if (url.host !== instanceHost) {
        throw new Error(`Request to ${url.host} is not allowed`);
      }
      for (const [name, value] of Object.entries(options.params ?? {})) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(name, String(value));
        }
      }
      const response = await fetch(url, {
        method: options.method ?? "GET",
        headers: { ...customHeaders, ...options.headers },
        ...(options.body !== undefined
          ? {
              body:
                typeof options.body === "string"
                  ? options.body
                  : JSON.stringify(options.body),
            }
          : {}),
      });
      const text = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return {
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers.entries()),
        json,
        text,
      };
    },
    wait: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export function registerActionTools(
  server: McpServer,
  token: string,
  customHeaders: Record<string, string>,
  enabledModules: ReadonlySet<ModuleName>,
): void {
  const instanceUrl = getInstanceUrl();
  const ld = createLd(instanceUrl, customHeaders);
  const auth = { subdomain: new URL(instanceUrl).host, access_token: token };

  for (const action of ACTIONS) {
    if (!enabledModules.has(action.module)) continue;
    const { manifest } = action;
    const readOnly = manifest.kind === "view";
    server.registerTool(
      manifest.slug,
      {
        title: manifest.name,
        description: manifest.description,
        inputSchema: action.inputSchema,
        annotations: {
          readOnlyHint: readOnly,
          destructiveHint: false,
          openWorldHint: true,
        },
      },
      async (input: Record<string, unknown>) => {
        try {
          const result = await action.run({ input, auth }, ld);
          return dataResult(
            result && typeof result === "object" && !Array.isArray(result)
              ? (result as Record<string, unknown>)
              : { result },
          );
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  }
}

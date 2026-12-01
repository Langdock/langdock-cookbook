import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { SnConnection } from "../servicenow/tableApi.js";
import { dataResult, errorResult, listResult, withoutEmpty } from "../toolResult.js";
import {
  APM_DIMENSIONS,
  type ApmDimension,
  type ApmFilters,
  type ApplicationSummary,
  getApplication,
  searchApplications,
  searchCapabilities,
  summarizePortfolio,
} from "./client.js";

/**
 * Application Portfolio Management module: business applications and business
 * capabilities. Every tool is a read-only data tool; none renders an app.
 */

const DIMENSION_DESCRIPTION: Record<ApmDimension, string> = {
  lifecycleStage:
    'Lifecycle stage, as the label or stored value, e.g. "Operational" or "End of Life".',
  lifecycleStatus:
    'Status within the lifecycle stage, as the label or stored value, e.g. "In Use" or "Retired".',
  installStatus:
    'Install status, as the label or stored value, e.g. "Installed" or "Retired".',
  businessCriticality:
    'Business criticality, as the label or stored value, e.g. "1 - most critical".',
  businessUnit: 'Name of the owning business unit, e.g. "Finance". Partial names match.',
  department: 'Name of the owning department, e.g. "Sales". Partial names match.',
  businessOwner:
    'Full name of the business owner, e.g. "Beth Anglin". Partial names match.',
  itOwner:
    'Full name of the IT application owner, e.g. "Fred Luddy". Partial names match.',
  vendor: 'Name of the vendor, e.g. "SAP". Partial names match.',
  applicationType: 'Application type, as the label or stored value, e.g. "COTS" or "Homegrown".',
  architectureType:
    'Architecture type, as the label or stored value, e.g. "Web Based" or "Client Server".',
  installType: 'Install type, as the label or stored value, e.g. "Cloud" or "On Premise".',
  platform: 'Platform the application runs on, e.g. "Java". Partial names match.',
};

const applicationFilters = {
  search: z
    .string()
    .optional()
    .describe(
      'Text contained in the application name or description, or the exact application number, e.g. "payroll" or "APM0001234". Skip it to filter by attributes only.',
    ),
  capability: z
    .string()
    .optional()
    .describe(
      'Name or sys_id of a business capability. Only applications related to it are returned, e.g. "Order Management". Partial names match.',
    ),
  ...(Object.fromEntries(
    APM_DIMENSIONS.map((dimension) => [
      dimension,
      z.string().optional().describe(DIMENSION_DESCRIPTION[dimension]),
    ]),
  ) as Record<ApmDimension, z.ZodOptional<z.ZodString>>),
};

function toFilters(input: Record<string, unknown>): ApmFilters {
  const dimensions: Partial<Record<ApmDimension, string>> = {};
  for (const dimension of APM_DIMENSIONS) {
    const value = input[dimension];
    if (typeof value === "string" && value.trim() !== "") {
      dimensions[dimension] = value;
    }
  }
  return {
    search: input.search as string | undefined,
    capability: input.capability as string | undefined,
    dimensions,
  };
}

function toApplicationResult(application: ApplicationSummary) {
  return withoutEmpty({
    name: application.name,
    number: application.number,
    description: application.description,
    ...application.attributes,
    updatedAt: application.updated,
    url: application.url,
    sysId: application.sysId,
  });
}

export function registerApmTools(
  server: McpServer,
  token: string,
  customHeaders: Record<string, string> = {},
): void {
  const connection: SnConnection = { token, headers: customHeaders };
  const readOnly = { readOnlyHint: true, openWorldHint: true };

  server.registerTool(
    "search_business_applications",
    {
      title: "Search business applications",
      description:
        "Finds business applications in the ServiceNow application portfolio by name, lifecycle, criticality, ownership, technology, or the business capability they support. All filters are combined with AND. Use summarize_application_portfolio for counts instead of counting results.",
      inputSchema: {
        ...applicationFilters,
        sortBy: z
          .enum(["name", "updated", "businessCriticality", "lifecycleStage"])
          .optional()
          .describe("Attribute to sort by. Defaults to name."),
        sortDirection: z
          .enum(["asc", "desc"])
          .optional()
          .describe(
            'Sort direction. Defaults to asc. Use desc with sortBy "updated" for the most recently changed applications.',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Maximum number of applications to return. Defaults to 25."),
      },
      annotations: readOnly,
    },
    async (input) => {
      try {
        const result = await searchApplications(
          {
            ...toFilters(input),
            sortBy: input.sortBy,
            descending: input.sortDirection === "desc",
            limit: input.limit,
          },
          connection,
        );
        const notices = [...result.notes];
        if (result.applications.length === 0 && notices.length === 0) {
          notices.push(
            "No business applications matched. Filters are combined with AND, so remove one or shorten the search text. Use summarize_application_portfolio with groupBy to see which values an attribute has.",
          );
        }
        return listResult({
          results: result.applications.map(toApplicationResult),
          hasMore: result.hasMore,
          total: result.total,
          notices,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_business_application",
    {
      title: "Get business application",
      description:
        "Gets one business application with its portfolio attributes, the business capabilities it supports, related configuration items such as application services, its latest indicator scores, and the open tasks that affect it.",
      inputSchema: {
        application: z
          .string()
          .min(1)
          .describe(
            'Exact name, number, or sys_id of the application, e.g. "SAP ERP" or "APM0001234". Use search_business_applications first if the exact name is not known.',
          ),
      },
      annotations: readOnly,
    },
    async ({ application: applicationId }) => {
      try {
        const result = await getApplication(applicationId, connection);
        return dataResult({
          ...toApplicationResult(result.application),
          ...(result.notes.length ? { _notices: result.notes } : {}),
          details: Object.fromEntries(
            result.details.map((detail) => [detail.label, detail.value]),
          ),
          capabilities: result.capabilities.map((capability) => ({
            name: capability.name,
            url: capability.url,
          })),
          relatedConfigurationItems: result.relatedCis.map((item) =>
            withoutEmpty({
              name: item.name,
              type: item.className,
              relationship: item.relationship,
              url: item.url,
            }),
          ),
          indicatorScores: result.indicatorScores,
          openTasks: result.openTasks.map((task) => withoutEmpty(task)),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "summarize_application_portfolio",
    {
      title: "Summarize application portfolio",
      description:
        'Counts the business applications in the portfolio and breaks the count down by one or more attributes. Use it for questions such as "how many applications are end of life?" or "which business unit owns the most applications?". The filters narrow the portfolio before counting.',
      inputSchema: {
        groupBy: z
          .array(z.enum(APM_DIMENSIONS))
          .min(1)
          .optional()
          .describe(
            'Attributes to break the count down by, one breakdown per attribute, e.g. ["lifecycleStage", "businessUnit"]. Defaults to lifecycleStage and businessCriticality.',
          ),
        ...applicationFilters,
      },
      annotations: readOnly,
    },
    async (input) => {
      try {
        const result = await summarizePortfolio(
          {
            ...toFilters(input),
            groupBy: input.groupBy ?? ["lifecycleStage", "businessCriticality"],
          },
          connection,
        );
        return dataResult({
          total: result.total,
          ...(result.notes.length ? { _notices: result.notes } : {}),
          breakdowns: result.breakdowns.map((breakdown) => ({
            groupBy: breakdown.dimension,
            count: breakdown.groups.length,
            results: breakdown.groups,
          })),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "search_business_capabilities",
    {
      title: "Search business capabilities",
      description:
        "Finds business capabilities with their parent capability, hierarchy level, and the number of business applications related to each. Use it to find capabilities that no application supports or that many applications overlap on.",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe(
            'Text contained in the capability name, e.g. "billing". Skip it to list all capabilities.',
          ),
        parent: z
          .string()
          .optional()
          .describe(
            'Name or sys_id of the parent capability, to return only its direct children, e.g. "Customer Management". Partial names match.',
          ),
        applicationCoverage: z
          .enum(["any", "with_applications", "without_applications"])
          .optional()
          .describe(
            'Filters by whether business applications are related to the capability. Use "without_applications" to find gaps. Defaults to any.',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Maximum number of capabilities to return. Defaults to 50."),
      },
      annotations: readOnly,
    },
    async (input) => {
      try {
        const result = await searchCapabilities(input, connection);
        const notices =
          result.capabilities.length === 0
            ? [
                "No business capabilities matched. Shorten the search text, or drop parent and applicationCoverage to list all capabilities.",
              ]
            : [];
        return listResult({
          results: result.capabilities.map((capability) =>
            withoutEmpty({
              name: capability.name,
              parent: capability.parent,
              level: capability.level,
              description: capability.description,
              applicationCount: capability.applicationCount,
              url: capability.url,
              sysId: capability.sysId,
            }),
          ),
          hasMore: result.hasMore,
          notices,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

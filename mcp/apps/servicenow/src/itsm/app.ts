import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  deleteAttachment,
  getActivity,
  getAttachments,
  getFormFields,
  getRecord,
  getRecordWithTaskFallback,
  getTicketFields,
  updateRecord,
  uploadAttachment,
} from "../servicenow/client.js";
import {
  OTTO_DISABLED_MESSAGE,
  OTTO_MAX_WAIT_SECONDS,
  type OttoTicketContext,
  isOttoEnabled,
  pollOtto,
  sendToOtto,
} from "../otto/ottoChat.js";
import { errorResult } from "../toolResult.js";
import { encodeForDataAttr } from "../utils/encodeForDataAttr.js";
import { getFormHtml } from "../utils/getFormHtml.js";
import { getTicketHtml } from "../utils/getTicketHtml.js";
import { getTicketListHtml } from "../utils/getTicketListHtml.js";
import { safeJsonForHtml } from "../utils/safeJsonForHtml.js";
import { loadTicket } from "./ticket.js";
import {
  type TicketSearchInput,
  searchTickets,
  ticketSearchSchema,
} from "./ticketSearch.js";

/**
 * ITSM app tools: the tools that render something. The render tools open the
 * ticket list, the ticket panel, the create form and the Otto chat. The
 * app-only tools are called by those frames and are hidden from the model.
 * Reading and writing data for the model lives in `tools.ts`.
 */

const FORM_RESOURCE_URI = "ui://servicenow/form";
const TICKET_RESOURCE_URI = "ui://servicenow/ticket";
const TICKET_LIST_RESOURCE_URI = "ui://servicenow/ticket-list";
const RENDER_DATA_KEY = "mcpui.dev/ui-initial-render-data";

const APP_ONLY = ["app"] as const;

async function renderTicketListHtml(
  renderData: Record<string, unknown>,
): Promise<string> {
  let html = await getTicketListHtml();
  html = html.replace(
    '<div class="ticket-list-container">',
    `<div class="ticket-list-container" data-tickets="${encodeForDataAttr(renderData)}">`,
  );
  return html.replace(
    "</head>",
    `<script>window.TICKET_LIST_DATA = ${safeJsonForHtml(renderData)};</script></head>`,
  );
}

function resourceContent(uri: string, html: string) {
  return {
    type: "resource" as const,
    resource: { uri, mimeType: RESOURCE_MIME_TYPE, text: html },
  };
}

function jsonText(value: unknown) {
  return { type: "text" as const, text: JSON.stringify(value) };
}

const FILTER_LABELS: Array<[keyof TicketSearchInput, string]> = [
  ["assignedTo", "Assigned to"],
  ["relatedUser", "Related user"],
  ["assignmentGroup", "Assignment group"],
  ["caller", "Caller"],
  ["configurationItem", "Configuration item"],
  ["openedBy", "Opened by"],
  ["state", "State"],
  ["priority", "Priority"],
  ["severity", "Severity"],
  ["impact", "Impact"],
  ["urgency", "Urgency"],
  ["category", "Category"],
  ["shortDescription", "Description contains"],
  ["openedAfter", "Opened after"],
  ["openedBefore", "Opened before"],
  ["updatedAfter", "Updated after"],
  ["updatedBefore", "Updated before"],
  ["closedAfter", "Closed after"],
  ["closedBefore", "Closed before"],
];

/** The active filters as short labels shown above the ticket list. */
function summarizeFilters(
  input: TicketSearchInput,
  activeDefaulted: boolean,
): string[] {
  const summary: string[] = [];
  for (const [name, label] of FILTER_LABELS) {
    const value = input[name];
    if (value == null) continue;
    summary.push(`${label}: ${Array.isArray(value) ? value.join(", ") : String(value)}`);
  }
  if (activeDefaulted || input.active === "active") summary.push("Active: Yes");
  if (input.active === "inactive") summary.push("Active: No");
  return summary;
}

const SORT_LABEL: Record<NonNullable<TicketSearchInput["sortBy"]>, string> = {
  priority: "priority",
  severity: "severity",
  impact: "impact",
  urgency: "urgency",
  state: "state",
  openedAt: "opened at",
  updatedAt: "updated at",
};

export function registerItsmAppTools(
  server: McpServer,
  token: string,
  customHeaders: Record<string, string> = {},
): void {
  for (const [uri, loadHtml] of [
    [FORM_RESOURCE_URI, getFormHtml],
    [TICKET_LIST_RESOURCE_URI, getTicketListHtml],
    [TICKET_RESOURCE_URI, getTicketHtml],
  ] as const) {
    registerAppResource(
      server,
      uri,
      uri,
      { mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: await loadHtml() }],
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Render tools, visible to the model
  // -------------------------------------------------------------------------

  registerAppTool(
    server,
    "render_ticket_list",
    {
      title: "Show ticket list",
      description:
        "Shows ServiceNow tickets as an interactive list in the chat, where the user can open a ticket in a panel. Takes the same filters as search_tickets. Use it when the user wants to see or browse tickets; use search_tickets when only the data is needed to answer a question.",
      inputSchema: {
        ...ticketSearchSchema,
        groupBy: z
          .enum(["none", "state", "type", "assignmentGroup"])
          .optional()
          .describe(
            "Groups the list under headings by this field. Defaults to none. Use it when the user asks for tickets per state, type, or team.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: { ui: { resourceUri: TICKET_LIST_RESOURCE_URI } },
    },
    async ({ groupBy, ...input }) => {
      try {
        const result = await searchTickets(input, token, customHeaders);
        // Warm the schema cache while the user scans the list, so opening a
        // ticket does not wait for field metadata.
        const resultTables = [
          ...new Set(result.tickets.map((ticket) => ticket.table)),
        ].slice(0, 5);
        void Promise.allSettled(
          resultTables.map((table) => getTicketFields(table, token, customHeaders)),
        );
        const defaultDirection =
          input.sortBy === "openedAt" || input.sortBy === "updatedAt" ? "desc" : "asc";
        const renderData = {
          title: "ServiceNow tickets",
          tickets: result.tickets,
          filterSummary: summarizeFilters(input, result.activeDefaulted),
          // The frame knows the group by its ServiceNow field name.
          groupBy: groupBy === "assignmentGroup" ? "assignment_group" : groupBy || "none",
          warning: result.notices.join(" ") || undefined,
          sortLabel: input.sortBy
            ? `${SORT_LABEL[input.sortBy]} ${input.sortDirection || defaultDirection}`
            : "priority, impact, oldest opened",
          otto: { enabled: isOttoEnabled() },
        };
        const shown = result.tickets.length;
        return {
          content: [
            {
              type: "text" as const,
              text: [
                shown === 0
                  ? "The list is shown to the user and is empty."
                  : `The list is shown to the user with ${shown} ticket${shown === 1 ? "" : "s"}${result.hasMore ? ", and more tickets match" : ""}: ${result.tickets.map((ticket) => ticket.number).join(", ")}.`,
                ...result.notices,
              ].join(" "),
            },
            resourceContent(
              TICKET_LIST_RESOURCE_URI,
              await renderTicketListHtml(renderData),
            ),
          ],
          _meta: { [RENDER_DATA_KEY]: renderData },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAppTool(
    server,
    "render_ticket",
    {
      title: "Show ticket",
      description:
        "Opens a ServiceNow ticket as an interactive panel in the chat, where the user can edit fields, change the state, manage attachments, and add comments or work notes. Use it when the user wants to view or work on a ticket; use get_ticket when only the data is needed to answer a question.",
      inputSchema: {
        ticket: z
          .string()
          .min(1)
          .describe('Ticket number or sys_id, e.g. "INC0010023".'),
        table: z
          .string()
          .optional()
          .describe(
            'Table of the ticket, e.g. "incident". Skip it: the ticket type is detected from the number.',
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: { ui: { resourceUri: TICKET_RESOURCE_URI } },
    },
    async ({ ticket: ticketId, table }) => {
      try {
        const renderData = await loadTicket(table, ticketId, token, customHeaders);
        const html = (await getTicketHtml()).replace(
          "</head>",
          `<script>window.TICKET_DATA = ${safeJsonForHtml(renderData)};</script></head>`,
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `The ticket ${renderData.number || renderData.sysId} is shown to the user in a panel.`,
            },
            resourceContent(TICKET_RESOURCE_URI, html),
          ],
          _meta: { [RENDER_DATA_KEY]: renderData },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  const prefillValues = z.record(
    z.string().describe("Field name, e.g. short_description"),
    z
      .union([z.string(), z.number(), z.boolean()])
      .describe("Value to put into the field. Choice fields take the stored value."),
  );

  registerAppTool(
    server,
    "render_form",
    {
      title: "Show create form",
      description:
        "Shows a form in the chat for creating a ServiceNow record, which the user reviews, completes, and submits. Use it when the user should confirm the values; use create_record to create the record directly. To change values in a form that is already shown, use update_form.",
      inputSchema: {
        table: z
          .string()
          .describe('ServiceNow table to create the record in, e.g. "incident".'),
        prefill: prefillValues
          .optional()
          .describe(
            'Values to fill in for the user, keyed by field name, e.g. {"short_description": "VPN not connecting", "urgency": "2"}. Skip it for an empty form.',
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: { ui: { resourceUri: FORM_RESOURCE_URI } },
    },
    async ({ table, prefill }) => {
      try {
        const schema = await getFormFields(table, token, customHeaders);
        const renderData = { ...schema, prefill: prefill || {} };
        let html = await getFormHtml();
        html = html.replace(
          '<div class="form-container">',
          `<div class="form-container" data-schema="${encodeForDataAttr(renderData)}">`,
        );
        html = html.replace(
          "</head>",
          `<script>window.FORM_SCHEMA = ${safeJsonForHtml(renderData)};</script></head>`,
        );
        return {
          // The frame reads the form definition from this text when it gets no structured content.
          content: [jsonText(renderData), resourceContent(FORM_RESOURCE_URI, html)],
          structuredContent: renderData,
          _meta: { [RENDER_DATA_KEY]: renderData },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAppTool(
    server,
    "update_form",
    {
      title: "Update create form",
      description:
        "Changes field values in the create form that render_form already shows, without opening a second form. The user still submits the form themselves.",
      inputSchema: {
        table: z
          .string()
          .describe('Table of the form that is shown, e.g. "incident". Must match the render_form call.'),
        prefill: prefillValues.describe(
          'Values to set, keyed by field name, e.g. {"urgency": "1"}. Fields that are not listed keep what the user entered.',
        ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: { ui: { resourceUri: FORM_RESOURCE_URI } },
    },
    async ({ table, prefill }) => {
      try {
        const schema = await getFormFields(table, token, customHeaders);
        const updateData = { ...schema, prefill };
        return {
          content: [jsonText(updateData)],
          structuredContent: updateData,
          _meta: { [RENDER_DATA_KEY]: updateData },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAppTool(
    server,
    "open_otto_chat",
    {
      title: "Open Otto chat",
      description:
        "Opens a chat with Otto, the ServiceNow virtual agent, in the chat. Use it when the user wants to ask Otto or the ServiceNow virtual agent something: knowledge questions, catalog requests, a handoff to a live agent, or help with a ticket. The user continues the conversation in the frame.",
      inputSchema: {
        ticket: z
          .string()
          .optional()
          .describe(
            'Number or sys_id of the ticket the chat is about, e.g. "INC0010023". Skip it for questions that are not about a ticket.',
          ),
        table: z
          .string()
          .optional()
          .describe(
            'Table of the ticket, e.g. "incident". Skip it: the ticket type is detected from the number.',
          ),
        message: z
          .string()
          .max(4000)
          .optional()
          .describe(
            "The user's first message to Otto, sent right away. Skip it to open an empty chat.",
          ),
      },
      annotations: { openWorldHint: true },
      _meta: { ui: { resourceUri: TICKET_LIST_RESOURCE_URI } },
    },
    async ({ ticket, table, message }) => {
      try {
        if (!isOttoEnabled()) throw new Error(OTTO_DISABLED_MESSAGE);
        let context: OttoTicketContext | undefined;
        if (ticket) {
          const fields = ["sys_id", "number", "short_description", "sys_class_name"];
          try {
            const record = table
              ? (await getRecordWithTaskFallback(table, ticket, token, customHeaders, fields)).record
              : await getRecord("task", ticket, token, customHeaders, fields);
            context = {
              number: record.number || record.sysId,
              table: table || record.values.sys_class_name?.value || "task",
              sysId: record.sysId,
              title: record.values.short_description?.display || "",
            };
          } catch {
            // Otto can still work from the number when the record isn't readable here.
            context = { number: ticket.trim(), table };
          }
        }
        const firstMessage = message?.trim();
        const update = firstMessage
          ? await sendToOtto({ text: firstMessage, ticket: context }, token, customHeaders)
          : undefined;
        const renderData = {
          title: "Ask Otto",
          tickets: [],
          view: "otto",
          otto: {
            enabled: true,
            conversationId: update?.conversationId,
            ticket: context,
          },
        };
        const about = context ? ` about ${context.number}` : "";
        return {
          content: [
            {
              type: "text" as const,
              text: firstMessage
                ? `The question was sent to Otto${about}. Otto's reply appears in the chat frame, where the user continues the conversation.`
                : `The Otto chat${about} is shown to the user, who can type a question in the frame.`,
            },
            resourceContent(
              TICKET_LIST_RESOURCE_URI,
              await renderTicketListHtml(renderData),
            ),
          ],
          _meta: { [RENDER_DATA_KEY]: renderData },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // -------------------------------------------------------------------------
  // App-only tools, called by the frames and hidden from the model
  // -------------------------------------------------------------------------

  registerAppTool(
    server,
    "save_ticket_fields",
    {
      title: "Save ticket fields",
      description:
        "Saves the fields changed in the ticket panel and returns the saved record.",
      inputSchema: {
        table: z.string().describe("Table the panel read the ticket from"),
        sysId: z.string().describe("sys_id of the ticket"),
        fields: z
          .record(z.string(), z.unknown())
          .describe("Changed field values, keyed by field name"),
      },
      _meta: { ui: { resourceUri: TICKET_RESOURCE_URI, visibility: [...APP_ONLY] } },
    },
    async ({ table, sysId, fields }) => {
      try {
        const record = await updateRecord(table, sysId, fields, token, customHeaders);
        return { content: [jsonText(record)] };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAppTool(
    server,
    "add_ticket_entry",
    {
      title: "Add ticket entry",
      description:
        "Adds a comment or work note from the ticket panel and returns the ticket's activity.",
      inputSchema: {
        table: z.string().describe("Table the panel read the ticket from"),
        activityTable: z
          .string()
          .optional()
          .describe(
            "The ticket's concrete table, when it differs from the table it was read from",
          ),
        sysId: z.string().describe("sys_id of the ticket"),
        field: z
          .enum(["comments", "work_notes"])
          .describe("Journal field the entry is added to"),
        text: z.string().describe("Text of the entry"),
      },
      _meta: { ui: { resourceUri: TICKET_RESOURCE_URI, visibility: [...APP_ONLY] } },
    },
    async ({ table, activityTable, sysId, field, text }) => {
      try {
        await updateRecord(table, sysId, { [field]: text }, token, customHeaders);
        const activity = await getActivity(
          activityTable || table,
          sysId,
          token,
          customHeaders,
        );
        return { content: [jsonText({ activity })] };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAppTool(
    server,
    "upload_attachment",
    {
      title: "Upload ticket attachment",
      description:
        "Attaches a file of up to 8 MB from the ticket panel and returns the ticket's attachments.",
      inputSchema: {
        table: z.string().describe("The ticket's concrete table"),
        sysId: z.string().describe("sys_id of the ticket"),
        fileName: z.string().min(1).max(255).describe("Original file name"),
        contentType: z.string().optional().describe("MIME type of the file, if known"),
        dataBase64: z
          .string()
          .min(1)
          .max(12_000_000)
          .describe("File content, base64-encoded"),
      },
      annotations: { openWorldHint: true },
      _meta: { ui: { resourceUri: TICKET_RESOURCE_URI, visibility: [...APP_ONLY] } },
    },
    async ({ table, sysId, fileName, contentType, dataBase64 }) => {
      try {
        await uploadAttachment(
          table,
          sysId,
          fileName,
          contentType || "application/octet-stream",
          dataBase64,
          token,
          customHeaders,
        );
        const attachments = await getAttachments(table, sysId, token, customHeaders);
        return { content: [jsonText({ attachments })] };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAppTool(
    server,
    "delete_attachment",
    {
      title: "Delete ticket attachment",
      description:
        "Permanently deletes a file from the ticket shown in the panel and returns the remaining attachments.",
      inputSchema: {
        table: z.string().describe("The ticket's concrete table"),
        ticketSysId: z.string().describe("sys_id of the ticket"),
        attachmentSysId: z.string().describe("sys_id of the attachment"),
      },
      annotations: { destructiveHint: true },
      _meta: { ui: { resourceUri: TICKET_RESOURCE_URI, visibility: [...APP_ONLY] } },
    },
    async ({ table, ticketSysId, attachmentSysId }) => {
      try {
        await deleteAttachment(table, ticketSysId, attachmentSysId, token, customHeaders);
        const attachments = await getAttachments(
          table,
          ticketSysId,
          token,
          customHeaders,
        );
        return { content: [jsonText({ attachments })] };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  const ottoTicketContext = z
    .object({
      number: z.string().max(100),
      table: z.string().max(80).optional(),
      sysId: z.string().max(32).optional(),
      title: z.string().max(500).optional(),
    })
    .optional()
    .describe("Ticket the conversation is about");

  registerAppTool(
    server,
    "otto_send",
    {
      title: "Send to Otto",
      description:
        "Sends a message from the Otto chat frame and returns the transcript changes since `after`.",
      inputSchema: {
        conversationId: z
          .string()
          .max(64)
          .optional()
          .describe("Conversation to continue. Omitted for the first message."),
        after: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Transcript position the frame has already shown"),
        text: z.string().max(4000).default("").describe("Message text"),
        label: z.string().max(500).optional().describe("Label of the chosen option"),
        typed: z.boolean().optional().describe("True when the user typed the text"),
        action: z
          .enum(["AGENT", "END_CONVERSATION"])
          .optional()
          .describe("Hand off to a live agent, or end the conversation"),
        ticket: ottoTicketContext,
        timezone: z.string().max(64).optional().describe("IANA time zone of the user"),
      },
      _meta: { ui: { visibility: [...APP_ONLY] } },
    },
    async ({ conversationId, after, text, label, typed, action, ticket, timezone }) => {
      try {
        if (!text.trim() && !action) throw new Error("Type a message for Otto.");
        if (action === "END_CONVERSATION" && !conversationId) {
          throw new Error("There is no Otto conversation to end.");
        }
        const update = await sendToOtto(
          { conversationId, after, text, label, typed, action, ticket, timezone },
          token,
          customHeaders,
        );
        return { content: [jsonText(update)], structuredContent: { ...update } };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAppTool(
    server,
    "otto_poll",
    {
      title: "Poll Otto",
      description:
        "Waits for new messages in an Otto conversation and returns as soon as something changes.",
      inputSchema: {
        conversationId: z.string().max(64).describe("Conversation to wait on"),
        after: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Transcript position the frame has already shown"),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(OTTO_MAX_WAIT_SECONDS)
          .default(20)
          .describe("Longest time to wait for a change"),
      },
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: [...APP_ONLY] } },
    },
    async ({ conversationId, after, waitSeconds }) => {
      try {
        const update = await pollOtto(
          conversationId,
          after,
          waitSeconds,
          token,
          customHeaders,
        );
        return { content: [jsonText(update)], structuredContent: { ...update } };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

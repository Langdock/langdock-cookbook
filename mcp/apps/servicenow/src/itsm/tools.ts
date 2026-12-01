import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  type TicketRecord,
  type TicketSummary,
  createRecord,
  getFormFields,
  getRecord,
  updateRecord,
} from "../servicenow/client.js";
import { dataResult, errorResult, listResult, withoutEmpty } from "../toolResult.js";
import { isSysId, loadTicket, recordUrl } from "./ticket.js";
import { searchTickets, ticketSearchSchema } from "./ticketSearch.js";

/**
 * ITSM data tools: plain tool calls that read and write tickets and records.
 * None of them renders an app; the app tools in `app.ts` reuse their logic.
 */

/** Fields get_ticket returns without being asked. */
const DEFAULT_TICKET_FIELDS = [
  "short_description",
  "description",
  "state",
  "priority",
  "impact",
  "urgency",
  "category",
  "subcategory",
  "caller_id",
  "opened_by",
  "assigned_to",
  "assignment_group",
  "cmdb_ci",
  "opened_at",
  "sys_updated_on",
  "resolved_at",
  "closed_at",
  "close_code",
  "close_notes",
  "active",
];

const RECENT_ACTIVITY_COUNT = 20;

type FieldValue = string | { value: string; display: string };

/**
 * A field as the model reads it: the display label alone, or the label with
 * the stored value when they differ (choices and references), because writes
 * need the stored value.
 */
function toFieldValue(field: { value: string; display: string }): FieldValue {
  return field.value === field.display || field.value === ""
    ? field.display
    : { value: field.value, display: field.display };
}

function pickFields(
  values: TicketRecord["values"],
  fieldNames: readonly string[] | undefined,
): Record<string, FieldValue> {
  const names = fieldNames ?? Object.keys(values);
  const fields: Record<string, FieldValue> = {};
  for (const name of names) {
    const field = values[name];
    if (!field || (field.value === "" && field.display === "")) continue;
    fields[name] = toFieldValue(field);
  }
  return fields;
}

export function toTicketResult(ticket: TicketSummary) {
  return withoutEmpty({
    number: ticket.number,
    shortDescription: ticket.shortDescription,
    type: ticket.tableLabel,
    state: ticket.state,
    priority: ticket.priority,
    impact: ticket.impact,
    urgency: ticket.urgency,
    severity: ticket.severity,
    category: ticket.category,
    caller: ticket.caller,
    assignedTo: ticket.assignedTo,
    assignmentGroup: ticket.assignmentGroup,
    configurationItem: ticket.configurationItem,
    openedBy: ticket.openedBy,
    openedAt: ticket.openedAt,
    updatedAt: ticket.updatedAt,
    closedAt: ticket.closedAt,
    url: ticket.recordUrl,
    table: ticket.table,
    sysId: ticket.sysId,
  });
}

const tableParameter = z
  .string()
  .describe(
    'ServiceNow table name, e.g. "incident", "change_request", "sc_req_item", or "sys_user".',
  );

const fieldValues = z.record(
  z.string().describe("Field name, e.g. short_description"),
  z
    .union([z.string(), z.number(), z.boolean()])
    .describe(
      "Value to store. Choice fields take the stored value, reference fields the sys_id of the referenced record.",
    ),
);

export function registerItsmDataTools(
  server: McpServer,
  token: string,
  customHeaders: Record<string, string> = {},
): void {
  const readOnly = { readOnlyHint: true, openWorldHint: true };

  server.registerTool(
    "search_tickets",
    {
      title: "Search tickets",
      description:
        "Finds ServiceNow tickets of every type (incidents, requests, changes, problems, tasks) without needing a table name. All filters are combined with AND. Returns a summary per ticket; use get_ticket for the full ticket with comments. Use render_ticket_list instead when the user wants to browse the tickets in an interactive list.",
      inputSchema: ticketSearchSchema,
      annotations: readOnly,
    },
    async (input) => {
      try {
        const result = await searchTickets(input, token, customHeaders);
        return listResult({
          results: result.tickets.map(toTicketResult),
          hasMore: result.hasMore,
          notices: result.notices,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_ticket",
    {
      title: "Get ticket",
      description:
        "Gets one ServiceNow ticket by number: its main fields, the most recent comments and work notes, and its attachments. Use render_ticket instead when the user wants to view or edit the ticket in an interactive panel.",
      inputSchema: {
        ticket: z
          .string()
          .min(1)
          .describe('Ticket number or sys_id, e.g. "INC0010023".'),
        table: z
          .string()
          .optional()
          .describe(
            'Table of the ticket, e.g. "incident". Skip it: the ticket type is detected from the number. Set it only when the lookup fails with a permission error.',
          ),
        includeFields: z
          .array(z.string())
          .optional()
          .describe(
            'Names of further fields to return besides the main ones, e.g. ["business_service", "u_cost_center"]. Use list_table_fields to find field names.',
          ),
      },
      annotations: readOnly,
    },
    async ({ ticket: ticketId, table, includeFields }) => {
      try {
        const ticket = await loadTicket(table, ticketId, token, customHeaders);
        const values: TicketRecord["values"] = Object.fromEntries(
          Object.keys(ticket.values).map((name) => [
            name,
            { value: ticket.values[name], display: ticket.displays[name] },
          ]),
        );
        const notices: string[] = [];
        if (ticket.accessNotice) notices.push(ticket.accessNotice);
        const unknownFields = (includeFields ?? []).filter(
          (name) => !(name in values),
        );
        if (unknownFields.length > 0) {
          notices.push(
            `These fields do not exist on ${ticket.recordTable}: ${unknownFields.join(", ")}. Use list_table_fields with table "${ticket.recordTable}" to see the field names.`,
          );
        }
        const olderEntries = ticket.activity.length - RECENT_ACTIVITY_COUNT;
        if (olderEntries > 0) {
          notices.push(
            `Only the ${RECENT_ACTIVITY_COUNT} most recent comments and work notes are returned, ${olderEntries} older ones are left out.`,
          );
        }
        return dataResult({
          number: ticket.number,
          table: ticket.table,
          sysId: ticket.sysId,
          url: ticket.recordUrl,
          ...(notices.length ? { _notices: notices } : {}),
          fields: pickFields(values, [
            ...DEFAULT_TICKET_FIELDS,
            ...(includeFields ?? []),
          ]),
          activityCount: ticket.activity.length,
          activity: ticket.activity.slice(-RECENT_ACTIVITY_COUNT).map((entry) => ({
            type: entry.field === "work_notes" ? "work_note" : "comment",
            text: entry.value,
            createdBy: entry.createdBy,
            createdAt: entry.createdOn,
          })),
          attachments: ticket.attachments.map((attachment) => ({
            fileName: attachment.fileName,
            contentType: attachment.contentType,
            sizeBytes: attachment.sizeBytes,
            createdBy: attachment.createdBy,
            createdAt: attachment.createdOn,
          })),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_record",
    {
      title: "Get record",
      description:
        "Gets one record from any ServiceNow table, such as a user, group, or configuration item. For tickets use get_ticket, which also returns comments and attachments.",
      inputSchema: {
        table: tableParameter,
        record: z
          .string()
          .min(1)
          .describe(
            'The record\'s sys_id, or its number on tables that have one, e.g. "6816f79cc0a8016401c5a33be04be441" or "KB0010001".',
          ),
        fields: z
          .array(z.string())
          .optional()
          .describe(
            'Names of the fields to return, e.g. ["name", "email", "manager"]. Skip it to get every field that has a value.',
          ),
      },
      annotations: readOnly,
    },
    async ({ table, record: recordId, fields }) => {
      try {
        const record = await getRecord(table, recordId, token, customHeaders);
        const unknownFields = (fields ?? []).filter(
          (name) => !(name in record.values),
        );
        return dataResult({
          table: record.table,
          sysId: record.sysId,
          ...(record.number ? { number: record.number } : {}),
          url: recordUrl(record.table, record.sysId),
          ...(unknownFields.length
            ? {
                _notices: [
                  `These fields do not exist on ${record.table}: ${unknownFields.join(", ")}. Use list_table_fields to see the field names.`,
                ],
              }
            : {}),
          fields: pickFields(record.values, fields),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "list_table_fields",
    {
      title: "List table fields",
      description:
        "Lists the fields of a ServiceNow table with their label, type, whether they are required, and the allowed values of choice fields. Use it before create_record or update_record to learn the field names and stored values.",
      inputSchema: { table: tableParameter },
      annotations: readOnly,
    },
    async ({ table }) => {
      try {
        const schema = await getFormFields(table, token, customHeaders);
        return listResult({
          results: schema.fields.map((field) =>
            withoutEmpty({
              name: field.name,
              label: field.label,
              type: field.type,
              required: field.required,
              readOnly: field.readOnly,
              referenceTable: field.referenceTable,
              choices: field.choices,
            }),
          ),
          hasMore: false,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "create_record",
    {
      title: "Create record",
      description:
        "Creates a record in a ServiceNow table, for example a new incident. Use render_form instead when the user should review and fill in the fields before the record is created.",
      inputSchema: {
        table: tableParameter,
        fields: fieldValues.describe(
          'Field values of the new record, keyed by field name, e.g. {"short_description": "VPN not connecting", "urgency": "2"}. Use list_table_fields to find field names, required fields, and stored values.',
        ),
      },
      annotations: { openWorldHint: true },
    },
    async ({ table, fields }) => {
      try {
        const record = await createRecord(table, fields, token, customHeaders);
        return dataResult({
          table: record.table,
          sysId: record.sysId,
          ...(record.number ? { number: record.number } : {}),
          url: recordUrl(record.table, record.sysId),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "update_record",
    {
      title: "Update record",
      description:
        "Changes field values on an existing ServiceNow record, for example a ticket's state, priority, or assignee. Use add_comment for comments and work notes.",
      inputSchema: {
        table: tableParameter,
        sysId: z
          .string()
          .describe(
            'The 32-character sys_id of the record, e.g. "9d385017c611228701d22104cc95c371". search_tickets and get_ticket return it.',
          ),
        fields: fieldValues.describe(
          'Field values to change, keyed by field name, e.g. {"state": "2", "assigned_to": "6816f79cc0a8016401c5a33be04be441"}. Fields that are not listed keep their value.',
        ),
      },
      annotations: { openWorldHint: true, idempotentHint: true },
    },
    async ({ table, sysId, fields }) => {
      try {
        const record = await updateRecord(table, sysId, fields, token, customHeaders);
        // A ticket updated through task links to its own type, e.g. incident.
        const recordTable = record.values.sys_class_name?.value || record.table;
        return dataResult({
          table: recordTable,
          sysId: record.sysId,
          ...(record.number ? { number: record.number } : {}),
          url: recordUrl(recordTable, record.sysId),
          updatedFields: pickFields(record.values, Object.keys(fields)),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "add_comment",
    {
      title: "Add comment",
      description:
        "Adds a comment or a work note to a ServiceNow ticket. Comments are visible to the caller, work notes only to the support team.",
      inputSchema: {
        ticket: z
          .string()
          .min(1)
          .describe('Ticket number or sys_id, e.g. "INC0010023".'),
        type: z
          .enum(["comment", "work_note"])
          .describe(
            '"comment" is visible to the person who raised the ticket, "work_note" is internal. Use work_note unless the user asks to tell the caller something.',
          ),
        text: z.string().min(1).describe("Text of the comment or work note."),
      },
      annotations: { openWorldHint: true },
    },
    async ({ ticket: ticketId, type, text }) => {
      try {
        // Every ticket type extends task, so task accepts the entry for all of them.
        const sysId = isSysId(ticketId)
          ? ticketId.trim()
          : (await getRecord("task", ticketId, token, customHeaders, ["sys_id"])).sysId;
        const record = await updateRecord(
          "task",
          sysId,
          { [type === "work_note" ? "work_notes" : "comments"]: text },
          token,
          customHeaders,
        );
        const table = record.values.sys_class_name?.value || "task";
        return dataResult({
          ...(record.number ? { number: record.number } : {}),
          table,
          sysId: record.sysId,
          url: recordUrl(table, record.sysId),
          type,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

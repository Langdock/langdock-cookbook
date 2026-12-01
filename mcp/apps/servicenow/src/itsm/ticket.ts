import {
  getActivity,
  getAttachments,
  getRecord,
  getRecordWithTaskFallback,
  getTicketFields,
} from "../servicenow/client.js";
import { isOttoEnabled } from "../otto/ottoChat.js";
import { getInstanceUrl } from "../utils/getInstanceUrl.js";

const SYS_ID_PATTERN = /^[0-9a-f]{32}$/i;

/**
 * Load a ticket with its field definitions, values, activity and attachments.
 * Shared by the get_ticket data tool and the ticket panel.
 *
 * Without a table the ticket is looked up on `task`, the parent of every
 * ticket type, and then read from its concrete table.
 */
export async function loadTicket(
  table: string | undefined,
  id: string,
  token: string,
  customHeaders: Record<string, string>,
) {
  let resolvedTable: string;
  let recordTable: string;
  let record: Awaited<ReturnType<typeof getRecord>>;
  let activityRequest: ReturnType<typeof getActivity> | undefined;
  let attachmentsRequest: ReturnType<typeof getAttachments> | undefined;

  if (table) {
    resolvedTable = table;
    if (isSysId(id)) {
      // Table and sys_id are both known, so activity and attachments can load
      // while the record is still being read.
      activityRequest = getActivity(table, id.trim(), token, customHeaders);
      attachmentsRequest = getAttachments(table, id.trim(), token, customHeaders);
    }
    ({ record, recordTable } = await getRecordWithTaskFallback(
      table,
      id,
      token,
      customHeaders,
    ));
  } else {
    const taskRecord = await getRecord("task", id, token, customHeaders);
    resolvedTable = taskRecord.values.sys_class_name?.value || "task";
    ({ record, recordTable } =
      resolvedTable === "task"
        ? { record: taskRecord, recordTable: "task" }
        : await getRecordWithTaskFallback(
            resolvedTable,
            taskRecord.sysId,
            token,
            customHeaders,
          ));
  }

  const [schema, activity, attachments] = await Promise.all([
    getTicketFields(recordTable, token, customHeaders),
    activityRequest ??
      getActivity(resolvedTable, record.sysId, token, customHeaders),
    attachmentsRequest ??
      getAttachments(resolvedTable, record.sysId, token, customHeaders),
  ]);

  // Raw values and display labels side by side, as the panel's form needs them.
  const values: Record<string, string> = {};
  const displays: Record<string, string> = {};
  for (const [name, field] of Object.entries(record.values)) {
    values[name] = field.value;
    displays[name] = field.display;
  }

  return {
    /** The ticket's concrete table, e.g. `incident`. */
    table: resolvedTable,
    /** The table the record was read from; `task` when the concrete table is not readable. */
    recordTable,
    sysId: record.sysId,
    number: record.number ?? "",
    isTaskTable: schema.isTaskTable ?? false,
    fields: schema.fields,
    values,
    displays,
    activity,
    attachments,
    recordUrl: recordUrl(resolvedTable, record.sysId),
    accessNotice:
      recordTable !== resolvedTable
        ? `This ticket is opened through the parent task API because ServiceNow denied direct API access to ${resolvedTable}. Only inherited task fields are editable.`
        : undefined,
    otto: { enabled: isOttoEnabled() },
  };
}

export type LoadedTicket = Awaited<ReturnType<typeof loadTicket>>;

export function recordUrl(table: string, sysId: string): string {
  return `${getInstanceUrl()}/nav_to.do?uri=${encodeURIComponent(
    `${table}.do?sys_id=${sysId}`,
  )}`;
}

export function isSysId(value: string): boolean {
  return SYS_ID_PATTERN.test(value.trim());
}

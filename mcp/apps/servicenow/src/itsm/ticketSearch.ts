import { z } from "zod";

import {
  type TicketSortField,
  type TicketSummary,
  discoverTickets,
} from "../servicenow/client.js";

/**
 * Ticket search shared by the search_tickets data tool and the
 * render_ticket_list app tool.
 */

const oneOrMore = z.union([z.string(), z.array(z.string()).min(1)]);

const personFilter = (role: string, when: string) =>
  oneOrMore
    .optional()
    .describe(
      `Full name of the ${role}, or a list of names, e.g. "Beth Anglin". ${when}`,
    );

const dateFilter = (what: string) =>
  z
    .string()
    .optional()
    .describe(
      `${what} Format YYYY-MM-DD or YYYY-MM-DD HH:mm:ss, e.g. "2026-03-01", read in the ServiceNow user's time zone.`,
    );

export const ticketSearchSchema = {
  shortDescription: z
    .string()
    .optional()
    .describe(
      'Text contained in the ticket\'s short description, e.g. "VPN". Skip it to filter by other fields only.',
    ),
  state: oneOrMore
    .optional()
    .describe(
      'State label or stored value, or a list of them, e.g. "In Progress" or ["New", "On Hold"].',
    ),
  priority: oneOrMore
    .optional()
    .describe(
      'Priority label or stored value, or a list of them, e.g. "1 - Critical" or ["1", "2"].',
    ),
  impact: oneOrMore
    .optional()
    .describe('Impact label or stored value, or a list of them, e.g. "1 - High".'),
  urgency: oneOrMore
    .optional()
    .describe('Urgency label or stored value, or a list of them, e.g. "2 - Medium".'),
  severity: oneOrMore
    .optional()
    .describe('Severity label or stored value, or a list of them, e.g. "1 - High".'),
  category: oneOrMore
    .optional()
    .describe('Category stored value, or a list of them, e.g. "network".'),
  relatedUser: personFilter(
    "person",
    "Matches tickets where the person is the caller, the opener, or the assignee. Use it when the request says tickets for or involving a person without naming the role.",
  ),
  caller: personFilter(
    "caller",
    "Use it only when the request explicitly asks for the caller or requester, otherwise use relatedUser.",
  ),
  assignedTo: oneOrMore
    .optional()
    .describe(
      'Full name of the assignee, or a list of names, e.g. "Beth Anglin". Use "me" for the signed-in ServiceNow user, which returns only active tickets unless state or active is set. Use it only when the request explicitly asks who a ticket is assigned to, otherwise use relatedUser.',
    ),
  openedBy: personFilter(
    "person who opened the ticket",
    "Use it only when the request explicitly asks who opened or created the ticket, otherwise use relatedUser.",
  ),
  assignmentGroup: oneOrMore
    .optional()
    .describe(
      'Exact name of the assignment group, or a list of names, e.g. "Service Desk". Filters the responsible team, not a person.',
    ),
  configurationItem: oneOrMore
    .optional()
    .describe(
      'Exact name of the affected configuration item, or a list of names, e.g. "SAP ERP".',
    ),
  active: z
    .enum(["any", "active", "inactive"])
    .optional()
    .describe(
      'Whether the ticket is still open. "active" returns open tickets, "inactive" closed or cancelled ones. Defaults to any.',
    ),
  openedAfter: dateFilter("Returns tickets opened at or after this time."),
  openedBefore: dateFilter("Returns tickets opened at or before this time."),
  updatedAfter: dateFilter("Returns tickets last updated at or after this time."),
  updatedBefore: dateFilter("Returns tickets last updated at or before this time."),
  closedAfter: dateFilter("Returns tickets closed at or after this time."),
  closedBefore: dateFilter("Returns tickets closed at or before this time."),
  additionalFilters: z
    .record(
      z.string().describe("ServiceNow field name, e.g. subcategory"),
      oneOrMore.describe("Exact stored value, or a list of values"),
    )
    .optional()
    .describe(
      'Exact-match filters on other fields of the task table, keyed by field name, e.g. {"subcategory": "email"}. Use list_table_fields to find field names. Encoded queries are not accepted.',
    ),
  sortBy: z
    .enum([
      "priority",
      "severity",
      "impact",
      "urgency",
      "state",
      "openedAt",
      "updatedAt",
    ])
    .optional()
    .describe(
      "Field to sort by. Defaults to triage order: priority, then impact, then oldest opened.",
    ),
  sortDirection: z
    .enum(["asc", "desc"])
    .optional()
    .describe(
      "Sort direction. Defaults to asc for ranking fields and desc for dates.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Maximum number of tickets to return. Defaults to 25."),
};

export type TicketSearchInput = z.infer<z.ZodObject<typeof ticketSearchSchema>>;

const SORT_FIELD: Record<
  NonNullable<TicketSearchInput["sortBy"]>,
  TicketSortField
> = {
  priority: "priority",
  severity: "severity",
  impact: "impact",
  urgency: "urgency",
  state: "state",
  openedAt: "opened_at",
  updatedAt: "updated_at",
};

/**
 * Check a date filter and return it as `YYYY-MM-DD HH:mm:ss`. A date without
 * a time covers the whole day: the start for "after", the end for "before".
 */
export function normalizeDateTime(
  value: string | undefined,
  parameter: string,
  boundary: "after" | "before",
): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const input = value.trim();
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?(.*)$/.exec(
      input,
    );
  if (!match) {
    throw new Error(
      `Invalid ${parameter} "${value}": use YYYY-MM-DD or YYYY-MM-DD HH:mm:ss, e.g. 2026-03-01.`,
    );
  }
  const [, year, month, day, hour, minute, second, rest] = match;
  if (rest !== "") {
    throw new Error(
      `Invalid ${parameter} "${value}": time zone offsets are not supported, the time is read in the ServiceNow user's time zone. Use YYYY-MM-DD HH:mm:ss.`,
    );
  }
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day)
  ) {
    throw new Error(
      `Invalid ${parameter} "${value}": ${year}-${month}-${day} is not a calendar date.`,
    );
  }
  if (
    hour !== undefined &&
    (Number(hour) > 23 || Number(minute) > 59 || Number(second ?? 0) > 59)
  ) {
    throw new Error(
      `Invalid ${parameter} "${value}": ${hour}:${minute}:${second ?? "00"} is not a time of day.`,
    );
  }
  const time =
    hour === undefined
      ? boundary === "after"
        ? "00:00:00"
        : "23:59:59"
      : `${hour}:${minute}:${second ?? "00"}`;
  return `${year}-${month}-${day} ${time}`;
}

function dateRange(after: string | undefined, before: string | undefined) {
  return after || before ? { after, before } : undefined;
}

const toList = (value: string | string[] | undefined): string[] =>
  value == null ? [] : Array.isArray(value) ? value : [value];

export interface TicketSearchResult {
  tickets: TicketSummary[];
  hasMore: boolean;
  /** Hints for the model: incomplete scans and likely causes of an empty result. */
  notices: string[];
  /** Whether "me" narrowed the search to active tickets. */
  activeDefaulted: boolean;
}

export async function searchTickets(
  input: TicketSearchInput,
  token: string,
  customHeaders: Record<string, string>,
): Promise<TicketSearchResult> {
  const assignedToMe = toList(input.assignedTo).some((name) =>
    /^(me|myself|current user)$/i.test(name.trim()),
  );
  // "My tickets" means the open ones unless the request says otherwise.
  const activeDefaulted =
    assignedToMe && input.active === undefined && input.state === undefined;
  const active =
    input.active === "active" || activeDefaulted
      ? true
      : input.active === "inactive"
        ? false
        : undefined;

  const result = await discoverTickets(
    {
      shortDescription: input.shortDescription,
      state: input.state,
      priority: input.priority,
      impact: input.impact,
      urgency: input.urgency,
      severity: input.severity,
      category: input.category,
      relatedUser: input.relatedUser,
      caller: input.caller,
      assignedTo: input.assignedTo,
      assignmentGroup: input.assignmentGroup,
      configurationItem: input.configurationItem,
      openedBy: input.openedBy,
      active,
      openedAt: dateRange(
        normalizeDateTime(input.openedAfter, "openedAfter", "after"),
        normalizeDateTime(input.openedBefore, "openedBefore", "before"),
      ),
      updatedAt: dateRange(
        normalizeDateTime(input.updatedAfter, "updatedAfter", "after"),
        normalizeDateTime(input.updatedBefore, "updatedBefore", "before"),
      ),
      closedAt: dateRange(
        normalizeDateTime(input.closedAfter, "closedAfter", "after"),
        normalizeDateTime(input.closedBefore, "closedBefore", "before"),
      ),
      additionalFilters: input.additionalFilters,
    },
    token,
    customHeaders,
    {
      limit: input.limit,
      sortBy: input.sortBy ? SORT_FIELD[input.sortBy] : undefined,
      sortDirection: input.sortDirection,
    },
  );

  const notices: string[] = [];
  if (result.truncated) {
    notices.push(
      `The search stopped after checking ${result.scanned} tickets, so matches may be missing. Narrow it with assignedTo, assignmentGroup, active, or a date filter such as openedAfter.`,
    );
  }
  if (result.tickets.length === 0 && !result.truncated) {
    const hints = ["No tickets matched. Filters are combined with AND."];
    if (activeDefaulted) {
      hints.push('Only active tickets were searched, set active to "any" to include closed ones.');
    }
    if (
      input.caller || input.assignedTo || input.openedBy || input.relatedUser ||
      input.assignmentGroup || input.configurationItem
    ) {
      hints.push(
        "Person, group, and configuration item filters need the exact full name as shown in ServiceNow.",
      );
    }
    if (input.caller || input.openedBy || (input.assignedTo && !assignedToMe)) {
      hints.push("Try relatedUser if the person's role on the ticket is not certain.");
    }
    if (input.state || input.priority || input.impact || input.urgency || input.severity) {
      hints.push(
        'Choice filters need the exact label or stored value, use list_table_fields with table "task" to see them.',
      );
    }
    notices.push(hints.join(" "));
  }

  return { tickets: result.tickets, hasMore: result.hasMore, notices, activeDefaulted };
}

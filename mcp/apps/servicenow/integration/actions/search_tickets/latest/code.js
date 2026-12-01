const instanceInput = (data.auth.subdomain || "")
  .trim()
  .replace(/^https?:\/\//i, "")
  .replace(/\/.*/, "");
const instanceUrl = `https://${instanceInput.includes(".") ? instanceInput : `${instanceInput}.service-now.com`}`;

const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 30000;

// Sends one ServiceNow request and waits out 429 answers up to three times.
async function snRequest(method, path, params, body) {
  let retries = 0;
  while (true) {
    const response = await ld.request({
      url: `${instanceUrl}${path}`,
      method,
      headers: {
        Authorization: `Bearer ${data.auth.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      ...(params ? { params } : {}),
      ...(body !== undefined ? { body } : {}),
    });
    if (response.status !== 429 || retries >= MAX_RATE_LIMIT_RETRIES) {
      return response;
    }
    retries++;
    const retryAfterSeconds = parseInt(
      response.headers?.["Retry-After"] || response.headers?.["retry-after"],
      10,
    );
    await ld.wait(
      Math.min((retryAfterSeconds > 0 ? retryAfterSeconds : 2) * 1000, MAX_RETRY_WAIT_MS),
    );
  }
}

// Reduces a ServiceNow error body to its message.
function errorDetail(response) {
  const providerError = response.json?.error;
  if (typeof providerError === "string") return providerError;
  const parts = [providerError?.message, providerError?.detail].filter(Boolean);
  if (parts.length > 0) return parts.join(" - ");
  // Not JSON, e.g. the HTML page of a hibernating instance.
  const text = String(response.text || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, 300) || response.statusText || "Unknown error";
}

function expectStatus(response, expected, action) {
  if (expected.includes(response.status)) return;
  const error = new Error(`Failed to ${action} (${response.status}): ${errorDetail(response)}`);
  error.status = response.status;
  throw error;
}

function recordUrl(table, sysId) {
  return `${instanceUrl}/nav_to.do?uri=${encodeURIComponent(`${table}.do?sys_id=${sysId}`)}`;
}

// With sysparm_display_value=all each field is { value, display_value }.
function normalizeValue(raw) {
  if (raw && typeof raw === "object") {
    const value = raw.value != null ? String(raw.value) : "";
    const display = raw.display_value != null ? String(raw.display_value) : value;
    return { value, display };
  }
  const text = raw == null ? "" : String(raw);
  return { value: text, display: text };
}

// Drops empty strings, nulls and empty arrays so responses stay short.
function withoutEmpty(object) {
  return Object.fromEntries(
    Object.entries(object).filter(
      ([, value]) =>
        value !== undefined &&
        value !== null &&
        value !== "" &&
        !(Array.isArray(value) && value.length === 0),
    ),
  );
}

function toList(value) {
  if (value == null) return [];
  return (Array.isArray(value) ? value : [value])
    .map((item) => String(item).trim())
    .filter(Boolean);
}

// ^ separates conditions in an encoded query, so it cannot be part of a value.
function escapeQueryValue(value) {
  const normalized = String(value).trim();
  if (/[\^\r\n\u0000]/.test(normalized)) {
    throw new Error("Filter values cannot contain ^ or line breaks");
  }
  if (/^javascript\s*:/i.test(normalized)) {
    throw new Error("Filter values cannot contain ServiceNow JavaScript expressions");
  }
  return normalized;
}

function validateFilterField(field) {
  if (!/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)?$/.test(field)) {
    throw new Error(`Invalid field name "${field}"`);
  }
  return field;
}

// The cursor is the position of the first unread row in the sorted result.
function readLimit(fallback, max) {
  const raw = data.input.limit;
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`limit must be a positive whole number, got "${raw}".`);
  }
  return Math.min(value, max);
}

function readCursor() {
  const raw = String(data.input.cursor ?? "").trim();
  if (!raw) return 0;
  const match = /^o1:(\d{1,9})$/.exec(raw);
  if (!match) {
    throw new Error(
      "Invalid cursor. Pass nextCursor from the last response unchanged, or omit cursor to start from the beginning.",
    );
  }
  return Number(match[1]);
}

function toCursor(position) {
  return `o1:${position}`;
}

const TICKET_FIELDS = [
  "sys_id", "sys_class_name", "number", "short_description", "state", "priority",
  "impact", "urgency", "severity", "category", "caller_id", "assigned_to",
  "assignment_group", "cmdb_ci", "opened_by", "opened_at", "closed_at",
  "sys_created_on", "sys_updated_on", "active",
].join(",");
const CHOICE_FILTER_FIELDS = ["state", "priority", "impact", "urgency", "severity"];
const SORT_FIELD = {
  priority: "priority",
  severity: "severity",
  impact: "impact",
  urgency: "urgency",
  state: "state",
  openedAt: "opened_at",
  updatedAt: "sys_updated_on",
};
const DATE_SORT_FIELDS = ["openedAt", "updatedAt"];
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const PAGE_SIZE = 100;
// Choice filters are checked after reading, so one call checks at most this
// many tickets and hands back a cursor to continue.
const MAX_SCANNED_TICKETS = 2000;

// Checks a date filter and returns it as YYYY-MM-DD HH:mm:ss. A date without
// a time covers the whole day: the start for "after", the end for "before".
function normalizeDateTime(value, parameter, boundary) {
  if (value == null || String(value).trim() === "") return undefined;
  const input = String(value).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?(.*)$/.exec(input);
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
    throw new Error(`Invalid ${parameter} "${value}": ${year}-${month}-${day} is not a calendar date.`);
  }
  if (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59 || Number(second ?? 0) > 59)) {
    throw new Error(
      `Invalid ${parameter} "${value}": ${hour}:${minute}:${second ?? "00"} is not a time of day.`,
    );
  }
  const time =
    hour === undefined
      ? boundary === "after" ? "00:00:00" : "23:59:59"
      : `${hour}:${minute}:${second ?? "00"}`;
  return `${year}-${month}-${day} ${time}`;
}

function addMatch(conditions, field, values) {
  const escaped = values.map(escapeQueryValue).filter(Boolean);
  if (escaped.length === 0) return;
  if (escaped.length > 1 && escaped.some((item) => item.includes(","))) {
    throw new Error(
      `A value of ${field} contains a comma, so it cannot be combined with other values. Search for it on its own.`,
    );
  }
  conditions.push(
    escaped.length === 1 ? `${field}=${escaped[0]}` : `${field}IN${escaped.join(",")}`,
  );
}

function addDateRange(conditions, field, after, before) {
  if (after) conditions.push(`${field}>=${after}`);
  if (before) conditions.push(`${field}<=${before}`);
}

function toTicket(raw) {
  const display = (field) => normalizeValue(raw[field]).display;
  const stored = (field) => normalizeValue(raw[field]).value;
  const table = stored("sys_class_name") || "task";
  const sysId = stored("sys_id");
  return {
    stored: Object.fromEntries(CHOICE_FILTER_FIELDS.map((field) => [field, stored(field)])),
    labels: Object.fromEntries(CHOICE_FILTER_FIELDS.map((field) => [field, display(field)])),
    result: withoutEmpty({
      number: display("number"),
      shortDescription: display("short_description"),
      type: display("sys_class_name") || table,
      state: display("state"),
      priority: display("priority"),
      impact: display("impact"),
      urgency: display("urgency"),
      severity: display("severity"),
      category: display("category"),
      caller: display("caller_id"),
      assignedTo: display("assigned_to"),
      assignmentGroup: display("assignment_group"),
      configurationItem: display("cmdb_ci"),
      openedBy: display("opened_by"),
      openedAt: display("opened_at"),
      updatedAt: display("sys_updated_on"),
      closedAt: display("closed_at"),
      url: recordUrl(table, sysId),
      table,
      sysId,
    }),
  };
}

const isSelfReference = (name) => /^(me|myself|current user)$/i.test(name);
const assignees = toList(data.input.assignedTo);
const assignedToMe = assignees.some(isSelfReference);
const namedAssignees = assignees.filter((name) => !isSelfReference(name));
if (assignedToMe && namedAssignees.length > 0) {
  throw new Error('"me" cannot be combined with named assignees in one search. Run two searches.');
}

const activeInput = data.input.active && data.input.active !== "any" ? data.input.active : undefined;
const choiceInputs = {
  state: data.input.state,
  priority: data.input.priority,
  impact: data.input.impact,
  urgency: data.input.urgency,
  severity: data.input.severity,
};
const requestedChoices = Object.fromEntries(
  CHOICE_FILTER_FIELDS.map((field) => [field, toList(choiceInputs[field]).map((value) => value.toLowerCase())])
    .filter(([, values]) => values.length > 0),
);
// "My tickets" means the open ones unless the request says otherwise.
const activeDefaulted = assignedToMe && !activeInput && !requestedChoices.state;
const active = activeInput === "active" || activeDefaulted ? true : activeInput === "inactive" ? false : undefined;

const conditions = [];
const shortDescription = escapeQueryValue(data.input.shortDescription ?? "");
if (shortDescription) conditions.push(`short_descriptionLIKE${shortDescription}`);
// State, priority, impact, urgency and severity differ between ticket types,
// so they are left out of the query and checked per ticket after reading.
addMatch(conditions, "category", toList(data.input.category));
addMatch(conditions, "caller_id.name", toList(data.input.caller));
addMatch(conditions, "assigned_to.name", namedAssignees);
if (assignedToMe) conditions.push("assigned_to=javascript:gs.getUserID()");
addMatch(conditions, "assignment_group.name", toList(data.input.assignmentGroup));
addMatch(conditions, "cmdb_ci.name", toList(data.input.configurationItem));
addMatch(conditions, "opened_by.name", toList(data.input.openedBy));
if (active !== undefined) conditions.push(`active=${active}`);
addDateRange(
  conditions,
  "opened_at",
  normalizeDateTime(data.input.openedAfter, "openedAfter", "after"),
  normalizeDateTime(data.input.openedBefore, "openedBefore", "before"),
);
addDateRange(
  conditions,
  "closed_at",
  normalizeDateTime(data.input.closedAfter, "closedAfter", "after"),
  normalizeDateTime(data.input.closedBefore, "closedBefore", "before"),
);
addDateRange(
  conditions,
  "sys_updated_on",
  normalizeDateTime(data.input.updatedAfter, "updatedAfter", "after"),
  normalizeDateTime(data.input.updatedBefore, "updatedBefore", "before"),
);
for (const [field, value] of Object.entries(data.input.additionalFilters || {})) {
  addMatch(conditions, validateFilterField(field), toList(value));
}

let query = conditions.join("^");
const relatedUsers = toList(data.input.relatedUser).map(escapeQueryValue).filter(Boolean);
if (relatedUsers.length > 0) {
  if (relatedUsers.length > 1 && relatedUsers.some((name) => name.includes(","))) {
    throw new Error("A relatedUser name contains a comma, so it cannot be combined with other names. Search for it on its own.");
  }
  const operator = relatedUsers.length === 1 ? "=" : "IN";
  // Encoded queries have no grouping parentheses, so the shared conditions
  // are repeated in one NQ branch per role.
  query = ["caller_id", "opened_by", "assigned_to"]
    .map((field) => [...conditions, `${field}.name${operator}${relatedUsers.join(",")}`].join("^"))
    .join("^NQ");
}

let orderQuery;
if (data.input.sortBy && SORT_FIELD[data.input.sortBy]) {
  const direction = data.input.sortDirection || (DATE_SORT_FIELDS.includes(data.input.sortBy) ? "desc" : "asc");
  orderQuery = `${direction === "desc" ? "ORDERBYDESC" : "ORDERBY"}${SORT_FIELD[data.input.sortBy]}^ORDERBYsys_id`;
} else {
  // Triage order: most important tickets first, then the oldest opened.
  orderQuery = "ORDERBYpriority^ORDERBYimpact^ORDERBYopened_at^ORDERBYsys_id";
}

const limit = readLimit(DEFAULT_LIMIT, MAX_LIMIT);
const start = readCursor();
const verifyChoices = Object.keys(requestedChoices).length > 0;
const matchesChoices = (ticket) =>
  Object.entries(requestedChoices).every(([field, values]) =>
    values.includes(ticket.stored[field].trim().toLowerCase()) ||
    values.includes(ticket.labels[field].trim().toLowerCase()),
  );

// One ticket more than requested tells whether further matches exist.
const pageSize = verifyChoices ? PAGE_SIZE : Math.min(PAGE_SIZE, limit + 1);
const results = [];
let offset = start;
let nextCursor = null;
let truncated = false;
scan: while (true) {
  const response = await snRequest("GET", "/api/now/table/task", {
    sysparm_fields: TICKET_FIELDS,
    sysparm_display_value: "all",
    sysparm_exclude_reference_link: "true",
    sysparm_limit: String(pageSize),
    sysparm_offset: String(offset),
    sysparm_query: [query, orderQuery].filter(Boolean).join("^"),
  });
  expectStatus(response, [200], "search tickets");
  const rows = response.json?.result || [];
  for (let index = 0; index < rows.length; index++) {
    const ticket = toTicket(rows[index]);
    if (verifyChoices && !matchesChoices(ticket)) continue;
    if (results.length === limit) {
      // Resume at this ticket, the first one that was not returned.
      nextCursor = toCursor(offset + index);
      break scan;
    }
    results.push(ticket.result);
  }
  offset += rows.length;
  if (rows.length < pageSize) break;
  if (offset - start >= MAX_SCANNED_TICKETS) {
    truncated = true;
    nextCursor = toCursor(offset);
    break;
  }
}

const notices = [];
if (truncated) {
  notices.push(
    `The search stopped after checking ${offset - start} tickets without filling the page. Continue from nextCursor, or narrow it with assignedTo, assignmentGroup, active, or a date filter such as openedAfter.`,
  );
}
if (results.length === 0 && !truncated && start === 0) {
  const hints = ["No tickets matched. Filters are combined with AND."];
  if (activeDefaulted) {
    hints.push('Only active tickets were searched, set active to "any" to include closed ones.');
  }
  const namedPersonFilter =
    toList(data.input.caller).length > 0 || toList(data.input.openedBy).length > 0 || namedAssignees.length > 0;
  if (
    namedPersonFilter || relatedUsers.length > 0 ||
    toList(data.input.assignmentGroup).length > 0 || toList(data.input.configurationItem).length > 0
  ) {
    hints.push("Person, group, and configuration item filters need the exact full name as shown in ServiceNow.");
  }
  if (namedPersonFilter) {
    hints.push("Try relatedUser if the person's role on the ticket is not certain.");
  }
  if (verifyChoices) {
    hints.push('Choice filters need the exact label or stored value, use "List table fields" with table "task" to see them.');
  }
  notices.push(hints.join(" "));
}

return {
  count: results.length,
  nextCursor,
  ...(notices.length ? { _notices: notices } : {}),
  results,
};

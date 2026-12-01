const instanceInput = (data.auth.subdomain || "")
  .trim()
  .replace(/^https?:\/\//i, "")
  .replace(/\/.*/, "");
const instanceUrl = `https://${instanceInput.includes(".") ? instanceInput : `${instanceInput}.service-now.com`}`;

const TABLE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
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

function validateTableName(table) {
  const normalized = String(table || "").trim();
  if (!TABLE_NAME_PATTERN.test(normalized)) {
    throw new Error(`Invalid ServiceNow table name "${table}"`);
  }
  return normalized;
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

function toRow(record) {
  return Object.fromEntries(
    Object.entries(record || {}).map(([name, raw]) => [name, normalizeValue(raw)]),
  );
}

// Reads rows of a table. `total` is the number of rows matching the query.
async function queryTable(table, options) {
  const params = {
    sysparm_display_value: "all",
    sysparm_exclude_reference_link: "true",
    sysparm_limit: String(options.limit ?? 50),
  };
  if (options.query) params.sysparm_query = options.query;
  if (options.fields?.length) params.sysparm_fields = options.fields.join(",");
  if (options.offset) params.sysparm_offset = String(options.offset);

  const response = await snRequest(
    "GET",
    `/api/now/table/${encodeURIComponent(validateTableName(table))}`,
    params,
  );
  expectStatus(response, [200], `read ${table}`);
  const result = response.json?.result;
  const totalHeader =
    response.headers?.["x-total-count"] || response.headers?.["X-Total-Count"];
  return {
    rows: (Array.isArray(result) ? result : []).map(toRow),
    total: totalHeader ? Number(totalHeader) : undefined,
  };
}

// The label alone, or the label with the stored value when they differ
// (choices and references), because writes need the stored value.
function toFieldValue(field) {
  return field.value === field.display || field.value === ""
    ? field.display
    : { value: field.value, display: field.display };
}

function pickFields(values, fieldNames) {
  const fields = {};
  for (const name of fieldNames ?? Object.keys(values)) {
    const field = values[name];
    if (!field || (field.value === "" && field.display === "")) continue;
    fields[name] = toFieldValue(field);
  }
  return fields;
}

// Turns structured filters into encoded query conditions. `fields` collects
// the filtered field names so their existence can be checked afterwards.
function buildConditions(filters, fields) {
  const conditions = [];
  for (const [field, value] of Object.entries(filters.equals || {})) {
    const values = toList(value).map(escapeQueryValue).filter(Boolean);
    if (values.length === 0) continue;
    if (values.length > 1 && values.some((item) => item.includes(","))) {
      throw new Error(
        `A value of ${field} contains a comma, so it cannot be combined with other values. Search for it on its own.`,
      );
    }
    fields.add(validateFilterField(field));
    conditions.push(values.length === 1 ? `${field}=${values[0]}` : `${field}IN${values.join(",")}`);
  }
  for (const [field, value] of Object.entries(filters.contains || {})) {
    const text = escapeQueryValue(value ?? "");
    if (!text) continue;
    fields.add(validateFilterField(field));
    conditions.push(`${field}LIKE${text}`);
  }
  for (const field of toList(filters.empty)) {
    fields.add(validateFilterField(field));
    conditions.push(`${field}ISEMPTY`);
  }
  return conditions;
}

// ServiceNow silently ignores a condition on a field that does not exist and
// returns unfiltered rows. A returned row without the field reveals that.
function assertFieldsExist(rows, fields, table) {
  if (rows.length === 0) return;
  const unknown = [...fields].filter((field) => !(field in rows[0]));
  if (unknown.length > 0) {
    throw new Error(
      `Table ${table} has no field ${unknown.join(", ")}, so the filter cannot be applied. Use "List table fields" with table "${table}" to see the field names.`,
    );
  }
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

// Returned when no fields are asked for; a table only returns the ones it has.
const DEFAULT_FIELDS = ["number", "name", "short_description", "sys_class_name", "sys_updated_on"];
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

const table = validateTableName(data.input.table);
const requestedFields = toList(data.input.fields).map(validateFilterField);
const filterFields = new Set();
const conditions = buildConditions(
  { equals: data.input.filters, contains: data.input.contains, empty: data.input.emptyFields },
  filterFields,
);

const sortBy = String(data.input.sortBy ?? "").trim();
if (sortBy) {
  filterFields.add(validateFilterField(sortBy));
  conditions.push(`${data.input.sortDirection === "desc" ? "ORDERBYDESC" : "ORDERBY"}${sortBy}`);
}
// sys_id as a tie-breaker keeps the paging stable.
conditions.push("ORDERBYsys_id");

const limit = readLimit(DEFAULT_LIMIT, MAX_LIMIT);
const start = readCursor();
const outputFields = requestedFields.length > 0 ? requestedFields : DEFAULT_FIELDS;
// One row more than requested tells whether further records exist.
const page = await queryTable(table, {
  query: conditions.join("^"),
  fields: [...new Set(["sys_id", ...outputFields, ...filterFields])],
  limit: limit + 1,
  offset: start,
});
assertFieldsExist(page.rows, filterFields, table);
const rows = page.rows.slice(0, limit);

const notices = [];
if (rows.length > 0) {
  const unknownFields = requestedFields.filter((name) => !(name in rows[0]));
  if (unknownFields.length > 0) {
    notices.push(
      `These fields do not exist on ${table}: ${unknownFields.join(", ")}. Use "List table fields" to see the field names.`,
    );
  }
} else if (start === 0) {
  notices.push(
    "No records matched. Filters are combined with AND; filters compare the stored value, so use contains for partial text and a dot-walked field such as owned_by.name to match a reference by name.",
  );
}

return {
  count: rows.length,
  nextCursor: page.rows.length > limit ? toCursor(start + limit) : null,
  ...(notices.length ? { _notices: notices } : {}),
  results: rows.map((row) => ({
    sysId: row.sys_id?.value ?? "",
    url: recordUrl(table, row.sys_id?.value ?? ""),
    fields: pickFields(row, outputFields),
  })),
};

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

// Makes user text safe inside an encoded query, where ^ separates conditions.
function queryValue(value) {
  return String(value).replace(/\^/g, " ").replace(/[\r\n]+/g, " ").trim();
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

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 250;

const conditions = ["nameSTARTSWITHcmdb_ci"];
const search = queryValue(data.input.search ?? "");
if (search) conditions.push(`labelLIKE${search}^ORnameLIKE${search}`);
conditions.push("ORDERBYlabel", "ORDERBYname");

const limit = readLimit(DEFAULT_LIMIT, MAX_LIMIT);
const start = readCursor();
// One row more than requested tells whether further classes exist.
const page = await queryTable("sys_db_object", {
  query: conditions.join("^"),
  fields: ["name", "label", "super_class"],
  limit: limit + 1,
  offset: start,
});
const results = page.rows.slice(0, limit).map((row) =>
  withoutEmpty({
    ciClass: row.name?.value ?? "",
    label: row.label?.display ?? "",
    parentClassLabel: row.super_class?.display ?? "",
  }),
);

return {
  count: results.length,
  nextCursor: page.rows.length > limit ? toCursor(start + limit) : null,
  ...(results.length === 0 && start === 0
    ? {
        _notices: [
          "No configuration item class matched. Shorten the search text; reading classes also needs access to sys_db_object.",
        ],
      }
    : {}),
  results,
};

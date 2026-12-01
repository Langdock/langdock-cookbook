const instanceInput = (data.auth.subdomain || "")
  .trim()
  .replace(/^https?:\/\//i, "")
  .replace(/\/.*/, "");
const instanceUrl = `https://${instanceInput.includes(".") ? instanceInput : `${instanceInput}.service-now.com`}`;

const SYS_ID_PATTERN = /^[0-9a-f]{32}$/i;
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

const PAGE_SIZE = 100;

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

// Reads up to `limit` rows across pages; without a limit every matching row.
async function queryAllPages(table, options) {
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  const rows = [];
  let total;
  let offset = 0;
  while (rows.length <= limit) {
    const page = await queryTable(table, {
      query: options.query,
      fields: options.fields,
      limit: PAGE_SIZE,
      offset,
    });
    total = page.total ?? total;
    rows.push(...page.rows);
    offset += page.rows.length;
    if (page.rows.length < PAGE_SIZE) break;
  }
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit, total };
}

const BUSINESS_APP_TABLE = "cmdb_ci_business_app";
const CAPABILITY_TABLE = "cmdb_ci_business_capability";

// Business application sys_ids related to each of the given capabilities.
async function loadCapabilityApplications(capabilityIds) {
  const byCapability = new Map();
  // Long IN lists overflow the URL, so the capabilities are read in batches.
  const batchSize = 50;
  const rows = [];
  for (let start = 0; start < capabilityIds.length; start += batchSize) {
    const ids = capabilityIds.slice(start, start + batchSize).join(",");
    // The relationship is stored in either direction depending on how it was created.
    const batch = await queryAllPages("cmdb_rel_ci", {
      query: `parentIN${ids}^child.sys_class_name=${BUSINESS_APP_TABLE}^NQchildIN${ids}^parent.sys_class_name=${BUSINESS_APP_TABLE}^ORDERBYsys_id`,
      fields: ["parent", "child"],
    });
    rows.push(...batch.rows);
  }
  const wanted = new Set(capabilityIds);
  for (const row of rows) {
    const parent = row.parent?.value ?? "";
    const child = row.child?.value ?? "";
    const [capability, application] = wanted.has(parent) ? [parent, child] : [child, parent];
    if (!byCapability.has(capability)) byCapability.set(capability, new Set());
    byCapability.get(capability).add(application);
  }
  return byCapability;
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

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 250;
// The coverage filter is checked after reading, so one call checks at most
// this many capabilities and hands back a cursor to continue.
const MAX_SCANNED_CAPABILITIES = 1000;

const conditions = [];
const search = queryValue(data.input.search ?? "");
if (search) conditions.push(`nameLIKE${search}`);
const parent = queryValue(data.input.parent ?? "");
if (parent) {
  conditions.push(SYS_ID_PATTERN.test(parent) ? `parent=${parent}` : `parent.nameLIKE${parent}`);
}
conditions.push("ORDERBYname", "ORDERBYsys_id");

const limit = readLimit(DEFAULT_LIMIT, MAX_LIMIT);
const start = readCursor();
const coverage = data.input.applicationCoverage || "any";
const pageSize = coverage === "any" ? Math.min(PAGE_SIZE, limit + 1) : PAGE_SIZE;

const results = [];
let offset = start;
let nextCursor = null;
let truncated = false;
scan: while (true) {
  const { rows } = await queryTable(CAPABILITY_TABLE, {
    query: conditions.join("^"),
    fields: ["sys_id", "name", "parent", "hierarchy_level", "short_description"],
    limit: pageSize,
    offset,
  });
  // A row past the requested page is only needed to know that more exist.
  const needed = coverage === "any" ? rows.slice(0, limit - results.length) : rows;
  const applications = await loadCapabilityApplications(needed.map((row) => row.sys_id.value));
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const applicationCount = applications.get(row.sys_id.value)?.size ?? 0;
    if (coverage !== "any" && (coverage === "with_applications") !== applicationCount > 0) continue;
    if (results.length === limit) {
      // Resume at this capability, the first one that was not returned.
      nextCursor = toCursor(offset + index);
      break scan;
    }
    results.push(
      withoutEmpty({
        name: row.name?.display ?? "",
        parent: row.parent?.display ?? "",
        level: row.hierarchy_level?.display ?? "",
        description: row.short_description?.display ?? "",
        applicationCount,
        url: recordUrl(CAPABILITY_TABLE, row.sys_id.value),
        sysId: row.sys_id.value,
      }),
    );
  }
  offset += rows.length;
  if (rows.length < pageSize) break;
  if (offset - start >= MAX_SCANNED_CAPABILITIES) {
    truncated = true;
    nextCursor = toCursor(offset);
    break;
  }
}

const notices = [];
if (truncated) {
  notices.push(
    `The search stopped after checking ${offset - start} capabilities without filling the page. Continue from nextCursor or narrow it with search or parent.`,
  );
}
if (results.length === 0 && !truncated && start === 0) {
  notices.push(
    "No business capabilities matched. Shorten the search text, or drop parent and applicationCoverage to list all capabilities.",
  );
}

return {
  count: results.length,
  nextCursor,
  ...(notices.length ? { _notices: notices } : {}),
  results,
};

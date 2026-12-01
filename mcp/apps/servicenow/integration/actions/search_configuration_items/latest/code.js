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

const CI_TABLE = "cmdb_ci";

// Reference attributes of a configuration item, filtered by the referenced name.
const CI_REFERENCE_FIELD = {
  ownedBy: "owned_by",
  managedBy: "managed_by",
  assignedTo: "assigned_to",
  supportGroup: "support_group",
  location: "location",
  company: "company",
  manufacturer: "manufacturer",
  model: "model_id",
};
const CI_CHOICE_FIELD = {
  operationalStatus: "operational_status",
  installStatus: "install_status",
};

const CI_LIST_FIELDS = [
  "sys_id", "name", "sys_class_name", "short_description", "ip_address", "fqdn",
  "serial_number", "asset_tag", ...Object.values(CI_CHOICE_FIELD),
  ...Object.values(CI_REFERENCE_FIELD), "sys_updated_on",
];

function toConfigurationItem(row) {
  const show = (field) => row[field]?.display ?? "";
  const table = row.sys_class_name?.value || CI_TABLE;
  return withoutEmpty({
    name: show("name"),
    ciClass: table,
    ciClassLabel: show("sys_class_name"),
    description: show("short_description"),
    operationalStatus: show("operational_status"),
    installStatus: show("install_status"),
    ownedBy: show("owned_by"),
    managedBy: show("managed_by"),
    assignedTo: show("assigned_to"),
    supportGroup: show("support_group"),
    location: show("location"),
    company: show("company"),
    manufacturer: show("manufacturer"),
    model: show("model_id"),
    ipAddress: show("ip_address"),
    fqdn: show("fqdn"),
    serialNumber: show("serial_number"),
    assetTag: show("asset_tag"),
    updatedAt: show("sys_updated_on"),
    url: recordUrl(table, row.sys_id?.value ?? ""),
    sysId: row.sys_id?.value ?? "",
  });
}

// Translates a choice label such as "Operational" to its stored value.
async function resolveCiChoice(field, value) {
  const { rows } = await queryTable("sys_choice", {
    query: `name=${CI_TABLE}^element=${field}^inactive=false^label=${value}^ORvalue=${value}`,
    fields: ["value"],
    limit: 20,
  });
  return [...new Set(rows.map((row) => row.value.value))];
}

// Builds the encoded query for the configuration item filters of this call.
async function buildCiQuery() {
  const conditions = [];
  const notices = [];

  const search = queryValue(data.input.search ?? "");
  if (search) {
    conditions.push(
      `nameLIKE${search}^ORfqdnLIKE${search}^ORip_address=${search}^ORserial_number=${search}^ORasset_tag=${search}`,
    );
  }

  const choiceInputs = {
    operationalStatus: data.input.operationalStatus,
    installStatus: data.input.installStatus,
  };
  for (const [name, input] of Object.entries(choiceInputs)) {
    const value = queryValue(input ?? "");
    if (!value) continue;
    const field = CI_CHOICE_FIELD[name];
    const values = await resolveCiChoice(field, value);
    if (values.length === 0) {
      notices.push(`No choice of "${name}" matches "${value}"; it was compared as a raw value.`);
      conditions.push(`${field}=${value}`);
    } else {
      conditions.push(`${field}IN${values.join(",")}`);
    }
  }

  const referenceInputs = {
    ownedBy: data.input.ownedBy,
    managedBy: data.input.managedBy,
    assignedTo: data.input.assignedTo,
    supportGroup: data.input.supportGroup,
    location: data.input.location,
    company: data.input.company,
    manufacturer: data.input.manufacturer,
    model: data.input.model,
  };
  for (const [name, input] of Object.entries(referenceInputs)) {
    const value = queryValue(input ?? "");
    if (!value) continue;
    const field = CI_REFERENCE_FIELD[name];
    conditions.push(
      SYS_ID_PATTERN.test(value)
        ? `${field}=${value}`
        : `${field}.${name === "model" ? "display_name" : "name"}LIKE${value}`,
    );
  }

  const missing = toList(data.input.missing);
  const unknownMissing = missing.filter((name) => !CI_REFERENCE_FIELD[name]);
  if (unknownMissing.length > 0) {
    throw new Error(
      `Invalid missing "${unknownMissing.join(", ")}": use one or more of ${Object.keys(CI_REFERENCE_FIELD).join(", ")}.`,
    );
  }
  for (const name of missing) conditions.push(`${CI_REFERENCE_FIELD[name]}ISEMPTY`);

  const updatedAfter = queryValue(data.input.updatedAfter ?? "");
  const updatedBefore = queryValue(data.input.updatedBefore ?? "");
  for (const [value, name] of [[updatedAfter, "updatedAfter"], [updatedBefore, "updatedBefore"]]) {
    if (value && !/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/.test(value)) {
      throw new Error(`Invalid ${name} "${value}": use YYYY-MM-DD or YYYY-MM-DD HH:mm:ss.`);
    }
  }
  if (updatedAfter) {
    conditions.push(`sys_updated_on>=${updatedAfter.length === 10 ? `${updatedAfter} 00:00:00` : updatedAfter}`);
  }
  if (updatedBefore) {
    conditions.push(`sys_updated_on<=${updatedBefore.length === 10 ? `${updatedBefore} 23:59:59` : updatedBefore}`);
  }

  const filterFields = new Set();
  conditions.push(...buildConditions({ equals: data.input.additionalFilters }, filterFields));

  return { query: conditions.join("^"), notices, filterFields };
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

const ORDER_FIELD = { name: "name", updated: "sys_updated_on", ciClass: "sys_class_name" };
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

const table = validateTableName(data.input.ciClass || CI_TABLE);
const { query, notices, filterFields } = await buildCiQuery();
// sys_id as a tie-breaker keeps the paging stable.
const order = `${data.input.sortDirection === "desc" ? "ORDERBYDESC" : "ORDERBY"}${ORDER_FIELD[data.input.sortBy] || "name"}^ORDERBYsys_id`;
const limit = readLimit(DEFAULT_LIMIT, MAX_LIMIT);
const start = readCursor();
// One row more than requested tells whether further items exist.
const page = await queryTable(table, {
  query: [query, order].filter(Boolean).join("^"),
  fields: [...new Set([...CI_LIST_FIELDS, ...filterFields])],
  limit: limit + 1,
  offset: start,
});
assertFieldsExist(page.rows, filterFields, table);
const rows = page.rows.slice(0, limit);

if (rows.length === 0 && notices.length === 0 && start === 0) {
  notices.push(
    'No configuration items matched. Filters are combined with AND, so remove one or shorten the search text. Use "List configuration item classes" to check the class name and "Summarize configuration items" to see which values an attribute has.',
  );
}

return {
  count: rows.length,
  nextCursor: page.rows.length > limit ? toCursor(start + limit) : null,
  ...(notices.length ? { _notices: notices } : {}),
  results: rows.map(toConfigurationItem),
};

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
const CI_DIMENSION_FIELD = { ciClass: "sys_class_name", ...CI_CHOICE_FIELD, ...CI_REFERENCE_FIELD };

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

const DEFAULT_GROUP_BY = ["ciClass", "operationalStatus"];
const MAX_GROUPS = 100;

const requestedGroupBy = toList(data.input.groupBy);
const unknownDimensions = requestedGroupBy.filter((dimension) => !CI_DIMENSION_FIELD[dimension]);
if (unknownDimensions.length > 0) {
  throw new Error(
    `Invalid groupBy "${unknownDimensions.join(", ")}": use one or more of ${Object.keys(CI_DIMENSION_FIELD).join(", ")}.`,
  );
}
const groupBy = requestedGroupBy.length > 0 ? requestedGroupBy : DEFAULT_GROUP_BY;

const table = validateTableName(data.input.ciClass || CI_TABLE);
const { query, notices, filterFields } = await buildCiQuery();
if (filterFields.size > 0) {
  // Counting cannot show an ignored filter, so one row is read to check the fields.
  const probe = await queryTable(table, { fields: ["sys_id", ...filterFields], limit: 1 });
  assertFieldsExist(probe.rows, filterFields, table);
}
const statsPath = `/api/now/stats/${encodeURIComponent(table)}`;

const [totalResponse, breakdowns] = await Promise.all([
  snRequest("GET", statsPath, {
    sysparm_count: "true",
    ...(query ? { sysparm_query: query } : {}),
  }),
  Promise.all(
    groupBy.map(async (dimension) => {
      const field = CI_DIMENSION_FIELD[dimension];
      const response = await snRequest("GET", statsPath, {
        sysparm_count: "true",
        sysparm_group_by: field,
        sysparm_display_value: "all",
        ...(query ? { sysparm_query: query } : {}),
      });
      // One attribute that cannot be grouped must not hide the other breakdowns.
      if (response.status !== 200) {
        notices.push(
          `"${dimension}" could not be grouped (${response.status}): ${errorDetail(response)}`,
        );
        return { groupBy: dimension, count: 0, results: [] };
      }
      const result = response.json?.result;
      const groups = (Array.isArray(result) ? result : [])
        .map((group) => {
          const groupField = (group.groupby_fields || []).find((entry) => entry.field === field);
          return {
            label: normalizeValue(groupField).display || "(empty)",
            count: Number(group.stats?.count ?? 0),
          };
        })
        .sort((a, b) => b.count - a.count);
      if (groups.length > MAX_GROUPS) {
        notices.push(
          `"${dimension}" has ${groups.length} values, only the ${MAX_GROUPS} largest are returned.`,
        );
      }
      return { groupBy: dimension, count: groups.length, results: groups.slice(0, MAX_GROUPS) };
    }),
  ),
]);
expectStatus(totalResponse, [200], "count configuration items");

return {
  total: Number(totalResponse.json?.result?.stats?.count ?? 0),
  ...(notices.length ? { _notices: notices } : {}),
  breakdowns,
};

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

// Portfolio attributes that can be filtered on and grouped by.
const DIMENSION_FIELD = {
  lifecycleStage: "life_cycle_stage",
  lifecycleStatus: "life_cycle_stage_status",
  installStatus: "install_status",
  businessCriticality: "business_criticality",
  businessUnit: "business_unit",
  department: "department",
  businessOwner: "owned_by",
  itOwner: "it_application_owner",
  vendor: "vendor",
  applicationType: "application_type",
  architectureType: "architecture_type",
  installType: "install_type",
  platform: "platform",
};

const LIST_FIELDS = [
  "sys_id",
  "name",
  "number",
  "short_description",
  ...Object.values(DIMENSION_FIELD),
  "sys_updated_on",
];

function toApplication(row) {
  const attributes = {};
  for (const [dimension, field] of Object.entries(DIMENSION_FIELD)) {
    const display = row[field]?.display;
    if (display) attributes[dimension] = display;
  }
  const sysId = row.sys_id?.value ?? "";
  return withoutEmpty({
    name: row.name?.display ?? "",
    number: row.number?.display ?? "",
    description: row.short_description?.display ?? "",
    ...attributes,
    updatedAt: row.sys_updated_on?.display ?? "",
    url: recordUrl(BUSINESS_APP_TABLE, sysId),
    sysId,
  });
}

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

// Tells a choice field from a reference field: the two are filtered
// differently, and the lifecycle fields differ between ServiceNow releases.
async function getFieldKinds() {
  const { rows } = await queryTable("sys_dictionary", {
    query: `nameIN${BUSINESS_APP_TABLE},cmdb_ci,cmdb^elementIN${Object.values(DIMENSION_FIELD).join(",")}`,
    fields: ["element", "internal_type", "choice"],
    limit: 200,
  });
  const kinds = new Map();
  for (const row of rows) {
    const element = row.element?.value;
    if (!element) continue;
    const type = row.internal_type?.value;
    const kind =
      type === "reference"
        ? "reference"
        : Number(row.choice?.value ?? 0) > 0 || type === "choice"
          ? "choice"
          : "text";
    // A table-specific entry can override the inherited one.
    if (kinds.get(element) !== "reference") kinds.set(element, kind);
  }
  return kinds;
}

// Translates a choice label such as "1 - most critical" to its stored value.
async function resolveChoice(field, value) {
  const { rows } = await queryTable("sys_choice", {
    query: `nameIN${BUSINESS_APP_TABLE},cmdb_ci,cmdb^element=${field}^inactive=false^labelLIKE${value}^ORvalue=${value}`,
    fields: ["value", "label"],
    limit: 50,
  });
  const exact = rows.filter(
    (row) =>
      row.label?.value.toLowerCase() === value.toLowerCase() || row.value?.value === value,
  );
  return [...new Set((exact.length > 0 ? exact : rows).map((row) => row.value.value))];
}

// Builds the encoded query for the portfolio filters of this call.
async function buildApplicationQuery() {
  const conditions = [];
  const notices = [];

  const search = queryValue(data.input.search ?? "");
  if (search) {
    conditions.push(`nameLIKE${search}^ORshort_descriptionLIKE${search}^ORnumber=${search}`);
  }

  const dimensionInputs = {
    lifecycleStage: data.input.lifecycleStage,
    lifecycleStatus: data.input.lifecycleStatus,
    installStatus: data.input.installStatus,
    businessCriticality: data.input.businessCriticality,
    businessUnit: data.input.businessUnit,
    department: data.input.department,
    businessOwner: data.input.businessOwner,
    itOwner: data.input.itOwner,
    vendor: data.input.vendor,
    applicationType: data.input.applicationType,
    architectureType: data.input.architectureType,
    installType: data.input.installType,
    platform: data.input.platform,
  };
  const dimensionFilters = Object.entries(dimensionInputs)
    .map(([dimension, value]) => [dimension, queryValue(value ?? "")])
    .filter(([, value]) => value !== "");

  if (dimensionFilters.length > 0) {
    const kinds = await getFieldKinds();
    for (const [dimension, value] of dimensionFilters) {
      const field = DIMENSION_FIELD[dimension];
      const kind = kinds.get(field);
      if (!kind) {
        throw new Error(
          `This instance has no "${field}" field on business applications, so "${dimension}" cannot be filtered.`,
        );
      }
      if (kind === "reference") {
        conditions.push(
          SYS_ID_PATTERN.test(value) ? `${field}=${value}` : `${field}.nameLIKE${value}`,
        );
      } else if (kind === "choice") {
        const values = await resolveChoice(field, value);
        if (values.length === 0) {
          notices.push(
            `No choice of "${dimension}" matches "${value}"; it was compared as a raw value.`,
          );
          conditions.push(`${field}=${value}`);
        } else {
          conditions.push(`${field}IN${values.join(",")}`);
        }
      } else {
        conditions.push(`${field}LIKE${value}`);
      }
    }
  }

  const capability = queryValue(data.input.capability ?? "");
  if (capability) {
    const { rows } = await queryTable(CAPABILITY_TABLE, {
      query: SYS_ID_PATTERN.test(capability) ? `sys_id=${capability}` : `nameLIKE${capability}`,
      fields: ["sys_id"],
      limit: 100,
    });
    const applications = await loadCapabilityApplications(rows.map((row) => row.sys_id.value));
    const ids = [...new Set([...applications.values()].flatMap((set) => [...set]))];
    // An empty IN list would match everything, so force an empty result instead.
    conditions.push(`sys_idIN${ids.length > 0 ? ids.join(",") : "none"}`);
    if (ids.length === 0) {
      notices.push(
        `No business application is related to a capability matching "${capability}".`,
      );
    }
  }

  return { query: conditions.join("^"), notices };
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

const ORDER_FIELD = {
  name: "name",
  updated: "sys_updated_on",
  businessCriticality: "business_criticality",
  lifecycleStage: "life_cycle_stage",
};
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

const { query, notices } = await buildApplicationQuery();
// sys_id as a tie-breaker keeps the paging stable.
const order = `${data.input.sortDirection === "desc" ? "ORDERBYDESC" : "ORDERBY"}${ORDER_FIELD[data.input.sortBy] || "name"}^ORDERBYsys_id`;
const limit = readLimit(DEFAULT_LIMIT, MAX_LIMIT);
const start = readCursor();
// One row more than requested tells whether further applications exist.
const page = await queryTable(BUSINESS_APP_TABLE, {
  query: [query, order].filter(Boolean).join("^"),
  fields: LIST_FIELDS,
  limit: limit + 1,
  offset: start,
});
const rows = page.rows.slice(0, limit);

if (rows.length === 0 && notices.length === 0 && start === 0) {
  notices.push(
    'No business applications matched. Filters are combined with AND, so remove one or shorten the search text. Use "Summarize application portfolio" with groupBy to see which values an attribute has.',
  );
}

return {
  count: rows.length,
  nextCursor: page.rows.length > limit ? toCursor(start + limit) : null,
  ...(notices.length ? { _notices: notices } : {}),
  results: rows.map(toApplication),
};

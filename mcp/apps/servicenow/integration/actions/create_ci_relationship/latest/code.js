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

// Finds exactly one configuration item by sys_id or name.
async function findConfigurationItem(input, ciClass) {
  const key = queryValue(input);
  const table = validateTableName(ciClass || CI_TABLE);
  const isSysId = SYS_ID_PATTERN.test(key);
  let { rows } = await queryTable(table, {
    query: isSysId ? `sys_id=${key}` : `name=${key}^ORDERBYname`,
    fields: CI_LIST_FIELDS,
    limit: 6,
  });
  if (rows.length === 0 && !isSysId) {
    ({ rows } = await queryTable(table, {
      query: `nameLIKE${key}^ORDERBYname`,
      fields: CI_LIST_FIELDS,
      limit: 6,
    }));
  }
  if (rows.length === 0) {
    throw new Error(
      `No configuration item matches "${input}". Use "Search configuration items" to find its exact name or sys_id.`,
    );
  }
  if (rows.length > 1) {
    const candidates = rows
      .slice(0, 5)
      .map((row) => `${row.name?.display} (${row.sys_class_name?.value}, ${row.sys_id?.value})`)
      .join("; ");
    throw new Error(
      `"${input}" matches several configuration items: ${candidates}${rows.length > 5 ? "; and more" : ""}. Call again with the sys_id.`,
    );
  }
  return rows[0];
}

const [parent, child] = await Promise.all([
  findConfigurationItem(data.input.parent),
  findConfigurationItem(data.input.child),
]);
if (parent.sys_id.value === child.sys_id.value) {
  throw new Error("parent and child are the same configuration item.");
}

const typeKey = queryValue(data.input.type);
const isTypeSysId = SYS_ID_PATTERN.test(typeKey);
let { rows: types } = await queryTable("cmdb_rel_type", {
  query: isTypeSysId ? `sys_id=${typeKey}` : `name=${typeKey}`,
  fields: ["sys_id", "name"],
  limit: 2,
});
if (types.length === 0 && !isTypeSysId) {
  ({ rows: types } = await queryTable("cmdb_rel_type", {
    query: `nameLIKE${typeKey}^ORDERBYname`,
    fields: ["sys_id", "name"],
    limit: 10,
  }));
}
if (types.length !== 1) {
  throw new Error(
    types.length === 0
      ? `No relationship type matches "${data.input.type}". Use "Search records" with table "cmdb_rel_type" to list the types.`
      : `"${data.input.type}" matches several relationship types: ${types.map((type) => type.name?.display).join("; ")}. Call again with the exact name.`,
  );
}
const type = types[0];

const names = {
  parent: parent.name?.display ?? "",
  child: child.name?.display ?? "",
  type: type.name?.display ?? "",
};

const { rows: existing } = await queryTable("cmdb_rel_ci", {
  query: `parent=${parent.sys_id.value}^child=${child.sys_id.value}^type=${type.sys_id.value}`,
  fields: ["sys_id"],
  limit: 1,
});
if (existing.length > 0) {
  const existingId = existing[0].sys_id?.value ?? "";
  return {
    sysId: existingId,
    url: recordUrl("cmdb_rel_ci", existingId),
    ...names,
    created: false,
    _notices: ["This relationship already existed, nothing was created."],
  };
}

const response = await snRequest(
  "POST",
  "/api/now/table/cmdb_rel_ci",
  { sysparm_display_value: "all", sysparm_fields: "sys_id" },
  { parent: parent.sys_id.value, child: child.sys_id.value, type: type.sys_id.value },
);
expectStatus(response, [200, 201], "create relationship");
const createdId = normalizeValue(response.json?.result?.sys_id).value;
return {
  sysId: createdId,
  url: recordUrl("cmdb_rel_ci", createdId),
  ...names,
  created: true,
};

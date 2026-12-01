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

const DETAIL_LABELS = {
  managed_by: "Managed by",
  support_group: "Support group",
  technology_stack: "Technology stack",
  user_base: "User base",
  active_user_count: "Active users",
  data_classification: "Data classification",
  emergency_tier: "Emergency tier",
  url: "Application URL",
  operational_status: "Operational status",
  sys_created_on: "Created",
};
const DETAIL_FIELDS = [...LIST_FIELDS, ...Object.keys(DETAIL_LABELS)];

const key = queryValue(data.input.application);
const isSysId = SYS_ID_PATTERN.test(key);
let { rows } = await queryTable(BUSINESS_APP_TABLE, {
  query: isSysId ? `sys_id=${key}` : `name=${key}^ORnumber=${key}`,
  fields: DETAIL_FIELDS,
  limit: 5,
});
if (rows.length === 0 && !isSysId) {
  ({ rows } = await queryTable(BUSINESS_APP_TABLE, {
    query: `nameLIKE${key}^ORDERBYname`,
    fields: DETAIL_FIELDS,
    limit: 10,
  }));
}
if (rows.length === 0) {
  throw new Error(
    `No business application matches "${data.input.application}". Use "Search business applications" to find its exact name or number.`,
  );
}
if (rows.length > 1) {
  const candidates = rows
    .map((row) => [row.number?.display, row.name?.display].filter(Boolean).join(" "))
    .join("; ");
  throw new Error(
    `"${data.input.application}" matches several business applications: ${candidates}. Call again with the exact name, number, or sys_id.`,
  );
}

const row = rows[0];
const sysId = row.sys_id.value;
const notices = [];
// The related sections are extras: the application is returned without one that fails.
const optional = async (section, load) => {
  try {
    return await load();
  } catch (error) {
    notices.push(`${section} could not be loaded: ${error.message}`);
    return [];
  }
};

const [relations, indicatorScores, openTasks] = await Promise.all([
  optional("Relationships", async () => {
    const { rows: relationRows } = await queryTable("cmdb_rel_ci", {
      query: `parent=${sysId}^ORchild=${sysId}`,
      fields: ["parent", "child", "type", "parent.sys_class_name", "child.sys_class_name"],
      limit: 200,
    });
    return relationRows.map((relation) => {
      const isParent = relation.parent?.value === sysId;
      const other = isParent ? relation.child : relation.parent;
      const otherClass = isParent
        ? relation["child.sys_class_name"]
        : relation["parent.sys_class_name"];
      // Relationship types read "Parent descriptor::Child descriptor".
      const [parentDescriptor, childDescriptor] = (relation.type?.display ?? "").split("::");
      return {
        name: other?.display ?? "",
        className: otherClass?.value ?? "",
        relationship: (isParent ? parentDescriptor : childDescriptor) ?? "",
        url: recordUrl(otherClass?.value || "cmdb_ci", other?.value ?? ""),
      };
    });
  }),
  optional("Indicator scores", async () => {
    const { rows: scores } = await queryTable("apm_app_indicator_score", {
      query: `application=${sysId}^ORDERBYDESCsys_updated_on`,
      fields: ["indicator", "score", "sys_updated_on"],
      limit: 50,
    });
    // Newest first, so the first score seen per indicator is the latest.
    const latest = new Map();
    for (const score of scores) {
      const indicator = score.indicator?.display ?? "";
      if (!latest.has(indicator)) {
        latest.set(indicator, {
          indicator,
          score: score.score?.display ?? "",
          date: score.sys_updated_on?.display ?? "",
        });
      }
    }
    return [...latest.values()];
  }),
  optional("Open tasks", async () => {
    const { rows: tasks } = await queryTable("task_ci", {
      query: `ci_item=${sysId}^task.active=true^ORDERBYDESCtask.sys_updated_on`,
      fields: ["task", "task.number", "task.short_description", "task.state", "task.sys_class_name"],
      limit: 25,
    });
    return tasks.map((task) =>
      withoutEmpty({
        number: task["task.number"]?.display ?? task.task?.display ?? "",
        description: task["task.short_description"]?.display ?? "",
        state: task["task.state"]?.display ?? "",
        type: task["task.sys_class_name"]?.display ?? "",
        url: recordUrl(task["task.sys_class_name"]?.value || "task", task.task?.value ?? ""),
      }),
    );
  }),
]);

const details = {};
for (const [field, label] of Object.entries(DETAIL_LABELS)) {
  const value = row[field]?.display ?? "";
  if (value !== "") details[label] = value;
}

return {
  ...toApplication(row),
  ...(notices.length ? { _notices: notices } : {}),
  details,
  capabilities: relations
    .filter((item) => item.className === CAPABILITY_TABLE)
    .map((item) => ({ name: item.name, url: item.url })),
  relatedConfigurationItems: relations
    .filter((item) => item.className !== CAPABILITY_TABLE)
    .map((item) =>
      withoutEmpty({
        name: item.name,
        type: item.className,
        relationship: item.relationship,
        url: item.url,
      }),
    ),
  indicatorScores,
  openTasks,
};

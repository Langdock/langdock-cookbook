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

function toRecord(table, raw) {
  const values = {};
  for (const [name, value] of Object.entries(raw || {})) {
    values[name] = normalizeValue(value);
  }
  return {
    table,
    sysId: values.sys_id?.value ?? "",
    number: values.number?.value || undefined,
    values,
  };
}

// Reads one record by sys_id or by its number, e.g. INC0010023.
async function getRecord(table, idOrNumber, fields) {
  const validatedTable = validateTableName(table);
  const id = String(idOrNumber).trim();
  const params = { sysparm_display_value: "all" };
  if (fields?.length) params.sysparm_fields = fields.map(validateFilterField).join(",");

  let path = `/api/now/table/${encodeURIComponent(validatedTable)}`;
  if (SYS_ID_PATTERN.test(id)) {
    path += `/${id}`;
  } else {
    params.sysparm_query = `number=${escapeQueryValue(id)}`;
    params.sysparm_limit = "1";
  }

  const response = await snRequest("GET", path, params);
  expectStatus(response, [200], "get record");
  const result = response.json?.result;
  const record = Array.isArray(result) ? result[0] : result;
  if (!record) {
    throw new Error(
      `No ${validatedTable} record found for "${idOrNumber}". Check the number or sys_id; the record may also be hidden by an access control rule.`,
    );
  }
  return toRecord(validatedTable, record);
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

const MAX_RELATIONSHIPS = 300;
const MAX_TASKS = 25;

const item = await findConfigurationItem(data.input.configurationItem, data.input.ciClass);
const sysId = item.sys_id.value;
const table = item.sys_class_name?.value || CI_TABLE;
const notices = [];

// The class table has the fields of the class, e.g. the RAM of a server.
let record;
if (table !== CI_TABLE) {
  try {
    record = await getRecord(table, sysId);
  } catch (error) {
    if (error.status !== 403) throw error;
    notices.push(
      `ServiceNow denied direct access to ${table}, so only the fields every configuration item has are returned.`,
    );
  }
}
record = record ?? (await getRecord(CI_TABLE, sysId));

// The related sections are extras: the item is returned without one that fails.
const optional = async (section, load) => {
  try {
    return await load();
  } catch (error) {
    notices.push(`${section} could not be loaded: ${error.message}`);
    return [];
  }
};

const [relationships, openTasks] = await Promise.all([
  optional("Relationships", async () => {
    const { rows, hasMore } = await queryAllPages("cmdb_rel_ci", {
      query: `parent=${sysId}^ORchild=${sysId}^ORDERBYsys_id`,
      fields: ["parent", "child", "type", "parent.sys_class_name", "child.sys_class_name"],
      limit: MAX_RELATIONSHIPS,
    });
    if (hasMore) {
      notices.push(
        `Only the first ${MAX_RELATIONSHIPS} relationships are returned. Use "Search records" on table "cmdb_rel_ci" with the filter parent or child to read the rest.`,
      );
    }
    return rows.map((relation) => {
      const isParent = relation.parent?.value === sysId;
      const other = isParent ? relation.child : relation.parent;
      const otherClass = isParent
        ? relation["child.sys_class_name"]
        : relation["parent.sys_class_name"];
      // Relationship types read "Parent descriptor::Child descriptor".
      const [parentDescriptor, childDescriptor] = (relation.type?.display ?? "").split("::");
      return withoutEmpty({
        // Reads as: this item <relationship> <name>.
        relationship: (isParent ? parentDescriptor : childDescriptor) ?? "",
        name: other?.display ?? "",
        ciClass: otherClass?.value ?? "",
        role: isParent ? "child" : "parent",
        url: recordUrl(otherClass?.value || CI_TABLE, other?.value ?? ""),
        sysId: other?.value ?? "",
      });
    });
  }),
  optional("Open tasks", async () => {
    // A ticket names its main item in cmdb_ci and further affected items in task_ci.
    const [direct, affected] = await Promise.all([
      queryTable("task", {
        query: `cmdb_ci=${sysId}^active=true^ORDERBYDESCsys_updated_on`,
        fields: ["sys_id", "number", "short_description", "state", "sys_class_name"],
        limit: MAX_TASKS,
      }),
      queryTable("task_ci", {
        query: `ci_item=${sysId}^task.active=true^ORDERBYDESCtask.sys_updated_on`,
        fields: ["task", "task.number", "task.short_description", "task.state", "task.sys_class_name"],
        limit: MAX_TASKS,
      }),
    ]);
    const tasks = new Map();
    for (const task of direct.rows) {
      tasks.set(task.sys_id.value, {
        number: task.number?.display ?? "",
        description: task.short_description?.display ?? "",
        state: task.state?.display ?? "",
        type: task.sys_class_name?.display ?? "",
        url: recordUrl(task.sys_class_name?.value || "task", task.sys_id.value),
      });
    }
    for (const task of affected.rows) {
      const taskId = task.task?.value ?? "";
      if (tasks.has(taskId)) continue;
      tasks.set(taskId, {
        number: task["task.number"]?.display ?? task.task?.display ?? "",
        description: task["task.short_description"]?.display ?? "",
        state: task["task.state"]?.display ?? "",
        type: task["task.sys_class_name"]?.display ?? "",
        url: recordUrl(task["task.sys_class_name"]?.value || "task", taskId),
      });
    }
    return [...tasks.values()].slice(0, MAX_TASKS).map(withoutEmpty);
  }),
]);

// Bookkeeping fields say nothing about the item itself.
const fieldNames = Object.keys(record.values).filter(
  (name) => !name.startsWith("sys_") || name === "sys_created_on" || name === "sys_updated_on",
);

return {
  ...toConfigurationItem(item),
  ...(notices.length ? { _notices: notices } : {}),
  fields: pickFields(record.values, fieldNames),
  relationshipCount: relationships.length,
  relationships,
  openTasks,
};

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

const fieldNames = toList(data.input.fields);
const record = await getRecord(data.input.table, data.input.record);
const unknownFields = fieldNames.filter((name) => !(name in record.values));

return {
  table: record.table,
  sysId: record.sysId,
  ...(record.number ? { number: record.number } : {}),
  url: recordUrl(record.table, record.sysId),
  ...(unknownFields.length
    ? {
        _notices: [
          `These fields do not exist on ${record.table}: ${unknownFields.join(", ")}. Use "List table fields" to see the field names.`,
        ],
      }
    : {}),
  fields: pickFields(record.values, fieldNames.length ? fieldNames : undefined),
};

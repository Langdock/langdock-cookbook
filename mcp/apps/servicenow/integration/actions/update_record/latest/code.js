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

async function updateRecord(table, sysId, fields) {
  const validatedTable = validateTableName(table);
  const validatedSysId = String(sysId).trim();
  if (!SYS_ID_PATTERN.test(validatedSysId)) {
    throw new Error("sysId must be a 32-character ServiceNow sys_id");
  }
  const response = await snRequest(
    "PATCH",
    `/api/now/table/${encodeURIComponent(validatedTable)}/${validatedSysId}`,
    { sysparm_display_value: "all" },
    fields,
  );
  expectStatus(response, [200], "update record");
  return toRecord(validatedTable, response.json?.result);
}

const fields = data.input.fields;
if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.keys(fields).length === 0) {
  throw new Error('fields must be an object with at least one field, e.g. {"state": "2"}.');
}

const record = await updateRecord(data.input.table, data.input.sysId, fields);
// A ticket updated through task links to its own type, e.g. incident.
const recordTable = record.values.sys_class_name?.value || record.table;
return {
  table: recordTable,
  sysId: record.sysId,
  ...(record.number ? { number: record.number } : {}),
  url: recordUrl(recordTable, record.sysId),
  updatedFields: pickFields(record.values, Object.keys(fields)),
};

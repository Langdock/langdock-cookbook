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

const ticketId = String(data.input.ticket).trim();
const type = data.input.type === "comment" ? "comment" : "work_note";

// Every ticket type extends task, so task accepts the entry for all of them.
const sysId = SYS_ID_PATTERN.test(ticketId)
  ? ticketId
  : (await getRecord("task", ticketId, ["sys_id"])).sysId;
const record = await updateRecord("task", sysId, {
  [type === "work_note" ? "work_notes" : "comments"]: data.input.text,
});

const table = record.values.sys_class_name?.value || "task";
return {
  ...(record.number ? { number: record.number } : {}),
  table,
  sysId: record.sysId,
  url: recordUrl(table, record.sysId),
  type,
};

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

const MAX_HIERARCHY_DEPTH = 10;
const CHOICE_LANGUAGE = "en";
const DEFAULT_LIMIT = 250;
const MAX_LIMIT = 250;
const CHOICE_TYPES = ["choice", "int_choice", "string_choice"];

const table = validateTableName(data.input.table);
const limit = readLimit(DEFAULT_LIMIT, MAX_LIMIT);
const start = readCursor();

// A table inherits the fields of the tables it extends, e.g. incident from task.
const hierarchy = [table];
let currentTable = table;
for (let depth = 0; depth < MAX_HIERARCHY_DEPTH; depth++) {
  const response = await snRequest("GET", "/api/now/table/sys_db_object", {
    sysparm_query: `name=${currentTable}`,
    sysparm_fields: "super_class",
    sysparm_limit: "1",
  });
  if (response.status !== 200) break;
  const superClass = response.json?.result?.[0]?.super_class;
  const parentSysId = superClass && typeof superClass === "object" ? superClass.value : superClass;
  if (!parentSysId || !SYS_ID_PATTERN.test(String(parentSysId))) break;
  const parentResponse = await snRequest("GET", `/api/now/table/sys_db_object/${parentSysId}`, {
    sysparm_fields: "name",
  });
  if (parentResponse.status !== 200) break;
  const parentName = String(parentResponse.json?.result?.name || "").trim();
  if (!TABLE_NAME_PATTERN.test(parentName) || hierarchy.includes(parentName)) break;
  hierarchy.push(parentName);
  currentTable = parentName;
}

const dictionaryResponse = await snRequest("GET", "/api/now/table/sys_dictionary", {
  sysparm_query: `nameIN${hierarchy.join(",")}^elementISNOTEMPTY`,
  sysparm_fields: "element,column_label,mandatory,internal_type,reference,read_only,choice,name",
  sysparm_limit: "500",
});
expectStatus(dictionaryResponse, [200], "list table fields");

const internalType = (row) => {
  const type = row.internal_type;
  return String((type && typeof type === "object" ? type.value : type) || "");
};
const dictionaryRows = (dictionaryResponse.json?.result || [])
  .filter((row) => !String(row.element || "").startsWith("sys_"))
  // Child table first, so its definition of a field wins over the inherited one.
  .sort((a, b) => hierarchy.indexOf(String(a.name)) - hierarchy.indexOf(String(b.name)));

if (dictionaryRows.length === 0) {
  throw new Error(
    `No fields found for table "${table}". Check the table name; reading field definitions also needs access to sys_dictionary.`,
  );
}

const notices = [];
const choiceFieldNames = [
  ...new Set(
    dictionaryRows
      .filter((row) => CHOICE_TYPES.includes(internalType(row).toLowerCase()) || Number(row.choice) > 0)
      .map((row) => String(row.element)),
  ),
];
const choicesByField = {};
if (choiceFieldNames.length > 0) {
  // `name` is the table-name column on sys_choice.
  const choiceResponse = await snRequest("GET", "/api/now/table/sys_choice", {
    sysparm_query: `nameIN${hierarchy.join(",")}^elementIN${choiceFieldNames.join(",")}^inactive=false^language=${CHOICE_LANGUAGE}`,
    sysparm_fields: "name,element,label,value,sequence",
    sysparm_limit: "500",
  });
  if (choiceResponse.status === 200) {
    const choiceRows = [...(choiceResponse.json?.result || [])].sort(
      (a, b) =>
        hierarchy.indexOf(String(a.name)) - hierarchy.indexOf(String(b.name)) ||
        Number(a.sequence) - Number(b.sequence),
    );
    const seenChoices = new Set();
    for (const choice of choiceRows) {
      const key = `${choice.element}\u0000${choice.value}`;
      if (seenChoices.has(key)) continue;
      seenChoices.add(key);
      (choicesByField[choice.element] ||= []).push({ value: choice.value, label: choice.label });
    }
  } else {
    notices.push(
      `The allowed values of choice fields could not be loaded (${choiceResponse.status}): ${errorDetail(choiceResponse)}`,
    );
  }
}

const seenFields = new Set();
const fields = [];
for (const row of dictionaryRows) {
  const name = String(row.element);
  if (seenFields.has(name)) continue;
  seenFields.add(name);
  fields.push(
    withoutEmpty({
      name,
      label: String(row.column_label || row.element),
      type: internalType(row) || "string",
      required: row.mandatory === "true" || row.mandatory === true,
      readOnly: row.read_only === "true" || row.read_only === true,
      referenceTable: row.reference ? String(row.reference?.value ?? row.reference) : undefined,
      choices: choicesByField[name],
    }),
  );
}
// The name as a tie-breaker keeps the order stable between calls.
fields.sort((a, b) => a.label.localeCompare(b.label) || a.name.localeCompare(b.name));
const results = fields.slice(start, start + limit);

return {
  count: results.length,
  nextCursor: start + limit < fields.length ? toCursor(start + limit) : null,
  ...(notices.length ? { _notices: notices } : {}),
  results,
};

import {
  type SnConnection,
  type SnRow,
  countGrouped,
  countRows,
  queryAllPages,
  queryTable,
  queryValue,
} from "../servicenow/tableApi.js";
import { getInstanceUrl } from "../utils/getInstanceUrl.js";

/**
 * Data access for the Application Portfolio Management module. Everything is
 * read from standard CMDB tables through the Table and Aggregate APIs.
 */

export const BUSINESS_APP_TABLE = "cmdb_ci_business_app";
export const CAPABILITY_TABLE = "cmdb_ci_business_capability";
const SYS_ID_PATTERN = /^[0-9a-f]{32}$/i;

/** Portfolio attributes that can be filtered on and grouped by. */
export const APM_DIMENSIONS = [
  "lifecycleStage",
  "lifecycleStatus",
  "installStatus",
  "businessCriticality",
  "businessUnit",
  "department",
  "businessOwner",
  "itOwner",
  "vendor",
  "applicationType",
  "architectureType",
  "installType",
  "platform",
] as const;
export type ApmDimension = (typeof APM_DIMENSIONS)[number];

const DIMENSION_FIELD: Record<ApmDimension, string> = {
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

const DETAIL_FIELDS = [
  ...LIST_FIELDS,
  "managed_by",
  "support_group",
  "technology_stack",
  "user_base",
  "active_user_count",
  "data_classification",
  "emergency_tier",
  "url",
  "operational_status",
  "sys_created_on",
];

// ---------------------------------------------------------------------------
// Field metadata: tells a choice field from a reference field, because the
// two are filtered differently and the lifecycle fields differ by release.
// ---------------------------------------------------------------------------

type FieldKind = "reference" | "choice" | "text";

const kindCache = new Map<string, { at: number; kinds: Map<string, FieldKind> }>();
const KIND_CACHE_MS = 10 * 60 * 1000;

async function getFieldKinds(
  connection: SnConnection,
): Promise<Map<string, FieldKind>> {
  const cacheKey = getInstanceUrl();
  const cached = kindCache.get(cacheKey);
  if (cached && Date.now() - cached.at < KIND_CACHE_MS) return cached.kinds;

  const fields = Object.values(DIMENSION_FIELD);
  const { rows } = await queryTable(
    "sys_dictionary",
    {
      query: `nameIN${BUSINESS_APP_TABLE},cmdb_ci,cmdb^elementIN${fields.join(",")}`,
      fields: ["element", "internal_type", "choice"],
      limit: 200,
    },
    connection,
  );
  const kinds = new Map<string, FieldKind>();
  for (const row of rows) {
    const element = row.element?.value;
    if (!element) continue;
    const type = row.internal_type?.value;
    const kind: FieldKind =
      type === "reference"
        ? "reference"
        : Number(row.choice?.value ?? 0) > 0 || type === "choice"
          ? "choice"
          : "text";
    // A table-specific entry can override the inherited one; keep the most specific kind.
    if (kinds.get(element) !== "reference") kinds.set(element, kind);
  }
  kindCache.set(cacheKey, { at: Date.now(), kinds });
  return kinds;
}

/** Translate a choice label such as "1 - most critical" to its stored value. */
async function resolveChoice(
  field: string,
  input: string,
  connection: SnConnection,
): Promise<string[]> {
  const value = queryValue(input);
  const { rows } = await queryTable(
    "sys_choice",
    {
      query: `nameIN${BUSINESS_APP_TABLE},cmdb_ci,cmdb^element=${field}^inactive=false^labelLIKE${value}^ORvalue=${value}`,
      fields: ["value", "label"],
      limit: 50,
    },
    connection,
  );
  const exact = rows.filter(
    (row) =>
      row.label?.value.toLowerCase() === value.toLowerCase() ||
      row.value?.value === value,
  );
  const matches = (exact.length > 0 ? exact : rows).map((row) => row.value.value);
  return [...new Set(matches)];
}

export interface ApmFilters {
  search?: string;
  capability?: string;
  dimensions?: Partial<Record<ApmDimension, string>>;
}

/** Build the encoded query for a set of portfolio filters. */
async function buildQuery(
  filters: ApmFilters,
  connection: SnConnection,
): Promise<{ query: string; notes: string[] }> {
  const conditions: string[] = [];
  const notes: string[] = [];

  if (filters.search) {
    const text = queryValue(filters.search);
    conditions.push(
      `nameLIKE${text}^ORshort_descriptionLIKE${text}^ORnumber=${text}`,
    );
  }

  const active = Object.entries(filters.dimensions ?? {}).filter(
    ([, value]) => value !== undefined && value.trim() !== "",
  ) as Array<[ApmDimension, string]>;

  if (active.length > 0) {
    const kinds = await getFieldKinds(connection);
    for (const [dimension, input] of active) {
      const field = DIMENSION_FIELD[dimension];
      const kind = kinds.get(field);
      if (!kind) {
        throw new Error(
          `This instance has no "${field}" field on business applications, so "${dimension}" cannot be filtered.`,
        );
      }
      const value = queryValue(input);
      if (kind === "reference") {
        conditions.push(
          SYS_ID_PATTERN.test(value)
            ? `${field}=${value}`
            : `${field}.nameLIKE${value}`,
        );
      } else if (kind === "choice") {
        const values = await resolveChoice(field, value, connection);
        if (values.length === 0) {
          notes.push(
            `No choice of "${dimension}" matches "${input}"; it was compared as a raw value.`,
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

  if (filters.capability) {
    const ids = await findApplicationIdsForCapability(
      filters.capability,
      connection,
    );
    // An empty IN list would match everything, so force an empty result instead.
    conditions.push(`sys_idIN${ids.length > 0 ? ids.join(",") : "none"}`);
    if (ids.length === 0) {
      notes.push(
        `No business application is related to a capability matching "${filters.capability}".`,
      );
    }
  }

  return { query: conditions.join("^"), notes };
}

// ---------------------------------------------------------------------------
// Applications
// ---------------------------------------------------------------------------

export interface ApplicationSummary {
  sysId: string;
  name: string;
  number: string;
  description: string;
  url: string;
  updated: string;
  attributes: Partial<Record<ApmDimension, string>>;
}

function recordUrl(table: string, sysId: string): string {
  return `${getInstanceUrl()}/nav_to.do?uri=${encodeURIComponent(
    `${table}.do?sys_id=${sysId}`,
  )}`;
}

function toSummary(row: SnRow): ApplicationSummary {
  const attributes: Partial<Record<ApmDimension, string>> = {};
  for (const [dimension, field] of Object.entries(DIMENSION_FIELD)) {
    const display = row[field]?.display;
    if (display) attributes[dimension as ApmDimension] = display;
  }
  return {
    sysId: row.sys_id?.value ?? "",
    name: row.name?.display ?? "",
    number: row.number?.display ?? "",
    description: row.short_description?.display ?? "",
    url: recordUrl(BUSINESS_APP_TABLE, row.sys_id?.value ?? ""),
    updated: row.sys_updated_on?.display ?? "",
    attributes,
  };
}

const ORDER_FIELD = {
  name: "name",
  updated: "sys_updated_on",
  businessCriticality: "business_criticality",
  lifecycleStage: "life_cycle_stage",
} as const;
export type ApplicationOrder = keyof typeof ORDER_FIELD;

export async function searchApplications(
  options: ApmFilters & {
    sortBy?: ApplicationOrder;
    descending?: boolean;
    limit?: number;
  },
  connection: SnConnection,
): Promise<{
  applications: ApplicationSummary[];
  hasMore: boolean;
  total?: number;
  notes: string[];
}> {
  const { query, notes } = await buildQuery(options, connection);
  // sys_id as a tie-breaker keeps the paging stable.
  const order = `${options.descending ? "ORDERBYDESC" : "ORDERBY"}${ORDER_FIELD[options.sortBy ?? "name"]}^ORDERBYsys_id`;
  const { rows, hasMore, total } = await queryAllPages(
    BUSINESS_APP_TABLE,
    {
      query: [query, order].filter(Boolean).join("^"),
      fields: LIST_FIELDS,
      limit: options.limit ?? 25,
    },
    connection,
  );
  return { applications: rows.map(toSummary), hasMore, total, notes };
}

export interface RelatedItem {
  name: string;
  className: string;
  relationship: string;
  url: string;
}

export interface ApplicationDetail {
  application: ApplicationSummary;
  details: Array<{ label: string; value: string }>;
  capabilities: RelatedItem[];
  relatedCis: RelatedItem[];
  indicatorScores: Array<{ indicator: string; score: string; date: string }>;
  openTasks: Array<{ number: string; description: string; state: string; type: string; url: string }>;
  /** Sections that could not be loaded, with the reason. */
  notes: string[];
}

const DETAIL_LABELS: Record<string, string> = {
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

async function loadRelations(
  sysId: string,
  connection: SnConnection,
): Promise<RelatedItem[]> {
  const fields = [
    "parent",
    "child",
    "type",
    "parent.sys_class_name",
    "child.sys_class_name",
  ];
  const { rows } = await queryTable(
    "cmdb_rel_ci",
    { query: `parent=${sysId}^ORchild=${sysId}`, fields, limit: 200 },
    connection,
  );
  return rows.map((row) => {
    const isParent = row.parent?.value === sysId;
    const other = isParent ? row.child : row.parent;
    const otherClass = isParent
      ? row["child.sys_class_name"]
      : row["parent.sys_class_name"];
    // Relationship types read "Parent descriptor::Child descriptor".
    const [parentDescriptor, childDescriptor] = (row.type?.display ?? "").split("::");
    return {
      name: other?.display ?? "",
      className: otherClass?.value ?? "",
      relationship: (isParent ? parentDescriptor : childDescriptor) ?? "",
      url: recordUrl(otherClass?.value || "cmdb_ci", other?.value ?? ""),
    };
  });
}

export async function getApplication(
  id: string,
  connection: SnConnection,
): Promise<ApplicationDetail> {
  const key = queryValue(id);
  const lookup = SYS_ID_PATTERN.test(key)
    ? `sys_id=${key}`
    : `name=${key}^ORnumber=${key}`;
  let { rows } = await queryTable(
    BUSINESS_APP_TABLE,
    { query: lookup, fields: DETAIL_FIELDS, limit: 5 },
    connection,
  );
  if (rows.length === 0 && !SYS_ID_PATTERN.test(key)) {
    ({ rows } = await queryTable(
      BUSINESS_APP_TABLE,
      { query: `nameLIKE${key}^ORDERBYname`, fields: DETAIL_FIELDS, limit: 10 },
      connection,
    ));
  }
  if (rows.length === 0) {
    throw new Error(
      `No business application matches "${id}". Use search_business_applications to find its exact name or number.`,
    );
  }
  if (rows.length > 1) {
    const candidates = rows
      .map((row) => [row.number?.display, row.name?.display].filter(Boolean).join(" "))
      .join("; ");
    throw new Error(
      `"${id}" matches several business applications: ${candidates}. Call again with the exact name, number, or sys_id.`,
    );
  }

  const row = rows[0];
  const sysId = row.sys_id.value;
  const notes: string[] = [];
  const optional = async <T>(section: string, load: () => Promise<T>, fallback: T) => {
    try {
      return await load();
    } catch (error) {
      notes.push(
        `${section} could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
      );
      return fallback;
    }
  };

  const [relations, indicatorScores, openTasks] = await Promise.all([
    optional("Relationships", () => loadRelations(sysId, connection), []),
    optional(
      "Indicator scores",
      async () => {
        const { rows: scores } = await queryTable(
          "apm_app_indicator_score",
          {
            query: `application=${sysId}^ORDERBYDESCsys_updated_on`,
            fields: ["indicator", "score", "sys_updated_on"],
            limit: 50,
          },
          connection,
        );
        // Newest first, so the first score seen per indicator is the latest.
        const latest = new Map<string, { indicator: string; score: string; date: string }>();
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
      },
      [],
    ),
    optional(
      "Open tasks",
      async () => {
        const { rows: tasks } = await queryTable(
          "task_ci",
          {
            query: `ci_item=${sysId}^task.active=true^ORDERBYDESCtask.sys_updated_on`,
            fields: [
              "task",
              "task.number",
              "task.short_description",
              "task.state",
              "task.sys_class_name",
            ],
            limit: 25,
          },
          connection,
        );
        return tasks.map((task) => ({
          number: task["task.number"]?.display ?? task.task?.display ?? "",
          description: task["task.short_description"]?.display ?? "",
          state: task["task.state"]?.display ?? "",
          type: task["task.sys_class_name"]?.display ?? "",
          url: recordUrl(
            task["task.sys_class_name"]?.value || "task",
            task.task?.value ?? "",
          ),
        }));
      },
      [],
    ),
  ]);

  return {
    application: toSummary(row),
    details: Object.entries(DETAIL_LABELS)
      .map(([field, label]) => ({ label, value: row[field]?.display ?? "" }))
      .filter((detail) => detail.value !== ""),
    capabilities: relations.filter((item) => item.className === CAPABILITY_TABLE),
    relatedCis: relations.filter((item) => item.className !== CAPABILITY_TABLE),
    indicatorScores,
    openTasks,
    notes,
  };
}

// ---------------------------------------------------------------------------
// Portfolio summary
// ---------------------------------------------------------------------------

export interface PortfolioSummary {
  total: number;
  breakdowns: Array<{
    dimension: ApmDimension;
    groups: Array<{ label: string; count: number }>;
  }>;
  notes: string[];
}

export async function summarizePortfolio(
  options: ApmFilters & { groupBy: ApmDimension[] },
  connection: SnConnection,
): Promise<PortfolioSummary> {
  const { query, notes } = await buildQuery(options, connection);
  const [total, breakdowns] = await Promise.all([
    countRows(BUSINESS_APP_TABLE, query || undefined, connection),
    Promise.all(
      options.groupBy.map(async (dimension) => {
        const field = DIMENSION_FIELD[dimension];
        try {
          const groups = await countGrouped(
            BUSINESS_APP_TABLE,
            { query: query || undefined, groupBy: [field] },
            connection,
          );
          return {
            dimension,
            groups: groups
              .map((group) => ({
                label: group.values[field]?.display || "(empty)",
                count: group.count,
              }))
              .sort((a, b) => b.count - a.count),
          };
        } catch (error) {
          notes.push(
            `"${dimension}" could not be grouped: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { dimension, groups: [] };
        }
      }),
    ),
  ]);
  return { total, breakdowns, notes };
}

// ---------------------------------------------------------------------------
// Business capabilities
// ---------------------------------------------------------------------------

export interface Capability {
  sysId: string;
  name: string;
  parent: string;
  level: string;
  description: string;
  applicationCount: number;
  url: string;
}

/** Business application sys_ids related to each of the given capabilities. */
async function loadCapabilityApplications(
  capabilityIds: string[],
  connection: SnConnection,
): Promise<Map<string, Set<string>>> {
  const byCapability = new Map<string, Set<string>>();
  if (capabilityIds.length === 0) return byCapability;
  // Long IN lists overflow the URL, so the capabilities are read in batches.
  const batchSize = 50;
  const rows: SnRow[] = [];
  for (let start = 0; start < capabilityIds.length; start += batchSize) {
    const ids = capabilityIds.slice(start, start + batchSize).join(",");
    // The relationship is stored in either direction depending on how it was created.
    const batch = await queryAllPages(
      "cmdb_rel_ci",
      {
        query: `parentIN${ids}^child.sys_class_name=${BUSINESS_APP_TABLE}^NQchildIN${ids}^parent.sys_class_name=${BUSINESS_APP_TABLE}^ORDERBYsys_id`,
        fields: ["parent", "child"],
      },
      connection,
    );
    rows.push(...batch.rows);
  }
  const wanted = new Set(capabilityIds);
  for (const row of rows) {
    const parent = row.parent?.value ?? "";
    const child = row.child?.value ?? "";
    const [capability, application] = wanted.has(parent)
      ? [parent, child]
      : [child, parent];
    if (!byCapability.has(capability)) byCapability.set(capability, new Set());
    byCapability.get(capability)!.add(application);
  }
  return byCapability;
}

async function findApplicationIdsForCapability(
  capability: string,
  connection: SnConnection,
): Promise<string[]> {
  const key = queryValue(capability);
  const { rows } = await queryTable(
    CAPABILITY_TABLE,
    {
      query: SYS_ID_PATTERN.test(key) ? `sys_id=${key}` : `nameLIKE${key}`,
      fields: ["sys_id"],
      limit: 100,
    },
    connection,
  );
  const applications = await loadCapabilityApplications(
    rows.map((row) => row.sys_id.value),
    connection,
  );
  return [...new Set([...applications.values()].flatMap((set) => [...set]))];
}

export type ApplicationCoverage =
  | "any"
  | "with_applications"
  | "without_applications";

export async function searchCapabilities(
  options: {
    search?: string;
    parent?: string;
    applicationCoverage?: ApplicationCoverage;
    limit?: number;
  },
  connection: SnConnection,
): Promise<{ capabilities: Capability[]; hasMore: boolean }> {
  const conditions: string[] = [];
  if (options.search) conditions.push(`nameLIKE${queryValue(options.search)}`);
  if (options.parent) {
    const parent = queryValue(options.parent);
    conditions.push(
      SYS_ID_PATTERN.test(parent) ? `parent=${parent}` : `parent.nameLIKE${parent}`,
    );
  }
  conditions.push("ORDERBYname", "ORDERBYsys_id");

  const limit = options.limit ?? 50;
  const coverage = options.applicationCoverage ?? "any";
  // The coverage filter depends on relationships, so it is applied after
  // reading: every capability is read, then the matching ones are kept.
  const { rows, hasMore: moreRows } = await queryAllPages(
    CAPABILITY_TABLE,
    {
      query: conditions.join("^"),
      fields: ["sys_id", "name", "parent", "hierarchy_level", "short_description"],
      limit: coverage === "any" ? limit : undefined,
    },
    connection,
  );
  const applications = await loadCapabilityApplications(
    rows.map((row) => row.sys_id.value),
    connection,
  );
  const capabilities = rows
    .map((row) => ({
      sysId: row.sys_id.value,
      name: row.name?.display ?? "",
      parent: row.parent?.display ?? "",
      level: row.hierarchy_level?.display ?? "",
      description: row.short_description?.display ?? "",
      applicationCount: applications.get(row.sys_id.value)?.size ?? 0,
      url: recordUrl(CAPABILITY_TABLE, row.sys_id.value),
    }))
    .filter(
      (capability) =>
        coverage === "any" ||
        (coverage === "with_applications") === capability.applicationCount > 0,
    );
  return {
    capabilities: capabilities.slice(0, limit),
    hasMore: moreRows || capabilities.length > limit,
  };
}

import { getInstanceUrl } from "../utils/getInstanceUrl.js";
import { expectStatus, snFetch } from "./http.js";

/**
 * Thin read-only wrappers around the ServiceNow Table and Aggregate APIs,
 * shared by modules that only need generic record access.
 */

const TABLE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

export interface SnConnection {
  token: string;
  headers?: Record<string, string>;
}

/** A field as returned with `sysparm_display_value=all`. */
export interface SnValue {
  value: string;
  display: string;
}

export type SnRow = Record<string, SnValue>;

function assertTableName(table: string): string {
  if (!TABLE_NAME_PATTERN.test(table)) {
    throw new Error(`Invalid ServiceNow table name "${table}"`);
  }
  return table;
}

async function snGet(
  path: string,
  params: Record<string, string>,
  connection: SnConnection,
  action: string,
): Promise<{ result: unknown; total?: number }> {
  const url = `${getInstanceUrl()}${path}?${new URLSearchParams(params)}`;
  const response = await snFetch(url, {
    headers: {
      ...connection.headers,
      Authorization: `Bearer ${connection.token}`,
      Accept: "application/json",
    },
  });
  await expectStatus(response, [200], action);
  const body = (await response.json()) as { result: unknown };
  const total = response.headers.get("x-total-count");
  return { result: body.result, total: total ? Number(total) : undefined };
}

function toValue(raw: unknown): SnValue {
  if (raw && typeof raw === "object") {
    const field = raw as { value?: unknown; display_value?: unknown };
    const value = field.value == null ? "" : String(field.value);
    const display =
      field.display_value == null ? value : String(field.display_value);
    return { value, display };
  }
  const text = raw == null ? "" : String(raw);
  return { value: text, display: text };
}

export interface QueryOptions {
  query?: string;
  fields?: string[];
  limit?: number;
  offset?: number;
}

/** Read rows of a table. `total` is the number of rows matching the query. */
export async function queryTable(
  table: string,
  options: QueryOptions,
  connection: SnConnection,
): Promise<{ rows: SnRow[]; total?: number }> {
  const params: Record<string, string> = {
    sysparm_display_value: "all",
    sysparm_exclude_reference_link: "true",
    sysparm_limit: String(options.limit ?? 50),
  };
  if (options.query) params.sysparm_query = options.query;
  if (options.fields?.length) params.sysparm_fields = options.fields.join(",");
  if (options.offset) params.sysparm_offset = String(options.offset);

  const { result, total } = await snGet(
    `/api/now/table/${encodeURIComponent(assertTableName(table))}`,
    params,
    connection,
    `read ${table}`,
  );
  const rows = (Array.isArray(result) ? result : []).map((record) =>
    Object.fromEntries(
      Object.entries(record as Record<string, unknown>).map(([name, raw]) => [
        name,
        toValue(raw),
      ]),
    ),
  );
  return { rows, total };
}

const PAGE_SIZE = 100;

/**
 * Read up to `limit` rows, following ServiceNow's offset paging internally.
 * Without a limit every matching row is read. `hasMore` tells whether rows
 * beyond the limit exist.
 */
export async function queryAllPages(
  table: string,
  options: { query?: string; fields?: string[]; limit?: number },
  connection: SnConnection,
): Promise<{ rows: SnRow[]; hasMore: boolean; total?: number }> {
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  const rows: SnRow[] = [];
  let total: number | undefined;
  let offset = 0;
  while (rows.length <= limit) {
    const page = await queryTable(
      table,
      { query: options.query, fields: options.fields, limit: PAGE_SIZE, offset },
      connection,
    );
    total = page.total ?? total;
    rows.push(...page.rows);
    offset += page.rows.length;
    if (page.rows.length < PAGE_SIZE) break;
  }
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit, total };
}

export interface AggregateGroup {
  count: number;
  /** Group-by field name -> value of this group. */
  values: Record<string, SnValue>;
}

/** Count the rows of a table, grouped by the given fields. */
export async function countGrouped(
  table: string,
  options: { query?: string; groupBy: string[] },
  connection: SnConnection,
): Promise<AggregateGroup[]> {
  const params: Record<string, string> = {
    sysparm_count: "true",
    sysparm_group_by: options.groupBy.join(","),
    sysparm_display_value: "all",
  };
  if (options.query) params.sysparm_query = options.query;

  const { result } = await snGet(
    `/api/now/stats/${encodeURIComponent(assertTableName(table))}`,
    params,
    connection,
    `count ${table} by group`,
  );
  return (Array.isArray(result) ? result : []).map((entry) => {
    const group = entry as {
      stats?: { count?: string };
      groupby_fields?: Array<{
        field: string;
        value?: unknown;
        display_value?: unknown;
      }>;
    };
    return {
      count: Number(group.stats?.count ?? 0),
      values: Object.fromEntries(
        (group.groupby_fields ?? []).map((field) => [
          field.field,
          toValue(field),
        ]),
      ),
    };
  });
}

/** Count the rows of a table that match a query. */
export async function countRows(
  table: string,
  query: string | undefined,
  connection: SnConnection,
): Promise<number> {
  const params: Record<string, string> = { sysparm_count: "true" };
  if (query) params.sysparm_query = query;
  const { result } = await snGet(
    `/api/now/stats/${encodeURIComponent(assertTableName(table))}`,
    params,
    connection,
    `count ${table}`,
  );
  const stats = (result as { stats?: { count?: string } } | undefined)?.stats;
  return Number(stats?.count ?? 0);
}

/**
 * Make a user-supplied value safe inside an encoded query: `^` separates
 * conditions, so it cannot be part of a value.
 */
export function queryValue(value: string): string {
  return value.replace(/\^/g, " ").replace(/[\r\n]+/g, " ").trim();
}

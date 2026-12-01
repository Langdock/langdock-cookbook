/**
 * Result shapes shared by every data tool. Data tools return one JSON object,
 * as text and as structured content. Errors are returned with `isError` so the
 * model sees the message and can react.
 */

type JsonObject = Record<string, unknown>;

/** Drop empty strings, nulls and empty arrays so responses stay short. */
export function withoutEmpty<T extends JsonObject>(object: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(object).filter(
      ([, value]) =>
        value !== undefined &&
        value !== null &&
        value !== "" &&
        !(Array.isArray(value) && value.length === 0),
    ),
  ) as Partial<T>;
}

export function dataResult(data: JsonObject) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

/**
 * A list response. `count`, `hasMore` and the notices come before the results
 * because a long array may not be read to its end.
 */
export function listResult(list: {
  results: unknown[];
  hasMore: boolean;
  total?: number;
  notices?: string[];
}) {
  return dataResult({
    count: list.results.length,
    ...(list.total !== undefined ? { total: list.total } : {}),
    hasMore: list.hasMore,
    ...(list.notices?.length ? { _notices: list.notices } : {}),
    results: list.results,
  });
}

export function errorResult(error: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: error instanceof Error ? error.message : String(error),
      },
    ],
    isError: true,
  };
}

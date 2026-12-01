/**
 * HTTP access to ServiceNow shared by every module: rate-limit retries and
 * one error format, `Failed to <action> (<status>): <message>`.
 */

const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 30_000;

export class ServiceNowApiError extends Error {
  constructor(
    public readonly status: number,
    action: string,
    detail: string,
  ) {
    super(`Failed to ${action} (${status}): ${detail}`);
    this.name = "ServiceNowApiError";
  }
}

/** `fetch` that waits and retries when ServiceNow answers 429. */
export async function snFetch(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  let retries = 0;
  while (true) {
    const response = await fetch(url, init);
    if (response.status !== 429 || retries >= MAX_RATE_LIMIT_RETRIES) {
      return response;
    }
    retries++;
    const retryAfterSeconds = Number.parseInt(
      response.headers.get("retry-after") ?? "",
      10,
    );
    const waitMs = Math.min(
      (retryAfterSeconds > 0 ? retryAfterSeconds : 2) * 1000,
      MAX_RETRY_WAIT_MS,
    );
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

/** Reduce a ServiceNow error body to its message. */
async function readErrorDetail(response: Response): Promise<string> {
  const body = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string; detail?: string } | string;
    };
    if (typeof parsed.error === "string") return parsed.error;
    const parts = [parsed.error?.message, parsed.error?.detail].filter(Boolean);
    if (parts.length > 0) return parts.join(" - ");
  } catch {
    // Not JSON, e.g. an HTML error page from a hibernating instance.
  }
  const text = body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return text.slice(0, 300) || response.statusText || "Unknown error";
}

/**
 * Throw unless the response has one of the expected status codes. GET expects
 * 200, POST 200 or 201, PATCH, PUT and DELETE 200 or 204.
 */
export async function expectStatus(
  response: Response,
  expected: readonly number[],
  action: string,
): Promise<void> {
  if (expected.includes(response.status)) return;
  throw new ServiceNowApiError(
    response.status,
    action,
    await readErrorDetail(response),
  );
}

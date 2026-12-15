const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const MIN_RETENTION_MS = MINUTE_MS;
export const MAX_RETENTION_MS = 365 * DAY_MS;
export const DEFAULT_RETENTION_MS = 7 * DAY_MS;
export const DEFAULT_DOWNLOAD_RETENTION_MS = 15 * MINUTE_MS;

export function parseRetentionDuration(raw: string): number {
  const match = /^([1-9]\d*)([mhd])$/i.exec(raw.trim());
  const unit = match?.[2]?.toLowerCase();
  const ms = match ? Number(match[1]) * (unit === "d" ? DAY_MS : unit === "h" ? HOUR_MS : MINUTE_MS) : NaN;
  if (!Number.isSafeInteger(ms) || ms < MIN_RETENTION_MS || ms > MAX_RETENTION_MS) {
    throw new Error("Invalid DOCUMENT_RETENTION. Set it to a whole number followed by m, h, or d, from 1m to 365d (for example 15m, 24h, or 7d), or unset it to use 7d.");
  }
  return ms;
}

export function resolveRetentionConfig(env: Record<string, string | undefined> = process.env) {
  const documentRetentionMs = env.DOCUMENT_RETENTION === undefined
    ? DEFAULT_RETENTION_MS
    : parseRetentionDuration(env.DOCUMENT_RETENTION);
  return { documentRetentionMs, downloadRetentionMs: Math.min(DEFAULT_DOWNLOAD_RETENTION_MS, documentRetentionMs) };
}

/** Use the largest exact unit, for example 24h becomes 1d. */
export function formatRetentionDuration(ms: number, style: "compact" | "long" = "compact"): string {
  const [size, short, name] = ms % DAY_MS === 0 ? [DAY_MS, "d", "day"] as const
    : ms % HOUR_MS === 0 ? [HOUR_MS, "h", "hour"] as const
    : [MINUTE_MS, "m", "minute"] as const;
  const count = ms / size;
  return style === "long" ? `${count} ${name}${count === 1 ? "" : "s"}` : `${count}${short}`;
}

/**
 * How long documents and download links are kept.
 *
 * One setting controls it: DOCUMENT_RETENTION, written as a whole number plus
 * a unit: m (minutes), h (hours) or d (days). Examples: 15m, 24h, 7d, 30d.
 * Allowed range: 1m to 365d. Default: 7d. A mistyped value stops the server
 * at startup with a clear message instead of silently using the default.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const DEFAULT_RETENTION_MS = 7 * DAY_MS;
export const MIN_RETENTION_MS = MINUTE_MS;
export const MAX_RETENTION_MS = 365 * DAY_MS;
export const DEFAULT_DOWNLOAD_RETENTION_MS = 15 * MINUTE_MS;

const UNIT_MS = { m: MINUTE_MS, h: HOUR_MS, d: DAY_MS } as const;

export interface RetentionConfig {
  documentRetentionMs: number;
  downloadRetentionMs: number;
}

/** Parse values like "15m", "24h" or "7d". Throws a readable error when the value is not usable. */
export function parseRetentionDuration(raw: string): number {
  const value = String(raw).trim().toLowerCase();
  const match = /^([1-9][0-9]*)([mhd])$/.exec(value);
  if (!match) {
    throw new Error(
      `DOCUMENT_RETENTION is set to "${String(raw).trim()}", which is not a valid duration. ` +
        `Use a whole number followed by m (minutes), h (hours) or d (days), for example 15m, 24h, 7d or 30d.`,
    );
  }
  const ms = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
  if (!Number.isSafeInteger(ms) || ms < MIN_RETENTION_MS || ms > MAX_RETENTION_MS) {
    throw new Error(
      `DOCUMENT_RETENTION is set to "${String(raw).trim()}", which is outside the allowed range. ` +
        `Choose a value between 1m and 365d.`,
    );
  }
  return ms;
}

/** Read DOCUMENT_RETENTION (default 7d). Download links last at most 15 minutes, and never longer than documents. */
export function resolveRetentionConfig(env: Record<string, string | undefined> = process.env): RetentionConfig {
  const raw = env.DOCUMENT_RETENTION;
  const documentRetentionMs = raw === undefined || raw.trim() === "" ? DEFAULT_RETENTION_MS : parseRetentionDuration(raw);
  return { documentRetentionMs, downloadRetentionMs: Math.min(DEFAULT_DOWNLOAD_RETENTION_MS, documentRetentionMs) };
}

/** Compact form, e.g. 604800000 -> "7d", 900000 -> "15m". */
export function formatRetentionDuration(ms: number): string {
  if (ms % DAY_MS === 0) return `${ms / DAY_MS}d`;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS}h`;
  return `${Math.max(1, Math.round(ms / MINUTE_MS))}m`;
}

/** Plain-language form for messages, e.g. "7 days", "15 minutes". */
export function describeRetention(ms: number): string {
  const compact = formatRetentionDuration(ms);
  const n = Number.parseInt(compact, 10);
  const unit = { m: "minute", h: "hour", d: "day" }[compact.slice(-1) as "m" | "h" | "d"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

let timer: ReturnType<typeof setInterval> | undefined;

/** Run the given cleanup functions once a minute. Does not keep the process alive. */
export function startCleanup(sweeps: Array<() => void>, intervalMs = 60_000): void {
  stopCleanup();
  timer = setInterval(() => {
    for (const sweep of sweeps) {
      try {
        sweep();
      } catch (error) {
        console.error("Cleanup failed:", error);
      }
    }
  }, intervalMs);
  timer.unref();
}

export function stopCleanup(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}

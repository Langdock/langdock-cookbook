import { z } from "zod/v4";

/**
 * Chat attachment (file) input shared by every tool that takes `file`, `files` or `images`.
 *
 * When a user attaches a file in chat, the host resolves it into `{ fileName, mimeType, base64, size? }`
 * before the call reaches us, and may add its own bookkeeping keys such as `document_id`, `id`, `url`
 * or `name`. Unlike edit operations (which are closed so typos are caught), attachment objects are
 * deliberately OPEN: unknown host-added keys are accepted and ignored, never rejected.
 * The published JSON Schema therefore uses `additionalProperties: true` for `format: "file"` objects.
 *
 * Common alias spellings (file_name, filename, name, mime_type, contentType, data, ...) and data URLs
 * are normalized so a slightly different host or model shape still works.
 */
export interface FileInput {
  fileName: string;
  mimeType: string;
  base64: string;
  size?: number;
}

const FILE_NAME_KEYS = ["fileName", "file_name", "filename", "name", "title"] as const;
const MIME_KEYS = ["mimeType", "mime_type", "mimetype", "contentType", "content_type", "type"] as const;
const DATA_KEYS = ["base64", "data", "content", "contents", "bytes", "dataUrl", "data_url"] as const;

function pick(raw: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

export function normalizeFileInput(raw: Record<string, unknown>, ctx: z.RefinementCtx): FileInput {
  let data = pick(raw, DATA_KEYS);
  let mimeType = pick(raw, MIME_KEYS);
  const dataUrl = data?.match(/^data:([^;,]*)(?:;[^,]*)?,/);
  if (data && dataUrl) {
    mimeType ??= dataUrl[1] || undefined;
    data = data.slice(dataUrl[0].length);
  }
  if (!data) {
    ctx.addIssue({
      code: "custom",
      message:
        "The attached file has no content. Reference the attachment the user added in chat so its contents are included, then try again.",
    });
    return z.NEVER;
  }
  const fileName = pick(raw, FILE_NAME_KEYS) ?? "Attachment";
  const size = typeof raw.size === "number" && Number.isFinite(raw.size) ? raw.size : undefined;
  return { fileName, mimeType: mimeType ?? "application/octet-stream", base64: data, ...(size !== undefined ? { size } : {}) };
}

const str = z.string().optional();
/** Runtime shape: open object (host keys allowed), aliases accepted; published as the canonical required trio. */
export const fileInputSchema = z
  .looseObject({ fileName: str, mimeType: str, base64: str, size: z.number().optional() })
  .meta({ format: "file", required: ["fileName", "mimeType", "base64"], additionalProperties: true })
  .transform(normalizeFileInput);

/** Published JSON Schema for hand-written contracts (src/edit-contract.ts). */
export const FILE_ITEM_JSON_SCHEMA = {
  type: "object",
  format: "file",
  additionalProperties: true,
  properties: { fileName: { type: "string" }, mimeType: { type: "string" }, base64: { type: "string" }, size: { type: "number" } },
} as const;

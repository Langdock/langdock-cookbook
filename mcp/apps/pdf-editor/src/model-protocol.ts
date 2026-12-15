import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import type { Component, PdfDoc } from "./types.ts";
import { MissingVersionError, VersionConflictError } from "./versions.ts";

/** Closed input object: published with additionalProperties:false; unknown arguments are rejected, never dropped. */
export function closed<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape);
}
/** Same, typed as a raw shape for registerAppTool (which forwards the schema object to the SDK unchanged). */
export function closedShape<T extends z.ZodRawShape>(shape: T): T {
  return z.strictObject(shape) as unknown as T;
}
/**
 * MCP annotations for every registered tool. read: no change, repeatable. write: modifies a document
 * (not idempotent). create: makes new documents or files without touching existing ones.
 */
export function toolMeta(title: string, mode: "read" | "write" | "create") {
  return {
    title,
    annotations: {
      readOnlyHint: mode === "read",
      destructiveHint: mode === "write",
      idempotentHint: mode === "read",
      openWorldHint: false,
    },
  };
}
export function componentSummary(c: Component) {
  return {
    id: c.id,
    type: c.type,
    role: c.role,
    x: c.x,
    y: c.y,
    w: c.width,
    h: c.height,
    text: c.text?.slice(0, 1000),
    replaces: c.replaces?.slice(0, 500),
    coverFor: c.coverFor,
    redact: c.redact,
    link: c.link,
    ...(c.src ? { hasImage: true, imageBytes: Buffer.byteLength(c.src.slice(c.src.indexOf(",") + 1), "base64") } : {}),
    pointCount: c.points?.length,
  };
}
export function touchupSummary(doc: PdfDoc) {
  return {
    docId: doc.id,
    mode: "touchup",
    unit: "pt",
    origin: "top-left",
    version: doc.version,
    pageCount: doc.pages.length,
    pages: doc.pages.map((p, i) => ({
      page: i + 1,
      widthPt: p.width,
      heightPt: p.height,
      components: p.components.map(componentSummary),
    })),
  };
}
export function toolFailure(error: unknown, tool = "read_pdf"): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  const versioned = error instanceof VersionConflictError || error instanceof MissingVersionError;
  const hint = versioned ? `Call ${tool} and retry with its version as baseVersion.` : "";
  return {
    isError: true,
    content: [{ type: "text", text: `${message} ${hint}`.trim() }],
    ...(versioned
      ? {
          structuredContent: {
            code: error instanceof VersionConflictError ? "version_conflict" : "missing_version",
            currentVersion: error.currentVersion,
            hint,
          },
        }
      : {}),
  };
}
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const targetKeys = new Set(["id", "docId", "name", "block", "blockName", "componentId", "lineId", "snapshotId", "uri", "other", "coverFor", "relativeTo"]);
const clean = (s: string) => s.replace(/data:image\/[^;,\s]+;base64,[A-Za-z0-9+/=]+/gi, "[image]");
// Keep complete objects and ordering in the common case. For large documents
// progressively limit nested lists and strings, never slice serialized JSON.
export function budgetToolResult(result: CallToolResult): CallToolResult {
  const content = result.content.map((p) => (p.type === "text" ? { ...p, text: clean(p.text) } : p));
  const structuredContent =
    result.structuredContent &&
    JSON.parse(JSON.stringify(result.structuredContent, (k, v) => (typeof v === "string" && !targetKeys.has(k) ? clean(v) : v)));
  const text = content.filter((p) => p.type === "text");
  if (size({ content: text, structuredContent }) < 47500) return { ...result, content, structuredContent };
  const hint = "Result shortened. Filter by page, name or query for more detail.";
  // Text may itself contain a target name. Never publish a partial line.
  let summary = "";
  for (const line of text.map((t) => t.text).join("\n").split("\n")) {
    if (size(summary + line) > 1200) break;
    summary += line + "\n";
  }
  summary += hint;
  const shortened = [{ type: "text" as const, text: summary }, ...content.filter((p) => p.type !== "text")];
  for (const cap of [200, 80, 40, 20, 10, 5, 2, 1]) {
    const compact = JSON.parse(
      JSON.stringify(structuredContent ?? {}, (k, v) =>
        Array.isArray(v)
          ? v.slice(0, cap)
          : typeof v === "string" && !targetKeys.has(k) && !/^\d+$/.test(k) && v.length > Math.max(100, cap * 8)
            ? v.slice(0, Math.max(100, cap * 8)) + "…"
            : v,
      ),
    );
    compact.truncated = true;
    if (size(compact) + size(summary) < 47000) return { ...result, content: shortened, structuredContent: compact };
  }
  return { ...result, content: shortened, structuredContent: { truncated: true, hint } };
}
export function budgeted<I>(handler: (input: I) => Promise<CallToolResult>) {
  return async (input: I) => {
    try {
      return budgetToolResult(await handler(input));
    } catch (error) {
      return budgetToolResult(toolFailure(error));
    }
  };
}

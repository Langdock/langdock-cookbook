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
  const data = { ...structuredContent, truncated: true };
  const fits = (v: unknown) => size(v) + size(summary) < 47000;
  // Text often duplicates the entire outline. Avoid dropping structured data
  // just because it was also rendered as prose.
  if (fits(data)) return { ...result, content: shortened, structuredContent: data };
  for (const key of ["availableFonts", "freeSlots", "diagnostics", "designTokens"]) {
    if (!(key in data)) continue;
    if (Array.isArray(data[key])) data[key + "Omitted"] = data[key].length;
    delete data[key];
    if (fits(data)) return { ...result, content: shortened, structuredContent: data };
  }

  const priority = new Set<string>([
    ...(data.touchedBlocks ?? []).map((b: { name: string }) => b.name),
    ...(data.recentBlockNames ?? []),
  ]);
  type Item = { name: string };
  // Pick priority entries first, then the tail, but retain original page/z order.
  const rank = new Map([...priority].map((name, index) => [name, index]));
  const blockRank = (b: Item) => rank.get(b.name) ?? Infinity;
  function select<T>(items: T[], limit: number, score: (item: T) => number) {
    if (items.length <= limit) return items;
    const ranked = items.map((item, index) => ({ index, score: score(item) }));
    ranked.sort((a, b) => a.score - b.score || b.index - a.index);
    const keep = new Set(ranked.slice(0, limit).map(r => r.index));
    return items.filter((_, i) => keep.has(i));
  }
  for (const cap of [400, 200, 120, 80, 40, 20, 10, 5, 2, 1]) {
    const compact = JSON.parse(JSON.stringify(data, (k, v) => {
      if (Array.isArray(v)) {
        if (k === "pages") return select(v, cap, page => Math.min(...(page.blocks ?? []).map(blockRank)));
        if (["blocks", "touchedBlocks", "omittedTailNames", "verify"].includes(k)) return v;
        return v.slice(0, cap);
      }
      if (Array.isArray(v?.blocks) && v.blocks.length > cap) {
        const blocks = select<Item>(v.blocks, cap, blockRank);
        const kept = new Set(blocks);
        const total = v.total ?? v.blocks.length;
        return { ...v, blocks, total, shown: blocks.length, omitted: total - blocks.length,
          omittedTailNames: v.blocks.filter((b: Item) => !kept.has(b)).slice(-3).map((b: Item) => b.name) };
      }
      if (typeof v === "string" && !targetKeys.has(k) && !/^\d+$/.test(k) && v.length > Math.max(100, cap * 8))
        return v.slice(0, Math.max(100, cap * 8)) + "…";
      return v;
    }));
    if (Array.isArray(data.pages)) compact.omittedPages = data.pages.length - compact.pages.length;
    if (fits(compact)) return { ...result, content: shortened, structuredContent: compact };
  }
  // A bulk replacement alone can exceed the wire budget. Keep complete names,
  // never partial identifiers, and explicitly report any unavoidable omissions.
  const { docId, mode, version, changed, verify, touchedBlocks } = data;
  const minimal = { docId, mode, version, changed, verify, truncated: true, hint,
    omittedPages: data.pages?.length, touchedBlocks: touchedBlocks?.slice() ?? [], omittedTouchedBlocks: 0 };
  while (minimal.touchedBlocks.length && !fits(minimal)) {
    const drop = Math.ceil(minimal.touchedBlocks.length / 4);
    minimal.touchedBlocks.splice(0, drop);
    minimal.omittedTouchedBlocks += drop;
  }
  return { ...result, content: shortened, structuredContent: fits(minimal) ? minimal : { truncated: true, hint } };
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

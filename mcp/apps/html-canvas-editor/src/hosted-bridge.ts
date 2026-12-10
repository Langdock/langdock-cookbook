import { sampleDeck } from "./sample.ts";
import type { Deck } from "./types.ts";
import { emptyDeck, emptySlide } from "./types.ts";

export type ToolResultLike = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
};

/**
 * Clean blank placeholder used in hosted MCP mode before the host delivers the
 * opening tool result. Never mounts the built-in sample deck so a delayed or
 * failed tool result never masquerades as the user's document.
 */
export function createHostedPlaceholderDeck(): Deck {
  const deck = emptyDeck("Untitled page");
  deck.mode = "free";
  deck.source = "user";
  deck.slides = [emptySlide("Page 1")];
  return deck;
}

/**
 * Choose the initial deck to mount at startup:
 * - Standalone browser page (`/canvas`): mounts the sample deck as fallback.
 * - Hosted MCP widget: mounts a clean empty placeholder until `ontoolresult` arrives.
 */
export function createInitialEditorDeck(standalone: boolean): Deck {
  return standalone ? sampleDeck() : createHostedPlaceholderDeck();
}

function isDeckObject(value: unknown): value is Deck {
  return Boolean(
    value &&
      typeof value === "object" &&
      "slides" in value &&
      Array.isArray((value as Deck).slides) &&
      (value as Deck).slides.length > 0,
  );
}

const VALID_DECK_ID = /^[a-z0-9_-]{8,64}$/i;

function normalizeDeckId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return VALID_DECK_ID.test(trimmed) ? trimmed : null;
}

function extractDeckIdFromUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.match(/\/api\/decks\/([a-z0-9_-]{8,64})(?:[/?#]|$)/i);
  return match?.[1] ? normalizeDeckId(match[1]) : null;
}

function extractDeckIdFromObject(obj: unknown, depth = 0): string | null {
  if (!obj || typeof obj !== "object" || depth > 3) return null;
  const record = obj as Record<string, unknown>;
  const direct =
    normalizeDeckId(record.deckId) ??
    normalizeDeckId((record.deck as { id?: unknown } | undefined)?.id) ??
    normalizeDeckId(record.id) ??
    extractDeckIdFromUrl(record.deckUrl);
  if (direct) return direct;
  if (record.structuredContent) {
    const nested = extractDeckIdFromObject(record.structuredContent, depth + 1);
    if (nested) return nested;
  }
  if (typeof record.excerpt === "string") {
    const fromExcerpt = extractDeckIdFromText(record.excerpt, depth + 1);
    if (fromExcerpt) return fromExcerpt;
  }
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        const fromPart = extractDeckIdFromText((part as { text: string }).text, depth + 1);
        if (fromPart) return fromPart;
      }
    }
  }
  return null;
}

function extractDeckIdFromText(text: string, depth = 0): string | null {
  if (!text || depth > 3) return null;
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const fromJson = extractDeckIdFromObject(parsed, depth + 1);
      if (fromJson) return fromJson;
    } catch {
      // Truncated JSON inside a spilled envelope; fall through to regex extraction.
    }
  }
  const patterns = [
    /\bdeckId\s*:\s*([a-z0-9_-]{8,64})\b/i,
    /\\?"deckId\\?"\s*:\s*\\?"([a-z0-9_-]{8,64})\\?"/i,
    /\/api\/decks\/([a-z0-9_-]{8,64})\b/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const id = normalizeDeckId(match?.[1]);
    if (id) return id;
  }
  return null;
}

/** Extract a full `Deck` object from an MCP tool result, if present. */
export function deckFromToolResult(result: ToolResultLike): Deck | null {
  const structured = result.structuredContent as { deck?: unknown } | Deck | undefined;
  if (isDeckObject(structured)) {
    return structured;
  }
  if (structured && typeof structured === "object" && "deck" in structured && isDeckObject(structured.deck)) {
    return structured.deck;
  }
  for (const part of result.content ?? []) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    try {
      const parsed = JSON.parse(part.text) as { deck?: unknown; structuredContent?: { deck?: unknown } } | Deck;
      if (isDeckObject(parsed)) return parsed;
      if (parsed && typeof parsed === "object" && "deck" in parsed && isDeckObject(parsed.deck)) {
        return parsed.deck;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        "structuredContent" in parsed &&
        parsed.structuredContent &&
        typeof parsed.structuredContent === "object" &&
        isDeckObject(parsed.structuredContent.deck)
      ) {
        return parsed.structuredContent.deck;
      }
    } catch {
      // plain text or truncated excerpt
    }
  }
  return null;
}

/**
 * Extract a `deckId` from an MCP tool result even when `structuredContent.deck`
 * was omitted or the host replaced a large payload with a spilled/truncated
 * `{ excerpt, spilled: true }` envelope.
 */
export function deckIdFromToolResult(result: ToolResultLike): string | null {
  if (typeof result.structuredContent === "string") {
    const fromStr = extractDeckIdFromText(result.structuredContent);
    if (fromStr) return fromStr;
  } else {
    const fromStructured = extractDeckIdFromObject(result.structuredContent);
    if (fromStructured) return fromStructured;
  }
  for (const part of result.content ?? []) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    const id = extractDeckIdFromText(part.text);
    if (id) return id;
  }
  return null;
}

function normalizeDeckUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return /\/api\/decks\/[a-z0-9_-]{8,64}(?:[/?#]|$)/i.test(trimmed) ? trimmed : null;
}

/** Extract an explicit `deckUrl` (`https://.../api/decks/:id`) if present in a tool result. */
export function deckUrlFromToolResult(result: ToolResultLike): string | null {
  const structured = result.structuredContent as { deckUrl?: unknown } | undefined;
  const direct = normalizeDeckUrl(structured?.deckUrl);
  if (direct) return direct;
  for (const part of result.content ?? []) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    const trimmed = part.text.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as { deckUrl?: unknown; structuredContent?: { deckUrl?: unknown } };
        const fromJson = normalizeDeckUrl(parsed.deckUrl) ?? normalizeDeckUrl(parsed.structuredContent?.deckUrl);
        if (fromJson) return fromJson;
      } catch {
        // ignore truncated JSON
      }
    }
    const match = part.text.match(/https?:\/\/[^\s"'\\]+\/api\/decks\/[a-z0-9_-]{8,64}/i);
    const fromRegex = normalizeDeckUrl(match?.[0]);
    if (fromRegex) return fromRegex;
  }
  return null;
}

export type SaveHostedResult = {
  deck: Deck | null;
  deckId?: string;
  revision?: number;
  transport: "http" | "mcp-tool";
};

/**
 * Persist edits in hosted MCP mode:
 * 1. Prefer direct HTTP `PUT /api/decks/:id` when `serverBase` and `deck.id` are known
 *    (avoids host tool-input size caps on decks with inline images).
 * 2. If the direct HTTP `PUT` fails for any reason (e.g. network or proxy restriction)
 *    and the MCP host bridge is connected, fall back automatically to the `save_deck` MCP tool.
 */
export async function saveHostedDeck(options: {
  deck: Deck;
  serverBase: string;
  hostConnected: boolean;
  putDeck: (deck: Deck) => Promise<Deck>;
  callSaveTool: (deck: Deck) => Promise<ToolResultLike>;
}): Promise<SaveHostedResult> {
  const { deck, serverBase, hostConnected, putDeck, callSaveTool } = options;
  let httpError: unknown = null;

  if (serverBase && deck.id) {
    try {
      const saved = await putDeck(deck);
      return {
        deck: saved,
        deckId: saved.id,
        revision: saved.revision,
        transport: "http",
      };
    } catch (error) {
      httpError = error;
      if (!hostConnected) {
        throw error;
      }
    }
  }

  try {
    const result = await callSaveTool(deck);
    if (result.isError) {
      const text = result.content?.find((part) => part.type === "text" && typeof part.text === "string")?.text;
      throw new Error(text || "Could not save changes");
    }
    const savedDeck = deckFromToolResult(result);
    const structured = result.structuredContent as { deckId?: unknown; revision?: unknown } | undefined;
    const deckId = savedDeck?.id ?? deckIdFromToolResult(result) ?? deck.id;
    const revision =
      savedDeck?.revision ?? (typeof structured?.revision === "number" ? structured.revision : deck.revision);
    return { deck: savedDeck, deckId, revision, transport: "mcp-tool" };
  } catch (toolError) {
    if (httpError && !hostConnected) throw httpError;
    throw toolError;
  }
}

export type ResolveHostedDeckOutcome =
  | { status: "loaded"; deck: Deck }
  | { status: "error"; message: string; deckId?: string }
  | { status: "missing"; deckId?: string; deckUrl?: string };

/**
 * Resolve the deck to display from an MCP `ontoolresult` payload.
 * Uses `structuredContent.deck` when present, and falls back to loading by `deckId`
 * (direct HTTP GET first, then `read_canvas` MCP tool) if the host omitted or
 * offloaded the deck payload.
 */
export async function resolveHostedDeckFromToolResult(options: {
  result: ToolResultLike;
  serverBase: string;
  hostConnected: boolean;
  fallbackDeckId?: string | null;
  fetchDeckById: (deckId: string, deckUrl?: string) => Promise<Deck | null>;
  callReadCanvasTool: (deckId: string) => Promise<ToolResultLike>;
}): Promise<ResolveHostedDeckOutcome> {
  const { result, serverBase, hostConnected, fallbackDeckId, fetchDeckById, callReadCanvasTool } = options;
  const extractedDeckId = deckIdFromToolResult(result) ?? normalizeDeckId(fallbackDeckId) ?? undefined;

  if (result.isError) {
    const text = result.content?.find((part) => part.type === "text" && typeof part.text === "string")?.text?.trim();
    return { status: "error", message: text || "Could not open this page.", deckId: extractedDeckId };
  }

  const direct = deckFromToolResult(result);
  if (direct) {
    return { status: "loaded", deck: direct };
  }

  const deckId = extractedDeckId;
  if (!deckId) {
    return { status: "missing" };
  }

  const deckUrl = deckUrlFromToolResult(result) ?? undefined;
  if (serverBase || deckUrl) {
    try {
      const fetched = await fetchDeckById(deckId, deckUrl);
      if (fetched) return { status: "loaded", deck: fetched };
    } catch {
      // fall through to read_canvas MCP tool
    }
  }

  if (hostConnected) {
    try {
      const readResult = await callReadCanvasTool(deckId);
      if (!readResult.isError) {
        const fromRead = deckFromToolResult(readResult);
        if (fromRead) return { status: "loaded", deck: fromRead };
      }
    } catch {
      // ignore and return missing
    }
  }

  return { status: "missing", deckId, deckUrl };
}

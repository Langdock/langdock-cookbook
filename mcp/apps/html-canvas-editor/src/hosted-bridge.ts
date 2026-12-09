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

/** Extract a full `Deck` object from an MCP tool result, if present. */
export function deckFromToolResult(result: ToolResultLike): Deck | null {
  const structured = result.structuredContent as { deck?: unknown } | Deck | undefined;
  if (isDeckObject(structured)) {
    return structured;
  }
  if (structured && typeof structured === "object" && "deck" in structured && isDeckObject(structured.deck)) {
    return structured.deck;
  }
  const text = result.content?.find((part) => part.type === "text" && typeof part.text === "string")?.text;
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { deck?: unknown } | Deck;
    if (isDeckObject(parsed)) return parsed;
    if (parsed && typeof parsed === "object" && "deck" in parsed && isDeckObject(parsed.deck)) {
      return parsed.deck;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Extract a `deckId` from an MCP tool result even when `structuredContent.deck`
 * was omitted or truncated by the host.
 */
export function deckIdFromToolResult(result: ToolResultLike): string | null {
  const structured = result.structuredContent as
    | { deckId?: unknown; id?: unknown; deck?: { id?: unknown } }
    | undefined;
  if (structured && typeof structured === "object") {
    if (typeof structured.deckId === "string" && structured.deckId.trim()) return structured.deckId.trim();
    if (typeof structured.deck?.id === "string" && structured.deck.id.trim()) return structured.deck.id.trim();
    if (typeof structured.id === "string" && structured.id.trim()) return structured.id.trim();
  }
  for (const part of result.content ?? []) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    const match = part.text.match(/\bdeckId\s*:\s*([a-z0-9_-]{8,64})\b/i);
    if (match?.[1]) return match[1];
  }
  return null;
}

export type SaveHostedResult = {
  deck: Deck | null;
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
      return { deck: saved, transport: "http" };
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
    return { deck: deckFromToolResult(result), transport: "mcp-tool" };
  } catch (toolError) {
    if (httpError && !hostConnected) throw httpError;
    throw toolError;
  }
}

export type ResolveHostedDeckOutcome =
  | { status: "loaded"; deck: Deck }
  | { status: "error"; message: string }
  | { status: "missing"; deckId?: string };

/**
 * Resolve the deck to display from an MCP `ontoolresult` payload.
 * Uses `structuredContent.deck` when present, and falls back to loading by `deckId`
 * (direct HTTP GET first, then `read_canvas` MCP tool) if the host omitted the deck payload.
 */
export async function resolveHostedDeckFromToolResult(options: {
  result: ToolResultLike;
  serverBase: string;
  hostConnected: boolean;
  fetchDeckById: (deckId: string) => Promise<Deck | null>;
  callReadCanvasTool: (deckId: string) => Promise<ToolResultLike>;
}): Promise<ResolveHostedDeckOutcome> {
  const { result, serverBase, hostConnected, fetchDeckById, callReadCanvasTool } = options;
  if (result.isError) {
    const text = result.content?.find((part) => part.type === "text" && typeof part.text === "string")?.text?.trim();
    return { status: "error", message: text || "Could not open this page." };
  }

  const direct = deckFromToolResult(result);
  if (direct) {
    return { status: "loaded", deck: direct };
  }

  const deckId = deckIdFromToolResult(result);
  if (!deckId) {
    return { status: "missing" };
  }

  if (serverBase) {
    try {
      const fetched = await fetchDeckById(deckId);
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

  return { status: "missing", deckId };
}

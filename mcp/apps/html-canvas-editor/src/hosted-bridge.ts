import { CanvasUnavailableError, isCanvasUnavailableCode } from "./canvas-unavailable.ts";
import { sampleDeck } from "./sample.ts";
import {
  buildCanvasOutline,
  selectionDetails,
  type CanvasOutline,
  type CanvasViewport,
  type LayoutState,
} from "./canvas-outline.ts";
import { emptyDeck, emptySlide, type Deck, type Slide, type SlideComponent } from "./types.ts";

export type ToolResultLike = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
};

export class HttpRevisionConflictError extends Error {
  readonly code = "revision_conflict" as const;
  readonly status = 409 as const;
  readonly currentRevision: number;
  readonly deck: Deck;

  constructor(currentRevision: number, deck: Deck) {
    super(`Revision conflict: server is at revision ${currentRevision}`);
    this.name = "HttpRevisionConflictError";
    this.currentRevision = currentRevision;
    this.deck = deck;
  }
}

export type MergeConflict = {
  scope: "component" | "slide" | "deck";
  /** Component id (component scope) or slide id (slide scope). */
  id?: string;
  slideId?: string;
  /** Fields where both sides changed differently; "*" means a whole layer or page. */
  fields: string[];
  /** What happened to the local change: remote kept, or the page/layer was removed on one side. */
  reason: "both_changed" | "removed_remotely" | "changed_remotely";
};

export type ThreeWayMergeResult = {
  deck: Deck;
  preservedLocalIds: string[];
  conflictedIds: string[];
  conflicts: MergeConflict[];
  hasPreservedLocalChanges: boolean;
};

/** Plain-language status for a merge; no revision/merge jargon. */
export function mergeStatusMessage(merged: Pick<ThreeWayMergeResult, "conflicts">, fallback: string): string {
  if (merged.conflicts.length === 0) return fallback;
  return "Brought in the latest changes. Some of your edits overlapped — press Undo to get your version back.";
}

function componentsEqual(a: SlideComponent | undefined, b: SlideComponent | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function findMatchingSlide(slides: Slide[] | undefined, target: Slide, index: number): Slide | undefined {
  if (!slides?.length) return undefined;
  const byId = slides.find((s) => s.id === target.id);
  if (byId) return byId;
  if (slides.length === 1 && index === 0) return slides[0];
  return undefined;
}

/** Identify component IDs that differ between `baseDeck` and `currentDeck`. */
export function diffDirtyComponentIds(baseDeck: Deck | null | undefined, currentDeck: Deck): Set<string> {
  const dirty = new Set<string>();
  if (!baseDeck) return dirty;
  for (let i = 0; i < currentDeck.slides.length; i++) {
    const currSlide = currentDeck.slides[i]!;
    const baseSlide = findMatchingSlide(baseDeck.slides, currSlide, i);
    if (!baseSlide) {
      for (const comp of currSlide.components) dirty.add(comp.id);
      continue;
    }
    const baseMap = new Map(baseSlide.components.map((c) => [c.id, c]));
    const currMap = new Map(currSlide.components.map((c) => [c.id, c]));
    for (const [id, comp] of currMap) {
      if (!componentsEqual(comp, baseMap.get(id))) dirty.add(id);
    }
    for (const id of baseMap.keys()) {
      if (!currMap.has(id)) dirty.add(id);
    }
  }
  return dirty;
}

const DECK_FIELDS_NOT_MERGED = new Set(["slides", "id", "revision", "source", "updatedAt", "rawHtml", "layoutState"]);
const SLIDE_FIELDS_NOT_MERGED = new Set(["components", "id"]);

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Field-by-field 3-way merge of two plain objects onto a clone of `remote`.
 * A change made on one side only is taken; both sides changing the same field
 * differently keeps remote and reports the field.
 */
function mergeFields<T extends Record<string, unknown>>(
  base: T | undefined,
  local: T,
  remote: T,
  skip: ReadonlySet<string>,
): { value: T; preserved: boolean; conflictFields: string[] } {
  const value = structuredClone(remote);
  let preserved = false;
  const conflictFields: string[] = [];
  if (!base) return { value, preserved, conflictFields };
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  for (const key of keys) {
    if (skip.has(key)) continue;
    const b = base[key];
    const l = local[key];
    const r = remote[key];
    const localChanged = !valuesEqual(l, b);
    if (!localChanged) continue;
    if (!valuesEqual(r, b)) {
      if (!valuesEqual(l, r)) conflictFields.push(key);
      continue;
    }
    if (l === undefined) delete (value as Record<string, unknown>)[key];
    else (value as Record<string, unknown>)[key] = structuredClone(l);
    preserved = true;
  }
  return { value, preserved, conflictFields };
}

/**
 * 3-way merge of unsaved local edits onto a newer remote deck, down to single fields:
 * - Decks: title, size and other deck-wide settings merge per field.
 * - Pages: background/size/notes merge per field; added, removed and reordered pages are kept
 *   unless the other side also touched them (then the remote version wins and it is reported).
 * - Layers: if the user moved a layer and the assistant restyled it, BOTH changes survive.
 *   Only the very same field changed differently on both sides goes to remote (`conflicts`).
 * - Always keeps remote's authoritative revision, updatedAt, source, and newly inserted layers.
 * Without a base deck the merge falls back to `dirtyComponentIds`.
 */
export function mergeDecksThreeWay(params: {
  baseDeck?: Deck | null;
  localDeck: Deck;
  remoteDeck: Deck;
  dirtyComponentIds?: ReadonlySet<string>;
}): ThreeWayMergeResult {
  const { baseDeck, localDeck, remoteDeck, dirtyComponentIds } = params;
  const preservedLocalIds = new Set<string>();
  const conflicts: MergeConflict[] = [];
  let hasPreservedLocalChanges = false;
  const base = baseDeck ?? undefined;
  const isDirty = (id: string) => Boolean(dirtyComponentIds?.has(id));

  if (!base && !(dirtyComponentIds && dirtyComponentIds.size > 0)) {
    return {
      deck: structuredClone(remoteDeck),
      preservedLocalIds: [],
      conflictedIds: [],
      conflicts: [],
      hasPreservedLocalChanges: false,
    };
  }

  // Deck-wide fields.
  const deckFields = mergeFields(
    base as Record<string, unknown> | undefined,
    localDeck as unknown as Record<string, unknown>,
    remoteDeck as unknown as Record<string, unknown>,
    DECK_FIELDS_NOT_MERGED,
  );
  if (deckFields.preserved) hasPreservedLocalChanges = true;
  if (deckFields.conflictFields.length) {
    conflicts.push({ scope: "deck", fields: deckFields.conflictFields, reason: "both_changed" });
  }

  const matchPair = (list: Slide[] | undefined, slide: Slide, index: number, otherLength: number) => {
    if (!list?.length) return undefined;
    const byId = list.find((s) => s.id === slide.id);
    if (byId) return byId;
    if (list.length === 1 && otherLength === 1 && index === 0) return list[0];
    return undefined;
  };

  const mergeSlide = (remoteSlide: Slide, localSlide: Slide, baseSlide: Slide | undefined): Slide => {
    const props = mergeFields(
      baseSlide as unknown as Record<string, unknown> | undefined,
      localSlide as unknown as Record<string, unknown>,
      remoteSlide as unknown as Record<string, unknown>,
      SLIDE_FIELDS_NOT_MERGED,
    );
    if (props.preserved) hasPreservedLocalChanges = true;
    if (props.conflictFields.length) {
      conflicts.push({ scope: "slide", id: remoteSlide.id, fields: props.conflictFields, reason: "both_changed" });
    }

    const baseMap = new Map((baseSlide?.components ?? []).map((c) => [c.id, c]));
    const localMap = new Map(localSlide.components.map((c) => [c.id, c]));
    const remoteMap = new Map(remoteSlide.components.map((c) => [c.id, c]));
    const nextComponents: SlideComponent[] = [];

    // Walk remote order first so assistant z-order & new insertions stay intact.
    for (const remoteComp of remoteSlide.components) {
      const id = remoteComp.id;
      const localComp = localMap.get(id);
      const baseComp = baseMap.get(id);
      if (!baseSlide) {
        if (localComp && isDirty(id)) {
          nextComponents.push(structuredClone(localComp));
          preservedLocalIds.add(id);
          hasPreservedLocalChanges = true;
        } else {
          nextComponents.push(structuredClone(remoteComp));
        }
        continue;
      }
      if (!baseComp) {
        nextComponents.push(structuredClone(remoteComp));
        if (localComp && !componentsEqual(localComp, remoteComp)) {
          conflicts.push({ scope: "component", id, slideId: remoteSlide.id, fields: ["*"], reason: "both_changed" });
        }
        continue;
      }
      if (!localComp) {
        // User deleted the layer.
        if (componentsEqual(remoteComp, baseComp)) {
          preservedLocalIds.add(id);
          hasPreservedLocalChanges = true;
        } else {
          nextComponents.push(structuredClone(remoteComp));
          conflicts.push({ scope: "component", id, slideId: remoteSlide.id, fields: ["*"], reason: "changed_remotely" });
        }
        continue;
      }
      const fields = mergeFields(
        baseComp as unknown as Record<string, unknown>,
        localComp as unknown as Record<string, unknown>,
        remoteComp as unknown as Record<string, unknown>,
        new Set(["id"]),
      );
      nextComponents.push(fields.value as unknown as SlideComponent);
      if (fields.preserved) {
        preservedLocalIds.add(id);
        hasPreservedLocalChanges = true;
      }
      if (fields.conflictFields.length) {
        conflicts.push({ scope: "component", id, slideId: remoteSlide.id, fields: fields.conflictFields, reason: "both_changed" });
      }
    }

    // Layers deleted remotely that the user edited, and layers the user added.
    for (const localComp of localSlide.components) {
      const id = localComp.id;
      if (remoteMap.has(id)) continue;
      const baseComp = baseMap.get(id);
      if (baseSlide && baseComp) {
        if (!componentsEqual(localComp, baseComp)) {
          conflicts.push({ scope: "component", id, slideId: remoteSlide.id, fields: ["*"], reason: "removed_remotely" });
        }
        continue;
      }
      const isUserAddition = baseSlide ? true : isDirty(id);
      if (isUserAddition) {
        nextComponents.push(structuredClone(localComp));
        preservedLocalIds.add(id);
        hasPreservedLocalChanges = true;
      }
    }

    return { ...(props.value as unknown as Slide), components: nextComponents };
  };

  const remoteSlides = remoteDeck.slides;
  const localSlides = localDeck.slides;
  const baseSlides = base?.slides;
  const matchedLocal = new Set<Slide>();
  const mergedRemote: Array<{ slide: Slide; remoteSlide: Slide; localSlide?: Slide }> = [];

  remoteSlides.forEach((remoteSlide, index) => {
    const localSlide = matchPair(localSlides, remoteSlide, index, remoteSlides.length);
    const baseSlide = matchPair(baseSlides, remoteSlide, index, localSlides.length);
    if (!localSlide) {
      if (baseSlide) {
        if (slidesEqual(remoteSlide, baseSlide)) {
          // Deleted locally, untouched remotely: stays deleted.
          hasPreservedLocalChanges = true;
          return;
        }
        conflicts.push({ scope: "slide", id: remoteSlide.id, fields: ["*"], reason: "changed_remotely" });
      }
      mergedRemote.push({ slide: structuredClone(remoteSlide), remoteSlide });
      return;
    }
    matchedLocal.add(localSlide);
    mergedRemote.push({ slide: mergeSlide(remoteSlide, localSlide, baseSlide), remoteSlide, localSlide });
  });

  // Local-only slides: added by the user (keep) or deleted remotely (drop; report when edited).
  const localOnly = localSlides.filter((slide) => !matchedLocal.has(slide));
  const added = new Set<Slide>();
  localOnly.forEach((slide) => {
    const baseSlide = baseSlides?.find((candidate) => candidate.id === slide.id);
    if (baseSlide) {
      if (!slidesEqual(slide, baseSlide)) {
        conflicts.push({ scope: "slide", id: slide.id, fields: ["*"], reason: "removed_remotely" });
      }
      return;
    }
    if (base || [...slide.components].some((c) => isDirty(c.id))) added.add(slide);
  });

  // Order: follow the user's order only when only the user reordered.
  let ordered = mergedRemote;
  if (base) {
    const common = mergedRemote.filter((entry) => entry.localSlide).map((entry) => entry.slide.id);
    const orderOf = (list: Slide[]) => list.map((s) => s.id).filter((id) => common.includes(id));
    const baseOrder = orderOf(base.slides);
    const localOrder = orderOf(localSlides);
    const remoteOrder = orderOf(remoteSlides);
    const sameSet = baseOrder.length === common.length;
    if (sameSet && !valuesEqual(localOrder, baseOrder) && valuesEqual(remoteOrder, baseOrder)) {
      const rank = new Map(localOrder.map((id, i) => [id, i]));
      const matched = mergedRemote.filter((entry) => entry.localSlide).sort((a, b) => rank.get(a.slide.id)! - rank.get(b.slide.id)!);
      let cursor = 0;
      ordered = mergedRemote.map((entry) => (entry.localSlide ? matched[cursor++]! : entry));
      hasPreservedLocalChanges = true;
    }
  }
  const mergedSlides = ordered.map((entry) => entry.slide);
  localSlides.forEach((slide, index) => {
    if (!added.has(slide)) return;
    const clone = structuredClone(slide);
    for (const c of clone.components) preservedLocalIds.add(c.id);
    // Insert after the closest earlier local slide that survived.
    let insertAt = 0;
    for (let i = index - 1; i >= 0; i--) {
      const prev = localSlides[i]!;
      const entry = ordered.find((candidate) => candidate.localSlide === prev);
      const prevId = entry ? entry.slide.id : added.has(prev) ? prev.id : undefined;
      const position = prevId === undefined ? -1 : mergedSlides.findIndex((candidate) => candidate.id === prevId);
      if (position >= 0) {
        insertAt = position + 1;
        break;
      }
    }
    mergedSlides.splice(insertAt, 0, clone);
    hasPreservedLocalChanges = true;
  });

  if (mergedSlides.length === 0) mergedSlides.push(structuredClone(remoteSlides[0] ?? localSlides[0]!));

  const mergedDeck: Deck = {
    ...(deckFields.value as unknown as Deck),
    slides: mergedSlides,
  };

  const conflictedIds = conflicts.filter((c) => c.scope === "component" && c.id).map((c) => c.id!);
  return {
    deck: mergedDeck,
    preservedLocalIds: [...preservedLocalIds],
    conflictedIds: [...new Set(conflictedIds)],
    conflicts,
    hasPreservedLocalChanges,
  };
}

function slidesEqual(a: Slide, b: Slide): boolean {
  return valuesEqual(a, b);
}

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
 * 2. Revision conflicts (`HttpRevisionConflictError` / 409) are re-thrown directly so
 *    the caller performs a 3-way merge + retry instead of blindly clobbering via `save_deck`.
 * 3. If the direct HTTP `PUT` fails for a transport/network reason and the MCP host bridge
 *    is connected, fall back automatically to the `save_deck` MCP tool.
 */
export async function saveHostedDeck(options: {
  deck: Deck;
  expectedRevision?: number;
  serverBase: string;
  hostConnected: boolean;
  putDeck: (deck: Deck, expectedRevision?: number) => Promise<Deck>;
  callSaveTool: (deck: Deck, expectedRevision?: number) => Promise<ToolResultLike>;
  /** Loads the latest stored deck; used when the server asks for a fresh revision without sending the deck. */
  loadLatestDeck?: (deckId: string) => Promise<Deck | null>;
}): Promise<SaveHostedResult> {
  const { deck, expectedRevision, serverBase, hostConnected, putDeck, callSaveTool, loadLatestDeck } = options;
  let httpError: unknown = null;

  if (serverBase && deck.id) {
    try {
      const saved = await putDeck(deck, expectedRevision);
      return {
        deck: saved,
        deckId: saved.id,
        revision: saved.revision,
        transport: "http",
      };
    } catch (error) {
      if (error instanceof HttpRevisionConflictError || error instanceof CanvasUnavailableError) {
        throw error;
      }
      httpError = error;
      if (!hostConnected) {
        throw error;
      }
    }
  }

  try {
    const result = await callSaveTool(deck, expectedRevision);
    if (result.isError) {
      const structured = result.structuredContent as
        | { code?: unknown; error?: unknown; currentRevision?: unknown; deck?: unknown }
        | undefined;
      const kind = structured?.code ?? structured?.error;
      if (isCanvasUnavailableCode(kind)) throw new CanvasUnavailableError(kind);
      if ((kind === "revision_conflict" || kind === "revision_required") && typeof structured?.currentRevision === "number") {
        const latest = isDeckObject(structured.deck)
          ? structured.deck
          : deck.id && loadLatestDeck
            ? await loadLatestDeck(deck.id)
            : null;
        if (latest) throw new HttpRevisionConflictError(structured.currentRevision, latest);
      }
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

export type LiveCanvasContextOptions = {
  viewport?: CanvasViewport;
  layoutState?: LayoutState;
  limit?: number;
};

export type LiveCanvasContext = CanvasOutline & {
  deckId?: string;
  title: string;
  revision: number;
  source: Deck["source"];
  updatedAt: string;
  mode: NonNullable<Deck["mode"]>;
  pages: number;
  page: { width: number; height: number };
  activeSlideIndex: number;
  slideCount: number;
  selectedIds: string[];
  selected: Array<ReturnType<typeof selectionDetails>>;
  selectionCount: number;
  hint: string;
};

/** Send balanced, viewport- and token-aware current-page landmarks, never dead pre-flatten IDs. */
export function liveCanvasContext(
  deck: Deck,
  slideIndex: number,
  selection: string[],
  options: LiveCanvasContextOptions = {},
): LiveCanvasContext {
  const layoutState: LayoutState = options.layoutState ?? "ready";
  const safeIndex = Math.max(0, Math.min(slideIndex, deck.slides.length - 1));
  const slide = deck.slides[safeIndex]!;
  const selectedIds = layoutState === "provisional" ? [] : selection.slice(-32);
  const outline = buildCanvasOutline(deck, {
    slideIndex: safeIndex,
    selectedIds,
    viewport: options.viewport,
    layoutState,
    limit: options.limit ?? 24,
  });
  const byId = new Map(slide.components.map((c) => [c.id, c]));
  const selected =
    layoutState === "provisional"
      ? []
      : selectedIds.slice(-12).flatMap((id) => {
          const layer = byId.get(id);
          return layer ? [selectionDetails(layer)] : [];
        });
  const revision = deck.revision ?? 1;
  const hint =
    layoutState === "provisional"
      ? "Layout measurement is finalizing in the browser. Wait for layoutState=\"ready\" before patching element IDs."
      : `Call patch_canvas directly with these IDs, deckId and expectedRevision=${revision} in one batch.`;

  return {
    deckId: deck.id,
    title: deck.title.slice(0, 150),
    revision,
    source: deck.source,
    updatedAt: deck.updatedAt,
    mode: deck.mode ?? "free",
    ...outline,
    pages: deck.slides.length,
    page: { width: outline.width, height: outline.height },
    activeSlideIndex: safeIndex,
    slideCount: deck.slides.length,
    selectedIds,
    selected,
    selectionCount: layoutState === "provisional" ? 0 : selection.length,
    hint,
  };
}

/**
 * Compact plain-text summary for text-only MCP hosts.
 * Avoids duplicating the full structured JSON while preserving full parity:
 * deckId, revision, layoutState, selection, viewport, ALL section headings,
 * design tokens, free vertical slots, and explicit truncation counts.
 */
export function formatCanvasContextText(context: LiveCanvasContext): string {
  const header = `Canvas "${context.title}" | deckId=${context.deckId ?? "unsaved"} | revision=${context.revision} | layoutState=${context.layoutState} | mode=${context.mode} | page=${context.page.width}x${context.page.height} (slide ${context.activeSlideIndex + 1}/${context.slideCount})`;
  if (context.layoutState === "provisional") {
    return `${header}\nStatus: provisional layout (${context.visibleCount} unmeasured layers) — do not patch IDs yet.\n${context.hint}`;
  }

  const lines: string[] = [header];

  if (context.selectionCount > 0) {
    const summary = context.selected
      .slice(0, 4)
      .map((s) => `${s.id}@(${s.bounds.x},${s.bounds.y} ${s.bounds.w}x${s.bounds.h})${s.text ? ` "${s.text.slice(0, 36)}"` : ""}`)
      .join("; ");
    lines.push(`Selection (${context.selectionCount}): [${context.selectedIds.join(", ")}]${summary ? ` — ${summary}` : ""}`);
  } else {
    lines.push("Selection (0): none");
  }

  if (context.viewport) {
    lines.push(`Viewport Y: ${context.viewport.yStart}..${context.viewport.yEnd}`);
  }

  if (context.sections.length > 0) {
    const secText = context.sections
      .map((s) => `[${s.id}] "${s.label}" (y=${s.y}..${s.endY})`)
      .join(" | ");
    lines.push(`Sections (${context.sections.length}): ${secText}`);
  }

  const dt = context.designTokens;
  const tokenParts: string[] = [];
  if (dt.backgrounds.length) tokenParts.push(`bg=${dt.backgrounds.slice(0, 3).join(",")}`);
  if (dt.accents.length) tokenParts.push(`accent=${dt.accents.slice(0, 3).join(",")}`);
  if (dt.textColors.length) tokenParts.push(`text=${dt.textColors.slice(0, 3).join(",")}`);
  if (dt.headingFont) tokenParts.push(`heading=${dt.headingFont.family} ${dt.headingFont.size}px`);
  if (dt.bodyFont) tokenParts.push(`body=${dt.bodyFont.family} ${dt.bodyFont.size}px`);
  if (tokenParts.length > 0) {
    lines.push(`Design tokens: ${tokenParts.join(" | ")}`);
  }

  if (context.freeSlots.length > 0) {
    lines.push(`Open gaps: ${context.freeSlots.map((g) => `y=${g.y} (h=${g.height})`).join(", ")}`);
  }

  const landmarkPreview = context.landmarks
    .slice(0, 12)
    .map((l) => `[${l.id}] ${l.role} "${l.label}" @${l.x},${l.y}`)
    .join("; ");
  const truncNote =
    context.omittedCount > 0
      ? ` (+${context.omittedCount} of ${context.visibleCount} layers omitted; use read_canvas for more)`
      : ` (${context.visibleCount} visible layers total)`;
  lines.push(`Landmarks (${context.landmarks.length}): ${landmarkPreview}${truncNote}`);
  lines.push(context.hint);

  return lines.join("\n");
}

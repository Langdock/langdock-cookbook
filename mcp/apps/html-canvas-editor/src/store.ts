import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CanvasUnavailableError } from "./canvas-unavailable.ts";
import { resolveRetentionConfig } from "./retention.ts";
import { htmlToDeck } from "./html.ts";
import { pptxToDeck } from "./pptx-import.ts";
import { sampleDeck } from "./sample.ts";
import type { CanvasMode, Deck, DeckSource } from "./types.ts";
import { SLIDE_HEIGHT, SLIDE_WIDTH, deckHasUnmeasuredLayout, emptyDeck, emptySlide } from "./types.ts";

/**
 * Deck storage keyed by deck id.
 *
 * MCP hosts call this server statelessly and send no
 * per-conversation identity, so the only safe scope is the deck id that the
 * opening tool call mints and returns. Everything else is looked up by id;
 * there is deliberately no "current deck".
 */

export const retentionConfig = resolveRetentionConfig();
const { documentRetentionMs, downloadRetentionMs } = retentionConfig;
const MAX_DECKS = 500;
const MAX_SNAPSHOTS = 200;
export const MAX_REVISION_HISTORY = 20;

export type SaveDeckOptions = {
  source?: DeckSource;
  expectedRevision?: number;
  /** Identifies the editor session that wrote this version, so it can recognise its own echo. */
  clientId?: string;
  /** Reject the write when the deck already exists and no `expectedRevision` was supplied. */
  requireRevision?: boolean;
};

export type DeckChange = { clientId?: string };

export type RevisionHistoryEntry = {
  revision: number;
  updatedAt: string;
  source: DeckSource;
};

type RevisionSnapshot = RevisionHistoryEntry & {
  deck: Deck;
};

export type RollbackOptions = {
  expectedRevision: number;
  targetRevision?: number;
  source?: DeckSource;
};

export class RevisionConflictError extends Error {
  readonly code = "revision_conflict" as const;
  readonly deckId: string;
  readonly expectedRevision: number;
  readonly currentRevision: number;
  readonly deck: Deck;

  constructor(deckId: string, expectedRevision: number, current: Deck) {
    const currentRevision = current.revision ?? 1;
    super(`Revision conflict for deck ${deckId}: expected ${expectedRevision}, current is ${currentRevision}`);
    this.name = "RevisionConflictError";
    this.deckId = deckId;
    this.expectedRevision = expectedRevision;
    this.currentRevision = currentRevision;
    this.deck = structuredClone(current);
  }
}

export class RevisionRequiredError extends Error {
  readonly code = "revision_required" as const;
  readonly deckId: string;
  readonly currentRevision: number;

  constructor(deckId: string, currentRevision: number) {
    super(`Saving deck ${deckId} needs expectedRevision (current is ${currentRevision}); read the canvas first`);
    this.name = "RevisionRequiredError";
    this.deckId = deckId;
    this.currentRevision = currentRevision;
  }
}

export class RollbackUnavailableError extends Error {
  readonly code = "rollback_unavailable" as const;
  readonly deckId: string;
  readonly targetRevision?: number;
  readonly availableRevisions: number[];

  constructor(deckId: string, targetRevision: number | undefined, availableRevisions: number[], message?: string) {
    super(
      message ??
        `Cannot roll back deck ${deckId} to revision ${targetRevision ?? "previous"} (available: ${availableRevisions.join(", ") || "none"})`,
    );
    this.name = "RollbackUnavailableError";
    this.deckId = deckId;
    this.targetRevision = targetRevision;
    this.availableRevisions = availableRevisions;
  }
}

type Entry<T> = { value: T; expires: number };
type DeckEntry = Entry<Deck> & { lastSavedAt: number };
type DeckListener = (deck: Deck, change: DeckChange) => void;

type PdfHtmlSnapshot = { html: string; title: string };

const decks = new Map<string, DeckEntry>();
// Bounded diagnostics only: forgetting an expired ID never allows it to be reused.
const expiredIds = new Set<string>();
const revisionHistory = new Map<string, RevisionSnapshot[]>();
const snapshots = new Map<string, Entry<Deck>>();
const pdfHtmlSnapshots = new Map<string, Entry<PdfHtmlSnapshot>>();
const listeners = new Map<string, Set<DeckListener>>();

/**
 * Decks are also written to disk so a redeploy or restart does not lose a
 * user's edits. `DATA_DIR` (for example a mounted volume) or ./data.
 */
const isTestRun =
  process.env.NODE_ENV === "test" ||
  Boolean(process.env.NODE_TEST_CONTEXT) ||
  process.execArgv.includes("--test") ||
  process.argv.includes("--test");
const rawDataDir = (process.env.DATA_DIR ?? process.env.DECK_DATA_DIR)?.trim();
const persistenceDisabled = rawDataDir ? ["memory", "none", "off"].includes(rawDataDir.toLowerCase()) : false;
const persistEnabled = rawDataDir ? !persistenceDisabled : !isTestRun;
const dataDir = rawDataDir && !persistenceDisabled ? path.resolve(rawDataDir) : path.resolve("data");
const ID_PATTERN = /^[a-z0-9_-]{8,64}$/i;

export function isValidDeckId(id: string | undefined): id is string {
  return Boolean(id && ID_PATTERN.test(id));
}

function deckPath(id: string): string {
  if (!isValidDeckId(id)) {
    throw new Error("Invalid deck id");
  }
  const resolved = path.resolve(dataDir, `${id}.json`);
  if (!resolved.startsWith(dataDir + path.sep)) {
    throw new Error("Invalid deck path");
  }
  return resolved;
}

function persist(entry: DeckEntry) {
  if (!persistEnabled || !isValidDeckId(entry.value.id)) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const target = deckPath(entry.value.id);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entry));
    fs.renameSync(tmp, target);
  } catch (error) {
    console.error("Could not persist deck:", error);
  }
}

function unlink(id: string) {
  if (!persistEnabled || !isValidDeckId(id)) return;
  try {
    fs.rmSync(deckPath(id), { force: true });
  } catch (error) {
    console.error("Could not remove deck:", error);
  }
}

function recordRevisionSnapshot(deck: Deck) {
  if (!deck.id) return;
  const list = revisionHistory.get(deck.id) ?? [];
  const snapshot: RevisionSnapshot = {
    revision: deck.revision ?? 1,
    updatedAt: deck.updatedAt,
    source: deck.source,
    deck: structuredClone(deck),
  };
  const existingIndex = list.findIndex((entry) => entry.revision === snapshot.revision);
  if (existingIndex >= 0) {
    list[existingIndex] = snapshot;
  } else {
    list.push(snapshot);
    while (list.length > MAX_REVISION_HISTORY) {
      list.shift();
    }
  }
  revisionHistory.set(deck.id, list);
}

function rememberExpired(id: string) {
  expiredIds.add(id);
  if (expiredIds.size > MAX_DECKS) expiredIds.delete(expiredIds.values().next().value!);
}

function removeDeck(id: string) {
  decks.delete(id);
  revisionHistory.delete(id);
  listeners.delete(id);
  unlink(id);
}

function pruneExpired<T>(map: Map<string, Entry<T>>, remove: (id: string) => void = (id) => { map.delete(id); }) {
  const now = Date.now();
  for (const [id, entry] of map) {
    if (entry.expires <= now) remove(id);
  }
}

function pruneExpiredDecks() {
  pruneExpired(decks, (id) => {
    rememberExpired(id);
    removeDeck(id);
  });
}

function makeRoom<T>(map: Map<string, T>, max: number, remove: (id: string) => void = (id) => { map.delete(id); }) {
  while (map.size >= max) remove(map.keys().next().value!);
}

function loadFromDisk() {
  if (!persistEnabled) return;
  let files: string[];
  try {
    files = fs.readdirSync(dataDir).filter((name) => name.endsWith(".json"));
  } catch {
    return;
  }
  const now = Date.now();
  const loaded: DeckEntry[] = [];
  for (const file of files) {
    const filePath = path.join(dataDir, file);
    try {
      const entry = JSON.parse(fs.readFileSync(filePath, "utf8")) as Entry<Deck> & { lastSavedAt?: number };
      const id = entry?.value?.id;
      if (!isValidDeckId(id) || file !== `${id}.json` || !Number.isFinite(entry.expires)) continue;
      const updatedAt = Date.parse(entry.value.updatedAt);
      const lastSavedAt = Number.isFinite(entry.lastSavedAt) ? entry.lastSavedAt!
        : Number.isFinite(updatedAt) ? updatedAt : fs.statSync(filePath).mtimeMs;
      const expires = Math.min(entry.expires, lastSavedAt + documentRetentionMs);
      if (expires <= now) {
        fs.rmSync(filePath, { force: true });
        rememberExpired(id);
        continue;
      }
      entry.value.revision = entry.value.revision ?? 1;
      entry.value.mode = entry.value.mode ?? "free";
      entry.value.layoutState ??= deckHasUnmeasuredLayout(entry.value) ? "provisional" : "ready";
      loaded.push({ value: entry.value, expires, lastSavedAt });
    } catch (error) {
      console.error(`Could not load or remove stored canvas ${file}:`, error);
    }
  }
  for (const entry of loaded.sort((a, b) => a.lastSavedAt - b.lastSavedAt)) {
    makeRoom(decks, MAX_DECKS, removeDeck);
    decks.set(entry.value.id!, entry);
    recordRevisionSnapshot(entry.value);
  }
  if (decks.size) console.log(`Loaded ${decks.size} deck(s) from ${dataDir}`);
}
loadFromDisk();

const cleanup = setInterval(() => {
  pruneExpiredDecks();
  pruneExpired(snapshots);
  pruneExpired(pdfHtmlSnapshots);
}, 60_000).unref();

function newId(): string {
  // 128-bit URL-safe capability id for a stored canvas.
  return randomUUID().replace(/-/g, "");
}

function normalize(deck: Deck, id: string, source: DeckSource, revision: number): Deck {
  if (!deck.slides?.length) {
    throw new Error("Deck needs at least one slide");
  }
  return {
    ...deck,
    id,
    width: deck.width && deck.width > 0 ? deck.width : SLIDE_WIDTH,
    height: deck.height && deck.height > 0 ? deck.height : SLIDE_HEIGHT,
    mode: deck.mode ?? "free",
    revision,
    source,
    layoutState:
      deckHasUnmeasuredLayout(deck) || (source === "user" && deck.layoutState === "provisional")
        ? "provisional"
        : "ready",
    updatedAt: new Date().toISOString(),
    slides: deck.slides.map((slide, index) => ({
      ...slide,
      name: slide.name || `Slide ${index + 1}`,
      components: slide.components ?? [],
    })),
  };
}

function notify(deck: Deck, change: DeckChange = {}) {
  if (!deck.id) return;
  const set = listeners.get(deck.id);
  if (!set?.size) return;
  for (const listener of [...set]) {
    try {
      listener(deck, change);
    } catch (error) {
      console.error("Deck listener error:", error);
    }
  }
}

function put(deck: Deck, change: DeckChange = {}): Deck {
  if (!decks.has(deck.id!)) {
    pruneExpiredDecks();
    makeRoom(decks, MAX_DECKS, removeDeck);
  }
  const lastSavedAt = Date.now();
  const entry = { value: deck, lastSavedAt, expires: lastSavedAt + documentRetentionMs };
  // Re-insert so Map iteration order always reflects the most recent write.
  decks.delete(deck.id!);
  decks.set(deck.id!, entry);
  recordRevisionSnapshot(deck);
  persist(entry);
  notify(deck, change);
  return deck;
}

function saveImpl(
  deckOrId: string | Deck,
  deckOrSourceOrOptions?: Deck | DeckSource | SaveDeckOptions,
  maybeOptions?: SaveDeckOptions,
): Deck {
  let explicitId: string | undefined;
  let deck: Deck;
  let source: DeckSource = "user";
  let expectedRevision: number | undefined;
  let clientId: string | undefined;
  let requireRevision = false;

  if (typeof deckOrId === "string") {
    explicitId = deckOrId;
    deck = deckOrSourceOrOptions as Deck;
    source = maybeOptions?.source ?? "user";
    expectedRevision = maybeOptions?.expectedRevision;
    clientId = maybeOptions?.clientId;
    requireRevision = Boolean(maybeOptions?.requireRevision);
  } else {
    deck = deckOrId;
    if (typeof deckOrSourceOrOptions === "string") {
      source = deckOrSourceOrOptions;
      expectedRevision = maybeOptions?.expectedRevision;
      clientId = maybeOptions?.clientId;
      requireRevision = Boolean(maybeOptions?.requireRevision);
    } else if (deckOrSourceOrOptions && typeof deckOrSourceOrOptions === "object") {
      const opts = deckOrSourceOrOptions as SaveDeckOptions;
      source = opts.source ?? "user";
      expectedRevision = opts.expectedRevision;
      clientId = opts.clientId;
      requireRevision = Boolean(opts.requireRevision);
    }
  }

  const candidateId = explicitId ?? deck.id;
  if (candidateId === undefined) return deckStore.create(deck, source);
  const existing = deckStore.get(candidateId);
  if (!existing) throw new CanvasUnavailableError(expiredIds.has(candidateId) ? "expired" : "not_found");
  if (expectedRevision === undefined && requireRevision) {
    throw new RevisionRequiredError(existing.id!, existing.revision ?? 1);
  }
  if (expectedRevision !== undefined) {
    const currentRevision = existing.revision ?? 1;
    if (currentRevision !== expectedRevision) {
      throw new RevisionConflictError(existing.id!, expectedRevision, existing);
    }
  }

  const next = normalize({ ...deck, mode: deck.mode ?? existing.mode }, candidateId, source, (existing.revision ?? 1) + 1);
  // Writer identity, revision and timestamp describe a write; they don't constitute one.
  const content = ({ revision: _revision, updatedAt: _updatedAt, source: _source, ...rest }: Deck) => rest;
  const before = content(existing);
  const after = content(next);
  if (isDeepStrictEqual(before, after)) return existing;
  // Optional fields set to undefined are omitted on disk and over the wire.
  if (isDeepStrictEqual(JSON.parse(JSON.stringify(before)), JSON.parse(JSON.stringify(after)))) return existing;
  return put(next, { clientId });
}

export interface DeckStore {
  stopCleanup(): void;
  get(id: string | undefined): Deck | undefined;
  latest(): Deck | undefined;
  create(deck: Deck, source: DeckSource): Deck;
  createBlank(title?: string, mode?: CanvasMode): Deck;
  createSample(): Deck;
  createFromHtml(html: string, source: DeckSource, options?: { title?: string; mode?: CanvasMode }): Deck;
  createFromPptx(
    bytes: Uint8Array,
    source: DeckSource,
    fallbackTitle?: string,
    options?: { title?: string; mode?: CanvasMode },
  ): Promise<Deck>;
  save(deck: Deck, source?: DeckSource, options?: SaveDeckOptions): Deck;
  save(deck: Deck, options?: SaveDeckOptions): Deck;
  save(id: string, deck: Deck, options?: SaveDeckOptions): Deck;
  getRevisionHistory(id: string | undefined): RevisionHistoryEntry[];
  rollback(id: string, options: RollbackOptions): Deck;
  subscribe(deckId: string, listener: DeckListener): () => void;
  snapshot(deck: Deck): string;
  readSnapshot(id: string): Deck | undefined;
  snapshotPdfHtml(html: string, title?: string): string;
  readPdfHtmlSnapshot(id: string): PdfHtmlSnapshot | undefined;
}

export const deckStore: DeckStore = {
  stopCleanup() {
    clearInterval(cleanup);
  },

  /** Look up a deck. Undefined when unknown or expired. */
  get(id: string | undefined): Deck | undefined {
    if (!isValidDeckId(id)) return undefined;
    const entry = decks.get(id);
    if (entry && entry.expires <= Date.now()) {
      rememberExpired(id);
      removeDeck(id);
      return undefined;
    }
    return decks.get(id)?.value;
  },

  /** Return the most recently updated non-expired deck, if any. */
  latest(): Deck | undefined {
    pruneExpiredDecks();
    let newest: Deck | undefined;
    for (const { value } of decks.values()) {
      if (!newest || value.updatedAt >= newest.updatedAt) {
        newest = value;
      }
    }
    return newest;
  },

  /** Store a deck under a fresh id (always; imports never reuse an id). */
  create(deck: Deck, source: DeckSource): Deck {
    return put(normalize(deck, newId(), source, 1));
  },

  /** Fresh single-slide deck. */
  createBlank(title = "Untitled deck", mode: CanvasMode = "free"): Deck {
    const deck = emptyDeck(title);
    deck.mode = mode;
    deck.slides = [emptySlide("Slide 1")];
    return this.create(deck, "user");
  },

  createSample(): Deck {
    return this.create(sampleDeck(), "sample");
  },

  /** Parse HTML (exported deck, single slide, or arbitrary page) into a new deck. */
  createFromHtml(html: string, source: DeckSource, options?: { title?: string; mode?: CanvasMode }): Deck {
    const parsed = htmlToDeck(html);
    if (options?.title) parsed.title = options.title;
    if (options?.mode) parsed.mode = options.mode;
    return this.create(parsed, source);
  },

  /** Parse a .pptx into a new deck; every shape becomes a layer. */
  async createFromPptx(
    bytes: Uint8Array,
    source: DeckSource,
    fallbackTitle?: string,
    options?: { title?: string; mode?: CanvasMode },
  ): Promise<Deck> {
    const parsed = await pptxToDeck(bytes, fallbackTitle);
    if (options?.title) parsed.title = options.title;
    parsed.mode = options?.mode ?? parsed.mode ?? "slide";
    return this.create(parsed, source);
  },

  /** Save a live canvas, or create one when no ID was supplied. Never revive an old ID. */
  save: saveImpl as DeckStore["save"],

  /** Compact metadata list of bounded in-memory revisions stored for a deck. */
  getRevisionHistory(id: string | undefined): RevisionHistoryEntry[] {
    if (!isValidDeckId(id) || !this.get(id)) return [];
    const list = revisionHistory.get(id) ?? [];
    return list.map(({ revision, updatedAt, source }) => ({ revision, updatedAt, source }));
  },

  /**
   * Atomically restore a prior revision (defaulting to `expectedRevision - 1`).
   * Always bumps the revision monotonically forward so SSE subscribers and clients
   * never move backward.
   */
  rollback(id: string, options: RollbackOptions): Deck {
    const existing = this.get(id);
    if (!existing) {
      throw new RollbackUnavailableError(id, options.targetRevision, [], `Unknown deck ${id}`);
    }
    const currentRevision = existing.revision ?? 1;
    if (currentRevision !== options.expectedRevision) {
      throw new RevisionConflictError(id, options.expectedRevision, existing);
    }
    const list = revisionHistory.get(id) ?? [];
    const available = list.map((entry) => entry.revision);
    const targetRevision = options.targetRevision ?? currentRevision - 1;
    const match = list.find((entry) => entry.revision === targetRevision);
    if (!match) {
      throw new RollbackUnavailableError(id, targetRevision, available);
    }
    const restored = structuredClone(match.deck);
    const nextRevision = currentRevision + 1;
    const source = options.source ?? "agent";
    return put(normalize(restored, id, source, nextRevision));
  },

  /** Subscribe to live updates for a specific deckId. Returns an unsubscribe function. */
  subscribe(deckId: string, listener: DeckListener): () => void {
    let set = listeners.get(deckId);
    if (!set) {
      set = new Set();
      listeners.set(deckId, set);
    }
    set.add(listener);
    return () => {
      const current = listeners.get(deckId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) listeners.delete(deckId);
    };
  },

  /** Immutable copy for a one-off download link. */
  snapshot(deck: Deck): string {
    pruneExpired(snapshots);
    makeRoom(snapshots, MAX_SNAPSHOTS);
    const id = randomUUID();
    snapshots.set(id, { value: structuredClone(deck), expires: Date.now() + downloadRetentionMs });
    return id;
  },

  readSnapshot(id: string): Deck | undefined {
    if (!isValidDeckId(id)) return undefined;
    pruneExpired(snapshots);
    return snapshots.get(id)?.value;
  },

  /** Immutable HTML copy for direct HTML-to-PDF export without creating a deck. */
  snapshotPdfHtml(html: string, title = "Document"): string {
    pruneExpired(pdfHtmlSnapshots);
    makeRoom(pdfHtmlSnapshots, MAX_SNAPSHOTS);
    const id = randomUUID();
    pdfHtmlSnapshots.set(id, { value: { html, title }, expires: Date.now() + downloadRetentionMs });
    return id;
  },

  readPdfHtmlSnapshot(id: string): PdfHtmlSnapshot | undefined {
    if (!isValidDeckId(id)) return undefined;
    pruneExpired(pdfHtmlSnapshots);
    return pdfHtmlSnapshots.get(id)?.value;
  },
};

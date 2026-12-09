import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { htmlToDeck } from "./html.ts";
import { pptxToDeck } from "./pptx-import.ts";
import { sampleDeck } from "./sample.ts";
import type { CanvasMode, Deck, DeckSource } from "./types.ts";
import { SLIDE_HEIGHT, SLIDE_WIDTH, emptyDeck, emptySlide } from "./types.ts";

/**
 * Deck storage keyed by deck id.
 *
 * MCP hosts call this server statelessly and send no
 * per-conversation identity, so the only safe scope is the deck id that the
 * opening tool call mints and returns. Everything else is looked up by id;
 * there is deliberately no "current deck".
 */

const DECK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SNAPSHOT_TTL_MS = 15 * 60 * 1000;
const MAX_DECKS = 500;
const MAX_SNAPSHOTS = 200;

type Entry<T> = { value: T; expires: number };
type DeckListener = (deck: Deck) => void;

type PdfHtmlSnapshot = { html: string; title: string };

const decks = new Map<string, Entry<Deck>>();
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

function persist(entry: Entry<Deck>) {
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
    fs.rm(deckPath(id), { force: true }, () => undefined);
  } catch {
    // ignore invalid id
  }
}

function loadFromDisk() {
  if (!persistEnabled) return;
  let files: string[] = [];
  try {
    files = fs.readdirSync(dataDir).filter((name) => name.endsWith(".json"));
  } catch {
    return;
  }
  const now = Date.now();
  for (const file of files) {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(dataDir, file), "utf8")) as Entry<Deck>;
      if (isValidDeckId(entry?.value?.id) && entry.expires > now) {
        entry.value.revision = entry.value.revision ?? 1;
        entry.value.mode = entry.value.mode ?? "free";
        decks.set(entry.value.id, entry);
      } else {
        fs.rmSync(path.join(dataDir, file), { force: true });
      }
    } catch {
      // unreadable file: skip it
    }
  }
  if (decks.size) console.log(`Loaded ${decks.size} deck(s) from ${dataDir}`);
}
loadFromDisk();

function prune<T>(map: Map<string, Entry<T>>, onDisk = false, maxEntries = MAX_DECKS) {
  const now = Date.now();
  for (const [key, entry] of map) {
    if (entry.expires < now) {
      map.delete(key);
      if (onDisk) unlink(key);
    }
  }
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
    if (onDisk) unlink(oldestKey);
  }
}

function newId(): string {
  // 128-bit URL-safe capability id for a 7-day record.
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
    updatedAt: new Date().toISOString(),
    slides: deck.slides.map((slide, index) => ({
      ...slide,
      name: slide.name || `Slide ${index + 1}`,
      components: slide.components ?? [],
    })),
  };
}

function notify(deck: Deck) {
  if (!deck.id) return;
  const set = listeners.get(deck.id);
  if (!set?.size) return;
  for (const listener of [...set]) {
    try {
      listener(deck);
    } catch (error) {
      console.error("Deck listener error:", error);
    }
  }
}

function put(deck: Deck): Deck {
  prune(decks, true);
  const entry = { value: deck, expires: Date.now() + DECK_TTL_MS };
  // Re-insert so Map iteration order always reflects the most recent write.
  decks.delete(deck.id!);
  decks.set(deck.id!, entry);
  persist(entry);
  notify(deck);
  return deck;
}

export const deckStore = {
  /** Look up a deck. Undefined when unknown or expired. */
  get(id: string | undefined): Deck | undefined {
    if (!isValidDeckId(id)) return undefined;
    prune(decks, true, MAX_DECKS);
    return decks.get(id)?.value;
  },

  /** Return the most recently updated non-expired deck, if any. */
  latest(): Deck | undefined {
    prune(decks, true);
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

  /**
   * Overwrite a deck. An unknown id (expired, or lost to a restart before
   * persistence existed) is kept rather than replaced: the chat holds that
   * id, and minting a new one would orphan every later tool call. Ids are
   * unguessable, so writing to an unknown one cannot touch anyone else's.
   */
  save(deck: Deck, source: DeckSource = "user"): Deck {
    const existing = this.get(deck.id);
    const id = existing?.id ?? (deck.id && ID_PATTERN.test(deck.id) ? deck.id : newId());
    const nextRevision = Math.max(existing?.revision ?? 0, deck.revision ?? 0) + 1;
    const mode = deck.mode ?? existing?.mode ?? "free";
    return put(normalize({ ...deck, mode, rawHtml: deck.rawHtml }, id, source, nextRevision));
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
    prune(snapshots, false, MAX_SNAPSHOTS);
    const id = randomUUID();
    snapshots.set(id, { value: structuredClone(deck), expires: Date.now() + SNAPSHOT_TTL_MS });
    return id;
  },

  readSnapshot(id: string): Deck | undefined {
    if (!isValidDeckId(id)) return undefined;
    prune(snapshots, false, MAX_SNAPSHOTS);
    return snapshots.get(id)?.value;
  },

  /** Immutable HTML copy for direct HTML-to-PDF export without creating a deck. */
  snapshotPdfHtml(html: string, title = "Document"): string {
    prune(pdfHtmlSnapshots, false, MAX_SNAPSHOTS);
    const id = randomUUID();
    pdfHtmlSnapshots.set(id, { value: { html, title }, expires: Date.now() + SNAPSHOT_TTL_MS });
    return id;
  },

  readPdfHtmlSnapshot(id: string): PdfHtmlSnapshot | undefined {
    if (!isValidDeckId(id)) return undefined;
    prune(pdfHtmlSnapshots, false, MAX_SNAPSHOTS);
    return pdfHtmlSnapshots.get(id)?.value;
  },
};

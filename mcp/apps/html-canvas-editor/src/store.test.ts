import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { CanvasUnavailableError } from "./canvas-unavailable.ts";
import { emptyDeck, emptySlide } from "./types.ts";
import type { DeckStore } from "./store.ts";

const minute = 60_000;
const epoch = Date.parse("2026-01-01T00:00:00Z");
let importCount = 0;

function directory(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-retention-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function freshStore(t: TestContext, retention = "1m", dataDir = "memory"): Promise<DeckStore> {
  const previous = { DATA_DIR: process.env.DATA_DIR, DOCUMENT_RETENTION: process.env.DOCUMENT_RETENTION };
  try {
    process.env.DATA_DIR = dataDir;
    process.env.DOCUMENT_RETENTION = retention;
    const specifier = `./store.ts?retention=${++importCount}`;
    const { deckStore } = await import(specifier) as typeof import("./store.ts");
    t.after(() => deckStore.stopCleanup());
    return deckStore;
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function unavailable(code: CanvasUnavailableError["code"]) {
  return (error: unknown) => error instanceof CanvasUnavailableError && error.code === code;
}

test("reads and no-op saves do not renew or notify; changed saves and rollback renew", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: epoch });
  const dir = directory(t);
  const store = await freshStore(t, "1m", dir);
  const original = store.createBlank("Original");
  const untouched = store.createBlank("Unchanged");
  const id = original.id!;
  const untouchedId = untouched.id!;
  const untouchedPath = path.join(dir, `${untouchedId}.json`);
  const written = fs.readFileSync(untouchedPath, "utf8");
  const revisions: number[] = [];
  store.subscribe(untouchedId, (deck) => revisions.push(deck.revision!));
  t.mock.timers.tick(minute - 1);
  assert.equal(store.get(untouchedId)?.title, "Unchanged");
  assert.equal(store.latest()?.id, untouchedId);
  const copy = JSON.parse(JSON.stringify(untouched));
  const noop = store.save(untouchedId, { ...copy, updatedAt: "ignored", revision: 99 }, { source: "agent", expectedRevision: 1 });
  assert.equal(noop.revision, 1);
  assert.equal(noop.source, untouched.source);
  assert.equal(noop.updatedAt, untouched.updatedAt);
  assert.equal(fs.readFileSync(untouchedPath, "utf8"), written);
  assert.deepEqual(revisions, []);
  assert.equal(store.save({ ...original, title: "Changed" }, { expectedRevision: 1 }).revision, 2);
  t.mock.timers.tick(1);
  assert.throws(() => store.save(untouched, { expectedRevision: 1 }), unavailable("expired"));
  assert.equal(store.get(untouchedId), undefined);
  assert.equal(fs.existsSync(untouchedPath), false);
  assert.equal(store.get(id)?.title, "Changed");
  t.mock.timers.tick(minute - 2);
  assert.equal(store.rollback(id, { expectedRevision: 2 }).title, "Original");
  t.mock.timers.tick(minute - 1);
  assert.equal(store.get(id)?.revision, 3);
  t.mock.timers.tick(1);
  assert.equal(store.get(id), undefined);
  // Intentional creation never reuses a stale ID, even if the draft still contains it.
  const recovered = store.create({ ...original, title: "Recovered" }, "user");
  assert.notEqual(recovered.id, id);
  assert.equal(recovered.revision, 1);
});

test("at capacity, reads and writes to live canvases never evict; only insertion evicts the oldest", async (t) => {
  const store = await freshStore(t);
  const all = Array.from({ length: 500 }, () => store.createBlank());
  store.latest();
  for (const deck of all) assert.equal(store.get(deck.id)?.id, deck.id);
  store.save({ ...all[0]!, title: "Most recently changed" });
  for (const deck of all) assert.equal(store.get(deck.id)?.id, deck.id);
  store.createBlank();
  assert.ok(store.get(all[0]!.id));
  assert.equal(store.get(all[1]!.id), undefined);
  assert.throws(() => store.save(all[1]!), unavailable("not_found"));
  assert.throws(() => store.save("unknown_canvas", all[0]!), unavailable("not_found"));
});

test("restart clamps expiry using last save, legacy timestamps and mtime without extending previous expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: epoch });
  const dir = directory(t);
  const original = await freshStore(t, "7d", dir);
  const old = original.createBlank("Old");
  const storedPath = (id: string) => path.join(dir, `${id}.json`);
  const legacy = (id: string, updatedAt: string, expires = epoch + 10 * minute, mtime = epoch) => {
    const value = { ...old, id, updatedAt };
    const file = storedPath(id);
    fs.writeFileSync(file, JSON.stringify({ value, expires }));
    fs.utimesSync(file, new Date(mtime), new Date(mtime));
  };
  legacy("legacy_saved", new Date(epoch).toISOString(), undefined, epoch + minute); // timestamp wins over mtime
  legacy("legacy_mtime", "");
  t.mock.timers.tick(minute);
  const recent = original.createBlank("Recent");
  legacy("earlier_end", new Date(epoch + minute).toISOString(), epoch + minute + 10);
  original.stopCleanup();
  const restarted = await freshStore(t, "1m", dir);
  for (const id of [old.id!, "legacy_saved", "legacy_mtime"]) {
    assert.equal(restarted.get(id), undefined);
    assert.equal(fs.existsSync(storedPath(id)), false);
  }
  assert.throws(() => restarted.save(old), unavailable("expired"));
  assert.ok(restarted.get(recent.id));
  assert.ok(restarted.get("earlier_end"));
  t.mock.timers.tick(10);
  assert.equal(restarted.get("earlier_end"), undefined);
  t.mock.timers.tick(minute - 10);
  assert.equal(restarted.get(recent.id), undefined);
});

test("startup keeps at most 500 entries, evicting the oldest by last save", async (t) => {
  const dir = directory(t);
  const deck = { ...emptyDeck("Restored"), slides: [emptySlide("Page 1")] };
  const now = Date.now();
  const ids = Array.from({ length: 501 }, (_, i) => `saved_${String(i).padStart(3, "0")}`);
  ids.forEach((id, i) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    value: { ...deck, id }, expires: now + minute, lastSavedAt: now - i,
  })));
  const store = await freshStore(t, "7d", dir);
  assert.equal(fs.readdirSync(dir).length, 500);
  assert.equal(store.get(ids.at(-1)), undefined);
  for (const id of ids.slice(0, 500)) assert.ok(store.get(id));
});

test("the one-minute cleanup removes expired files without reads and can be stopped", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: epoch });
  const dir = directory(t);
  const store = await freshStore(t, "1m", dir);
  const first = store.createBlank();
  const firstFile = path.join(dir, `${first.id}.json`);
  const snapshot = store.snapshot(first);
  const html = store.snapshotPdfHtml("<p>First</p>");
  t.mock.timers.tick(minute - 1);
  assert.ok(fs.existsSync(firstFile));
  t.mock.timers.tick(1);
  assert.equal(fs.existsSync(firstFile), false); // no store read triggered this deletion
  assert.throws(() => store.save(first), unavailable("expired"));
  // Rewind the test clock so lazy pruning on read cannot hide a missed sweep.
  t.mock.timers.setTime(epoch);
  assert.equal(store.readSnapshot(snapshot), undefined);
  assert.equal(store.readPdfHtmlSnapshot(html), undefined);
  t.mock.timers.setTime(epoch + minute);
  const second = store.createBlank();
  store.stopCleanup();
  t.mock.timers.tick(2 * minute);
  assert.ok(fs.existsSync(path.join(dir, `${second.id}.json`)));
});

for (const [setting, duration] of [["2m", 2], ["7d", 15]] as const) {
  test(`both kinds of snapshots expire after ${duration} minutes at ${setting} retention`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: epoch });
    const store = await freshStore(t, setting);
    const deck = store.createBlank();
    const id = store.snapshot(deck);
    const htmlId = store.snapshotPdfHtml("<p>Download</p>");
    t.mock.timers.tick(duration * minute - 1);
    assert.ok(store.readSnapshot(id));
    assert.ok(store.readPdfHtmlSnapshot(htmlId));
    t.mock.timers.tick(1);
    assert.equal(store.readSnapshot(id), undefined);
    assert.equal(store.readPdfHtmlSnapshot(htmlId), undefined);
  });
}

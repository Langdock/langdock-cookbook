import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import fs from "node:fs/promises";
import { assetStore } from "./asset/store.ts";
import {
  DEFAULT_DOWNLOAD_RETENTION_MS,
  DEFAULT_RETENTION_MS,
  MAX_RETENTION_MS,
  MIN_RETENTION_MS,
  describeRetention,
  formatRetentionDuration,
  parseRetentionDuration,
  resolveRetentionConfig,
  startCleanup,
  stopCleanup,
} from "./retention.ts";
import { docStore } from "./store.ts";

const MIN = 60_000;
const original = process.env.DOCUMENT_RETENTION;
afterEach(() => {
  mock.timers.reset();
  stopCleanup();
  if (original === undefined) delete process.env.DOCUMENT_RETENTION;
  else process.env.DOCUMENT_RETENTION = original;
});

test("parses valid durations, trimmed and case-insensitive", () => {
  assert.equal(parseRetentionDuration("15m"), 15 * MIN);
  assert.equal(parseRetentionDuration(" 2H "), 120 * MIN);
  assert.equal(parseRetentionDuration("7d"), DEFAULT_RETENTION_MS);
  assert.equal(parseRetentionDuration("365d"), MAX_RETENTION_MS);
  assert.equal(parseRetentionDuration("1m"), MIN_RETENTION_MS);
});

test("rejects invalid formats and out-of-range values with an actionable message", () => {
  for (const bad of ["7", "d", "7 days", "1.5h", "-1d", "0m", "07d", "7w", "abc", "366d", "8761h", "525601m"]) {
    assert.throws(() => parseRetentionDuration(bad), /DOCUMENT_RETENTION/, bad);
  }
  assert.throws(() => parseRetentionDuration("7days"), /for example 15m, 24h, 7d/);
  assert.throws(() => parseRetentionDuration("400d"), /between 1m and 365d/);
});

test("config defaults to 7d and caps download links at min(15m, retention)", () => {
  assert.deepEqual(resolveRetentionConfig({}), { documentRetentionMs: DEFAULT_RETENTION_MS, downloadRetentionMs: DEFAULT_DOWNLOAD_RETENTION_MS });
  assert.equal(resolveRetentionConfig({ DOCUMENT_RETENTION: "  " }).documentRetentionMs, DEFAULT_RETENTION_MS);
  assert.equal(resolveRetentionConfig({ DOCUMENT_RETENTION: "5m" }).downloadRetentionMs, 5 * MIN);
  assert.equal(resolveRetentionConfig({ DOCUMENT_RETENTION: "30d" }).downloadRetentionMs, 15 * MIN);
  assert.throws(() => resolveRetentionConfig({ DOCUMENT_RETENTION: "oops" }));
});

test("formats durations compactly and in plain language", () => {
  assert.equal(formatRetentionDuration(DEFAULT_RETENTION_MS), "7d");
  assert.equal(formatRetentionDuration(120 * MIN), "2h");
  assert.equal(formatRetentionDuration(15 * MIN), "15m");
  assert.equal(describeRetention(DEFAULT_RETENTION_MS), "7 days");
  assert.equal(describeRetention(60 * MIN), "1 hour");
  assert.equal(describeRetention(MIN), "1 minute");
});

test("Touch-Up: only real writes extend expiry; reads and no-op saves do not", () => {
  process.env.DOCUMENT_RETENTION = "10m";
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const doc = docStore.createBlank("Retention");
  mock.timers.tick(6 * MIN);
  docStore.get(doc.id);
  docStore.touchViewer(doc.id!);
  const noop = docStore.save(docStore.get(doc.id)!, "user", { expectedVersion: doc.version });
  assert.equal(noop.version, doc.version);
  mock.timers.tick(5 * MIN); // 11 minutes since creation
  assert.equal(docStore.get(doc.id), undefined);

  const fresh = docStore.createBlank("Retention 2");
  mock.timers.tick(6 * MIN);
  const edited = docStore.save({ ...fresh, title: "Renamed" }, "user", { expectedVersion: fresh.version });
  assert.equal(edited.version, fresh.version + 1);
  mock.timers.tick(6 * MIN); // 12 min after creation, 6 after the edit
  assert.ok(docStore.get(fresh.id));
  mock.timers.tick(5 * MIN);
  assert.equal(docStore.get(fresh.id), undefined);
});

async function blankPdf() {
  return new Uint8Array(await fs.readFile(new URL("../test/fixtures/sample-onepager.pdf", import.meta.url)));
}

test("Design: reads, no-op saves and dry-runs do not extend expiry; real edits and undo do", async () => {
  process.env.DOCUMENT_RETENTION = "10m";
  mock.timers.enable({ apis: ["Date"], now: 5_000_000 });
  const created = await assetStore.createFromPdf(await blankPdf(), "sample.pdf");
  assert.ok(created.doc);
  const doc = created.doc!;
  mock.timers.tick(6 * MIN);
  assetStore.get(doc.id);
  const noop = assetStore.saveFromUser(doc.id, doc.version, doc.pages);
  assert.ok(noop.ok);
  assert.equal(noop.doc.version, doc.version);
  const dry = await assetStore.applyEdits(doc.id, doc.version, [], [], { dryRun: true });
  assert.ok(dry.ok);
  mock.timers.tick(5 * MIN);
  assert.equal(assetStore.get(doc.id), undefined);

  const second = (await assetStore.createFromPdf(await blankPdf(), "sample.pdf")).doc!;
  mock.timers.tick(6 * MIN);
  const page = structuredClone(second.pages);
  const text = page.flatMap((p) => p.blocks).find((b) => b.type === "text")!;
  (text as { content: string }).content = "Edited";
  const saved = assetStore.saveFromUser(second.id, second.version, page);
  assert.ok(saved.ok, JSON.stringify(saved));
  mock.timers.tick(6 * MIN);
  assert.ok(assetStore.get(second.id));
  const undone = assetStore.rollback(second.id, saved.ok ? saved.doc.version : 0);
  assert.ok(undone.doc);
  mock.timers.tick(6 * MIN);
  assert.ok(assetStore.get(second.id), "undo renews expiry");
});

test("download snapshots expire at min(15m, retention) and carry their export options", () => {
  process.env.DOCUMENT_RETENTION = "5m";
  mock.timers.enable({ apis: ["Date"], now: 9_000_000 });
  const doc = docStore.createBlank("Export");
  const id = docStore.snapshot(doc, { options: { flatten: true }, optionsBytes: 10 });
  assert.deepEqual(docStore.readSnapshotOptions(id), { flatten: true });
  mock.timers.tick(4 * MIN);
  assert.ok(docStore.readSnapshot(id));
  mock.timers.tick(2 * MIN);
  assert.equal(docStore.readSnapshot(id), undefined);
  assert.equal(docStore.readSnapshotOptions(id), undefined, "options never outlive their snapshot");

  process.env.DOCUMENT_RETENTION = "30d";
  const long = docStore.snapshot(docStore.createBlank("Long"), { options: { flatten: true } });
  mock.timers.tick(14 * MIN);
  assert.ok(docStore.readSnapshotOptions(long));
  mock.timers.tick(2 * MIN);
  assert.equal(docStore.readSnapshotOptions(long), undefined);
});

test("periodic cleanup sweeps expired entries and stops cleanly", () => {
  process.env.DOCUMENT_RETENTION = "2m";
  mock.timers.enable({ apis: ["Date", "setInterval"], now: 20_000_000 });
  const doc = docStore.createBlank("Sweep");
  let sweeps = 0;
  startCleanup([() => docStore.sweep(), () => assetStore.sweep(), () => void sweeps++]);
  mock.timers.tick(60_000);
  assert.equal(sweeps, 1);
  mock.timers.tick(2 * MIN);
  assert.equal(sweeps, 3);
  assert.equal(docStore.get(doc.id), undefined);
  stopCleanup();
  mock.timers.tick(5 * MIN);
  assert.equal(sweeps, 3);
});

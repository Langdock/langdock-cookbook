import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  DEFAULT_DOWNLOAD_RETENTION_MS, DEFAULT_RETENTION_MS, MAX_RETENTION_MS, MIN_RETENTION_MS,
  formatRetentionDuration, parseRetentionDuration, resolveRetentionConfig,
} from "./retention.ts";

test("retention parses whole minutes, hours and days in the inclusive range", () => {
  for (const [value, ms] of [["1m", MIN_RETENTION_MS], [" 15M  ", 900_000], ["2h", 7_200_000],
    ["24H", 86_400_000], ["7d", DEFAULT_RETENTION_MS], ["30d", 2_592_000_000], ["365d", MAX_RETENTION_MS],
    ["8760h", MAX_RETENTION_MS], ["525600m", MAX_RETENTION_MS]] as const) {
    assert.equal(parseRetentionDuration(value), ms);
  }
  assert.equal(formatRetentionDuration(86_400_000), "1d");
  assert.equal(formatRetentionDuration(86_400_000, "long"), "1 day");
  assert.equal(formatRetentionDuration(7_200_000, "long"), "2 hours");
  assert.equal(formatRetentionDuration(900_000, "long"), "15 minutes");
});

test("only an unset variable gets the default, and download time is capped", () => {
  assert.deepEqual(resolveRetentionConfig({}), {
    documentRetentionMs: DEFAULT_RETENTION_MS, downloadRetentionMs: DEFAULT_DOWNLOAD_RETENTION_MS,
  });
  assert.deepEqual(resolveRetentionConfig({ DOCUMENT_RETENTION: "2m" }), {
    documentRetentionMs: 120_000, downloadRetentionMs: 120_000,
  });
  for (const raw of ["", " ", "1", "0m", "01h", "-1m", "+1m", "1.5h", "1 h", "2h30m", "1e2m", "7 days", "10s",
    "1m\n2m", "366d", "8761h", "525601m", "999999999999999999999999m"]) {
    assert.throws(() => resolveRetentionConfig({ DOCUMENT_RETENTION: raw }), /Invalid DOCUMENT_RETENTION.*1m to 365d/);
  }
});

test("invalid retention fails server startup before listening", () => {
  const child = spawnSync(process.execPath, ["--import", "tsx", "main.ts"], {
    env: { ...process.env, DATA_DIR: "memory", DOCUMENT_RETENTION: "7days", PORT: "0" },
    encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  assert.match(child.stderr, /Invalid DOCUMENT_RETENTION.*1m to 365d/);
  assert.doesNotMatch(child.stdout, /HTML slide canvas on/);
});

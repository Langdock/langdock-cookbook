// End-to-end tests of the PP-OCR worker pool. They need the model files (`pnpm ocr:models`) and are skipped without them.
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { resolveSettings } from "./config.ts";
import { checkModels, onnxRuntimeResolvable } from "./models.ts";
import { PoolError, WorkerPool } from "./pool.ts";
import { scannedPdf } from "./test-fixtures.ts";
import type { PageTask } from "./types.ts";

const models = await checkModels();
const skip = !models.ok || !onnxRuntimeResolvable() ? `PP-OCR models or runtime missing (${models.ok ? "onnxruntime-node" : models.reason})` : false;

const pool = new WorkerPool(() => ({ ...resolveSettings(), workers: 1, threads: 1, idleMs: 2000 }));
after(() => pool.shutdown());

async function task(): Promise<{ task: PageTask; dir: string }> {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "pool-test-"));
  const pdfPath = path.join(dir, "in.pdf");
  await fsp.writeFile(pdfPath, await scannedPdf(["Worker pool test line", "Second line of words here"]));
  return { dir, task: { pdfPath, page: 1, autoRotate: true, widthPt: 595, heightPt: 842 } };
}

const files = () => (models.ok ? models.files : (undefined as never));

test("worker pool: a page is recognised in a child process", { skip }, async () => {
  const { task: t, dir } = await task();
  try {
    const rec = await pool.run(t, { files: files(), timeoutMs: 60_000 });
    assert.equal(rec.engine, "ppocr");
    assert.match(rec.lines.map((l) => l.text).join(" "), /Worker pool test line/);
    assert.ok(pool.stats.spawned >= 1 && pool.stats.peakWorkerRssMb > 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("worker pool: a killed worker fails its page cleanly and the next page gets a new worker", { skip }, async () => {
  const { task: t, dir } = await task();
  try {
    await pool.run(t, { files: files(), timeoutMs: 60_000 }); // warm: one idle worker exists
    const running = pool.run(t, { files: files(), timeoutMs: 60_000 });
    await new Promise((r) => setTimeout(r, 150));
    const victim = (pool as unknown as { workers: { child: { kill(sig: string): void } }[] }).workers[0];
    assert.ok(victim, "a worker is alive");
    victim.child.kill("SIGKILL");
    await assert.rejects(running, (err: unknown) => err instanceof PoolError && err.kind === "crashed");
    const again = await pool.run(t, { files: files(), timeoutMs: 60_000 });
    assert.match(again.lines.map((l) => l.text).join(" "), /Second line/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("worker pool: a page that exceeds its timeout is abandoned with kind 'timeout' and the pool recovers", { skip }, async () => {
  const { task: t, dir } = await task();
  try {
    await assert.rejects(pool.run(t, { files: files(), timeoutMs: 1 }), (err: unknown) => err instanceof PoolError && err.kind === "timeout");
    const ok = await pool.run(t, { files: files(), timeoutMs: 60_000 });
    assert.ok(ok.lines.length > 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("worker pool: an aborted signal kills the in-flight page", { skip }, async () => {
  const { task: t, dir } = await task();
  try {
    const ctl = new AbortController();
    const p = pool.run(t, { files: files(), timeoutMs: 60_000, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 100);
    await assert.rejects(p, (err: unknown) => err instanceof PoolError && err.kind === "aborted");
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("worker pool: a worker that cannot load its models reports an init failure and disables the pool", async () => {
  const broken = new WorkerPool(() => ({ ...resolveSettings(), workers: 1, threads: 1 }));
  try {
    const { task: t, dir } = await task();
    try {
      const bad = { det: "/nonexistent/det.onnx", rec: "/nonexistent/rec.onnx", cls: "/nonexistent/cls.onnx" };
      await assert.rejects(broken.run(t, { files: bad, timeoutMs: 30_000 }), (err: unknown) => err instanceof PoolError && err.kind === "init");
      assert.ok(broken.disabled, "pool is disabled after an init failure");
      await assert.rejects(broken.run(t, { files: bad, timeoutMs: 30_000 }), (err: unknown) => err instanceof PoolError && err.kind === "init");
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  } finally {
    await broken.shutdown();
  }
});

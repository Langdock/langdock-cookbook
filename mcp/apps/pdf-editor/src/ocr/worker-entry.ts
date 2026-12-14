// Entry point of the OCR worker process (forked by pool.ts). All model inference happens here so that the server
// process never loads ONNX Runtime or the model weights, and so that a hung or crashed inference can be killed.
import { PpOcrEngine } from "./ppocr/engine.ts";
import type { FromWorker, ToWorker } from "./protocol.ts";
import { chooseRenderDpi, probeImagePpi, renderPage } from "./raster.ts";
import type { PageTask } from "./types.ts";

let engine: PpOcrEngine | null = null;

function send(message: FromWorker): void {
  process.send?.(message);
}

const rssMb = () => Math.round(process.memoryUsage().rss / 1024 / 1024);

async function handlePage(id: number, task: PageTask): Promise<void> {
  if (!engine) throw new Error("worker not initialised");
  const started = Date.now();
  const native = task.dpi === undefined ? await probeImagePpi(task.pdfPath, task.page) : null;
  const dpi = chooseRenderDpi({ requested: task.dpi, nativePpi: native, widthPt: task.widthPt, heightPt: task.heightPt });
  const image = await renderPage(task.pdfPath, task.page, dpi, false);
  const recognition = await engine.recognizePage({ image, dpi, autoRotate: task.autoRotate });
  send({ type: "result", id, recognition, rssMb: rssMb(), ms: Date.now() - started });
}

// Messages arrive one at a time (the pool never has two pages in flight per worker).
process.on("message", (raw) => {
  const msg = raw as ToWorker;
  if (msg.type === "init") {
    PpOcrEngine.create(msg.files, { threads: msg.threads, fontPath: msg.fontPath }).then(
      (e) => {
        engine = e;
        send({ type: "ready", rssMb: rssMb() });
      },
      (err: unknown) => send({ type: "error", message: `init failed: ${err instanceof Error ? err.message : String(err)}` }),
    );
  } else if (msg.type === "page") {
    handlePage(msg.id, msg.task).catch((err: unknown) =>
      send({ type: "error", id: msg.id, message: err instanceof Error ? err.message : String(err) }),
    );
  } else if (msg.type === "exit") {
    process.exit(0);
  }
});

// If the server goes away the IPC channel closes: do not linger as an orphan.
process.on("disconnect", () => process.exit(0));

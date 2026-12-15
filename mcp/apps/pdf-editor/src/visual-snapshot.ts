import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { z } from "zod/v4";
import { diagnoseAssetPage, diagnoseTouchupPage } from "./asset/diagnostics.ts";
import { exportAssetPdf } from "./asset/pdf-export.ts";
import type { AssetDoc } from "./asset/types.ts";
import { blockBounds, componentBounds } from "./rendered-bounds.ts";
import { docToPdf } from "./pdf-export.ts";
import type { PdfDoc } from "./types.ts";

const exec = promisify(execFile);
const limit = 180_000;
const dim = z.number().int().positive().max(4096);
export const snapshotSchema = z.strictObject({
  docId: z.string(),
  page: z.number().int().positive(),
  mode: z.enum(["full", "region", "block"]).optional(),
  region: z.strictObject({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() }).optional(),
  blockNames: z.array(z.string()).optional(),
  componentIds: z.array(z.string()).optional(),
  padding: z.number().nonnegative().optional(),
  dpi: z.number().min(10).max(600).optional(),
  maxWidth: dim.optional(),
  maxHeight: dim.optional(),
  maxImageBytes: z.number().int().min(512).optional(),
  overlay: z.enum(["none", "blocks", "grid"]).optional(),
});
type Options = z.infer<typeof snapshotSchema>;
type Rect = { x: number; y: number; w: number; h: number };
let active = 0,
  closing = false;
const pending: { start: () => void; reject: (e: Error) => void }[] = [];
const drained: Array<() => void> = [];
export async function shutdownSnapshotPool() {
  closing = true;
  for (const job of pending.splice(0)) job.reject(new Error("Snapshot service closing."));
  if (active) await new Promise<void>((resolve) => drained.push(resolve));
}
async function pooled<T>(run: () => Promise<T>) {
  if (closing || pending.length >= 30) throw new Error("Snapshot service busy. Retry shortly.");
  if (active >= 3) await new Promise<void>((start, reject) => pending.push({ start, reject }));
  else active++;
  try {
    return await run();
  } finally {
    const next = pending.shift();
    if (next) next.start();
    else if (--active === 0) for (const done of drained.splice(0)) done();
  }
}
async function singlePage(doc: PdfDoc | AssetDoc, source: Uint8Array | undefined, i: number) {
  if ("origin" in doc) {
    if (!source) throw new Error("Missing background.");
    const bg = await PDFDocument.create();
    const [page] = await bg.copyPages(await PDFDocument.load(source, { ignoreEncryption: true }), [i]);
    bg.addPage(page);
    return exportAssetPdf({ ...doc, pages: [doc.pages[i]] }, await bg.save(), { includeSource: false });
  }
  return docToPdf({ ...doc, flattenForms: true, pages: [doc.pages[i]] }, source, {
    pageContext: { index: i, total: doc.pages.length },
  });
}
function clipFor(visible: Rect, boxes: (Rect & { id: string })[], o: Options) {
  const ids = o.blockNames ?? o.componentIds;
  const mode = o.mode ?? (o.region ? "region" : ids ? "block" : "full");
  if (mode === "full") return visible;
  let r = o.region;
  if (mode === "block") {
    const selected = boxes.filter((b) => ids?.includes(b.id));
    if (!selected.length || selected.length !== new Set(ids).size)
      throw new Error("Select existing blocks or components on this page.");
    const x = Math.min(...selected.map((b) => b.x)),
      y = Math.min(...selected.map((b) => b.y));
    r = {
      x,
      y,
      w: Math.max(...selected.map((b) => b.x + b.w)) - x,
      h: Math.max(...selected.map((b) => b.y + b.h)) - y,
    };
  }
  if (!r) throw new Error("Provide a region in page units.");
  const pad = o.padding ?? 0;
  const x = Math.max(visible.x, r.x - pad),
    y = Math.max(visible.y, r.y - pad);
  const w = Math.min(visible.x + visible.w, r.x + r.w + pad) - x,
    h = Math.min(visible.y + visible.h, r.y + r.h + pad) - y;
  if (!(w > 0 && h > 0)) throw new Error("Region outside the visible page.");
  return { x, y, w, h };
}
async function raster(bytes: Uint8Array, dpi: number) {
  const dir = await mkdtemp(join(tmpdir(), "pdf-snapshot-"));
  try {
    const file = join(dir, "page.pdf"),
      out = join(dir, "render");
    await writeFile(file, bytes);
    await exec("pdftoppm", ["-png", "-cropbox", "-r", String(dpi), "-f", "1", "-l", "1", "-singlefile", file, out], {
      timeout: 15000,
      killSignal: "SIGKILL",
    });
    return await readFile(out + ".png");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function encode(input: Buffer, o: Options) {
  const budget = Math.min(limit, o.maxImageBytes ?? limit);
  const maxWidth = o.maxWidth ?? 1200,
    maxHeight = o.maxHeight ?? 1600;
  const png = await sharp(input)
    .resize(maxWidth, maxHeight, { fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer({ resolveWithObject: true });
  if (png.data.length <= budget) return png;
  for (const scale of [1, 0.75, 0.56, 0.4, 0.25, 0.12, 0.06, 0.03, 0.01, 0.002]) {
    for (const quality of [82, 65, 48]) {
      const image = await sharp(png.data)
        .resize(Math.max(1, Math.floor(png.info.width * scale)), Math.max(1, Math.floor(png.info.height * scale)), {
          fit: "inside",
        })
        .jpeg({ quality })
        .toBuffer({ resolveWithObject: true });
      if (image.data.length <= budget) return image;
    }
  }
  throw new Error("Increase maxImageBytes or select a smaller region.");
}
export async function snapshotPdf(doc: PdfDoc | AssetDoc, source: Uint8Array | undefined, o: Options) {
  return pooled(async () => {
    const i = o.page - 1,
      p = doc.pages[i];
    if (!p) throw new Error(`Page ${o.page} outside the document.`);
    const design = "blocks" in p;
    const box = (id: string, b: ReturnType<typeof blockBounds>) => ({ id, x: b.x, y: b.y, w: b.width, h: b.height });
    const boxes = design
      ? p.blocks.map((b) => box(b.name, blockBounds(b)))
      : p.components.map((c) => box(c.id, componentBounds(c)));
    const diagnostics = design ? diagnoseAssetPage(p, o.page) : diagnoseTouchupPage(p, o.page);
    const crop = !design ? p.cropBox : null;
    const visible = { x: crop?.x ?? 0, y: crop?.y ?? 0, w: crop?.width ?? p.width, h: crop?.height ?? p.height };
    const clip = clipFor(visible, boxes, o);
    const requested = o.dpi ?? (clip === visible ? 120 : 220);
    const dpi = Math.min(requested, ((design ? 25.4 : 72) * 4096) / Math.max(p.width, p.height));
    const bytes = await singlePage(doc, source, i);
    const image = sharp(await raster(bytes, dpi));
    const { width: W, height: H } = await image.metadata();
    const sx = W / visible.w,
      sy = H / visible.h;
    const left = Math.max(0, Math.min(W - 1, Math.floor((clip.x - visible.x) * sx))),
      top = Math.max(0, Math.min(H - 1, Math.floor((clip.y - visible.y) * sy)));
    const width = Math.min(W - left, Math.ceil(clip.w * sx)),
      height = Math.min(H - top, Math.ceil(clip.h * sy));
    image.extract({ left, top, width, height });
    if (o.overlay && o.overlay !== "none") {
      const marks =
        o.overlay === "blocks"
          ? boxes
              .map(
                (b) =>
                  `<rect x="${(b.x - clip.x) * sx}" y="${(b.y - clip.y) * sy}" width="${b.w * sx}" height="${b.h * sy}"/>`,
              )
              .join("")
          : Array.from(
              { length: 9 },
              (_, j) => `<path d="M${(width * (j + 1)) / 10} 0v${height} M0 ${(height * (j + 1)) / 10}h${width}"/>`,
            ).join("");
      image.composite([
        {
          input: Buffer.from(
            `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><g fill="none" stroke="#1373ed" stroke-width="1.5" opacity="0.75">${marks}</g></svg>`,
          ),
        },
      ]);
    }
    const { data, info } = await encode(await image.png().toBuffer(), o);
    const mimeType = "image/" + info.format;
    const reducedToFit = dpi < requested || info.width < width || info.height < height || info.format === "jpeg";
    const metadata = {
      docId: doc.id,
      mode: design ? "design" : "touchup",
      page: o.page,
      version: doc.version,
      unit: design ? "mm" : "pt",
      clip,
      width: info.width,
      height: info.height,
      imageBytes: data.length,
      mimeType,
      dpi,
      reducedToFit,
      diagnostics,
      warnings: reducedToFit ? ["Resolution or quality reduced to fit preview limits."] : [],
    };
    return {
      content: [
        {
          type: "text" as const,
          text: `Page ${o.page} · ${info.width}×${info.height} · ${diagnostics.length} layout notes`,
        },
        { type: "image" as const, mimeType, data: data.toString("base64") },
      ],
      structuredContent: metadata,
    };
  });
}

// Shared helpers of the OCR tests: build a scanned (image-only) PDF from drawn text.
import { execFileSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument, rgb } from "@pdfme/pdf-lib";
import * as fontkit from "fontkit";
import { locateNotoSans } from "./paths.ts";

export async function scannedPdf(lines: string[], opts: { dpi?: number } = {}): Promise<Uint8Array> {
  const width = 595;
  const height = 842;
  const src = await PDFDocument.create();
  src.registerFontkit(fontkit as unknown as Parameters<PDFDocument["registerFontkit"]>[0]);
  const font = await src.embedFont(new Uint8Array(await fsp.readFile(locateNotoSans())), { subset: true });
  const page = src.addPage([width, height]);
  page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(1, 1, 1) });
  lines.forEach((text, i) => page.drawText(text, { x: 56, y: 760 - i * 40, size: 18, font, color: rgb(0, 0, 0) }));
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "ocr-fixture-"));
  try {
    await fsp.writeFile(path.join(dir, "src.pdf"), await src.save());
    execFileSync("pdftoppm", ["-png", "-r", String(opts.dpi ?? 200), "-singlefile", path.join(dir, "src.pdf"), path.join(dir, "raster")]);
    const scan = await PDFDocument.create();
    const png = await scan.embedPng(new Uint8Array(await fsp.readFile(path.join(dir, "raster.png"))));
    scan.addPage([width, height]).drawImage(png, { x: 0, y: 0, width, height });
    return await scan.save();
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

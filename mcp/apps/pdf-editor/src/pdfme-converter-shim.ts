// Replacement for @pdfme/converter (aliased in vite.config.ts). The Designer
// imports only `pdf2size` and `pdf2img` from it; the real package ships a
// ~34 MB PDFium WASM build that would make the single-file app unusable.
import { PDFDocument } from "@pdfme/pdf-lib";
import { PdfSource } from "./pdf-render.ts";

const MM_PER_PT = 25.4 / 72;

/** Copy: pdf.js may detach the buffer it is given, and pdfme reuses its own. */
function copyBytes(pdf: ArrayBuffer | Uint8Array): Uint8Array {
  return new Uint8Array(pdf instanceof Uint8Array ? pdf : new Uint8Array(pdf)).slice();
}

/** FNV-1a over the bytes: cheap identity for a background that is the same on every `updateTemplate`. */
function fingerprint(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return `${bytes.length}:${hash}`;
}

// pdfme calls pdf2img again on every updateTemplate, including each model edit,
// although the background PDF never changes. Re-rendering made the page flicker.
let lastRender: { key: string; pages: Promise<ArrayBuffer[]> } | undefined;

/** Page sizes in mm, read from the PDF itself. */
export async function pdf2size(pdf: ArrayBuffer | Uint8Array): Promise<Array<{ width: number; height: number }>> {
  const document = await PDFDocument.load(copyBytes(pdf), { updateMetadata: false });
  return document.getPages().map((page) => {
    const { width, height } = page.getSize();
    return { width: width * MM_PER_PT, height: height * MM_PER_PT };
  });
}

/** One PNG per page, rendered here with the pdf.js the touch-up editor uses. `scale` is device px per pt. */
export async function pdf2img(pdf: ArrayBuffer | Uint8Array, options: { scale?: number } = {}): Promise<ArrayBuffer[]> {
  const bytes = copyBytes(pdf);
  const scale = options.scale ?? 1;
  const key = `${fingerprint(bytes)}@${scale}`;
  let entry = lastRender;
  if (entry?.key !== key) {
    const pages = renderPages(bytes, scale);
    entry = { key, pages };
    lastRender = entry;
    // A failed render must not stay cached.
    pages.catch(() => {
      if (lastRender === entry) lastRender = undefined;
    });
  }
  return (await entry.pages).map((page) => page.slice(0));
}

async function renderPages(bytes: Uint8Array, scale: number): Promise<ArrayBuffer[]> {
  const source = await PdfSource.load(bytes);
  const pages: ArrayBuffer[] = [];
  for (let index = 0; index < source.pageCount; index++) {
    const bitmap = await source.render(index, 0, scale);
    try {
      pages.push(await (await fetch(bitmap.url)).arrayBuffer());
    } finally {
      URL.revokeObjectURL(bitmap.url);
    }
  }
  return pages;
}

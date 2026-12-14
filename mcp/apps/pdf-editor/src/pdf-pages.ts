import { PDFDocument } from "pdf-lib";

/**
 * Page-level operations on raw PDFs: joining files and pulling pages out.
 * Pure pdf-lib, so it runs wherever pdf-export.ts does. Pages are copied
 * as-is (vectors, fonts, links, intrinsic /Rotate stay intact).
 */

async function load(bytes: Uint8Array): Promise<PDFDocument> {
  return PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
}

/** Number of pages in a PDF, without keeping the parsed doc around. */
export async function pdfPageCount(bytes: Uint8Array): Promise<number> {
  return (await load(bytes)).getPageCount();
}

/** One PDF with every page of `parts`, in order. */
export async function mergePdfs(parts: Uint8Array[], title?: string): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  if (title) out.setTitle(title);
  out.setProducer("Langdock PDF editor");
  for (const part of parts) {
    if (!part?.length) continue;
    const src = await load(part);
    const pages = await out.copyPages(src, src.getPageIndices());
    for (const page of pages) out.addPage(page);
  }
  if (!out.getPageCount()) throw new Error("Nothing to merge: no pages in the input files");
  return out.save({ useObjectStreams: true });
}

/** A new PDF with only the 0-based `indices` of `bytes`, in the given order. */
export async function extractPages(bytes: Uint8Array, indices: number[], title?: string): Promise<Uint8Array> {
  const src = await load(bytes);
  const count = src.getPageCount();
  const valid = indices.filter((index) => index >= 0 && index < count);
  if (!valid.length) throw new Error("No pages selected");
  const out = await PDFDocument.create();
  if (title) out.setTitle(title);
  out.setProducer("Langdock PDF editor");
  const pages = await out.copyPages(src, valid);
  for (const page of pages) out.addPage(page);
  return out.save({ useObjectStreams: true });
}

/**
 * Parse page ranges like "1-3", "4", "5-" (1-based, inclusive) into 0-based
 * index lists, one per range. Ranges may overlap; order is kept.
 */
export function parseRanges(ranges: string[], pageCount: number): number[][] {
  if (pageCount < 1) throw new Error("Document has no pages");
  const out: number[][] = [];
  for (const raw of ranges) {
    const spec = raw.trim();
    if (!spec) continue;
    const indices: number[] = [];
    for (const part of spec.split(",")) {
      const m = part.trim().match(/^(\d+)?\s*(-\s*(\d+)?)?$/);
      if (!m || (!m[1] && !m[2])) throw new Error(`Bad page range "${part.trim()}". Use forms like "1-3", "4", or "5-".`);
      const start = m[1] ? Number(m[1]) : 1;
      const end = m[2] ? (m[3] ? Number(m[3]) : pageCount) : start;
      if (start < 1 || end > pageCount || start > end) {
        throw new Error(`Page range "${part.trim()}" is outside 1-${pageCount}`);
      }
      for (let page = start; page <= end; page++) indices.push(page - 1);
    }
    out.push(indices);
  }
  if (!out.length) throw new Error("No page ranges given");
  return out;
}

/** Two ranges: pages 1..afterPage and afterPage+1..end. */
export function splitAfter(afterPage: number, pageCount: number): number[][] {
  if (!Number.isInteger(afterPage) || afterPage < 1 || afterPage >= pageCount) {
    throw new Error(`afterPage must be between 1 and ${pageCount - 1} (the document has ${pageCount} pages)`);
  }
  return parseRanges([`1-${afterPage}`, `${afterPage + 1}-`], pageCount);
}

/** "1-3" / "4" / "2, 5-6" label for a 0-based index list. */
export function describeIndices(indices: number[]): string {
  const sorted = [...indices].map((index) => index + 1);
  const runs: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  for (const page of sorted.slice(1).concat(Number.NaN)) {
    if (page === prev + 1) {
      prev = page;
      continue;
    }
    runs.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = page;
    prev = page;
  }
  return runs.join(", ");
}

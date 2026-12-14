import { getInputFromTemplate, type Schema, type Template } from "@pdfme/common";
import { generate } from "@pdfme/generator";
import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFRawStream,
  PDFStream,
  PDFString,
} from "@pdfme/pdf-lib";
import {
  barcodes,
  checkbox,
  date,
  ellipse,
  image,
  line,
  radioGroup,
  rectangle,
  svg,
  table,
  text,
  time,
} from "@pdfme/schemas";
import zlib from "node:zlib";
import { MAX_PDF_BYTES } from "../store.ts";
import { getFontRegistry } from "./fonts.ts";
import {
  SOURCE_ATTACHMENT_NAME,
  SOURCE_FORMAT,
  SOURCE_FORMAT_VERSION,
  type AssetDoc,
  type AssetPage,
  type Block,
  type EmbeddedSource,
} from "./types.ts";
import { base64DecodedLength, validateLinkUrl, validatePages } from "./validate.ts";

/** Max decoded byte size for an embedded `pdf-editor-source.json` attachment (80 MB). */
export const MAX_EMBEDDED_SOURCE_BYTES = 80 * 1024 * 1024;

const PT2MM = 25.4 / 72;
const MM2PT = 72 / 25.4;

function toPdfmeSchema(block: Block, fallbackFontKey: string, hasFont: (key: string) => boolean): Schema {
  const clone = structuredClone(block) as Record<string, unknown>;
  delete clone.link;

  if (block.type === "text" || block.type === "date" || block.type === "time") {
    if (!block.fontName || !hasFont(block.fontName)) {
      clone.fontName = fallbackFontKey;
    }
  } else if (block.type === "table") {
    const headStyles = clone.headStyles as Record<string, unknown> | undefined;
    if (headStyles && (typeof headStyles.fontName !== "string" || !hasFont(headStyles.fontName))) {
      headStyles.fontName = fallbackFontKey;
    }
    const bodyStyles = clone.bodyStyles as Record<string, unknown> | undefined;
    if (bodyStyles && (typeof bodyStyles.fontName !== "string" || !hasFont(bodyStyles.fontName))) {
      bodyStyles.fontName = fallbackFontKey;
    }
  }

  return clone as unknown as Schema;
}

/** @pdfme/pdf-lib refuses to embed a basePdf page that has no /Contents entry (e.g. a blank page). */
async function ensureEmbeddableBackground(background: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const probe = await PDFDocument.load(background, { updateMetadata: false });
  let needsPatch = false;
  for (const page of probe.getPages()) {
    if (!page.node.Contents()) {
      const emptyStream = probe.context.flateStream(new Uint8Array(0));
      const ref = probe.context.register(emptyStream);
      page.node.set(PDFName.of("Contents"), ref);
      needsPatch = true;
    }
  }
  if (!needsPatch) {
    return background.slice();
  }
  const patched = await probe.save();
  return patched.slice();
}

/** PDF from the blocks over the background, real fonts subset-embedded, with the source attached. */
export async function exportAssetPdf(
  doc: Pick<AssetDoc, "title" | "version" | "pages">,
  background: Uint8Array,
  options?: { includeSource?: boolean },
): Promise<Uint8Array> {
  const registry = getFontRegistry();
  const schemas: Schema[][] = doc.pages.map((page) =>
    page.blocks.map((block) => toPdfmeSchema(block, registry.fallbackKey, (k) => registry.has(k))),
  );

  // Copy (and patch blank pages lacking /Contents) so pdfme can embed every page without mutating caller bytes.
  const template: Template = {
    basePdf: await ensureEmbeddableBackground(background),
    schemas,
  };
  const inputs = getInputFromTemplate(template);
  const font: Record<string, { data: Uint8Array<ArrayBuffer>; fallback?: boolean }> = {};
  for (const [key, entry] of Object.entries(registry.pdfmeFonts())) {
    font[key] = entry.fallback ? { data: entry.data.slice(), fallback: true } : { data: entry.data.slice() };
  }
  const generated = await generate({
    template,
    inputs,
    plugins: {
      text,
      image,
      rectangle,
      ellipse,
      line,
      qrcode: barcodes.qrcode,
      code128: barcodes.code128,
      ean13: barcodes.ean13,
      code39: barcodes.code39,
      upca: barcodes.upca,
      pdf417: barcodes.pdf417,
      table,
      checkbox,
      radioGroup,
      date,
      time,
      svg,
    },
    options: { font },
  });

  const pdfDoc = await PDFDocument.load(generated, { updateMetadata: false });
  if (doc.title) {
    pdfDoc.setTitle(doc.title);
  }

  const pdfPages = pdfDoc.getPages();
  for (let i = 0; i < doc.pages.length && i < pdfPages.length; i++) {
    const page = doc.pages[i]!;
    const pdfPage = pdfPages[i]!;
    const { height: pageHeightPt } = pdfPage.getSize();
    for (const block of page.blocks) {
      if (typeof block.link !== "string" || !block.link.trim()) continue;
      const checked = validateLinkUrl(block.link);
      if (!checked.ok || !checked.link) continue;

      const x1 = block.position.x * MM2PT;
      const y1 = pageHeightPt - (block.position.y + block.height) * MM2PT;
      const x2 = (block.position.x + block.width) * MM2PT;
      const y2 = pageHeightPt - block.position.y * MM2PT;
      const annot = pdfDoc.context.obj({
        Type: "Annot",
        Subtype: "Link",
        Rect: [x1, y1, x2, y2],
        Border: [0, 0, 0],
        A: {
          Type: "Action",
          S: "URI",
          URI: PDFString.of(checked.link),
        },
      });
      pdfPage.node.addAnnot(pdfDoc.context.register(annot));
    }
  }

  if (options?.includeSource !== false) {
    const source: EmbeddedSource = {
      format: SOURCE_FORMAT,
      formatVersion: SOURCE_FORMAT_VERSION,
      title: doc.title,
      version: doc.version,
      pages: doc.pages,
      backgroundPdf: Buffer.from(background.buffer, background.byteOffset, background.byteLength).toString("base64"),
    };
    const sourceBytes = new TextEncoder().encode(JSON.stringify(source));

    await pdfDoc.attach(sourceBytes, SOURCE_ATTACHMENT_NAME, {
      mimeType: "application/json",
      description: "Editable asset source for design mode",
    });
  }

  return pdfDoc.save();
}

function decodePdfText(obj: unknown): string | null {
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    return obj.decodeText();
  }
  return null;
}

function findEmbeddedFileSpec(node: PDFDict, targetName: string, depth = 0): PDFDict | null {
  if (depth > 16) return null;

  const names = node.lookupMaybe(PDFName.of("Names"), PDFArray);
  if (names) {
    for (let i = 0; i + 1 < names.size(); i += 2) {
      const name = decodePdfText(names.lookup(i));
      if (name === targetName) {
        const spec = names.lookupMaybe(i + 1, PDFDict);
        if (spec) return spec;
      }
    }
  }

  const kids = node.lookupMaybe(PDFName.of("Kids"), PDFArray);
  if (kids) {
    for (let i = 0; i < kids.size(); i++) {
      const child = kids.lookupMaybe(i, PDFDict);
      if (!child) continue;
      const found = findEmbeddedFileSpec(child, targetName, depth + 1);
      if (found) return found;
    }
  }

  return null;
}

function isPlainFlateDecode(dict: PDFDict): boolean {
  if (dict.lookup(PDFName.of("DecodeParms"))) return false;
  const filter = dict.lookup(PDFName.of("Filter"));
  if (filter instanceof PDFName) {
    return filter.asString() === "/FlateDecode";
  }
  if (filter instanceof PDFArray && filter.size() === 1) {
    const first = filter.lookup(0);
    return first instanceof PDFName && first.asString() === "/FlateDecode";
  }
  return false;
}

function decodeStreamBytes(stream: unknown, maxBytes = MAX_EMBEDDED_SOURCE_BYTES): Uint8Array | null {
  try {
    if (stream instanceof PDFRawStream) {
      const filter = stream.dict.lookup(PDFName.of("Filter"));
      if (!filter) {
        return stream.contents.length <= maxBytes ? stream.contents : null;
      }
      if (isPlainFlateDecode(stream.dict)) {
        const inflated = zlib.inflateSync(stream.contents, { maxOutputLength: maxBytes });
        return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
      }
      if (stream.contents.length > maxBytes * 2) return null;
      const decoded = decodePDFRawStream(stream).getBytes(maxBytes + 1);
      if (decoded.length > maxBytes) return null;
      return decoded instanceof Uint8Array
        ? decoded
        : new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
    }
    if (stream instanceof PDFStream) {
      const contents = stream.getContents();
      return contents.length <= maxBytes ? contents : null;
    }
    return null;
  } catch {
    return null;
  }
}

function isValidEmbeddedSource(value: unknown): value is EmbeddedSource {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  if (obj.format !== SOURCE_FORMAT) return false;
  if (obj.formatVersion !== SOURCE_FORMAT_VERSION) return false;
  if (typeof obj.title !== "string") return false;
  if (typeof obj.version !== "number" || !Number.isSafeInteger(obj.version) || obj.version < 1) return false;
  if (!Array.isArray(obj.pages) || obj.pages.length === 0) return false;
  if (typeof obj.backgroundPdf !== "string" || obj.backgroundPdf.length === 0) return false;
  return true;
}

/** The source attached by exportAssetPdf, or null when the PDF has none (or it is not valid). */
export async function readEmbeddedSource(
  bytes: Uint8Array,
): Promise<{ title: string; version: number; pages: AssetPage[]; background: Uint8Array } | null> {
  try {
    const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const namesDict = pdfDoc.catalog.lookupMaybe(PDFName.of("Names"), PDFDict);
    const embeddedFiles = namesDict?.lookupMaybe(PDFName.of("EmbeddedFiles"), PDFDict);
    if (!embeddedFiles) return null;

    const fileSpec = findEmbeddedFileSpec(embeddedFiles, SOURCE_ATTACHMENT_NAME);
    if (!fileSpec) return null;

    const ef = fileSpec.lookupMaybe(PDFName.of("EF"), PDFDict);
    if (!ef) return null;

    const stream = ef.lookup(PDFName.of("F")) ?? ef.lookup(PDFName.of("UF"));
    const decoded = decodeStreamBytes(stream, MAX_EMBEDDED_SOURCE_BYTES);
    if (!decoded) return null;

    const parsed: unknown = JSON.parse(new TextDecoder().decode(decoded));
    if (!isValidEmbeddedSource(parsed)) return null;

    const cleanBgBase64 = parsed.backgroundPdf.replace(/\s+/g, "");
    if (base64DecodedLength(cleanBgBase64) > MAX_PDF_BYTES) return null;

    const background = new Uint8Array(Buffer.from(cleanBgBase64, "base64"));
    // Basic PDF header and size check so corrupt or oversized base64 does not slip through.
    if (
      background.length < 5 ||
      background.length > MAX_PDF_BYTES ||
      new TextDecoder("latin1").decode(background.subarray(0, 5)) !== "%PDF-"
    ) {
      return null;
    }

    const bgDoc = await PDFDocument.load(background, { ignoreEncryption: true, updateMetadata: false });
    const pageSizes = bgDoc.getPages().map((page) => {
      const { width, height } = page.getSize();
      const angle = ((page.getRotation().angle % 360) + 360) % 360;
      const rotated = angle === 90 || angle === 270;
      return {
        width: (rotated ? height : width) * PT2MM,
        height: (rotated ? width : height) * PT2MM,
      };
    });
    const checked = validatePages(parsed.pages, { pageSizes, fonts: getFontRegistry() });
    if (!checked.ok) return null;

    return {
      title: parsed.title,
      version: parsed.version,
      pages: parsed.pages,
      background,
    };
  } catch {
    return null;
  }
}

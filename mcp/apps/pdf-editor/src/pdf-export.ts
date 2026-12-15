import {
  BlendMode,
  LineCapStyle,
  LineJoinStyle,
  PDFDocument,
  PDFFont,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFRef,
  PDFString,
  StandardFonts,
  StandardFontEmbedder,
  clip,
  degrees,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
  setLineJoin,
} from "pdf-lib";
import { arrowGeometry } from "./rendered-bounds.ts";
import * as fontkitNs from "fontkit";
import { getFontRegistry } from "./asset/fonts.ts";
import { renderBarcodePngBytes, validateBarcodeValue } from "./barcode.ts";
import { applyFormEdits, safeRemoveField } from "./pdf-forms.ts";
import { resolveTouchUpPdfFont } from "./touchup-fonts.ts";
import type {
  Component,
  HeaderFooterConfig,
  Page,
  PdfDoc,
  Point,
  Rotation,
  WatermarkConfig,
} from "./types.ts";

export { applyFormEdits } from "./pdf-forms.ts";

const MAX_DRAW_POINTS = 5000;
const REDACT_RASTER_DPI = 150;
const REDACT_RASTER_TIMEOUT_MS = 15_000;

export type ExportPdfOptions = {
  /** Preserve page numbering when rendering just one page. */
  pageContext?: { index: number; total: number };
  /** Optional output collector; indices are one-based. */
  rasterizedPages?: number[];
  /** Pre-rendered raster PNG bytes keyed by 0-based page index in `doc.pages`. */
  redactedPagePngs?: Map<number, Uint8Array> | Record<number, Uint8Array>;
  /** When true, flatten pages (using `redactedPagePngs` when provided) and flatten AcroForms. */
  flatten?: boolean;
};

/** Whether any page in `doc` contains a whiteout/redaction rectangle. */
export function requiresRaster(c: Component) {
  return c.redact === true || (c.role === "whiteout" && !c.coverFor);
}
export function rasterizedPages(doc: PdfDoc) {
  return doc.pages.flatMap((page, i) => (page.components.some(requiresRaster) ? [i + 1] : []));
}
export function hasRedactions(doc: PdfDoc): boolean {
  return doc.pages.some((page) => page.components.some(requiresRaster));
}

function getRedactedPng(
  redactedPagePngs: ExportPdfOptions["redactedPagePngs"],
  pageIndex: number,
): Uint8Array | undefined {
  if (!redactedPagePngs) return undefined;
  if (redactedPagePngs instanceof Map) return redactedPagePngs.get(pageIndex);
  return redactedPagePngs[pageIndex];
}

function fmt(n: number): string {
  const rounded = Math.round(n * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/**
 * Turn a doc back into a PDF. Runs in the browser (Download) and in Node (the
 * MCP export tool) off the same code: pdf-lib is pure JS.
 *
 * The original pages are copied as-is (vectors, fonts, links, and optionally
 * interactive AcroForms stay intact); the edits are drawn on top. Pages can be
 * reordered, rotated, cropped, dropped, added blank, or raster-redacted.
 */
async function rasterizeRedactedPagePng(
  source: Uint8Array | null | undefined,
  src: PDFDocument | null,
  doc: PdfDoc,
  page: Page,
  hasSourceAcroForm: boolean,
): Promise<Uint8Array> {
  if (typeof process === "undefined" || !process.versions?.node) {
    throw new Error("True redaction requires server export.");
  }
  const [{ execFile }, fsp, os, path, { promisify }] = await Promise.all([
    import("node:child_process"),
    import("node:fs/promises"),
    import("node:os"),
    import("node:path"),
    import("node:util"),
  ]);
  const execFileAsync = promisify(execFile);

  const tempDoc = await PDFDocument.create();
  let copyFrom = src;
  if (hasSourceAcroForm && source) {
    const formSrc = await PDFDocument.load(source, { ignoreEncryption: true, updateMetadata: false });
    applyFormEdits(formSrc, doc.formValues, true);
    copyFrom = formSrc;
  }
  const fromSource = copyFrom && page.sourceIndex >= 0;
  const tempPage = fromSource
    ? tempDoc.addPage((await tempDoc.copyPages(copyFrom!, [page.sourceIndex]))[0])
    : tempDoc.addPage([page.width, page.height]);
  if (!fromSource) {
    const bg = parseColor(page.background);
    if (bg) tempPage.drawRectangle({ x: 0, y: 0, width: page.width, height: page.height, color: rgb(bg.r, bg.g, bg.b) });
  }
  // Render at the stored CropBox scale, independent of renderer UserUnit support.
  tempPage.node.delete(PDFName.of("UserUnit"));
  const intrinsic = normalizeRotation(tempPage.getRotation().angle);
  const total = fromSource ? normalizeRotation(intrinsic + page.rotation) : 0;
  tempPage.setRotation(degrees(total));

  const box = tempPage.getCropBox();
  const space = new DisplaySpace(total, box.x, box.y, box.x + box.width, box.y + box.height);
  const tempFonts = new FontCache(tempDoc);
  for (const component of page.components) {
    // Security covers must be opaque, regardless of the UI fill/opacity.
    if (requiresRaster(component)) {
      const fill = parseColor(component.background ?? "");
      drawBox(
        tempPage,
        {
          ...component,
          type: "rect",
          opacity: 1,
          background: component.redact ? "#000000" : fill?.a === 1 ? component.background : "#ffffff",
          border: undefined,
          blend: undefined,
          borderRadius: 0,
        },
        space,
      );
    } else await drawComponent(tempPage, component, space, tempFonts, tempDoc, page);
  }
  const tempBytes = await tempDoc.save({ useObjectStreams: false });

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "pdf-redact-"));
  try {
    const pdfPath = path.join(dir, "page.pdf");
    const outPrefix = path.join(dir, "out");
    await fsp.writeFile(pdfPath, tempBytes);
    await execFileAsync(
      "pdftoppm",
      ["-png", "-cropbox", "-r", String(REDACT_RASTER_DPI), "-f", "1", "-l", "1", "-singlefile", pdfPath, outPrefix],
      { timeout: REDACT_RASTER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
    );
    const pngBytes = await fsp.readFile(`${outPrefix}.png`);
    if (pngBytes.length === 0) {
      throw new Error("Server-side redaction produced an empty PNG");
    }
    return new Uint8Array(pngBytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Server-side redaction rasterization failed: ${msg}`);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function docToPdf(doc: PdfDoc, source?: Uint8Array | null, options?: ExportPdfOptions): Promise<Uint8Array> {
  const src = source?.length ? await PDFDocument.load(source, { ignoreEncryption: true, updateMetadata: false }) : null;
  // Never reuse the source document on redacted exports: detached objects
  // in its original cross-reference table may still contain the old text.
  const flattenForms = Boolean(doc.flattenForms || options?.flatten || hasRedactions(doc));
  const hasSourceAcroForm = Boolean(src && src.catalog.has(PDFName.of("AcroForm")));

  const srcCount = src ? src.getPageCount() : 0;
  const pagePlans = doc.pages.map((page, pageIndex) => {
    // A client preview is never authoritative for a page containing a real redaction.
    const redactedPng = page.components.some((c) => c.redact === true)
      ? undefined
      : getRedactedPng(options?.redactedPagePngs, pageIndex);
    const hasWhiteout = page.components.some(requiresRaster);
    const useRedactedPng = Boolean(redactedPng?.length && (hasWhiteout || options?.flatten));
    const usesSourcePage = Boolean(!useRedactedPng && src && page.sourceIndex >= 0 && page.sourceIndex < srcCount);
    return { page, pageIndex, hasWhiteout, redactedPng, useRedactedPng, usesSourcePage };
  });

  for (const plan of pagePlans) {
    if (plan.hasWhiteout && !plan.useRedactedPng) {
      const png = await rasterizeRedactedPagePng(source, src, doc, plan.page, hasSourceAcroForm);
      plan.redactedPng = png;
      plan.useRedactedPng = true;
      plan.usesSourcePage = false;
    }
  }

  options?.rasterizedPages?.push(...pagePlans.filter((p) => p.useRedactedPng).map((p) => p.pageIndex + 1));
  const anySourcePageKept = pagePlans.some((p) => p.usesSourcePage);
  const preserveInteractiveForms = Boolean(hasSourceAcroForm && !flattenForms && anySourcePageKept);

  let out: PDFDocument;
  const reusedSourcePages = new Map<number, PDFPage>();
  const clonedSourcePages = new Map<number, PDFPage>();

  if (preserveInteractiveForms && src) {
    out = src;
    applyFormEdits(out, doc.formValues, false);

    const origPages = out.getPages();
    const keptSourceIndices = new Set<number>();
    for (const plan of pagePlans) {
      if (plan.usesSourcePage) keptSourceIndices.add(plan.page.sourceIndex);
    }
    const keptPageRefs = new Set<PDFRef>();
    for (const idx of keptSourceIndices) keptPageRefs.add(origPages[idx]!.ref);

    // Clean up AcroForm fields/widgets on dropped or rasterized pages while all pages are still present.
    const form = out.getForm();
    for (const field of [...form.getFields()]) {
      const widgets = field.acroField.getWidgets();
      const keptMask = widgets.map((widget) => {
        const pRef = widget.P();
        if (pRef instanceof PDFRef) return keptPageRefs.has(pRef);
        const wRef = out.context.getObjectRef(widget.dict);
        const pg = wRef ? out.findPageForAnnotationRef(wRef) : undefined;
        return pg ? keptPageRefs.has(pg.ref) : false;
      });
      if (!keptMask.some(Boolean)) {
        safeRemoveField(out, form, field);
      } else if (keptMask.some((kept) => !kept)) {
        for (let i = widgets.length - 1; i >= 0; i--) {
          if (!keptMask[i]) {
            try {
              field.acroField.removeWidget(i);
            } catch {
              // Ignore
            }
          }
        }
      }
    }
    if (form.getFields().length === 0) {
      out.catalog.delete(PDFName.of("AcroForm"));
    }

    // Pre-clone duplicated sourceIndex pages before clearing the page tree.
    const seen = new Set<number>();
    for (const plan of pagePlans) {
      if (!plan.usesSourcePage) continue;
      if (!seen.has(plan.page.sourceIndex)) {
        seen.add(plan.page.sourceIndex);
        reusedSourcePages.set(plan.pageIndex, origPages[plan.page.sourceIndex]!);
      } else {
        const [clone] = await out.copyPages(out, [plan.page.sourceIndex]);
        if (clone) clonedSourcePages.set(plan.pageIndex, clone);
      }
    }

    while (out.getPageCount() > 0) out.removePage(0);
  } else {
    if (src && hasSourceAcroForm && flattenForms) {
      applyFormEdits(src, doc.formValues, true);
    }
    out = await PDFDocument.create();
  }

  const docTitle = doc.metadata?.title?.trim() ?? doc.title;
  out.setTitle(docTitle);
  // When retaining interactive forms, out can be the original PDF.
  if (doc.metadata?.title === "") out.catalog.delete(PDFName.of("Metadata"));
  if (doc.metadata?.author === "") out.setAuthor("");
  if (doc.metadata?.subject === "") out.setSubject("");
  if (doc.metadata?.keywords === "") out.setKeywords([]);
  out.setProducer("Langdock PDF editor");
  if (doc.metadata?.author?.trim()) out.setAuthor(doc.metadata.author.trim());
  if (doc.metadata?.subject?.trim()) out.setSubject(doc.metadata.subject.trim());
  if (doc.metadata?.keywords?.trim()) {
    const keywords = doc.metadata.keywords
      .split(/[,;]+/)
      .map((k) => k.trim())
      .filter(Boolean);
    if (keywords.length) out.setKeywords(keywords);
  }

  const fonts = new FontCache(out);

  for (const plan of pagePlans) {
    const { page, pageIndex, redactedPng, useRedactedPng, usesSourcePage } = plan;
    let target: PDFPage;
    let total: Rotation = 0;

    if (useRedactedPng && redactedPng) {
      target = out.addPage([page.width, page.height]);
      if (src && page.sourceIndex >= 0 && page.sourceIndex < srcCount) {
        const unit = src.getPage(page.sourceIndex).node.lookup(PDFName.of("UserUnit"));
        if (unit instanceof PDFNumber) target.node.set(PDFName.of("UserUnit"), PDFNumber.of(unit.asNumber()));
      }
      const embedded = await embedRasterBytes(out, redactedPng);
      if (embedded) {
        target.drawImage(embedded, { x: 0, y: 0, width: page.width, height: page.height });
      }
    } else if (usesSourcePage && src) {
      if (preserveInteractiveForms) {
        const existing = reusedSourcePages.get(pageIndex) ?? clonedSourcePages.get(pageIndex);
        target = out.addPage(existing!);
      } else {
        const [copied] = await out.copyPages(src, [page.sourceIndex]);
        target = out.addPage(copied!);
      }
      const intrinsic = normalizeRotation(target.getRotation().angle);
      total = normalizeRotation(intrinsic + page.rotation);
      target.setRotation(degrees(total));
    } else {
      // Blank pages are created in their displayed orientation; nothing to rotate.
      target = out.addPage([page.width, page.height]);
      const bg = parseColor(page.background);
      if (bg && (bg.r < 0.999 || bg.g < 0.999 || bg.b < 0.999)) {
        target.drawRectangle({
          x: 0,
          y: 0,
          width: page.width,
          height: page.height,
          color: rgb(bg.r, bg.g, bg.b),
        });
      }
    }

    const box = target.getCropBox();
    const space = new DisplaySpace(total, box.x, box.y, box.x + box.width, box.y + box.height);

    if (!useRedactedPng) {
      for (const component of page.components) {
        await drawComponent(target, component, space, fonts, out, page);
        addLinkAnnotation(target, component, space, out);
      }
    } else {
      for (const component of page.components) {
        addLinkAnnotation(target, component, space, out);
      }
    }

    let visibleBox = { x: 0, y: 0, width: page.width, height: page.height };
    if (page.cropBox) {
      const cx = Math.max(0, Math.min(page.cropBox.x, Math.max(0, page.width - 1)));
      const cy = Math.max(0, Math.min(page.cropBox.y, Math.max(0, page.height - 1)));
      const cw = Math.max(1, Math.min(page.cropBox.width, Math.max(1, page.width - cx)));
      const ch = Math.max(1, Math.min(page.cropBox.height, Math.max(1, page.height - cy)));
      visibleBox = { x: cx, y: cy, width: cw, height: ch };
      const pdfCrop = space.bounds(cx, cy, cw, ch);
      target.setCropBox(pdfCrop.x, pdfCrop.y, pdfCrop.width, pdfCrop.height);
    }

    if (doc.headerFooter) {
      await drawHeaderFooter(
        target,
        doc.headerFooter,
        space,
        fonts,
        options?.pageContext?.index ?? pageIndex,
        options?.pageContext?.total ?? doc.pages.length,
        docTitle,
        visibleBox,
      );
    }

    if (doc.watermark?.text?.trim()) {
      await drawWatermark(target, doc.watermark, space, fonts);
    }
  }

  return out.save({ useObjectStreams: true });
}

export const exportPdf = docToPdf;

async function embedRasterBytes(doc: PDFDocument, bytes: Uint8Array) {
  const isPng =
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47;
  try {
    return isPng ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  } catch {
    try {
      return isPng ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
    } catch {
      return null;
    }
  }
}

function parseSafeUri(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

function addLinkAnnotation(
  page: PDFPage,
  component: Component,
  space: DisplaySpace,
  doc: PDFDocument,
): void {
  const uri = parseSafeUri(component.link);
  if (!uri) return;

  let lx = component.x;
  let ly = component.y;
  let lw = component.width;
  let lh = component.height;
  if (
    component.type === "arrow" &&
    component.x2 != null &&
    component.y2 != null &&
    (!component.points || component.points.length === 0)
  ) {
    const pad = Math.max(4, (component.strokeWidth ?? 2.5) * 2);
    lx = Math.min(component.x, component.x2) - pad;
    ly = Math.min(component.y, component.y2) - pad;
    lw = Math.abs(component.x2 - component.x) + 2 * pad;
    lh = Math.abs(component.y2 - component.y) + 2 * pad;
  }

  const b = space.bounds(lx, ly, Math.max(1, lw), Math.max(1, lh));
  const annotDict = doc.context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of("Link"),
    Rect: [b.x, b.y, b.x + b.width, b.y + b.height],
    Border: [0, 0, 0],
    A: {
      Type: PDFName.of("Action"),
      S: PDFName.of("URI"),
      URI: PDFString.of(uri),
    },
  });
  const annotRef = doc.context.register(annotDict);
  page.node.addAnnot(annotRef);
}

async function drawHeaderFooter(
  page: PDFPage,
  hf: HeaderFooterConfig,
  space: DisplaySpace,
  fonts: FontCache,
  pageIndex: number,
  totalPages: number,
  docTitle: string,
  visible: { x: number; y: number; width: number; height: number },
): Promise<void> {
  const startPage = Math.max(1, Math.floor(Number.isFinite(hf.startPage) ? hf.startPage! : 1));
  if (pageIndex + 1 < startPage) return;

  const hasAnyPageToken = [
    hf.headerLeft,
    hf.headerCenter,
    hf.headerRight,
    hf.footerLeft,
    hf.footerCenter,
    hf.footerRight,
  ].some((v) => v?.includes("{page}"));

  let footerCenter = hf.footerCenter;
  let footerRight = hf.footerRight;
  if (hf.pageNumbers && !hasAnyPageToken) {
    if (!footerCenter?.trim()) footerCenter = "{page} / {pages}";
    else if (!footerRight?.trim()) footerRight = "{page} / {pages}";
  }

  const slots: Array<{
    raw: string | undefined;
    pos: "header" | "footer";
    align: "left" | "center" | "right";
  }> = [
    { raw: hf.headerLeft, pos: "header", align: "left" },
    { raw: hf.headerCenter, pos: "header", align: "center" },
    { raw: hf.headerRight, pos: "header", align: "right" },
    { raw: hf.footerLeft, pos: "footer", align: "left" },
    { raw: footerCenter, pos: "footer", align: "center" },
    { raw: footerRight, pos: "footer", align: "right" },
  ];

  if (!slots.some((s) => s.raw?.trim())) return;

  const rawSize = hf.fontSize ?? 9;
  const fontSize = Math.max(6, Math.min(36, Number.isFinite(rawSize) ? rawSize : 9));
  const color =
    parseColor(hf.color ?? "#64748b") ?? { r: 100 / 255, g: 116 / 255, b: 139 / 255, a: 1 };
  const font = await fonts.get(400);
  const dateStr = new Date().toISOString().slice(0, 10);
  const rotate = degrees(space.rotation);

  const marginX = Math.min(36, Math.max(12, visible.width * 0.06));
  const marginY = Math.min(24, Math.max(fontSize + 4, visible.height * 0.05));
  const headerY = visible.y + marginY;
  const footerY = visible.y + visible.height - Math.max(8, marginY - fontSize * 0.75);

  for (const slot of slots) {
    if (!slot.raw?.trim()) continue;
    const expanded = slot.raw.replace(/\{(page|pages|date|title)\}/g, (_, key: string) => {
      switch (key) {
        case "page":
          return String(pageIndex + 1);
        case "pages":
          return String(totalPages);
        case "date":
          return dateStr;
        case "title":
          return docTitle;
        default:
          return "";
      }
    });
    const text = sanitize(expanded, font).trim();
    if (!text) continue;

    const textWidth = font.widthOfTextAtSize(text, fontSize);
    let dx = visible.x + marginX;
    if (slot.align === "center") dx = visible.x + (visible.width - textWidth) / 2;
    else if (slot.align === "right") dx = visible.x + visible.width - marginX - textWidth;

    const dy = slot.pos === "header" ? headerY : footerY;
    const p = space.point(dx, dy);
    page.drawText(text, {
      x: p.x,
      y: p.y,
      size: fontSize,
      font,
      rotate,
      color: rgb(color.r, color.g, color.b),
      opacity: color.a,
    });
  }
}

async function drawWatermark(
  page: PDFPage,
  watermark: WatermarkConfig,
  space: DisplaySpace,
  fonts: FontCache,
) {
  const rawText = watermark.text?.trim();
  if (!rawText) return;

  const font = await fonts.get(700);
  const sanitized = sanitize(rawText, font).trim();
  if (!sanitized) return;

  const lines = sanitized.split("\n");
  const rawSize = watermark.fontSize ?? 48;
  const fontSize = Math.max(6, Math.min(300, Number.isFinite(rawSize) ? rawSize : 48));
  const rawOpacity = watermark.opacity ?? 0.18;
  const opacity = Math.max(0, Math.min(1, Number.isFinite(rawOpacity) ? rawOpacity : 0.18));
  if (opacity <= 0) return;

  const color =
    parseColor(watermark.color ?? "#64748b") ?? { r: 100 / 255, g: 116 / 255, b: 139 / 255, a: 1 };
  const displayAngle = Number.isFinite(watermark.angle) ? watermark.angle! : -35;
  const pdfAngle = space.rotation - displayAngle;
  const rad = (pdfAngle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const box = page.getCropBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  const capHeight = font.heightAtSize(fontSize, { descender: false }) || fontSize * 0.72;
  const lineHeight = fontSize * 1.2;
  const totalHeight = capHeight + (lines.length - 1) * lineHeight;
  const rotate = degrees(pdfAngle);

  lines.forEach((line, index) => {
    if (!line) return;
    const lineWidth = font.widthOfTextAtSize(line, fontSize);
    const localX = -lineWidth / 2;
    const localY = totalHeight / 2 - capHeight - index * lineHeight;
    const x = cx + localX * cos - localY * sin;
    const y = cy + localX * sin + localY * cos;
    page.drawText(line, {
      x,
      y,
      size: fontSize,
      font,
      rotate,
      color: rgb(color.r, color.g, color.b),
      opacity: color.a * opacity,
    });
  });
}

function normalizeRotation(angle: number): Rotation {
  const r = (((Math.round(angle / 90) * 90) % 360) + 360) % 360;
  return r as Rotation;
}

/**
 * Maps the editor's top-left display coordinates (which already include the
 * page's rotation, as pdf.js renders it) into PDF user space, and gives the
 * rotation each drawing needs so it reads upright on screen.
 */
class DisplaySpace {
  constructor(
    readonly rotation: Rotation,
    private readonly x0: number,
    private readonly y0: number,
    private readonly x1: number,
    private readonly y1: number,
  ) {}

  point(dx: number, dy: number): { x: number; y: number } {
    switch (this.rotation) {
      case 90:
        return { x: this.x0 + dy, y: this.y0 + dx };
      case 180:
        return { x: this.x1 - dx, y: this.y0 + dy };
      case 270:
        return { x: this.x1 - dy, y: this.y1 - dx };
      default:
        return { x: this.x0 + dx, y: this.y1 - dy };
    }
  }

  /** pdf-lib anchors drawings at their bottom-left and rotates around it. */
  anchor(x: number, y: number, _w: number, h: number): { x: number; y: number } {
    return this.point(x, y + h);
  }

  /** Axis-aligned PDF bounds of a display box (for clipping, cropBox, links). */
  bounds(x: number, y: number, w: number, h: number): { x: number; y: number; width: number; height: number } {
    const corners = [this.point(x, y), this.point(x + w, y), this.point(x, y + h), this.point(x + w, y + h)];
    const xs = corners.map((c) => c.x);
    const ys = corners.map((c) => c.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
  }
}

type PdfLibFontkit = Parameters<PDFDocument["registerFontkit"]>[0];

function createPdfLibFontkit(): PdfLibFontkit {
  const fkModule = fontkitNs as {
    create?: typeof fontkitNs.create;
    default?: { create: typeof fontkitNs.create };
  };
  const createFn = fkModule.create ?? fkModule.default?.create;
  if (!createFn) {
    throw new Error("fontkit.create is unavailable");
  }
  const fontkitAdapter = {
    create(buffer: Uint8Array, postscriptName?: string) {
      const nodeBuf = Buffer.isBuffer(buffer)
        ? buffer
        : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const parsed = createFn(nodeBuf, postscriptName);
      const font = "unitsPerEm" in parsed ? parsed : parsed.fonts[0];
      if (!font) {
        throw new Error("Failed to parse font bytes with fontkit");
      }
      const origCreateSubset = font.createSubset.bind(font);
      const wrappedFont = Object.create(font) as fontkitNs.Font & {
        createSubset: () => fontkitNs.Subset & {
          encodeStream: () => {
            on(event: string, listener: (arg?: unknown) => void): unknown;
          };
        };
      };
      wrappedFont.createSubset = () => {
        const subset = origCreateSubset();
        const wrappedSubset = Object.create(subset) as fontkitNs.Subset & {
          encodeStream: () => {
            on(event: string, listener: (arg?: unknown) => void): unknown;
          };
        };
        wrappedSubset.encodeStream = () => {
          const listeners = new Map<string, Array<(arg?: unknown) => void>>();
          const stream = {
            on(event: string, listener: (arg?: unknown) => void) {
              let list = listeners.get(event);
              if (!list) {
                list = [];
                listeners.set(event, list);
              }
              list.push(listener);
              return stream;
            },
          };
          queueMicrotask(() => {
            try {
              const encoded = subset.encode();
              for (const fn of listeners.get("data") ?? []) fn(encoded);
              for (const fn of listeners.get("end") ?? []) fn();
            } catch (err) {
              for (const fn of listeners.get("error") ?? []) fn(err);
            }
          });
          return stream;
        };
        return wrappedSubset;
      };
      return wrappedFont;
    },
  };
  return fontkitAdapter as unknown as PdfLibFontkit;
}

class FontCache {
  private readonly fonts = new Map<string, PDFFont>();
  private fontkitRegistered = false;

  constructor(private readonly doc: PDFDocument) {}

  async get(weight: number, fontFamily?: string): Promise<PDFFont> {
    const resolved = resolveTouchUpPdfFont(fontFamily, weight);
    if (resolved.kind === "standard") {
      const cacheKey = `standard:${resolved.standardFont}`;
      let cached = this.fonts.get(cacheKey);
      if (!cached) {
        cached = await this.doc.embedFont(StandardFonts[resolved.standardFont]);
        this.fonts.set(cacheKey, cached);
      }
      return cached;
    }

    const cacheKey = `bundled:${resolved.fontKey}`;
    let cached = this.fonts.get(cacheKey);
    if (!cached) {
      if (!this.fontkitRegistered) {
        this.doc.registerFontkit(createPdfLibFontkit());
        this.fontkitRegistered = true;
      }
      const bytes = getFontRegistry().bytes(resolved.fontKey);
      cached = await this.doc.embedFont(bytes, { subset: true });
      this.fonts.set(cacheKey, cached);
    }
    return cached;
  }
}

function roundedRectSvgPath(w: number, h: number, r: number): string {
  const rw = fmt(w);
  const rh = fmt(h);
  const rr = fmt(r);
  const wr = fmt(w - r);
  const hr = fmt(h - r);
  return `M ${rr} 0 L ${wr} 0 Q ${rw} 0 ${rw} ${rr} L ${rw} ${hr} Q ${rw} ${rh} ${wr} ${rh} L ${rr} ${rh} Q 0 ${rh} 0 ${hr} L 0 ${rr} Q 0 0 ${rr} 0 Z`;
}

function drawBox(page: PDFPage, component: Component, space: DisplaySpace): void {
  const fill = component.background ? parseColor(component.background) : null;
  const border = component.border ? parseBorder(component.border) : null;
  if (!fill && !border) return;
  if (component.opacity <= 0) return;

  const { x, y, width, height } = component;
  const radius = Math.max(0, Math.min(component.borderRadius ?? 0, width / 2, height / 2));
  const blendMode = component.blend === "multiply" ? BlendMode.Multiply : undefined;
  const rotate = degrees(space.rotation);

  if (radius <= 0.01) {
    const anchor = space.anchor(x, y, width, height);
    page.drawRectangle({
      x: anchor.x,
      y: anchor.y,
      width,
      height,
      rotate,
      color: fill ? rgb(fill.r, fill.g, fill.b) : undefined,
      opacity: fill ? fill.a * component.opacity : undefined,
      borderColor: border ? rgb(border.color.r, border.color.g, border.color.b) : undefined,
      borderWidth: border?.width,
      borderOpacity: border ? border.color.a * component.opacity : undefined,
      blendMode,
    });
    return;
  }

  const origin = space.point(x, y);
  page.drawSvgPath(roundedRectSvgPath(width, height, radius), {
    x: origin.x,
    y: origin.y,
    rotate,
    color: fill ? rgb(fill.r, fill.g, fill.b) : undefined,
    opacity: fill ? fill.a * component.opacity : undefined,
    borderColor: border ? rgb(border.color.r, border.color.g, border.color.b) : undefined,
    borderWidth: border?.width,
    borderOpacity: border ? border.color.a * component.opacity : undefined,
    blendMode,
  });
}

function drawArrow(page: PDFPage, component: Component, space: DisplaySpace): void {
  const { pts, sw, end, dx, dy, segLen, headLen } = arrowGeometry(component);
  const color =
    parseColor(component.color ?? "#dc2626") ?? { r: 220 / 255, g: 38 / 255, b: 38 / 255, a: 1 };
  const alpha = color.a * component.opacity;
  if (alpha <= 0) return;

  if (segLen < 0.01 && pts.length === 2) return;
  const drawHead = headLen > 0;
  const shaftPts = pts.map((p) => ({ ...p }));
  let ux = 0;
  let uy = 0;
  if (drawHead) {
    ux = dx / segLen;
    uy = dy / segLen;
    shaftPts[shaftPts.length - 1] = {
      x: end.x - ux * headLen * 0.75,
      y: end.y - uy * headLen * 0.75,
    };
  }

  const origin = space.point(0, 0);
  const rotate = degrees(space.rotation);

  const shaftPath = shaftPts
    .map((p, idx) => `${idx === 0 ? "M" : "L"} ${fmt(p.x)} ${fmt(p.y)}`)
    .join(" ");

  page.pushOperators(pushGraphicsState(), setLineJoin(LineJoinStyle.Round));
  page.drawSvgPath(shaftPath, {
    x: origin.x,
    y: origin.y,
    rotate,
    borderColor: rgb(color.r, color.g, color.b),
    borderWidth: sw,
    borderOpacity: alpha,
    borderLineCap: LineCapStyle.Round,
  });
  page.pushOperators(popGraphicsState());

  if (drawHead) {
    const bx = end.x - ux * headLen;
    const by = end.y - uy * headLen;
    const headHalf = headLen * 0.42;
    const lx = bx - uy * headHalf;
    const ly = by + ux * headHalf;
    const rx = bx + uy * headHalf;
    const ry = by - ux * headHalf;
    const headPath = `M ${fmt(end.x)} ${fmt(end.y)} L ${fmt(lx)} ${fmt(ly)} L ${fmt(rx)} ${fmt(ry)} Z`;
    page.drawSvgPath(headPath, {
      x: origin.x,
      y: origin.y,
      rotate,
      color: rgb(color.r, color.g, color.b),
      opacity: alpha,
    });
  }
}

function drawPen(page: PDFPage, component: Component, space: DisplaySpace): void {
  const rawPts = (component.points ?? []).slice(0, MAX_DRAW_POINTS);
  if (rawPts.length === 0) return;

  const sw = Math.max(0.5, component.strokeWidth ?? 2);
  const color =
    parseColor(component.color ?? "#111111") ?? { r: 17 / 255, g: 17 / 255, b: 17 / 255, a: 1 };
  const alpha = color.a * component.opacity;
  if (alpha <= 0) return;

  const { x, y } = component;
  const pts = rawPts.map((p) => ({ x: x + p.x, y: y + p.y }));

  if (pts.length === 1) {
    const p = space.point(pts[0]!.x, pts[0]!.y);
    page.drawEllipse({
      x: p.x,
      y: p.y,
      xScale: sw / 2,
      yScale: sw / 2,
      color: rgb(color.r, color.g, color.b),
      opacity: alpha,
    });
    return;
  }

  let path = `M ${fmt(pts[0]!.x)} ${fmt(pts[0]!.y)}`;
  if (pts.length === 2) {
    path += ` L ${fmt(pts[1]!.x)} ${fmt(pts[1]!.y)}`;
  } else {
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i]!.x + pts[i + 1]!.x) / 2;
      const my = (pts[i]!.y + pts[i + 1]!.y) / 2;
      path += ` Q ${fmt(pts[i]!.x)} ${fmt(pts[i]!.y)} ${fmt(mx)} ${fmt(my)}`;
    }
    const last = pts[pts.length - 1]!;
    path += ` L ${fmt(last.x)} ${fmt(last.y)}`;
  }

  const origin = space.point(0, 0);
  page.pushOperators(pushGraphicsState(), setLineJoin(LineJoinStyle.Round));
  page.drawSvgPath(path, {
    x: origin.x,
    y: origin.y,
    rotate: degrees(space.rotation),
    borderColor: rgb(color.r, color.g, color.b),
    borderWidth: sw,
    borderOpacity: alpha,
    borderLineCap: LineCapStyle.Round,
  });
  page.pushOperators(popGraphicsState());
}

async function drawComponent(
  page: PDFPage,
  component: Component,
  space: DisplaySpace,
  fonts: FontCache,
  doc: PDFDocument,
  source: Page,
) {
  const rotate = degrees(space.rotation);
  const { x, y, width, height } = component;

  if (component.type === "rect") {
    drawBox(page, component, space);
    return;
  }

  if (component.type === "arrow") {
    drawArrow(page, component, space);
    return;
  }

  if (component.type === "pen") {
    drawPen(page, component, space);
    return;
  }

  if (component.type === "barcode") {
    if (component.background || component.border) {
      drawBox(page, component, space);
    }
    if (component.opacity <= 0) return;

    const format = component.barcodeFormat ?? "qrcode";
    const value = component.barcodeValue ?? "";
    const check = validateBarcodeValue(format, value);
    if (!check.ok) {
      console.warn(`Skipping invalid barcode component "${component.id}": ${check.message}`);
      return;
    }

    let pngBytes: Uint8Array;
    try {
      pngBytes = await renderBarcodePngBytes({
        format,
        value: check.content,
        barColor: component.color,
        backgroundColor: component.background,
        includeText: component.includeText,
      });
    } catch (err) {
      console.warn(`Failed to render barcode component "${component.id}":`, err);
      return;
    }

    const image = await doc.embedPng(pngBytes);
    const scale = Math.min(width / image.width, height / image.height);
    const dw = image.width * scale;
    const dh = image.height * scale;
    const dx = x + (width - dw) / 2;
    const dy = y + (height - dh) / 2;
    const anchor = space.anchor(dx, dy, dw, dh);
    page.drawImage(image, {
      x: anchor.x,
      y: anchor.y,
      width: dw,
      height: dh,
      rotate,
      opacity: component.opacity,
    });
    return;
  }

  if (component.type === "image") {
    const image = await embedImage(doc, component.src ?? "");
    if (!image) return;
    const fit = component.objectFit ?? "contain";
    let dw = width;
    let dh = height;
    if (fit !== "fill") {
      const scale =
        fit === "cover"
          ? Math.max(width / image.width, height / image.height)
          : Math.min(width / image.width, height / image.height);
      dw = image.width * scale;
      dh = image.height * scale;
    }
    const dx = x + (width - dw) / 2;
    const dy = y + (height - dh) / 2;
    const anchor = space.anchor(dx, dy, dw, dh);
    const clipped = fit === "cover";
    if (clipped) {
      const b = space.bounds(x, y, width, height);
      page.pushOperators(pushGraphicsState(), rectangle(b.x, b.y, b.width, b.height), clip(), endPath());
    }
    page.drawImage(image, { x: anchor.x, y: anchor.y, width: dw, height: dh, rotate, opacity: component.opacity });
    if (clipped) page.pushOperators(popGraphicsState());
    return;
  }

  // Text (including role: "stamp" with optional background, border, borderRadius, padding)
  if (component.background || component.border) {
    drawBox(page, component, space);
  }

  const size = component.fontSize ?? 12;
  const font = await fonts.get(component.fontWeight ?? 400, component.fontFamily);
  const lineHeight = (component.lineHeight ?? 1.25) * size;
  const pad = component.padding ?? 0;
  const color = parseColor(component.color ?? "#111111") ?? { r: 0.07, g: 0.07, b: 0.07, a: 1 };
  if (component.replaces !== undefined) checkRewriteGlyphs(component.text ?? "", component.fontFamily, component.fontWeight);
  // An untouched source line must not acquire a new break in a substitute font.
  const content = sanitize(component.text ?? "", font);
  const lines =
    component.replaces && component.replaces === component.text
      ? content.split("\n")
      : wrap(content, font, size, Math.max(1, width - 2 * pad));
  const extraY = component.role === "stamp" ? Math.max(0, (height - 2 * pad - lines.length * lineHeight) / 2) : 0;
  // Baseline sits at half-leading + ascent inside each line box; 0.93em is
  // where Helvetica/Arial land in browsers at the editor's line-height.
  lines.forEach((line, index) => {
    const lineWidth = font.widthOfTextAtSize(line, size);
    let lx = x + pad;
    if (component.textAlign === "center") lx = x + (width - lineWidth) / 2;
    else if (component.textAlign === "right") lx = x + width - pad - lineWidth;
    const by = y + pad + extraY + index * lineHeight + (lineHeight - size) / 2 + size * 0.78;
    if (by - size > source.height + 1) return;
    const p = space.point(lx, by);
    page.drawText(line, {
      x: p.x,
      y: p.y,
      size,
      font,
      rotate,
      color: rgb(color.r, color.g, color.b),
      opacity: color.a * component.opacity,
    });
  });
}

function wrap(text: string, font: Pick<PDFFont, "widthOfTextAtSize">, size: number, maxWidth: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    const words = paragraph.split(/(\s+)/).filter((w) => w.length);
    let line = "";
    for (const word of words) {
      const candidate = line + word;
      if (line && font.widthOfTextAtSize(candidate.trimEnd(), size) > maxWidth && word.trim()) {
        out.push(line.trimEnd());
        line = word.trimStart();
      } else {
        line = candidate;
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

// pdf-lib exposes the same standard names through two distinct string enums.
type FontName = Parameters<typeof StandardFontEmbedder.for>[0];
const helvetica = StandardFontEmbedder.for("Helvetica" as FontName);
const helveticaBold = StandardFontEmbedder.for("Helvetica-Bold" as FontName);
const faces = new Map<string, fontkitNs.Font>();
function bundledFace(key: string) {
  let face = faces.get(key);
  if (!face) {
    const parsed = fontkitNs.create(Buffer.from(getFontRegistry().bytes(key)));
    face = "unitsPerEm" in parsed ? parsed : parsed.fonts[0];
    faces.set(key, face);
  }
  return face;
}

/** Reject the entire rewrite before hiding even one match. */
export function checkRewriteGlyphs(text: string, family?: string, weight = 400) {
  const font = resolveTouchUpPdfFont(family, weight);
  const face = font.kind === "bundled" ? bundledFace(font.fontKey) : undefined;
  for (const ch of new Set(text.replace(/[\r\n\t]/g, ""))) {
    const cp = ch.codePointAt(0)!;
    if (!(face ? face.hasGlyphForCodePoint(cp) : helvetica.encoding.canEncodeUnicodeCodePoint(cp)))
      throw new Error(`The selected font cannot print “${ch}”. Choose a different fontFamily such as NotoSans or change the replacement text.`);
  }
}

export function touchupTextOverflows(c: Component) {
  const font = resolveTouchUpPdfFont(c.fontFamily, c.fontWeight);
  const size = c.fontSize ?? 12, pad = c.padding ?? 0, width = Math.max(1, c.width - 2 * pad);
  let text = (c.text ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
  let metrics: Pick<PDFFont, "widthOfTextAtSize">;
  if (font.kind === "standard") {
    metrics = font.standardFont === "HelveticaBold" ? helveticaBold : helvetica;
    text = Array.from(text, ch => ch === "\n" || helvetica.encoding.canEncodeUnicodeCodePoint(ch.codePointAt(0)!) ? ch : "?").join("");
  } else {
    const face = bundledFace(font.fontKey);
    metrics = { widthOfTextAtSize: (s, pt) => face.layout(s).glyphs.reduce((n, g) => n + g.advanceWidth, 0) * pt / face.unitsPerEm };
  }
  const lines = c.replaces && c.replaces === c.text ? text.split("\n") : wrap(text, metrics, size, width);
  return lines.length * size * (c.lineHeight ?? 1.25) + 2 * pad > c.height + 0.01 ||
    lines.some(line => metrics.widthOfTextAtSize(line, size) > width + 0.01);
}

/** Standard fonts are WinAnsi only; swap what they cannot encode. */
function sanitize(text: string, font: PDFFont): string {
  let out = "";
  for (const ch of text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ")) {
    if (ch === "\n") {
      out += ch;
      continue;
    }
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += ch === "\u00a0" ? " " : "?";
    }
  }
  return out;
}

async function embedImage(doc: PDFDocument, src: string) {
  const match = src.match(/^data:image\/(png|jpeg|jpg);base64,(.+)$/i);
  if (!match) return null;
  const bytes = base64ToBytes(match[2]!);
  try {
    return match[1]!.toLowerCase() === "png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  } catch {
    return null;
  }
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(base64, "base64"));
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

type Rgba = { r: number; g: number; b: number; a: number };

export function parseColor(value: string): Rgba | null {
  const v = value.trim().toLowerCase();
  if (v === "transparent" || v === "none" || !v) return null;
  let m = v.match(/^#([0-9a-f]{3,4})$/);
  if (m) {
    const [r, g, b, a] = m[1]!.split("").map((c) => Number.parseInt(c + c, 16) / 255);
    return { r: r!, g: g!, b: b!, a: a ?? 1 };
  }
  m = v.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/);
  if (m) {
    const n = Number.parseInt(m[1]!, 16);
    return {
      r: ((n >> 16) & 255) / 255,
      g: ((n >> 8) & 255) / 255,
      b: (n & 255) / 255,
      a: m[2] ? Number.parseInt(m[2], 16) / 255 : 1,
    };
  }
  m = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (m) {
    return {
      r: Number(m[1]) / 255,
      g: Number(m[2]) / 255,
      b: Number(m[3]) / 255,
      a: m[4] == null ? 1 : Number(m[4]),
    };
  }
  if (v === "white") return { r: 1, g: 1, b: 1, a: 1 };
  if (v === "black") return { r: 0, g: 0, b: 0, a: 1 };
  return null;
}

function parseBorder(value: string): { width: number; color: Rgba } | null {
  const width = Number.parseFloat(value);
  const colorText = value.match(/(#[0-9a-f]{3,8}|rgba?\([^)]*\))/i)?.[1];
  const color = colorText ? parseColor(colorText) : null;
  if (!Number.isFinite(width) || width <= 0 || !color) return null;
  return { width, color };
}

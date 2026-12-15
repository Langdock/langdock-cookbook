import { z } from "zod/v4";
import type { DecodedOpImage } from "./asset/ops.ts";
import { validateLinkUrl } from "./asset/validate.ts";
import { checkRewriteGlyphs } from "./pdf-export.ts";
import { findTextMatches } from "./pdf-text-search.ts";
import { uid, type CropBox, type Page, type Point } from "./types.ts";
import {
  BARCODE_DEFAULT_SIZES,
  BARCODE_DEFAULT_VALUES,
  BARCODE_FORMATS,
  validateBarcodeValue,
  type BarcodeFormat,
} from "./barcode.ts";
import {
  TOUCHUP_BUNDLED_FONT_IDS,
  TOUCHUP_DEFAULT_FONT_FAMILY,
  TOUCHUP_SUPPORTED_FONTS_DESCRIPTION,
  normalizeTouchUpFontFamily,
} from "./touchup-fonts.ts";
import type { Component, ComponentType, HeaderFooterConfig, PdfDoc, PdfMetadata, WatermarkConfig } from "./types.ts";
import { blankPage, clampComponent, defaultComponent, rotatedSize } from "./types.ts";

const anchor = {
  page: z.number().int().positive(),
  query: z.string().min(1).max(512),
  regex: z.boolean().optional(),
  occurrence: z.number().int().positive().optional(),
  all: z.boolean().optional(),
  color: z.string().optional(),
};
const pairing = {
  replaces: z.string().optional(),
  coverFor: z.string().min(1).optional(),
  redact: z.boolean().optional(),
};
export const pdfEditOpSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("rewrite_text"),
    ...anchor,
    text: z.string(),
    fontFamily: z.string().optional(),
    fontSize: z.number().positive().optional(),
    redact: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal("highlight_text"), ...anchor }),
  z.strictObject({ op: z.literal("redact_text"), ...anchor }),
  z.strictObject({ op: z.literal("link_text"), ...anchor, link: z.string() }),
  z.strictObject({
    op: z.literal("duplicate_component"),
    id: z.string(),
    dx: z.number().optional(),
    dy: z.number().optional(),
    targetPage: z.number().int().positive().optional(),
  }),
  z.strictObject({
    op: z.literal("reorder_component"),
    id: z.string(),
    order: z.enum(["front", "back", "forward", "backward"]),
  }),
  z.strictObject({
    op: z.literal("set_watermark"),
    watermark: z
      .object({
        text: z.string().describe("Watermark text; empty string clears the watermark."),
        opacity: z.number().min(0).max(1).optional(),
        fontSize: z.number().min(4).max(200).optional(),
        color: z.string().optional(),
        angle: z.number().optional(),
      })
      .nullable()
      .describe("Diagonal watermark config, or null to remove."),
  }),
  z.strictObject({
    op: z.literal("set_metadata"),
    metadata: z
      .object({
        title: z.string().optional(),
        author: z.string().optional(),
        subject: z.string().optional(),
        keywords: z.string().optional(),
      })
      .nullable()
      .describe("PDF metadata fields, or null to clear."),
  }),
  z.strictObject({
    op: z.literal("set_header_footer"),
    headerFooter: z
      .object({
        headerLeft: z.string().optional(),
        headerCenter: z.string().optional(),
        headerRight: z.string().optional(),
        footerLeft: z.string().optional(),
        footerCenter: z.string().optional(),
        footerRight: z.string().optional(),
        fontSize: z.number().min(4).max(48).optional(),
        color: z.string().optional(),
        pageNumbers: z.boolean().optional(),
        startPage: z.number().int().min(1).optional(),
      })
      .nullable()
      .describe("Repeating header/footer and page number configuration, or null to remove."),
  }),
  z.strictObject({
    op: z.literal("set_form_values"),
    values: z
      .record(z.string(), z.union([z.string(), z.boolean(), z.null()]))
      .describe(
        "AcroForm field values keyed by field name (string for text/dropdown/radio/optionList, boolean for checkbox, null to clear).",
      ),
  }),
  z.strictObject({
    op: z.literal("set_flatten_forms"),
    flatten: z.boolean().describe("When true, flatten AcroForm fields into static page content on export."),
  }),
  z.strictObject({
    op: z.literal("rotate_page"),
    page: z.number().int().describe("1-based page number."),
    by: z
      .union([z.literal(90), z.literal(-90), z.literal(180), z.literal(270)])
      .describe("Rotation increment in degrees."),
  }),
  z.strictObject({
    op: z.literal("crop_page"),
    page: z.number().int().describe("1-based page number."),
    cropBox: z
      .object({
        x: z.number().min(0),
        y: z.number().min(0),
        width: z.number().positive(),
        height: z.number().positive(),
      })
      .nullable()
      .describe("Crop box in displayed page points (top-left origin), or null to clear."),
  }),
  z.strictObject({
    op: z.literal("delete_page"),
    page: z.number().int().describe("1-based page number to delete (cannot delete the only page)."),
  }),
  z.strictObject({
    op: z.literal("move_page"),
    page: z.number().int().describe("1-based source page number."),
    toPage: z.number().int().describe("1-based destination page number."),
  }),
  z.strictObject({
    op: z.literal("add_page"),
    afterPage: z
      .number()
      .int()
      .optional()
      .describe("1-based page after which to insert (0 = before page 1; defaults to end)."),
    width: z.number().positive().optional().describe("Page width in pt (defaults to adjacent page or A4)."),
    height: z.number().positive().optional().describe("Page height in pt (defaults to adjacent page or A4)."),
  }),
  z.strictObject({
    op: z.literal("add_component"),
    ...pairing,
    page: z.number().int().describe("1-based page number."),
    type: z.enum(["text", "image", "rect", "arrow", "pen", "barcode", "highlight", "whiteout", "stamp"]),
    x: z.number().describe("Left coordinate in displayed page pt."),
    y: z.number().describe("Top coordinate in displayed page pt."),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    name: z.string().optional(),
    text: z.string().optional(),
    fontSize: z.number().positive().optional(),
    fontWeight: z.number().optional(),
    fontFamily: z.string().optional().describe(TOUCHUP_SUPPORTED_FONTS_DESCRIPTION),
    color: z.string().optional(),
    textAlign: z.enum(["left", "center", "right"]).optional(),
    lineHeight: z.number().positive().optional(),
    background: z.string().optional(),
    borderRadius: z.number().min(0).optional(),
    border: z.string().optional(),
    padding: z.number().min(0).optional(),
    opacity: z.number().min(0).max(1).optional(),
    role: z.enum(["whiteout", "highlight", "signature", "stamp"]).optional(),
    blend: z.literal("multiply").optional(),
    image: z.number().int().min(0).optional().describe("0-based index into `images` (required for type 'image')."),
    objectFit: z.enum(["cover", "contain", "fill"]).optional(),
    points: z.array(z.strictObject({ x: z.number(), y: z.number() })).optional(),
    x2: z.number().optional(),
    y2: z.number().optional(),
    strokeWidth: z.number().positive().optional(),
    arrowhead: z.boolean().optional(),
    barcodeFormat: z
      .enum(BARCODE_FORMATS)
      .optional()
      .describe("Barcode format when type is 'barcode' (default 'qrcode')."),
    barcodeValue: z
      .string()
      .optional()
      .describe("Payload to encode when type is 'barcode' (defaults to a format sample)."),
    includeText: z.boolean().optional().describe("Show human-readable text below 1D barcodes (default true)."),
    link: z.string().optional().describe("Optional clickable URI (http:, https:, or mailto:)."),
  }),
  z.strictObject({
    op: z.literal("update_component"),
    ...pairing,
    id: z.string().describe("Component id to update."),
    x: z.number().optional(),
    y: z.number().optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    name: z.string().optional(),
    text: z.string().optional(),
    fontSize: z.number().positive().optional(),
    fontWeight: z.number().optional(),
    fontFamily: z.string().optional().describe(TOUCHUP_SUPPORTED_FONTS_DESCRIPTION),
    color: z.string().optional(),
    textAlign: z.enum(["left", "center", "right"]).optional(),
    lineHeight: z.number().positive().optional(),
    background: z.string().optional(),
    borderRadius: z.number().min(0).optional(),
    border: z.string().optional(),
    padding: z.number().min(0).optional(),
    opacity: z.number().min(0).max(1).optional(),
    image: z.number().int().min(0).optional(),
    objectFit: z.enum(["cover", "contain", "fill"]).optional(),
    points: z.array(z.strictObject({ x: z.number(), y: z.number() })).optional(),
    x2: z.number().optional(),
    y2: z.number().optional(),
    strokeWidth: z.number().positive().optional(),
    arrowhead: z.boolean().optional(),
    barcodeFormat: z.enum(BARCODE_FORMATS).optional().describe("Updated barcode format (barcode components only)."),
    barcodeValue: z.string().optional().describe("Updated barcode payload (barcode components only)."),
    includeText: z
      .boolean()
      .optional()
      .describe("Show human-readable text below 1D barcodes (barcode components only)."),
    link: z.string().optional().describe("Clickable URI (http:, https:, or mailto:) or empty string to remove."),
  }),
  z.strictObject({
    op: z.literal("delete_component"),
    id: z.string().describe("Component id to delete."),
  }),
]);

function applyPairing(component: Component, op: Pick<Component, "replaces" | "coverFor" | "redact">) {
  if (op.replaces !== undefined) component.replaces = op.replaces;
  if (op.coverFor !== undefined) component.coverFor = op.coverFor;
  if (op.redact !== undefined) component.redact = op.redact;
}
export function rotatePage(page: Page, step: 90 | -90) {
  const point = ({ x, y }: Point) => (step === 90 ? { x: page.height - y, y: x } : { x: y, y: page.width - x });
  const rect = (c: CropBox) => ({
    ...point({ x: c.x + (step === 90 ? 0 : c.width), y: c.y + (step === 90 ? c.height : 0) }),
    width: c.height,
    height: c.width,
  });
  if (page.cropBox) page.cropBox = rect(page.cropBox);
  page.components = page.components.map((c) => {
    const rotated = { ...c, ...rect(c) };
    if (c.points)
      rotated.points = c.points.map((p) =>
        step === 90 ? { x: c.height - p.y, y: p.x } : { x: p.y, y: c.width - p.x },
      );
    if (c.x2 !== undefined && c.y2 !== undefined) {
      const end = point({ x: c.x2, y: c.y2 });
      rotated.x2 = end.x;
      rotated.y2 = end.y;
      if (!c.points?.length) Object.assign(rotated, point(c));
    }
    return rotated;
  });
  Object.assign(page, rotatedSize(page, step));
}
export async function applyTouchupOps(
  existing: PdfDoc,
  ops: (z.infer<typeof pdfEditOpSchema> | { op: "invalid"; message: string })[],
  decodedImages: DecodedOpImage[],
  source?: Uint8Array,
) {
  const nextDoc: PdfDoc = structuredClone(existing);
  const results: Array<{
    index: number;
    op: string;
    ok: boolean;
    id?: string;
    page?: number;
    message?: string;
    ids?: string[];
  }> = [];

  const findComponent = (compId: string): { pageIndex: number; compIndex: number; component: Component } | null => {
    for (let p = 0; p < nextDoc.pages.length; p++) {
      const comps = nextDoc.pages[p]!.components;
      const c = comps.findIndex((item) => item.id === compId);
      if (c !== -1) return { pageIndex: p, compIndex: c, component: comps[c]! };
    }
    return null;
  };

  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]!;
    try {
      switch (op.op) {
        case "invalid":
          throw new Error(op.message);
        case "rewrite_text":
        case "highlight_text":
        case "redact_text":
        case "link_text": {
          const page = nextDoc.pages[op.page - 1];
          if (!page || !source || page.sourceIndex < 0)
            throw new Error("Choose a page containing source PDF text. For editable layers use update_component.");
          if (op.op === "link_text" && (!op.link.trim() || !validateLinkUrl(op.link).ok))
            throw new Error("Use an http, https or mailto link.");
          const matches = await findTextMatches(source, page, op.query, {
            regex: op.regex,
            occurrence: op.occurrence ?? (op.all ? undefined : 1),
          });
          if (!matches.length) throw new Error("No match. Check read_pdf for exact text or use ocr_pdf on scans.");
          let fontFamily = TOUCHUP_DEFAULT_FONT_FAMILY;
          if (op.op === "rewrite_text") {
            const family = normalizeTouchUpFontFamily(op.fontFamily ?? fontFamily);
            if (!family) throw new Error("Choose Helvetica or a bundled fontFamily such as NotoSans.");
            fontFamily = family;
            checkRewriteGlyphs(op.text, family);
          }
          const ids: string[] = [];
          for (const m of matches) {
            if (op.op === "rewrite_text" || op.op === "redact_text") {
              const cover = {
                ...defaultComponent("whiteout", m.x - 1, m.y - 1),
                width: m.w + 2,
                height: m.h + 2,
                background: page.background,
                redact: op.op === "redact_text" || op.redact === true,
              };
              page.components.push(cover);
              if (op.op === "rewrite_text") {
                const text = {
                  ...defaultComponent("text", m.x, m.y),
                  width: Math.max(m.w + 6, 24),
                  height: Math.max(m.h, m.fontSize * 1.25),
                  text: op.text,
                  fontFamily,
                  fontSize: op.fontSize ?? m.fontSize,
                  color: op.color ?? "#111111",
                  replaces: m.text,
                  lineHeight: 1,
                };
                cover.coverFor = text.id;
                page.components.push(text);
                ids.push(text.id);
              }
              ids.push(cover.id);
            } else {
              const c = { ...defaultComponent("highlight", m.x, m.y), width: m.w, height: m.h };
              if (op.op === "link_text") {
                delete c.role;
                delete c.blend;
                c.name = "Link";
                c.link = op.link.trim();
                c.opacity = 0;
              } else {
                c.background = op.color ?? "#ffe066";
                c.opacity = 0.55;
              }
              page.components.push(c);
              ids.push(c.id);
            }
          }
          results.push({ index, op: op.op, page: op.page, id: ids[0], ids, ok: true });
          break;
        }
        case "duplicate_component":
        case "reorder_component": {
          const found = findComponent(op.id);
          if (!found) throw new Error("Unknown component; use read_pdf to inspect ids.");
          const page = op.op === "duplicate_component" && op.targetPage ? op.targetPage : found.pageIndex + 1;
          const target = nextDoc.pages[page - 1];
          if (!target) throw new Error("Target page out of range.");
          const list = target.components;
          let id = op.id;
          if (op.op === "duplicate_component") {
            const c = structuredClone(found.component);
            id = c.id = uid(c.type);
            delete c.groupId;
            delete c.replaces;
            delete c.coverFor;
            c.x += op.dx ?? 0;
            c.y += op.dy ?? 0;
            if (c.x2 !== undefined) c.x2 += op.dx ?? 0;
            if (c.y2 !== undefined) c.y2 += op.dy ?? 0;
            list.push(clampComponent(c, target));
          } else {
            const i = found.compIndex;
            list.splice(i, 1);
            const at =
              op.order === "front"
                ? list.length
                : op.order === "back"
                  ? 0
                  : op.order === "forward"
                    ? i + 1
                    : Math.max(0, i - 1);
            list.splice(at, 0, found.component);
          }
          results.push({ index, op: op.op, id, page, ok: true });
          break;
        }
        case "set_watermark": {
          if (!op.watermark || !op.watermark.text.trim()) {
            nextDoc.watermark = null;
          } else {
            const wm: WatermarkConfig = {
              text: op.watermark.text,
              ...(op.watermark.opacity !== undefined ? { opacity: op.watermark.opacity } : {}),
              ...(op.watermark.fontSize !== undefined ? { fontSize: op.watermark.fontSize } : {}),
              ...(op.watermark.color !== undefined ? { color: op.watermark.color } : {}),
              ...(op.watermark.angle !== undefined ? { angle: op.watermark.angle } : {}),
            };
            nextDoc.watermark = wm;
          }
          results.push({ index, op: op.op, ok: true });
          break;
        }
        case "set_metadata": {
          if (!op.metadata) {
            nextDoc.metadata = { title: "", author: "", subject: "", keywords: "" };
          } else {
            const md: PdfMetadata = {
              ...(nextDoc.metadata ?? {}),
              ...op.metadata,
            };
            nextDoc.metadata = md;
          }
          results.push({ index, op: op.op, ok: true });
          break;
        }
        case "set_header_footer": {
          if (!op.headerFooter) {
            nextDoc.headerFooter = null;
          } else {
            const hf: HeaderFooterConfig = {
              ...(nextDoc.headerFooter ?? {}),
              ...op.headerFooter,
            };
            nextDoc.headerFooter = hf;
          }
          results.push({ index, op: op.op, ok: true });
          break;
        }
        case "set_form_values": {
          const merged: Record<string, string | boolean> = { ...(nextDoc.formValues ?? {}) };
          for (const [k, v] of Object.entries(op.values)) {
            if (v === null) {
              delete merged[k];
            } else {
              merged[k] = v;
            }
          }
          nextDoc.formValues = merged;
          results.push({ index, op: op.op, ok: true });
          break;
        }
        case "set_flatten_forms": {
          nextDoc.flattenForms = op.flatten;
          results.push({ index, op: op.op, ok: true });
          break;
        }
        case "rotate_page": {
          if (!Number.isInteger(op.page) || op.page < 1 || op.page > nextDoc.pages.length) {
            results.push({
              index,
              op: op.op,
              page: op.page,
              ok: false,
              message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).`,
            });
            break;
          }
          const targetPage = nextDoc.pages[op.page - 1]!;
          const steps: Array<90 | -90> =
            op.by === -90 ? [-90] : op.by === 180 ? [90, 90] : op.by === 270 ? [-90] : [90];
          for (const step of steps) rotatePage(targetPage, step);
          results.push({ index, op: op.op, page: op.page, ok: true });
          break;
        }
        case "crop_page": {
          if (!Number.isInteger(op.page) || op.page < 1 || op.page > nextDoc.pages.length) {
            results.push({
              index,
              op: op.op,
              page: op.page,
              ok: false,
              message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).`,
            });
            break;
          }
          const targetPage = nextDoc.pages[op.page - 1]!;
          if (op.cropBox === null) {
            targetPage.cropBox = null;
          } else {
            if (
              op.cropBox.x + op.cropBox.width > targetPage.width + 0.01 ||
              op.cropBox.y + op.cropBox.height > targetPage.height + 0.01
            ) {
              results.push({
                index,
                op: op.op,
                page: op.page,
                ok: false,
                message: `cropBox exceeds page ${op.page} dimensions (${targetPage.width.toFixed(1)}×${targetPage.height.toFixed(1)} pt).`,
              });
              break;
            }
            targetPage.cropBox = {
              x: op.cropBox.x,
              y: op.cropBox.y,
              width: Math.min(op.cropBox.width, targetPage.width - op.cropBox.x),
              height: Math.min(op.cropBox.height, targetPage.height - op.cropBox.y),
            };
          }
          results.push({ index, op: op.op, page: op.page, ok: true });
          break;
        }
        case "delete_page": {
          if (nextDoc.pages.length <= 1) {
            results.push({
              index,
              op: op.op,
              page: op.page,
              ok: false,
              message: "Cannot delete the only remaining page.",
            });
            break;
          }
          if (!Number.isInteger(op.page) || op.page < 1 || op.page > nextDoc.pages.length) {
            results.push({
              index,
              op: op.op,
              page: op.page,
              ok: false,
              message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).`,
            });
            break;
          }
          nextDoc.pages.splice(op.page - 1, 1);
          results.push({ index, op: op.op, page: op.page, ok: true });
          break;
        }
        case "move_page": {
          if (!Number.isInteger(op.page) || op.page < 1 || op.page > nextDoc.pages.length) {
            results.push({
              index,
              op: op.op,
              page: op.page,
              ok: false,
              message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).`,
            });
            break;
          }
          if (!Number.isInteger(op.toPage) || op.toPage < 1 || op.toPage > nextDoc.pages.length) {
            results.push({
              index,
              op: op.op,
              page: op.toPage,
              ok: false,
              message: `Target page ${op.toPage} is out of range (1-${nextDoc.pages.length}).`,
            });
            break;
          }
          const [moved] = nextDoc.pages.splice(op.page - 1, 1);
          nextDoc.pages.splice(op.toPage - 1, 0, moved!);
          results.push({ index, op: op.op, page: op.toPage, ok: true });
          break;
        }
        case "add_page": {
          if (
            op.afterPage !== undefined &&
            (!Number.isInteger(op.afterPage) || op.afterPage < 0 || op.afterPage > nextDoc.pages.length)
          ) {
            results.push({
              index,
              op: op.op,
              ok: false,
              message: `afterPage ${op.afterPage} is out of range (0-${nextDoc.pages.length}).`,
            });
            break;
          }
          const insertAt = op.afterPage !== undefined ? op.afterPage : nextDoc.pages.length;
          const refPage =
            op.afterPage !== undefined && op.afterPage >= 1
              ? nextDoc.pages[op.afterPage - 1]
              : nextDoc.pages[nextDoc.pages.length - 1];
          const w = op.width ?? refPage?.width;
          const h = op.height ?? refPage?.height;
          nextDoc.pages.splice(insertAt, 0, blankPage(w, h, `Page ${insertAt + 1}`));
          results.push({ index, op: op.op, page: insertAt + 1, ok: true });
          break;
        }
        case "add_component": {
          if (!Number.isInteger(op.page) || op.page < 1 || op.page > nextDoc.pages.length) {
            results.push({
              index,
              op: op.op,
              page: op.page,
              ok: false,
              message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).`,
            });
            break;
          }
          const targetPage = nextDoc.pages[op.page - 1]!;
          if (op.link !== undefined) {
            const lc = validateLinkUrl(op.link);
            if (!lc.ok) {
              results.push({ index, op: op.op, page: op.page, ok: false, message: lc.message });
              break;
            }
          }
          let imgDataUrl: string | undefined;
          if (op.type === "image") {
            if (op.image === undefined || op.image < 0 || op.image >= decodedImages.length) {
              results.push({
                index,
                op: op.op,
                page: op.page,
                ok: false,
                message: `Image index ${String(op.image)} is out of range (0-${Math.max(0, decodedImages.length - 1)}).`,
              });
              break;
            }
            const decoded = decodedImages[op.image]!;
            if (decoded.error) {
              results.push({ index, op: op.op, page: op.page, ok: false, message: decoded.error });
              break;
            }
            imgDataUrl = decoded.dataUrl;
          }

          let barcodeChecked: { format: BarcodeFormat; value: string } | undefined;
          if (op.type === "barcode") {
            const format: BarcodeFormat = op.barcodeFormat ?? "qrcode";
            const rawValue = op.barcodeValue ?? BARCODE_DEFAULT_VALUES[format];
            const check = validateBarcodeValue(format, rawValue);
            if (!check.ok) {
              results.push({ index, op: op.op, page: op.page, ok: false, message: check.message });
              break;
            }
            barcodeChecked = { format, value: check.content };
          } else if (op.barcodeFormat !== undefined || op.barcodeValue !== undefined || op.includeText !== undefined) {
            results.push({
              index,
              op: op.op,
              page: op.page,
              ok: false,
              message: `barcodeFormat/barcodeValue/includeText are only valid when type is "barcode" (got "${op.type}").`,
            });
            break;
          }

          let normalizedFontFamily: string | undefined;
          if (op.fontFamily !== undefined) {
            const normalized = normalizeTouchUpFontFamily(op.fontFamily);
            if (!normalized) {
              results.push({
                index,
                op: op.op,
                page: op.page,
                ok: false,
                message: `Unsupported fontFamily "${op.fontFamily}". Supported fonts: Helvetica ("${TOUCHUP_DEFAULT_FONT_FAMILY}") or one of ${TOUCHUP_BUNDLED_FONT_IDS.join(", ")}.`,
              });
              break;
            }
            normalizedFontFamily = normalized;
          }

          const comp = defaultComponent(op.type as ComponentType | "highlight" | "whiteout" | "stamp", op.x, op.y);
          applyPairing(comp, op);
          if (barcodeChecked) {
            comp.barcodeFormat = barcodeChecked.format;
            comp.barcodeValue = barcodeChecked.value;
            const defSize = BARCODE_DEFAULT_SIZES[barcodeChecked.format];
            if (op.width === undefined) comp.width = defSize.width;
            if (op.height === undefined) comp.height = defSize.height;
            if (op.includeText !== undefined) comp.includeText = op.includeText;
          }
          if (op.width !== undefined) comp.width = op.width;
          if (op.height !== undefined) comp.height = op.height;
          if (op.name !== undefined) comp.name = op.name;
          if (op.text !== undefined) comp.text = op.text;
          if (op.fontSize !== undefined) comp.fontSize = op.fontSize;
          if (op.fontWeight !== undefined) comp.fontWeight = op.fontWeight;
          if (normalizedFontFamily !== undefined) comp.fontFamily = normalizedFontFamily;
          if (op.color !== undefined) comp.color = op.color;
          if (op.textAlign !== undefined) comp.textAlign = op.textAlign;
          if (op.lineHeight !== undefined) comp.lineHeight = op.lineHeight;
          if (op.background !== undefined) comp.background = op.background;
          if (op.borderRadius !== undefined) comp.borderRadius = op.borderRadius;
          if (op.border !== undefined) comp.border = op.border;
          if (op.padding !== undefined) comp.padding = op.padding;
          if (op.opacity !== undefined) comp.opacity = op.opacity;
          if (op.role !== undefined) comp.role = op.role;
          if (op.blend !== undefined) comp.blend = op.blend;
          if (imgDataUrl !== undefined) comp.src = imgDataUrl;
          if (op.objectFit !== undefined) comp.objectFit = op.objectFit;
          if (op.points !== undefined) comp.points = op.points;
          if (op.x2 !== undefined) comp.x2 = op.x2;
          if (op.y2 !== undefined) comp.y2 = op.y2;
          if ((op.x2 !== undefined || op.y2 !== undefined) && op.points === undefined) {
            delete comp.points;
          }
          if (op.strokeWidth !== undefined) comp.strokeWidth = op.strokeWidth;
          if (op.arrowhead !== undefined) comp.arrowhead = op.arrowhead;
          if (op.link !== undefined && op.link.trim() !== "") comp.link = op.link.trim();

          const clamped = clampComponent(comp, targetPage);
          targetPage.components.push(clamped);
          results.push({ index, op: op.op, ok: true, id: clamped.id, page: op.page });
          break;
        }
        case "update_component": {
          const found = findComponent(op.id);
          if (!found) {
            results.push({ index, op: op.op, id: op.id, ok: false, message: `Unknown component id "${op.id}".` });
            break;
          }
          if (op.link !== undefined) {
            const lc = validateLinkUrl(op.link);
            if (!lc.ok) {
              results.push({ index, op: op.op, id: op.id, ok: false, message: lc.message });
              break;
            }
          }
          let imgDataUrl: string | undefined;
          if (op.image !== undefined) {
            if (op.image < 0 || op.image >= decodedImages.length) {
              results.push({
                index,
                op: op.op,
                id: op.id,
                ok: false,
                message: `Image index ${op.image} is out of range.`,
              });
              break;
            }
            const decoded = decodedImages[op.image]!;
            if (decoded.error) {
              results.push({ index, op: op.op, id: op.id, ok: false, message: decoded.error });
              break;
            }
            imgDataUrl = decoded.dataUrl;
          }

          const hasBarcodeEdit =
            op.barcodeFormat !== undefined || op.barcodeValue !== undefined || op.includeText !== undefined;
          if (hasBarcodeEdit && found.component.type !== "barcode") {
            results.push({
              index,
              op: op.op,
              id: op.id,
              ok: false,
              message: `Component "${op.id}" has type "${found.component.type}", not "barcode".`,
            });
            break;
          }
          let nextBarcode: { format: BarcodeFormat; value: string } | undefined;
          if (found.component.type === "barcode" && (op.barcodeFormat !== undefined || op.barcodeValue !== undefined)) {
            const nextFormat: BarcodeFormat = op.barcodeFormat ?? found.component.barcodeFormat ?? "qrcode";
            const nextValue = op.barcodeValue ?? found.component.barcodeValue ?? "";
            const check = validateBarcodeValue(nextFormat, nextValue);
            if (!check.ok) {
              results.push({ index, op: op.op, id: op.id, ok: false, message: check.message });
              break;
            }
            nextBarcode = { format: nextFormat, value: check.content };
          }

          let normalizedFontFamily: string | undefined;
          if (op.fontFamily !== undefined) {
            const normalized = normalizeTouchUpFontFamily(op.fontFamily);
            if (!normalized) {
              results.push({
                index,
                op: op.op,
                id: op.id,
                ok: false,
                message: `Unsupported fontFamily "${op.fontFamily}". Supported fonts: Helvetica ("${TOUCHUP_DEFAULT_FONT_FAMILY}") or one of ${TOUCHUP_BUNDLED_FONT_IDS.join(", ")}.`,
              });
              break;
            }
            normalizedFontFamily = normalized;
          }

          const targetPage = nextDoc.pages[found.pageIndex]!;
          const updated: Component = { ...found.component };
          applyPairing(updated, op);
          if (nextBarcode) {
            updated.barcodeFormat = nextBarcode.format;
            updated.barcodeValue = nextBarcode.value;
          }
          if (op.includeText !== undefined) updated.includeText = op.includeText;
          if (op.x !== undefined) updated.x = op.x;
          if (op.y !== undefined) updated.y = op.y;
          if (op.width !== undefined) updated.width = op.width;
          if (op.height !== undefined) updated.height = op.height;
          if (op.name !== undefined) updated.name = op.name;
          if (op.text !== undefined) updated.text = op.text;
          if (op.fontSize !== undefined) updated.fontSize = op.fontSize;
          if (op.fontWeight !== undefined) updated.fontWeight = op.fontWeight;
          if (normalizedFontFamily !== undefined) updated.fontFamily = normalizedFontFamily;
          if (op.color !== undefined) updated.color = op.color;
          if (op.textAlign !== undefined) updated.textAlign = op.textAlign;
          if (op.lineHeight !== undefined) updated.lineHeight = op.lineHeight;
          if (op.background !== undefined) updated.background = op.background;
          if (op.borderRadius !== undefined) updated.borderRadius = op.borderRadius;
          if (op.border !== undefined) updated.border = op.border;
          if (op.padding !== undefined) updated.padding = op.padding;
          if (op.opacity !== undefined) updated.opacity = op.opacity;
          if (imgDataUrl !== undefined) updated.src = imgDataUrl;
          if (op.objectFit !== undefined) updated.objectFit = op.objectFit;
          if (op.points !== undefined) updated.points = op.points;
          if (op.x2 !== undefined) updated.x2 = op.x2;
          if (op.y2 !== undefined) updated.y2 = op.y2;
          if ((op.x2 !== undefined || op.y2 !== undefined) && op.points === undefined) {
            delete updated.points;
          }
          if (op.strokeWidth !== undefined) updated.strokeWidth = op.strokeWidth;
          if (op.arrowhead !== undefined) updated.arrowhead = op.arrowhead;
          if (op.link !== undefined) {
            if (op.link.trim() === "") delete updated.link;
            else updated.link = op.link.trim();
          }

          targetPage.components[found.compIndex] = clampComponent(updated, targetPage);
          results.push({ index, op: op.op, id: op.id, page: found.pageIndex + 1, ok: true });
          break;
        }
        case "delete_component": {
          const found = findComponent(op.id);
          if (!found) {
            results.push({ index, op: op.op, id: op.id, ok: false, message: `Unknown component id "${op.id}".` });
            break;
          }
          nextDoc.pages[found.pageIndex]!.components.splice(found.compIndex, 1);
          results.push({ index, op: op.op, id: op.id, page: found.pageIndex + 1, ok: true });
          break;
        }
      }
    } catch (error) {
      results.push({ index, op: op.op, ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { nextDoc, results };
}

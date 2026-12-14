import type { McpUiResourceCsp, McpUiResourceMeta } from "@modelcontextprotocol/ext-apps";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
// zod v4 API: `.meta({ format: "file" })` is how Langdock detects file inputs.
import { z } from "zod/v4";
import { describeApplyResults, describeAsset, describeOpenAsset, describeTouchupFallback } from "./src/asset/describe.ts";
import {
  MAX_OP_IMAGE_BYTES,
  MAX_OP_IMAGES_PER_CALL,
  MAX_OP_IMAGES_TOTAL_BYTES,
  type DecodedOpImage,
} from "./src/asset/ops.ts";
import { assetStore } from "./src/asset/store.ts";
import type { AssetDoc, AssetOp } from "./src/asset/types.ts";
import { base64DecodedLength, validateLinkUrl } from "./src/asset/validate.ts";

export { MAX_OP_IMAGE_BYTES, MAX_OP_IMAGES_PER_CALL, MAX_OP_IMAGES_TOTAL_BYTES };
import {
  BARCODE_DEFAULT_SIZES,
  BARCODE_DEFAULT_VALUES,
  BARCODE_FORMATS,
  validateBarcodeValue,
  type BarcodeFormat,
} from "./src/barcode.ts";
import { isOcrAvailable, ocrPdf } from "./src/ocr.ts";
import { compressPdf, formatBytes } from "./src/pdf-compress.ts";
import { docToPdf } from "./src/pdf-export.ts";
import { inspectPdfForms } from "./src/pdf-forms.ts";
import { describeIndices, parseRanges, splitAfter } from "./src/pdf-pages.ts";
import { docStore, MAX_PDF_BYTES, titleFromFileName } from "./src/store.ts";
import {
  TOUCHUP_BUNDLED_FONT_IDS,
  TOUCHUP_DEFAULT_FONT_FAMILY,
  TOUCHUP_SUPPORTED_FONTS_DESCRIPTION,
  normalizeTouchUpFontFamily,
} from "./src/touchup-fonts.ts";
import type {
  Component,
  ComponentType,
  HeaderFooterConfig,
  PdfDoc,
  PdfMetadata,
  WatermarkConfig,
} from "./src/types.ts";
import { blankPage, clampComponent, defaultComponent, docSummary, fileSlug, rotatedSize } from "./src/types.ts";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const EDITOR_URI = "ui://pdf-editor/editor.html";
const BASE_URL_MARKER = 'window.__CANVAS_BASE__=""';

export function docFileUri(docId: string): string {
  return `file:///pdf/${docId}.pdf`;
}

export function assetFileUri(docId: string, clean = false): string {
  return clean ? `file:///asset/${docId}-clean.pdf` : `file:///asset/${docId}.pdf`;
}

const docSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  source: z.enum(["sample", "user", "agent"]).optional(),
  updatedAt: z.string().optional(),
  fileName: z.string().optional(),
  hasSource: z.boolean().optional(),
  watermark: z.record(z.string(), z.unknown()).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  headerFooter: z.record(z.string(), z.unknown()).nullable().optional(),
  formValues: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
  flattenForms: z.boolean().optional(),
  pages: z.array(z.record(z.string(), z.unknown())),
});

/**
 * Langdock file input. When a user attaches a PDF in chat and the model
 * references it, Langdock resolves it into this object before the call
 * reaches us (docs: "File Input in MCP Tools").
 */
const fileSchema = z
  .object({
    fileName: z.string(),
    mimeType: z.string(),
    base64: z.string(),
    size: z.number().optional(),
  })
  .describe("The PDF the user attached in chat. Always use this for attachments (reference the attached file here).")
  .meta({ format: "file" });

const imageFileSchema = z
  .object({
    fileName: z.string(),
    mimeType: z.string(),
    base64: z.string(),
    size: z.number().optional(),
  })
  .describe("An image attached in chat (JPEG or PNG only).")
  .meta({ format: "file" });

type FileInput = z.infer<typeof fileSchema>;

const docIdSchema = z
  .string()
  .describe("Document id returned by open_pdf_editor or open_asset_editor (shown in its result as `docId`).");

const assetDocIdSchema = z.string().describe("Asset id returned by open_asset_editor (shown in its result as `docId`).");

const textStyleSchema = z
  .object({
    fontName: z.string().optional().describe("Font key from the server font registry, e.g. NotoSans-Regular or NotoSans-Bold (text/date/time)."),
    fontSize: z.number().optional().describe("Font size in pt (1–400, text/date/time)."),
    fontColor: z.string().optional().describe("Hex colour as #rrggbb or #rgb (text/date/time)."),
    lineHeight: z.number().optional().describe("Line height multiplier (> 0, text)."),
    alignment: z.enum(["left", "center", "right", "justify"]).optional().describe("Horizontal alignment (text/date/time)."),
    verticalAlignment: z.enum(["top", "middle", "bottom"]).optional().describe("Vertical text alignment (text)."),
    characterSpacing: z.number().optional().describe("Extra letter spacing in pt (text/date/time)."),
    opacity: z.number().optional().describe("Opacity between 0 and 1 (all styled blocks)."),
    borderWidth: z.number().optional().describe("Border width in mm >= 0 (rectangle/ellipse)."),
    borderColor: z.string().optional().describe("Border hex colour #rrggbb/#rgb or empty string for none (rectangle/ellipse)."),
    color: z.string().optional().describe("Fill hex colour #rrggbb/#rgb or empty string for transparent (rectangle/ellipse), line colour (line), or check colour (checkbox/radioGroup)."),
    radius: z.number().optional().describe("Corner radius in mm >= 0 (rectangle/ellipse)."),
    backgroundColor: z.string().optional().describe("Background hex colour #rrggbb/#rgb (barcodes, or text/date/time with empty string allowed)."),
    barColor: z.string().optional().describe("Barcode bar hex colour #rrggbb or #rgb (qrcode and linear barcodes)."),
    textColor: z.string().optional().describe("Human-readable text hex colour #rrggbb or #rgb (linear barcodes)."),
    includetext: z.boolean().optional().describe("Whether to display human-readable text under linear barcodes."),
    group: z.string().optional().describe("Radio group name (radioGroup)."),
    format: z.string().optional().describe("Date/time display format string, e.g. yyyy/MM/dd or HH:mm (date/time)."),
    locale: z.string().optional().describe("Locale code, e.g. en or de (date/time)."),
    link: z.string().optional().describe("Clickable URI (http:, https:, or mailto:) or empty string to clear."),
  })
  .describe("Style and metadata fields to update on a block.");

const tableBoxDimensionSchema = z.union([
  z.number(),
  z.object({
    top: z.number().optional(),
    right: z.number().optional(),
    bottom: z.number().optional(),
    left: z.number().optional(),
  }),
]);

const tableCellStylePatchSchema = z.object({
  fontName: z.string().optional(),
  alignment: z.enum(["left", "center", "right", "justify"]).optional(),
  verticalAlignment: z.enum(["top", "middle", "bottom"]).optional(),
  fontSize: z.number().optional(),
  lineHeight: z.number().optional(),
  characterSpacing: z.number().optional(),
  fontColor: z.string().optional(),
  backgroundColor: z.string().optional(),
  borderColor: z.string().optional(),
  borderWidth: tableBoxDimensionSchema.optional(),
  padding: tableBoxDimensionSchema.optional(),
});

const tableBodyStylePatchSchema = tableCellStylePatchSchema.extend({
  alternateBackgroundColor: z.string().optional(),
});

const tableColumnStylesSchema = z.object({
  alignment: z.record(z.string(), z.enum(["left", "center", "right", "justify"])).optional(),
  verticalAlignment: z.record(z.string(), z.enum(["top", "middle", "bottom"])).optional(),
  cellType: z.record(z.string(), z.enum(["text", "image"])).optional(),
  imageHeightMode: z.record(z.string(), z.enum(["fixed", "auto"])).optional(),
  imageHeight: z.record(z.string(), z.number()).optional(),
});

const tablePatchSchema = z.object({
  head: z.array(z.string()).optional().describe("Table header row labels."),
  body: z.array(z.array(z.string())).optional().describe("Table body rows (2D string array)."),
  showHead: z.boolean().optional(),
  repeatHead: z.boolean().optional(),
  headWidthPercentages: z.array(z.number()).optional().describe("Column width percentages summing to 100."),
  tableStyles: z
    .object({
      borderColor: z.string().optional(),
      borderWidth: z.number().optional(),
    })
    .optional(),
  headStyles: tableCellStylePatchSchema.optional(),
  bodyStyles: tableBodyStylePatchSchema.optional(),
  columnStyles: tableColumnStylesSchema.optional(),
});

const assetBlockTypeEnum = z.enum([
  "text",
  "image",
  "rectangle",
  "ellipse",
  "line",
  "qrcode",
  "code128",
  "ean13",
  "code39",
  "upca",
  "pdf417",
  "table",
  "checkbox",
  "radioGroup",
  "date",
  "time",
  "svg",
]);

const assetOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("set_text"),
    block: z.string().describe("Block name from get_asset (text, barcode, checkbox, radioGroup, date, time, or svg)."),
    text: z.string().describe('New content for the block (use "true"/"false" for checkbox/radioGroup, SVG markup for svg).'),
  }),
  z.object({
    op: z.literal("set_image"),
    block: z.string().describe("Image block name from get_asset, e.g. p1-img1."),
    image: z.number().int().min(0).describe("0-based index into `images` (JPEG or PNG only). Keeps the block's box."),
  }),
  z.object({
    op: z.literal("set_style"),
    block: z.string().describe("Block name from get_asset."),
    style: textStyleSchema,
  }),
  z.object({
    op: z.literal("set_table"),
    block: z.string().describe("Table block name from get_asset."),
    ...tablePatchSchema.shape,
  }),
  z.object({
    op: z.literal("set_link"),
    block: z.string().describe("Block name from get_asset."),
    link: z.string().describe("Clickable URI (http:, https:, or mailto:) or empty string to remove."),
  }),
  z.object({
    op: z.literal("move"),
    block: z.string().describe("Block name from get_asset."),
    x: z.number().optional().describe("Absolute left coordinate in mm from the page's left edge."),
    y: z.number().optional().describe("Absolute top coordinate in mm from the page's top edge."),
    dx: z.number().optional().describe("Relative horizontal shift in mm (positive = right)."),
    dy: z.number().optional().describe("Relative vertical shift in mm (positive = down)."),
  }),
  z.object({
    op: z.literal("resize"),
    block: z.string().describe("Block name from get_asset."),
    width: z.number().optional().describe("New width in mm (> 0)."),
    height: z.number().optional().describe("New height in mm (> 0)."),
  }),
  z.object({
    op: z.literal("add_block"),
    page: z.number().int().describe("1-based page number."),
    type: assetBlockTypeEnum.describe("Block type: text, image, rectangle, ellipse, line, qrcode, code128, ean13, code39, upca, pdf417, table, checkbox, radioGroup, date, time, or svg."),
    x: z.number().describe("Left coordinate in mm from the page's left edge."),
    y: z.number().describe("Top coordinate in mm from the page's top edge."),
    width: z.number().describe("Width in mm (> 0)."),
    height: z.number().describe("Height in mm (> 0)."),
    text: z.string().optional().describe("Initial content (for text, barcodes, checkbox, radioGroup, date, time, or svg)."),
    style: textStyleSchema.optional().describe("Optional style overrides matching the block type."),
    image: z.number().int().min(0).optional().describe("0-based index into `images` (required for type 'image', JPEG/PNG only)."),
    name: z.string().optional().describe("Optional unique block name; auto-generated as p{page}-{prefix}{n} if omitted."),
    group: z.string().optional().describe("Radio group name (for type 'radioGroup')."),
    format: z.string().optional().describe("Date/time display format (for type 'date' or 'time')."),
    link: z.string().optional().describe("Optional clickable URI (http:, https:, or mailto:)."),
    table: tablePatchSchema.optional().describe("Initial table structure and styling (for type 'table')."),
  }),
  z.object({
    op: z.literal("delete_block"),
    block: z.string().describe("Block name from get_asset to remove."),
  }),
  z.object({
    op: z.literal("add_page"),
    afterPage: z.number().int().optional().describe("1-based page after which to insert (0 = before page 1; defaults to end)."),
    width: z.number().optional().describe("New page width in mm (> 0; defaults to adjacent page or 210 mm)."),
    height: z.number().optional().describe("New page height in mm (> 0; defaults to adjacent page or 297 mm)."),
  }),
  z.object({
    op: z.literal("duplicate_page"),
    page: z.number().int().describe("1-based page number to duplicate."),
  }),
  z.object({
    op: z.literal("delete_page"),
    page: z.number().int().describe("1-based page number to delete (cannot delete the only page)."),
  }),
  z.object({
    op: z.literal("move_page"),
    page: z.number().int().describe("1-based source page number."),
    toPage: z.number().int().describe("1-based destination page number."),
  }),
  z.object({
    op: z.literal("align"),
    blocks: z.array(z.string()).describe("At least 2 distinct block names on the same page to align."),
    alignment: z.enum(["left", "center", "right", "top", "middle", "bottom"]).describe("Alignment edge or axis."),
  }),
  z.object({
    op: z.literal("distribute"),
    blocks: z.array(z.string()).describe("At least 3 distinct block names on the same page to distribute evenly."),
    axis: z.enum(["horizontal", "vertical"]).describe("Distribution axis."),
  }),
  z.object({
    op: z.literal("reorder_block"),
    block: z.string().describe("Block name from get_asset to reorder in z-order."),
    order: z.enum(["front", "back", "forward", "backward"]).describe("Z-order movement within its page."),
  }),
]);

const pdfEditOpSchema = z.discriminatedUnion("op", [
  z.object({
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
  z.object({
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
  z.object({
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
  z.object({
    op: z.literal("set_form_values"),
    values: z
      .record(z.string(), z.union([z.string(), z.boolean(), z.null()]))
      .describe("AcroForm field values keyed by field name (string for text/dropdown/radio/optionList, boolean for checkbox, null to clear)."),
  }),
  z.object({
    op: z.literal("set_flatten_forms"),
    flatten: z.boolean().describe("When true, flatten AcroForm fields into static page content on export."),
  }),
  z.object({
    op: z.literal("rotate_page"),
    page: z.number().int().describe("1-based page number."),
    by: z.union([z.literal(90), z.literal(-90), z.literal(180), z.literal(270)]).describe("Rotation increment in degrees."),
  }),
  z.object({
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
  z.object({
    op: z.literal("delete_page"),
    page: z.number().int().describe("1-based page number to delete (cannot delete the only page)."),
  }),
  z.object({
    op: z.literal("move_page"),
    page: z.number().int().describe("1-based source page number."),
    toPage: z.number().int().describe("1-based destination page number."),
  }),
  z.object({
    op: z.literal("add_page"),
    afterPage: z.number().int().optional().describe("1-based page after which to insert (0 = before page 1; defaults to end)."),
    width: z.number().positive().optional().describe("Page width in pt (defaults to adjacent page or A4)."),
    height: z.number().positive().optional().describe("Page height in pt (defaults to adjacent page or A4)."),
  }),
  z.object({
    op: z.literal("add_component"),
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
    points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
    x2: z.number().optional(),
    y2: z.number().optional(),
    strokeWidth: z.number().positive().optional(),
    arrowhead: z.boolean().optional(),
    barcodeFormat: z.enum(BARCODE_FORMATS).optional().describe("Barcode format when type is 'barcode' (default 'qrcode')."),
    barcodeValue: z.string().optional().describe("Payload to encode when type is 'barcode' (defaults to a format sample)."),
    includeText: z.boolean().optional().describe("Show human-readable text below 1D barcodes (default true)."),
    link: z.string().optional().describe("Optional clickable URI (http:, https:, or mailto:)."),
  }),
  z.object({
    op: z.literal("update_component"),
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
    points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
    x2: z.number().optional(),
    y2: z.number().optional(),
    strokeWidth: z.number().positive().optional(),
    arrowhead: z.boolean().optional(),
    barcodeFormat: z.enum(BARCODE_FORMATS).optional().describe("Updated barcode format (barcode components only)."),
    barcodeValue: z.string().optional().describe("Updated barcode payload (barcode components only)."),
    includeText: z.boolean().optional().describe("Show human-readable text below 1D barcodes (barcode components only)."),
    link: z.string().optional().describe("Clickable URI (http:, https:, or mailto:) or empty string to remove."),
  }),
  z.object({
    op: z.literal("delete_component"),
    id: z.string().describe("Component id to delete."),
  }),
]);

function decodePdfFile(file: FileInput): Uint8Array {
  const cleaned = file.base64.replace(/\s+/g, "");
  if (base64DecodedLength(cleaned) > MAX_PDF_BYTES) {
    throw new Error(`${file.fileName} is too large (limit 40 MB)`);
  }
  const bytes = new Uint8Array(Buffer.from(cleaned, "base64"));
  if (bytes.length > MAX_PDF_BYTES) {
    throw new Error(`${file.fileName} is too large (limit 40 MB)`);
  }
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  if (!head.includes("%PDF-")) {
    throw new Error(`${file.fileName} does not look like a PDF (${file.mimeType}). Attach a .pdf file.`);
  }
  return bytes;
}

function sniffImageMime(bytes: Uint8Array, fallbackMime: string): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  return fallbackMime || "application/octet-stream";
}

async function decodeImageFile(file: FileInput, index: number): Promise<DecodedOpImage> {
  const label = file.fileName ? `Image ${index} ("${file.fileName}")` : `Image ${index}`;
  const cleanBase64 = file.base64.replace(/\s+/g, "");
  if (!cleanBase64) {
    return { dataUrl: "", error: `${label} has empty image data.` };
  }

  const estimatedBytes = base64DecodedLength(cleanBase64);
  if (estimatedBytes <= 0) {
    return { dataUrl: "", error: `${label} has empty image data.` };
  }
  if (estimatedBytes > MAX_OP_IMAGE_BYTES) {
    const actualMb = Math.round((estimatedBytes / (1024 * 1024)) * 10) / 10;
    const limitMb = Math.round((MAX_OP_IMAGE_BYTES / (1024 * 1024)) * 10) / 10;
    return { dataUrl: "", error: `${label} is too large (${actualMb} MB, limit ${limitMb} MB).` };
  }

  const buf = Buffer.from(cleanBase64, "base64");
  if (buf.length === 0) {
    return { dataUrl: "", error: `${label} has empty image data.` };
  }
  if (buf.length > MAX_OP_IMAGE_BYTES) {
    const actualMb = Math.round((buf.length / (1024 * 1024)) * 10) / 10;
    const limitMb = Math.round((MAX_OP_IMAGE_BYTES / (1024 * 1024)) * 10) / 10;
    return { dataUrl: "", error: `${label} is too large (${actualMb} MB, limit ${limitMb} MB).` };
  }

  const mime = sniffImageMime(buf, file.mimeType);
  if (mime !== "image/png" && mime !== "image/jpeg") {
    return {
      dataUrl: "",
      error: `${label} must be a valid JPEG or PNG image (got ${mime}).`,
    };
  }

  const expectedFormat = mime === "image/png" ? "png" : "jpeg";
  try {
    const meta = await sharp(buf, { failOn: "error" }).metadata();
    if (meta.format !== expectedFormat || !meta.width || !meta.height) {
      return {
        dataUrl: "",
        error: `${label} is not a valid ${expectedFormat.toUpperCase()} image.`,
      };
    }
    // Decode full pixel stream so truncated or corrupt image bodies are rejected before storing.
    await sharp(buf, { failOn: "error" }).stats();
    return {
      dataUrl: `data:${mime};base64,${cleanBase64}`,
      width: meta.width,
      height: meta.height,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      dataUrl: "",
      error: `${label} is corrupt or truncated and could not be decoded as ${expectedFormat.toUpperCase()} (${detail}).`,
    };
  }
}

function docResult(doc: PdfDoc, extra?: string) {
  const header = extra ? `${extra}\n\n` : "";
  const pages = doc.pages
    .map((page, index) => `${index + 1}. ${page.name} (${Math.round(page.width)}×${Math.round(page.height)} pt, ${page.components.length} edits)`)
    .join("\n");
  return {
    content: [{ type: "text" as const, text: `${header}docId: ${doc.id}\n${docSummary(doc)}\n${pages}` }],
    structuredContent: { docId: doc.id, mode: "touchup" as const, doc },
  };
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function unknownDoc(docId: string) {
  return errorResult(`No document with id "${docId}" (never created, or expired after 7 days). Call open_asset_editor or open_pdf_editor to start a new one.`);
}

function unknownAsset(docId: string) {
  return errorResult(`No design-mode asset with id "${docId}" (never created, or expired after 7 days). Call open_asset_editor first.`);
}

function fileLink(doc: PdfDoc, description: string) {
  return {
    type: "resource_link" as const,
    uri: docFileUri(doc.id!),
    name: `${fileSlug(doc.title)}.pdf`,
    mimeType: "application/pdf",
    description,
  };
}

function assetFileLink(doc: AssetDoc, description: string, clean = false) {
  return {
    type: "resource_link" as const,
    uri: assetFileUri(doc.id, clean),
    name: `${fileSlug(doc.title)}${clean ? "-clean" : ""}.pdf`,
    mimeType: "application/pdf",
    description,
  };
}

function assetExportResult(asset: AssetDoc, baseUrl: string, description: string, clean = false) {
  const fileName = `${fileSlug(asset.title)}${clean ? "-clean" : ""}.pdf`;
  return {
    content: [
      {
        type: "text" as const,
        text: `Exported "${asset.title}" as ${fileName} (version ${asset.version}${clean ? ", clean shareable copy without embedded source" : ""}). Read the linked resource to attach the PDF.`,
      },
      assetFileLink(asset, description, clean),
    ],
    structuredContent: {
      docId: asset.id,
      version: asset.version,
      clean,
      downloadUrl: baseUrl ? `${baseUrl}/api/assets/${asset.id}/export.pdf${clean ? "?clean=1" : ""}` : undefined,
    },
  };
}

/** A doc from either a docId (touch-up or design-mode asset) or an attached file. */
async function resolveDoc(input: { docId?: string; file?: FileInput }, title?: string): Promise<PdfDoc | { error: ReturnType<typeof errorResult> }> {
  if (input.docId) {
    const doc = docStore.get(input.docId);
    if (doc) return doc;
    const asset = assetStore.get(input.docId);
    if (asset) {
      const bytes = await assetStore.exportPdf(asset.id);
      return docStore.createFromPdf(bytes, asset.fileName ?? `${fileSlug(asset.title)}.pdf`, "agent", title ?? asset.title);
    }
    return { error: unknownDoc(input.docId) };
  }
  if (input.file) return docStore.createFromPdf(decodePdfFile(input.file), input.file.fileName, "agent", title);
  return { error: errorResult("Pass either `docId` (from open_asset_editor or open_pdf_editor) or the attached PDF in `file`.") };
}

function isError<T>(value: T | { error: ReturnType<typeof errorResult> }): value is { error: ReturnType<typeof errorResult> } {
  return typeof value === "object" && value !== null && "error" in value && !("pages" in value);
}

function isSafeAssetBaseUrl(value: string): boolean {
  if (!value || /["'<>\s]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function serializeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export async function readEditorHtml(baseUrl: string, options?: { injectBaseGlobal?: boolean }): Promise<string> {
  let html = await fs.readFile(path.join(rootDir, "dist", "mcp-app.html"), "utf8");
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const safeBase = cleanBase && isSafeAssetBaseUrl(cleanBase) ? cleanBase : "";
  if (safeBase) {
    // Rewrite bundled asset references (./assets/... or /assets/...) to the
    // server's public URL so the HTML works inside opaque-origin host iframes.
    html = html.replace(
      /(src|href)=(["'])(?:\.)?\/assets\//g,
      (_match, attr: string, quote: string) => `${attr}=${quote}${safeBase}/assets/`,
    );
  }
  if (options?.injectBaseGlobal !== false) {
    // The app runs inside the host's sandbox origin, so it needs to know where
    // this server lives to fetch the PDF and open download links.
    const serialized = serializeScriptJson(safeBase ? baseUrl : "");
    html = html.replace(BASE_URL_MARKER, () => `window.__CANVAS_BASE__=${serialized}`);
  }
  return html;
}

export function createServer(baseUrl = ""): McpServer {
  const server = new McpServer(
    { name: "langdock-pdf-editor", version: "0.2.0" },
    {
      instructions: [
        "PDF editor with two modes:",
        "1. Design mode (open_asset_editor): use for editing the content and layout of generated PDF assets (text blocks, tables, barcodes, checkboxes/radios, dates/times, SVGs, shapes, links, typography, moving/resizing/aligning/distributing, replacing images, and adding/duplicating/deleting/reordering pages). It imports the PDF into editable blocks (or restores the editable source embedded in a previously exported PDF) and opens a visual editor where the user and you edit the same live document. If a PDF cannot be imported cleanly (including scanned-image PDFs), open_asset_editor falls back to touch-up mode automatically.",
        "2. Touch-up mode (open_pdf_editor): use for annotating, drawing arrows/freehand pen, signing, redacting/whiting out, highlighting, filling AcroForm fields, adding watermarks/headers/footers/metadata, cropping, or reordering/rotating/deleting pages of arbitrary PDFs. Programmatic touch-up edits can also be applied via apply_pdf_edits(docId, ops, images?), and interactive AcroForm fields can be inspected via get_pdf_forms.",
        "3. OCR (ocr_pdf): converts scanned-image PDFs into searchable PDFs with an invisible text layer (and optional auto-rotation).",
        "Read-before-write rule for design mode: always call get_asset(docId) first to read exact block names, mm geometry, text, and current version, then call apply_asset_edits(docId, baseVersion, ops, images?). On a version conflict (the user edited the document in the UI), call get_asset again and retry with the new version. Never guess block names or baseVersion.",
        "When the user asks for the finished file or a download, call export_asset (design mode) or export_pdf (works for both modes) and read the returned resource link to attach the PDF.",
        "For file operations use split_pdf, merge_pdfs, compress_pdf, ocr_pdf, and get_pdf_forms; each accepts attached files, touch-up docIds, or design-mode asset docIds.",
        "Pass attached PDFs directly in `file` without reading the file first. Do not call save_doc; the editor UI does that.",
      ].join(" "),
    },
  );

  registerAppTool(
    server,
    "open_asset_editor",
    {
      title: "Open asset editor (design mode)",
      description: [
        "Open a PDF asset in design mode so text blocks and images can be edited directly by the user and via apply_asset_edits.",
        "Pass exactly one of `file` (the attached PDF) or `docId` (an existing asset or document id to reopen). Do not read the PDF first.",
        "If the PDF was previously exported from this editor, its embedded editable source is restored losslessly. If the PDF cannot be imported into design mode, this automatically falls back to touch-up mode and reports the reason.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: z.string().optional().describe("Existing asset or touch-up document id to reopen."),
        title: z.string().optional().describe("Document title. Defaults to the file name."),
      },
      _meta: { ui: { resourceUri: EDITOR_URI } },
    },
    async (input) => {
      try {
        const hasFile = !!input.file;
        const hasDocId = !!input.docId;
        if (hasFile === hasDocId) {
          return errorResult("Pass exactly one of `file` or `docId`.");
        }

        if (input.docId) {
          const asset = assetStore.get(input.docId);
          if (asset) {
            return {
              content: [{ type: "text" as const, text: describeOpenAsset(asset, asset.importReport, true) }],
              structuredContent: {
                docId: asset.id,
                mode: "design" as const,
                version: asset.version,
                ...(asset.importReport ? { report: asset.importReport } : {}),
              },
            };
          }
          const overlayDoc = docStore.get(input.docId);
          if (overlayDoc) {
            return docResult(overlayDoc, "Reopened in touch-up mode.");
          }
          return unknownDoc(input.docId);
        }

        const file = input.file!;
        const bytes = decodePdfFile(file);
        const imported = await assetStore.createFromPdf(bytes, file.fileName, input.title);
        if (imported.doc) {
          return {
            content: [{ type: "text" as const, text: describeOpenAsset(imported.doc, imported.report) }],
            structuredContent: {
              docId: imported.doc.id,
              mode: "design" as const,
              version: imported.doc.version,
              ...(imported.report ? { report: imported.report } : {}),
            },
          };
        }

        const fallbackDoc = await docStore.createFromPdf(bytes, file.fileName, "agent", input.title);
        return {
          content: [{ type: "text" as const, text: describeTouchupFallback(fallbackDoc.id!, fallbackDoc.title, fallbackDoc.pages.length, imported.report) }],
          structuredContent: {
            docId: fallbackDoc.id,
            mode: "touchup" as const,
            doc: fallbackDoc,
            report: imported.report,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "get_asset",
    {
      title: "Get asset blocks and version",
      description: [
        "Read the current version, lastEditedBy, and every editable block of a design-mode asset (names, mm coordinates/sizes, typography, full text, image mime/byte size).",
        "Always call this before apply_asset_edits so you have exact block names and the latest baseVersion.",
      ].join(" "),
      inputSchema: { docId: assetDocIdSchema },
    },
    async ({ docId }) => {
      const doc = assetStore.get(docId);
      if (!doc) {
        if (docStore.get(docId)) {
          return errorResult(`Document "${docId}" is open in touch-up mode, not design mode; get_asset only works on design-mode assets.`);
        }
        return unknownAsset(docId);
      }
      const { text, structured } = describeAsset(doc);
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: structured,
      };
    },
  );

  server.registerTool(
    "apply_asset_edits",
    {
      title: "Apply edits to a design-mode asset",
      description: [
        "Apply one or more structured edits to a design-mode asset. Call get_asset first to obtain block names and `baseVersion`.",
        "Units: positions and sizes (x, y, dx, dy, width, height) are in millimetres (top-left origin); fontSize and characterSpacing are in points (1–400 pt).",
        "Supported ops: set_text (text, qrcode, code128, ean13, code39, upca, pdf417, checkbox, radioGroup, date, time, svg), set_image (image blocks, JPEG/PNG only), set_style (matching block properties + link), set_table (table head/body/styles/columns), set_link (http/https/mailto URI or empty string), move, resize, add_block (all 17 types), delete_block, add_page, duplicate_page, delete_page, move_page, align, distribute, reorder_block.",
        "Rules: fontName must be a registered font key; hex colours must be #rrggbb or #rgb; width/height must be > 0; blocks may partially overlap page edges but cannot be completely outside their page.",
        "Valid ops in the batch apply even if another op is rejected; the open editor updates live. On a version conflict, call get_asset and retry with the new version.",
      ].join(" "),
      inputSchema: {
        docId: assetDocIdSchema,
        baseVersion: z.number().int().min(1).describe("Current version from get_asset or the previous apply_asset_edits result."),
        ops: z.array(assetOpSchema).min(1).describe("Ordered list of edits to apply."),
        images: z
          .array(imageFileSchema)
          .optional()
          .describe("Optional JPEG or PNG images referenced by 0-based index from set_image or add_block (type 'image') ops."),
      },
    },
    async (input) => {
      try {
        const rawImages = input.images ?? [];
        if (rawImages.length > MAX_OP_IMAGES_PER_CALL) {
          return errorResult(`Too many images (${rawImages.length}, limit ${MAX_OP_IMAGES_PER_CALL} per call).`);
        }
        let totalImageBytes = 0;
        for (const file of rawImages) {
          totalImageBytes += base64DecodedLength(file.base64.replace(/\s+/g, ""));
        }
        if (totalImageBytes > MAX_OP_IMAGES_TOTAL_BYTES) {
          const actualMb = Math.round((totalImageBytes / (1024 * 1024)) * 10) / 10;
          const limitMb = Math.round((MAX_OP_IMAGES_TOTAL_BYTES / (1024 * 1024)) * 10) / 10;
          return errorResult(`Total size of images is too large (${actualMb} MB, limit ${limitMb} MB per call).`);
        }

        const decodedImages: DecodedOpImage[] = [];
        for (let idx = 0; idx < rawImages.length; idx++) {
          decodedImages.push(await decodeImageFile(rawImages[idx]!, idx));
        }

        const result = await assetStore.applyEdits(input.docId, input.baseVersion, input.ops as AssetOp[], decodedImages);
        if (!result.ok) {
          if (result.reason === "unknown") {
            if (docStore.get(input.docId)) {
              return errorResult(`Document "${input.docId}" is open in touch-up mode, not design mode; apply_asset_edits only works on design-mode assets.`);
            }
            return unknownAsset(input.docId);
          }
          return errorResult(`document changed (now version ${result.doc!.version}); call get_asset and retry`);
        }

        const changed = result.doc.version !== input.baseVersion;
        return {
          content: [{ type: "text" as const, text: describeApplyResults(result.doc, result.results, changed) }],
          structuredContent: {
            docId: result.doc.id,
            version: result.doc.version,
            changed,
            results: result.results,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "export_asset",
    {
      title: "Export design-mode asset PDF",
      description: [
        "Export a design-mode asset to a PDF file (with real embedded fonts and the editable source attached so reopening it restores blocks exactly, unless clean=true).",
        "Use when the user asks for the finished file or a download. Read the returned resource link to attach the PDF.",
      ].join(" "),
      inputSchema: {
        docId: assetDocIdSchema,
        clean: z.boolean().optional().describe("Set true for a smaller shareable PDF without the embedded editable source JSON (default false)."),
      },
    },
    async ({ docId, clean }) => {
      const doc = assetStore.get(docId);
      if (!doc) return unknownAsset(docId);
      const isClean = Boolean(clean);
      return assetExportResult(
        doc,
        baseUrl,
        isClean
          ? "Read this resource to attach the clean exported asset PDF (-clean, without embedded source)"
          : "Read this resource to attach the exported asset PDF",
        isClean,
      );
    },
  );

  registerAppTool(
    server,
    "open_pdf_editor",
    {
      title: "Open PDF editor (touch-up mode)",
      description: [
        "Open the interactive touch-up PDF editor for annotate, sign, highlight, whiteout, and page operations (reorder, rotate, delete, add pages). Use open_asset_editor instead when editing the content of generated assets.",
        "If the user attached a PDF, pass it in `file` directly; do not read the file first.",
        "Pass `docId` to reopen a touch-up document from earlier in the conversation. With no input, opens a blank A4 page.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        title: z.string().optional().describe("Document title. Defaults to the file name."),
      },
      _meta: { ui: { resourceUri: EDITOR_URI } },
    },
    async (input) => {
      try {
        if (input.docId) {
          const existing = docStore.get(input.docId);
          if (!existing) return unknownDoc(input.docId);
          return docResult(existing, "Reopened the editor.");
        }
        if (input.file) {
          const doc = await docStore.createFromPdf(decodePdfFile(input.file), input.file.fileName, "agent", input.title);
          return docResult(doc, `Opened ${input.file.fileName} in the editor. The user edits it directly; you do not need to do anything else.`);
        }
        return docResult(docStore.createBlank(input.title), "Opened a blank document.");
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  let origin: string | undefined;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.origin && parsed.origin !== "null") origin = parsed.origin;
  } catch {
    // baseUrl may be empty or invalid in non-HTTP contexts; omit server origin from CSP.
  }
  const editorCsp: McpUiResourceCsp = {
    resourceDomains: [...(origin ? [origin] : []), "https://fonts.googleapis.com", "https://fonts.gstatic.com"],
    ...(origin ? { connectDomains: [origin] } : {}),
  };
  const editorUiMeta: { ui: McpUiResourceMeta } = { ui: { csp: editorCsp } };

  registerAppResource(
    server,
    EDITOR_URI,
    EDITOR_URI,
    { mimeType: RESOURCE_MIME_TYPE, _meta: editorUiMeta },
    async () => ({
      contents: [{ uri: EDITOR_URI, mimeType: RESOURCE_MIME_TYPE, text: await readEditorHtml(baseUrl), _meta: editorUiMeta }],
    }),
  );

  server.registerTool(
    "export_pdf",
    {
      title: "Export edited PDF",
      description: [
        "Return the edited document as a PDF file (accepts either a touch-up docId or a design-mode asset docId). Use only when the user asks for the file or a download.",
        "The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: {
        docId: docIdSchema,
        clean: z.boolean().optional().describe("For design-mode assets, set true to omit the embedded editable source JSON (default false)."),
      },
    },
    async ({ docId, clean }) => {
      const doc = docStore.get(docId);
      if (doc) {
        const id = docStore.snapshot(doc);
        return {
          content: [
            { type: "text" as const, text: `${docSummary(doc)}. Read the linked resource to attach the PDF.` },
            fileLink(doc, "Read this resource to attach the edited PDF as a downloadable file"),
          ],
          structuredContent: { docId: doc.id, downloadUrl: baseUrl ? `${baseUrl}/download/${id}` : undefined },
        };
      }
      const asset = assetStore.get(docId);
      if (asset) {
        const isClean = Boolean(clean);
        return assetExportResult(
          asset,
          baseUrl,
          isClean
            ? "Read this resource to attach the clean edited PDF (-clean, without embedded source) as a downloadable file"
            : "Read this resource to attach the edited PDF as a downloadable file",
          isClean,
        );
      }
      return unknownDoc(docId);
    },
  );

  server.registerTool(
    "split_pdf",
    {
      title: "Split PDF",
      description: [
        "Split a PDF into separate files. Give `afterPage` to cut it in two (pages 1..afterPage and the rest), or `ranges` like [\"1-3\", \"4-\"] for any number of parts.",
        "Takes the attached PDF in `file` or a `docId` from open_pdf_editor or open_asset_editor (edits are kept). Each part is returned as a resource link; read them to hand the user the files.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        afterPage: z.number().int().min(1).optional().describe("Split into two: the first part ends with this page (1-based)."),
        ranges: z
          .array(z.string())
          .optional()
          .describe('One entry per output file, 1-based inclusive: "1-3", "4", "5-" (to the end), or "1,3-4".'),
      },
    },
    async (input) => {
      try {
        const doc = await resolveDoc(input);
        if (isError(doc)) return doc.error;
        const count = doc.pages.length;
        const groups = input.ranges?.length ? parseRanges(input.ranges, count) : input.afterPage ? splitAfter(input.afterPage, count) : null;
        if (!groups) return errorResult(`Give \`afterPage\` (1-${count - 1}) or \`ranges\`. The document has ${count} pages.`);
        const parts: PdfDoc[] = [];
        for (const [index, group] of groups.entries()) {
          parts.push(await docStore.createFromPages(doc, group, `${doc.title} - Part ${index + 1}`, "agent"));
        }
        const lines = parts.map((part, index) => `${index + 1}. ${part.title} · pages ${describeIndices(groups[index]!)} of the original · docId: ${part.id}`);
        return {
          content: [
            { type: "text" as const, text: `Split ${doc.title} (${count} pages) into ${parts.length} files. Read the linked resources to attach them.\n${lines.join("\n")}` },
            ...parts.map((part, index) => fileLink(part, `Part ${index + 1}: pages ${describeIndices(groups[index]!)}`)),
          ],
          structuredContent: { sourceDocId: doc.id, parts: parts.map((part, index) => ({ docId: part.id, title: part.title, pages: describeIndices(groups[index]!) })) },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerAppTool(
    server,
    "merge_pdfs",
    {
      title: "Merge PDFs",
      description: [
        "Combine several PDFs into one, in the given order, and open the result in the editor.",
        "Pass the attached PDFs in `files` and/or earlier documents in `docIds` (touch-up or design-mode asset ids; their edits are kept). At least two inputs in total.",
        "Call export_pdf with the returned docId when the user wants the merged file.",
      ].join(" "),
      inputSchema: {
        files: z.array(fileSchema).optional().describe("The PDFs the user attached, in the order they should appear."),
        docIds: z.array(docIdSchema).optional().describe("Documents from earlier in the conversation, appended after `files`."),
        title: z.string().optional().describe("Title of the merged document."),
      },
      _meta: { ui: { resourceUri: EDITOR_URI } },
    },
    async (input) => {
      try {
        const inputs: Array<
          { kind: "file"; file: FileInput } | { kind: "doc"; doc: PdfDoc } | { kind: "asset"; asset: AssetDoc; bytes: Uint8Array }
        > = [];
        for (const file of input.files ?? []) inputs.push({ kind: "file", file });
        for (const docId of input.docIds ?? []) {
          const doc = docStore.get(docId);
          if (doc) {
            inputs.push({ kind: "doc", doc });
            continue;
          }
          const asset = assetStore.get(docId);
          if (asset) {
            inputs.push({ kind: "asset", asset, bytes: await assetStore.exportPdf(asset.id) });
            continue;
          }
          return unknownDoc(docId);
        }
        if (inputs.length < 2) return errorResult("Merging needs at least two PDFs (attached files and/or docIds).");

        const first = inputs[0]!;
        const firstTitle =
          first.kind === "file"
            ? titleFromFileName(first.file.fileName)
            : first.kind === "doc"
              ? first.doc.title
              : first.asset.title;
        const title = input.title ?? `${firstTitle} (merged)`;
        let merged: PdfDoc;
        if (first.kind === "file") {
          merged = await docStore.createFromPdf(decodePdfFile(first.file), first.file.fileName, "agent", title);
        } else if (first.kind === "asset") {
          merged = await docStore.createFromPdf(first.bytes, first.asset.fileName ?? `${fileSlug(first.asset.title)}.pdf`, "agent", title);
        } else {
          merged = await docStore.createFromPages(first.doc, first.doc.pages.map((_, index) => index), title, "agent");
        }
        for (const next of inputs.slice(1)) {
          const bytes =
            next.kind === "file"
              ? decodePdfFile(next.file)
              : next.kind === "asset"
                ? next.bytes
                : await docToPdf(next.doc, docStore.getSource(next.doc.id));
          merged = await docStore.appendPdf(merged.id!, bytes);
        }
        const names = inputs
          .map((item) => (item.kind === "file" ? item.file.fileName : item.kind === "doc" ? item.doc.title : item.asset.title))
          .join(", ");
        return docResult(merged, `Merged ${inputs.length} PDFs (${names}) into one ${merged.pages.length}-page document and opened it in the editor.`);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "compress_pdf",
    {
      title: "Compress PDF",
      description: [
        "Reduce a PDF's file size by downsampling and re-encoding its images and dropping unused data. Text and vectors are untouched.",
        "Takes the attached PDF in `file` or a `docId` (touch-up or design-mode asset; edits are flattened into the result). Returns the compressed file as a new document with a resource link; read it to hand the user the file.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        level: z
          .enum(["light", "medium", "strong"])
          .optional()
          .describe("light: images up to 2400 px, quality 85. medium (default): 1600 px, quality 72. strong: 1000 px, quality 55."),
      },
    },
    async (input) => {
      try {
        let source: Uint8Array;
        let sourceTitle: string;
        let sourceDocId: string | undefined;

        const directAsset = input.docId && !docStore.get(input.docId) ? assetStore.get(input.docId) : undefined;
        if (directAsset) {
          // Export directly without storing a temporary touch-up copy in docStore.
          source = await assetStore.exportPdf(directAsset.id);
          sourceTitle = directAsset.title;
          sourceDocId = directAsset.id;
        } else {
          const doc = await resolveDoc(input);
          if (isError(doc)) return doc.error;
          source = await docToPdf(doc, docStore.getSource(doc.id));
          sourceTitle = doc.title;
          sourceDocId = doc.id;
        }

        const result = await compressPdf(source, input.level ?? "medium");
        const compressed = await docStore.createFromPdf(result.bytes, `${fileSlug(sourceTitle)}-compressed.pdf`, "agent", `${sourceTitle} (compressed)`);
        const saved = result.before - result.after;
        const percent = Math.round((saved / result.before) * 100);
        const summary =
          percent >= 1
            ? `Compressed ${sourceTitle}: ${formatBytes(result.before)} → ${formatBytes(result.after)} (${percent}% smaller, ${result.images} image${result.images === 1 ? "" : "s"} re-encoded, level ${input.level ?? "medium"}).`
            : `${sourceTitle} is already as small as this can make it (${formatBytes(result.before)}); ${result.images ? "" : "it has no images worth re-encoding. "}Returning the file unchanged.`;
        const note = result.imagesSkipped ? " Image re-encoding was unavailable on the server; only unused data was removed." : "";
        return {
          content: [
            { type: "text" as const, text: `${summary}${note}\ndocId: ${compressed.id}. Read the linked resource to attach the file.` },
            fileLink(compressed, "The compressed PDF"),
          ],
          structuredContent: { docId: compressed.id, sourceDocId, before: result.before, after: result.after, images: result.images },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );


  server.registerTool(
    "ocr_pdf",
    {
      title: "OCR scanned PDF",
      description: [
        "Run OCR (PP-OCR neural models, with Tesseract as fallback) on a scanned PDF (or selected pages) to add an invisible searchable text layer while keeping page visuals untouched. Large documents are processed within a time budget: pages not finished are listed in the warnings, re-run with `pages` for those.",
        "Takes the attached PDF in `file` or an existing `docId` (touch-up or design-mode asset). Returns a new searchable touch-up document with a resource link.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        pages: z.array(z.number().int().min(1)).optional().describe("1-based page numbers to OCR. Defaults to scanned pages only (unless force=true)."),
        lang: z.string().optional().describe("Tesseract language code(s), e.g. 'eng', 'deu', or 'eng+deu'. Only used by the Tesseract fallback engine; the default PP-OCR engine is multilingual (Latin scripts) and ignores it."),
        dpi: z.number().int().min(72).max(600).optional().describe("Rasterization DPI (72–600). Defaults to the scan's own resolution, clamped to 150–300 (200 for pages without an image)."),
        force: z.boolean().optional().describe("Set true to OCR pages that already have digital text."),
        autoRotate: z.boolean().optional().describe("Set true to detect and rotate sideways/upside-down scanned pages."),
        title: z.string().optional().describe("Title for the searchable output PDF."),
      },
    },
    async (input) => {
      try {
        const avail = await isOcrAvailable();
        if (!avail.available) {
          return errorResult("OCR is unavailable on this server (missing pdftoppm, or neither the PP-OCR models nor tesseract).");
        }

        let sourceBytes: Uint8Array;
        let sourceTitle: string;
        if (input.docId) {
          const touchupDoc = docStore.get(input.docId);
          if (touchupDoc) {
            sourceBytes = await docToPdf(touchupDoc, docStore.getSource(touchupDoc.id));
            sourceTitle = touchupDoc.title;
          } else {
            const asset = assetStore.get(input.docId);
            if (!asset) return unknownDoc(input.docId);
            sourceBytes = await assetStore.exportPdf(asset.id);
            sourceTitle = asset.title;
          }
        } else if (input.file) {
          sourceBytes = decodePdfFile(input.file);
          sourceTitle = titleFromFileName(input.file.fileName);
        } else {
          return errorResult("Pass either `docId` (from open_asset_editor or open_pdf_editor) or the attached PDF in `file`.");
        }

        const ocrRes = await ocrPdf(sourceBytes, {
          pages: input.pages,
          lang: input.lang,
          dpi: input.dpi,
          force: input.force,
          autoRotate: input.autoRotate,
        });

        const outTitle = input.title?.trim() || `${sourceTitle} (OCR)`;
        const ocrDoc = await docStore.createFromPdf(ocrRes.bytes, `${fileSlug(outTitle)}.pdf`, "agent", outTitle);
        const warningNote = ocrRes.warnings.length ? `\nWarnings: ${ocrRes.warnings.join(" ")}` : "";
        return {
          content: [
            {
              type: "text" as const,
              text: `OCR completed for "${sourceTitle}" (language: ${ocrRes.language}): processed ${ocrRes.pagesProcessed.length} page(s) [${ocrRes.pagesProcessed.join(", ") || "none"}], skipped ${ocrRes.pagesSkipped.length} page(s), ${ocrRes.totalWords} words (avg confidence ${ocrRes.averageConfidence.toFixed(1)}%).${ocrRes.pagesNotProcessed ? ` NOT processed: page(s) ${ocrRes.pagesNotProcessed.join(", ")} (call ocr_pdf again with \`pages\` for those).` : ""}\ndocId: ${ocrDoc.id}. Read the linked resource to attach the searchable PDF.${warningNote}`,
            },
            fileLink(ocrDoc, "The OCR-processed searchable PDF"),
          ],
          structuredContent: {
            docId: ocrDoc.id,
            mode: "touchup" as const,
            doc: ocrDoc,
            pagesProcessed: ocrRes.pagesProcessed,
            pagesSkipped: ocrRes.pagesSkipped,
            totalWords: ocrRes.totalWords,
            averageConfidence: ocrRes.averageConfidence,
            language: ocrRes.language,
            engine: ocrRes.engine,
            ...(ocrRes.pagesNotProcessed ? { pagesNotProcessed: ocrRes.pagesNotProcessed } : {}),
            warnings: ocrRes.warnings,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "get_pdf_forms",
    {
      title: "Inspect PDF AcroForm fields",
      description: [
        "List interactive AcroForm fields (name, type, current value, options, readOnly, widget rectangles) in a PDF.",
        "Takes either `file` (attached PDF) or `docId` (touch-up or design-mode asset). For touch-up docs, also returns any staged formValues and flattenForms setting.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
      },
    },
    async (input) => {
      try {
        let bytes: Uint8Array;
        let touchupDoc: PdfDoc | undefined;
        if (input.docId) {
          touchupDoc = docStore.get(input.docId);
          if (touchupDoc) {
            bytes = docStore.getSource(touchupDoc.id) ?? (await docToPdf(touchupDoc, undefined));
          } else {
            const asset = assetStore.get(input.docId);
            if (!asset) return unknownDoc(input.docId);
            bytes = await assetStore.exportPdf(asset.id);
          }
        } else if (input.file) {
          bytes = decodePdfFile(input.file);
        } else {
          return errorResult("Pass either `docId` (from open_asset_editor or open_pdf_editor) or the attached PDF in `file`.");
        }

        const fields = await inspectPdfForms(bytes);
        const lines = fields.length
          ? fields.map((f) => {
              const opts = f.options?.length ? ` options=[${f.options.join(", ")}]` : "";
              const ro = f.readOnly ? " [readOnly]" : "";
              return `- ${f.name} (${f.type}): ${JSON.stringify(f.value)}${opts}${ro}`;
            })
          : ["No interactive AcroForm fields found."];

        return {
          content: [{ type: "text" as const, text: `Found ${fields.length} form field(s):\n${lines.join("\n")}` }],
          structuredContent: {
            ...(input.docId ? { docId: input.docId } : {}),
            fields,
            ...(touchupDoc
              ? {
                  formValues: touchupDoc.formValues ?? {},
                  flattenForms: !!touchupDoc.flattenForms,
                }
              : {}),
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "apply_pdf_edits",
    {
      title: "Apply edits to a touch-up PDF document",
      description: [
        "Apply one or more touch-up edits to a document opened in touch-up mode: watermarks, metadata, headers/footers/page numbers, AcroForm values & flattening, page rotate/crop/delete/move/add, and annotation/signature/whiteout/highlight/stamp/arrow/pen/barcode/QR/link components.",
        "Requires a touch-up `docId` (from open_pdf_editor, ocr_pdf, merge_pdfs, or touch-up fallback of open_asset_editor). For design-mode assets, use apply_asset_edits instead.",
      ].join(" "),
      inputSchema: {
        docId: docIdSchema,
        ops: z.array(pdfEditOpSchema).min(1).describe("Ordered list of touch-up edits to apply."),
        images: z
          .array(imageFileSchema)
          .optional()
          .describe("Optional JPEG or PNG images referenced by 0-based index from add_component (type 'image') or update_component."),
      },
    },
    async (input) => {
      try {
        const existing = docStore.get(input.docId);
        if (!existing) {
          if (assetStore.get(input.docId)) {
            return errorResult(`Document "${input.docId}" is open in design mode, not touch-up mode; use apply_asset_edits instead of apply_pdf_edits.`);
          }
          return unknownDoc(input.docId);
        }

        const rawImages = input.images ?? [];
        if (rawImages.length > MAX_OP_IMAGES_PER_CALL) {
          return errorResult(`Too many images (${rawImages.length}, limit ${MAX_OP_IMAGES_PER_CALL} per call).`);
        }
        let totalImageBytes = 0;
        for (const file of rawImages) {
          totalImageBytes += base64DecodedLength(file.base64.replace(/\s+/g, ""));
        }
        if (totalImageBytes > MAX_OP_IMAGES_TOTAL_BYTES) {
          const actualMb = Math.round((totalImageBytes / (1024 * 1024)) * 10) / 10;
          const limitMb = Math.round((MAX_OP_IMAGES_TOTAL_BYTES / (1024 * 1024)) * 10) / 10;
          return errorResult(`Total size of images is too large (${actualMb} MB, limit ${limitMb} MB per call).`);
        }

        const decodedImages: DecodedOpImage[] = [];
        for (let idx = 0; idx < rawImages.length; idx++) {
          decodedImages.push(await decodeImageFile(rawImages[idx]!, idx));
        }

        const nextDoc: PdfDoc = structuredClone(existing);
        const results: Array<{ index: number; op: string; ok: boolean; id?: string; page?: number; message?: string }> = [];

        const findComponent = (compId: string): { pageIndex: number; compIndex: number; component: Component } | null => {
          for (let p = 0; p < nextDoc.pages.length; p++) {
            const comps = nextDoc.pages[p]!.components;
            const c = comps.findIndex((item) => item.id === compId);
            if (c !== -1) return { pageIndex: p, compIndex: c, component: comps[c]! };
          }
          return null;
        };

        for (let index = 0; index < input.ops.length; index++) {
          const op = input.ops[index]!;
          switch (op.op) {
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
                nextDoc.metadata = null;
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
                results.push({ index, op: op.op, page: op.page, ok: false, message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).` });
                break;
              }
              const targetPage = nextDoc.pages[op.page - 1]!;
              const steps: Array<90 | -90> =
                op.by === -90 ? [-90] : op.by === 180 ? [90, 90] : op.by === 270 ? [-90] : [90];
              for (const step of steps) {
                const old = { width: targetPage.width, height: targetPage.height };
                const { width, height, rotation } = rotatedSize(targetPage, step);
                targetPage.components = targetPage.components.map((c) => {
                  const rotRect =
                    step === 90
                      ? { x: old.height - (c.y + c.height), y: c.x, width: c.height, height: c.width }
                      : { x: c.y, y: old.width - (c.x + c.width), width: c.height, height: c.width };
                  return { ...c, ...rotRect };
                });
                targetPage.width = width;
                targetPage.height = height;
                targetPage.rotation = rotation;
                targetPage.cropBox = null;
              }
              results.push({ index, op: op.op, page: op.page, ok: true });
              break;
            }
            case "crop_page": {
              if (!Number.isInteger(op.page) || op.page < 1 || op.page > nextDoc.pages.length) {
                results.push({ index, op: op.op, page: op.page, ok: false, message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).` });
                break;
              }
              const targetPage = nextDoc.pages[op.page - 1]!;
              if (op.cropBox === null) {
                targetPage.cropBox = null;
              } else {
                if (op.cropBox.x + op.cropBox.width > targetPage.width + 0.01 || op.cropBox.y + op.cropBox.height > targetPage.height + 0.01) {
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
                results.push({ index, op: op.op, page: op.page, ok: false, message: "Cannot delete the only remaining page." });
                break;
              }
              if (!Number.isInteger(op.page) || op.page < 1 || op.page > nextDoc.pages.length) {
                results.push({ index, op: op.op, page: op.page, ok: false, message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).` });
                break;
              }
              nextDoc.pages.splice(op.page - 1, 1);
              results.push({ index, op: op.op, page: op.page, ok: true });
              break;
            }
            case "move_page": {
              if (!Number.isInteger(op.page) || op.page < 1 || op.page > nextDoc.pages.length) {
                results.push({ index, op: op.op, page: op.page, ok: false, message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).` });
                break;
              }
              if (!Number.isInteger(op.toPage) || op.toPage < 1 || op.toPage > nextDoc.pages.length) {
                results.push({ index, op: op.op, page: op.toPage, ok: false, message: `Target page ${op.toPage} is out of range (1-${nextDoc.pages.length}).` });
                break;
              }
              const [moved] = nextDoc.pages.splice(op.page - 1, 1);
              nextDoc.pages.splice(op.toPage - 1, 0, moved!);
              results.push({ index, op: op.op, page: op.toPage, ok: true });
              break;
            }
            case "add_page": {
              if (op.afterPage !== undefined && (!Number.isInteger(op.afterPage) || op.afterPage < 0 || op.afterPage > nextDoc.pages.length)) {
                results.push({ index, op: op.op, ok: false, message: `afterPage ${op.afterPage} is out of range (0-${nextDoc.pages.length}).` });
                break;
              }
              const insertAt = op.afterPage !== undefined ? op.afterPage : nextDoc.pages.length;
              const refPage = op.afterPage !== undefined && op.afterPage >= 1 ? nextDoc.pages[op.afterPage - 1] : nextDoc.pages[nextDoc.pages.length - 1];
              const w = op.width ?? refPage?.width;
              const h = op.height ?? refPage?.height;
              nextDoc.pages.splice(insertAt, 0, blankPage(w, h, `Page ${insertAt + 1}`));
              results.push({ index, op: op.op, page: insertAt + 1, ok: true });
              break;
            }
            case "add_component": {
              if (!Number.isInteger(op.page) || op.page < 1 || op.page > nextDoc.pages.length) {
                results.push({ index, op: op.op, page: op.page, ok: false, message: `Page ${op.page} is out of range (1-${nextDoc.pages.length}).` });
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
                  results.push({ index, op: op.op, page: op.page, ok: false, message: `Image index ${String(op.image)} is out of range (0-${Math.max(0, decodedImages.length - 1)}).` });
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
              } else if (
                op.barcodeFormat !== undefined ||
                op.barcodeValue !== undefined ||
                op.includeText !== undefined
              ) {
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
                  results.push({ index, op: op.op, id: op.id, ok: false, message: `Image index ${op.image} is out of range.` });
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
                op.barcodeFormat !== undefined ||
                op.barcodeValue !== undefined ||
                op.includeText !== undefined;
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
              if (
                found.component.type === "barcode" &&
                (op.barcodeFormat !== undefined || op.barcodeValue !== undefined)
              ) {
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
        }

        const anyOk = results.some((r) => r.ok);
        const saved = anyOk ? docStore.save(nextDoc, "agent") : existing;
        const okCount = results.filter((r) => r.ok).length;
        const failLines = results.filter((r) => !r.ok).map((r) => `op[${r.index}] (${r.op}): ${r.message}`);
        const summary = `Applied ${okCount}/${results.length} touch-up op(s) to ${docSummary(saved)}.${failLines.length ? `\nFailed:\n${failLines.join("\n")}` : ""}`;
        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            docId: saved.id,
            mode: "touchup" as const,
            changed: anyOk,
            results,
            doc: saved,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  // Per-doc download resource (touch-up mode). Langdock turns resources/read
  // contents into an attachment; the last path segment becomes the filename.
  server.registerResource(
    "pdf-file",
    new ResourceTemplate("file:///pdf/{docId}.pdf", { list: undefined }),
    { title: "Edited PDF file", description: "The document with this id as a PDF.", mimeType: "application/pdf" },
    async (uri, { docId }) => {
      const doc = docStore.get(String(docId));
      if (!doc) throw new Error(`Unknown document ${String(docId)}`);
      const bytes = await docToPdf(doc, docStore.getSource(doc.id));
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") }] };
    },
  );

  // Clean per-asset download resource (design mode, no embedded editable source).
  // Registered before asset-file; asset-file also strips trailing -clean as a fallback.
  server.registerResource(
    "asset-clean-file",
    new ResourceTemplate("file:///asset/{docId}-clean.pdf", { list: undefined }),
    { title: "Clean exported asset PDF", description: "Shareable design-mode asset PDF without embedded editable source.", mimeType: "application/pdf" },
    async (uri, { docId }) => {
      const bytes = await assetStore.exportPdf(String(docId), { includeSource: false });
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") }] };
    },
  );

  // Per-asset download resource (design mode). Includes the embedded source
  // attachment so re-opening the exported PDF restores blocks losslessly.
  server.registerResource(
    "asset-file",
    new ResourceTemplate("file:///asset/{docId}.pdf", { list: undefined }),
    { title: "Exported asset PDF", description: "The design-mode asset with this id as a PDF.", mimeType: "application/pdf" },
    async (uri, { docId }) => {
      const rawId = String(docId);
      const isClean = rawId.endsWith("-clean");
      const id = isClean ? rawId.slice(0, -"-clean".length) : rawId;
      const bytes = await assetStore.exportPdf(id, { includeSource: !isClean });
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") }] };
    },
  );

  // Called by the editor UI after edits. Hidden from the model.
  registerAppTool(
    server,
    "save_doc",
    {
      title: "Save document (internal)",
      description: "Internal: the editor UI persists its edits with this. Do not call it yourself.",
      inputSchema: { doc: docSchema },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ doc }) => {
      try {
        return docResult(docStore.save(doc as PdfDoc, "user"), "Saved.");
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : "Could not save document.");
      }
    },
  );

  return server;
}

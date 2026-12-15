/**
 * Data model of a PDF being edited.
 *
 * All geometry is in PDF points (1/72 in), top-left origin, in the page's
 * *displayed* orientation (intrinsic /Rotate plus the user's rotation). The
 * original PDF is kept untouched; edits are layers drawn on top at export.
 */

import { BARCODE_DEFAULT_SIZES, BARCODE_DEFAULT_VALUES, type BarcodeFormat } from "./barcode.ts";

export type ComponentType = "text" | "image" | "rect" | "arrow" | "pen" | "barcode";
export type ComponentRole = "whiteout" | "highlight" | "signature" | "stamp";
export type TextAlign = "left" | "center" | "right";
export type ObjectFit = "cover" | "contain" | "fill";
export type DocSource = "sample" | "user" | "agent";
export type Rotation = 0 | 90 | 180 | 270;

export type Point = {
  x: number;
  y: number;
};

export type Component = {
  groupId?: string;
  id: string;
  type: ComponentType;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  text?: string;
  /** pt */
  fontSize?: number;
  fontWeight?: number;
  fontFamily?: string;
  color?: string;
  textAlign?: TextAlign;
  lineHeight?: number;
  src?: string;
  objectFit?: ObjectFit;
  background?: string;
  borderRadius?: number;
  border?: string;
  padding?: number;
  /** Highlighter: multiply with the page underneath so text stays legible. */
  blend?: "multiply";
  /** Marks a rect that hides part of the original page (whiteout), a
   *  highlighter rect, an image that is a signature, or a text/rect stamp. */
  role?: ComponentRole;
  /** Text layer from "Edit text": the original line it rewrites. */
  replaces?: string;
  /** Whiteout from "Edit text": id of the text layer it sits under. */
  coverFor?: string;
  redact?: boolean;
  /** Polyline points in local pt relative to (x, y), for "arrow" and "pen". */
  points?: Point[];
  /** Optional endpoint X in page pt for "arrow" when `points` is omitted. */
  x2?: number;
  /** Optional endpoint Y in page pt for "arrow" when `points` is omitted. */
  y2?: number;
  /** Stroke width in pt for "arrow" and "pen". */
  strokeWidth?: number;
  /** Draw an arrowhead at the end point of an "arrow" (default true). */
  arrowhead?: boolean;
  /** Optional clickable URI (http:, https:, or mailto:) exported as a PDF Link annotation. */
  link?: string;
  /** Barcode format for "barcode" components. */
  barcodeFormat?: BarcodeFormat;
  /** Encoded payload for "barcode" components. */
  barcodeValue?: string;
  /** Show human-readable text below 1D barcodes (default true). */
  includeText?: boolean;
};

export type CropBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Page = {
  id: string;
  name: string;
  /** 0-based page in the original PDF; -1 for a page added in the editor. */
  sourceIndex: number;
  /** Displayed size in pt (already swapped for 90°/270° intrinsic rotation). */
  width: number;
  height: number;
  /** Extra rotation applied in the editor, on top of the PDF's own. */
  rotation: Rotation;
  background: string;
  components: Component[];
  /** Optional crop box in displayed page pt (top-left origin). */
  cropBox?: CropBox | null;
};

export type WatermarkConfig = {
  text: string;
  opacity?: number;
  fontSize?: number;
  color?: string;
  angle?: number;
};

export type PdfMetadata = {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
};

export type HeaderFooterConfig = {
  headerLeft?: string;
  headerCenter?: string;
  headerRight?: string;
  footerLeft?: string;
  footerCenter?: string;
  footerRight?: string;
  fontSize?: number;
  color?: string;
  pageNumbers?: boolean;
  startPage?: number;
};

export type PdfDoc = {
  supersededBy?: string;
  version: number;
  lastEditedBy: "user" | "agent" | "import" | "ui-action";
  lastEditedClientId?: string;
  /** Server-assigned. Every tool call and save is scoped to this id. */
  id?: string;
  title: string;
  pages: Page[];
  source: DocSource;
  updatedAt: string;
  /** Original file name, for the download. */
  fileName?: string;
  /** Whether the server holds an original PDF for this doc (pages with a
   *  sourceIndex refer to it). The bytes travel separately, never in JSON. */
  hasSource?: boolean;
  /** Optional diagonal watermark drawn across every page on export. */
  watermark?: WatermarkConfig | null;
  /** Optional export metadata. Omitted title inherits the document name; empty strings explicitly clear fields. */
  metadata?: PdfMetadata | null;
  /** Optional repeating header/footer and page numbers applied on export. */
  headerFooter?: HeaderFooterConfig | null;
  /** Optional AcroForm field values keyed by field name, applied on export. */
  formValues?: Record<string, string | boolean>;
  /** When true, flatten AcroForm fields into page content on export. */
  flattenForms?: boolean;
};

/** Page sizes for new pages, pt. */
export const PAGE_SIZES = {
  A4: { width: 595.28, height: 841.89 },
  Letter: { width: 612, height: 792 },
} as const;

export function uid(prefix = "id"): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function defaultComponent(
  type: ComponentType | "highlight" | "whiteout" | "stamp",
  x: number,
  y: number,
): Component {
  const base = { id: uid(type), x, y, opacity: 1 };
  if (type === "text") {
    return {
      ...base,
      type: "text",
      name: "Text",
      width: 220,
      height: 32,
      text: "Double-click to edit",
      fontSize: 12,
      fontWeight: 400,
      fontFamily: "Helvetica, Arial, sans-serif",
      color: "#111111",
      textAlign: "left",
      lineHeight: 1.25,
    };
  }
  if (type === "stamp") {
    return {
      ...base,
      type: "text",
      name: "Stamp",
      role: "stamp",
      width: 140,
      height: 36,
      text: "APPROVED",
      fontSize: 16,
      fontWeight: 700,
      fontFamily: "Helvetica, Arial, sans-serif",
      color: "#15803d",
      textAlign: "center",
      lineHeight: 1.2,
      background: "rgba(21, 128, 61, 0.08)",
      border: "2px solid #15803d",
      borderRadius: 6,
      padding: 6,
    };
  }
  if (type === "image") {
    return { ...base, type: "image", name: "Image", width: 200, height: 140, src: "", objectFit: "contain" };
  }
  if (type === "arrow") {
    return {
      ...base,
      type: "arrow",
      name: "Arrow",
      width: 140,
      height: 24,
      color: "#dc2626",
      strokeWidth: 2.5,
      arrowhead: true,
      points: [
        { x: 0, y: 12 },
        { x: 140, y: 12 },
      ],
    };
  }
  if (type === "pen") {
    return {
      ...base,
      type: "pen",
      name: "Drawing",
      width: 120,
      height: 40,
      color: "#111111",
      strokeWidth: 2,
      points: [],
    };
  }
  if (type === "barcode") {
    return {
      ...base,
      type: "barcode",
      name: "Barcode",
      width: BARCODE_DEFAULT_SIZES.qrcode.width,
      height: BARCODE_DEFAULT_SIZES.qrcode.height,
      color: "#111111",
      background: "#ffffff",
      barcodeFormat: "qrcode",
      barcodeValue: BARCODE_DEFAULT_VALUES.qrcode,
      includeText: true,
    };
  }
  if (type === "highlight") {
    return {
      ...base,
      type: "rect",
      name: "Highlight",
      role: "highlight",
      width: 160,
      height: 16,
      background: "#ffe066",
      blend: "multiply",
    };
  }
  if (type === "whiteout") {
    return { ...base, type: "rect", name: "Whiteout", role: "whiteout", width: 160, height: 20, background: "#ffffff" };
  }
  return {
    ...base,
    type: "rect",
    name: "Rectangle",
    width: 160,
    height: 100,
    background: "rgba(68, 105, 252, 0.12)",
    border: "1.5px solid #4469fc",
    borderRadius: 4,
  };
}

export function blankPage(width: number = PAGE_SIZES.A4.width, height: number = PAGE_SIZES.A4.height, name = "Page"): Page {
  return { id: uid("page"), name, sourceIndex: -1, width, height, rotation: 0, background: "#ffffff", components: [] };
}

export function emptyDoc(title = "Untitled document"): PdfDoc {
  return {
    version: 1,
    lastEditedBy: "user",
    title,
    pages: [blankPage(undefined, undefined, "Page 1")],
    source: "user",
    updatedAt: new Date().toISOString(),
  };
}

export function clampComponent(component: Component, page: Page): Component {
  const width = Math.max(4, Math.min(component.width, page.width));
  const height = Math.max(4, Math.min(component.height, page.height));
  return {
    ...component,
    width,
    height,
    x: Math.max(0, Math.min(component.x, page.width - width)),
    y: Math.max(0, Math.min(component.y, page.height - height)),
    opacity: Math.max(0, Math.min(component.opacity, 1)),
  };
}

/** Displayed size after a further rotation. */
export function rotatedSize(page: Page, by: 90 | -90): { width: number; height: number; rotation: Rotation } {
  const rotation = (((page.rotation + by) % 360) + 360) % 360 as Rotation;
  return { width: page.height, height: page.width, rotation };
}

export function docSummary(doc: PdfDoc): string {
  const layers = doc.pages.reduce((sum, page) => sum + page.components.length, 0);
  return `${doc.title} · ${doc.pages.length} page${doc.pages.length === 1 ? "" : "s"} · ${layers} edit${layers === 1 ? "" : "s"}`;
}

export function fileSlug(title: string): string {
  return (
    (title || "document")
      .toLowerCase()
      .replace(/\.pdf$/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "document"
  );
}

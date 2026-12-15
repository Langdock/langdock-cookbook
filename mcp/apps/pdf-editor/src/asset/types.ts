/**
 * Asset document: the editable model of the design mode.
 *
 * A block is a pdfme schema (https://pdfme.com) of type "text", "image",
 * "rectangle", "ellipse", "line", "qrcode", "code128", "ean13", "code39",
 * "upca", "pdf417", "table", "checkbox", "radioGroup", "date", "time", or "svg".
 * Units follow pdfme: millimetres, origin at the top-left corner of the page,
 * font sizes in points. `name` is the block id and is unique in the document.
 *
 * The background PDF (everything of the original that is not an editable
 * block: vector shapes, colour bars, rules) is stored next to the document,
 * never inside this JSON. It has the same number of pages as `pages`.
 */

export const SOURCE_ATTACHMENT_NAME = "pdf-editor-source.json";
export const SOURCE_FORMAT = "pdf-editor-source";
export const SOURCE_FORMAT_VERSION = 1;

export type Alignment = "left" | "center" | "right" | "justify";
export type VerticalAlignment = "top" | "middle" | "bottom";

export interface BlockBase {
  groupId?: string;
  /** Block id, unique in the document, e.g. "p1-t3" or "p1-img1". */
  name: string;
  position: { x: number; y: number };
  width: number;
  height: number;
  rotate?: number;
  opacity?: number;
  /** Optional clickable URI (http:, https:, or mailto:) exported as a PDF Link annotation. */
  link?: string;
  /** Other pdfme schema properties pass through untouched. */
  [key: string]: unknown;
}

export interface TextBlock extends BlockBase {
  type: "text";
  content: string;
  /** Key of a font in the font registry (fonts/fonts.json), e.g. "NotoSans-Bold". */
  fontName: string;
  fontSize: number;
  fontColor: string;
  lineHeight: number;
  alignment: Alignment;
  verticalAlignment: VerticalAlignment;
  characterSpacing?: number;
  backgroundColor?: string;
}

export interface ImageBlock extends BlockBase {
  type: "image";
  /** data URL (image/jpeg or image/png). */
  content: string;
}

export interface RectangleBlock extends BlockBase {
  type: "rectangle";
  borderWidth: number;
  borderColor: string;
  color: string;
  radius?: number;
  readOnly?: boolean;
}

export interface EllipseBlock extends BlockBase {
  type: "ellipse";
  borderWidth: number;
  borderColor: string;
  color: string;
  radius?: number;
  readOnly?: boolean;
}

export interface LineBlock extends BlockBase {
  type: "line";
  color: string;
  readOnly?: boolean;
}

export interface QrcodeBlock extends BlockBase {
  type: "qrcode";
  content: string;
  backgroundColor?: string;
  barColor?: string;
}

export type LinearBarcodeType = "code128" | "ean13" | "code39" | "upca" | "pdf417";
export type BarcodeType = "qrcode" | LinearBarcodeType;

export interface LinearBarcodeBlock extends BlockBase {
  type: LinearBarcodeType;
  content: string;
  backgroundColor?: string;
  barColor?: string;
  textColor?: string;
  includetext?: boolean;
}

export type BarcodeBlock = QrcodeBlock | LinearBarcodeBlock;

export interface TableBoxDimension {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type TableCellType = "text" | "image";
export type TableImageHeightMode = "fixed" | "auto";

export interface TableCellStyle {
  fontName?: string;
  alignment: Alignment;
  verticalAlignment: VerticalAlignment;
  fontSize: number;
  lineHeight: number;
  characterSpacing: number;
  fontColor: string;
  backgroundColor: string;
  borderColor: string;
  borderWidth: TableBoxDimension;
  padding: TableBoxDimension;
}

export interface TableColumnStyles {
  alignment?: Record<number, Alignment>;
  verticalAlignment?: Record<number, VerticalAlignment>;
  cellType?: Record<number, TableCellType>;
  imageHeightMode?: Record<number, TableImageHeightMode>;
  imageHeight?: Record<number, number>;
}

export interface TableCellStylePatch {
  fontName?: string;
  alignment?: Alignment;
  verticalAlignment?: VerticalAlignment;
  fontSize?: number;
  lineHeight?: number;
  characterSpacing?: number;
  fontColor?: string;
  backgroundColor?: string;
  borderColor?: string;
  borderWidth?: Partial<TableBoxDimension> | number;
  padding?: Partial<TableBoxDimension> | number;
}

export interface TableBodyStylePatch extends TableCellStylePatch {
  alternateBackgroundColor?: string;
}

export interface TablePatch {
  head?: string[];
  body?: string[][];
  showHead?: boolean;
  repeatHead?: boolean;
  headWidthPercentages?: number[];
  tableStyles?: {
    borderColor?: string;
    borderWidth?: number;
  };
  headStyles?: TableCellStylePatch;
  bodyStyles?: TableBodyStylePatch;
  columnStyles?: TableColumnStyles;
}

export interface TableBlock extends BlockBase {
  type: "table";
  /** JSON-encoded string[][] of table body rows. */
  content: string;
  showHead: boolean;
  repeatHead?: boolean;
  head: string[];
  headWidthPercentages: number[];
  tableStyles: {
    borderColor: string;
    borderWidth: number;
  };
  headStyles: TableCellStyle;
  bodyStyles: TableCellStyle & {
    alternateBackgroundColor: string;
  };
  columnStyles: TableColumnStyles;
}

export interface CheckboxBlock extends BlockBase {
  type: "checkbox";
  content: "true" | "false";
  color: string;
}

export interface RadioGroupBlock extends BlockBase {
  type: "radioGroup";
  content: "true" | "false";
  group: string;
  color: string;
}

export interface DateBlock extends BlockBase {
  type: "date";
  content: string;
  format: string;
  fontName?: string;
  alignment: Alignment;
  fontSize: number;
  characterSpacing: number;
  fontColor: string;
  backgroundColor: string;
  locale?: string;
}

export interface TimeBlock extends BlockBase {
  type: "time";
  content: string;
  format: string;
  fontName?: string;
  alignment: Alignment;
  fontSize: number;
  characterSpacing: number;
  fontColor: string;
  backgroundColor: string;
  locale?: string;
}

export interface SvgBlock extends BlockBase {
  type: "svg";
  content: string;
}

export type Block =
  | TextBlock
  | ImageBlock
  | RectangleBlock
  | EllipseBlock
  | LineBlock
  | QrcodeBlock
  | LinearBarcodeBlock
  | TableBlock
  | CheckboxBlock
  | RadioGroupBlock
  | DateBlock
  | TimeBlock
  | SvgBlock;

export interface AssetPage {
  /** Page size in mm. */
  width: number;
  height: number;
  blocks: Block[];
}

export interface FontMapping {
  /** Font name as found in the PDF, subset prefix removed, e.g. "Helvetica-Bold". */
  pdfFont: string;
  /** Registry key it was mapped to. */
  fontKey: string;
  /** false when the fallback rule was used (the typeface will differ from the original). */
  exact: boolean;
}

export interface ImportReport {
  pages: number;
  textBlocks: number;
  images: number;
  fonts: FontMapping[];
  /** Plain sentences for the model and the user, e.g. "Page 2: rotated text left in the background." */
  warnings: string[];
  /** true: the document opens in design mode. false: fall back to the touch-up editor. */
  designMode: boolean;
  /** Why designMode is false. */
  reason?: string;
}

export type AssetOrigin = "import" | "embedded-source";
export type AssetEditor = "import" | "user" | "agent";

export interface AssetDoc {
  sourceDocId?: string;
  supersededBy?: string;
  recentBlockNames?: string[];
  id: string;
  title: string;
  fileName?: string;
  /** Starts at 1. +1 for every accepted change, by the user or by the model. */
  version: number;
  updatedAt: string;
  lastEditedBy: AssetEditor;
  lastEditedClientId?: string;
  importWarnings?: string[];
  origin: AssetOrigin;
  pages: AssetPage[];
  importReport?: ImportReport;
}

/** Content of the `pdf-editor-source.json` attachment inside an exported PDF. */
export interface EmbeddedSource {
  format: typeof SOURCE_FORMAT;
  formatVersion: number;
  title: string;
  version: number;
  pages: AssetPage[];
  /** The background PDF, base64. */
  backgroundPdf: string;
}

// ---- model edits (apply_asset_edits) ----

export interface TextStyle {
  rotate?: number;
  fontName?: string;
  fontSize?: number;
  fontColor?: string;
  lineHeight?: number;
  alignment?: Alignment;
  verticalAlignment?: VerticalAlignment;
  characterSpacing?: number;
  opacity?: number;
  borderWidth?: number;
  borderColor?: string;
  color?: string;
  radius?: number;
  backgroundColor?: string;
  barColor?: string;
  textColor?: string;
  includetext?: boolean;
  group?: string;
  format?: string;
  locale?: string;
  link?: string;
}

export type BlockAlignment = "left" | "center" | "right" | "top" | "middle" | "bottom";
export type DistributeAxis = "horizontal" | "vertical";
export type BlockOrder = "front" | "back" | "forward" | "backward";

export type Place = {
  relativeTo: string;
  position: "above" | "below" | "left_of" | "right_of";
  gapMm?: number;
  align?: "start" | "center" | "end" | "left" | "right" | "top" | "bottom";
};
export type AutoFit = "none" | "expand_height" | "shrink_font";
export type AssetOp =
  | { op: "invalid"; message: string }
  | {
      op: "replace_text";
      block?: string;
      page?: number;
      find: string;
      replace: string;
      regex?: boolean;
      all?: boolean;
      autoFit?: AutoFit;
    }
  | { op: "update_table_cell"; block: string; row: number; column: number; value: string }
  | { op: "add_table_row"; block: string; row?: number; values: string[] }
  | { op: "delete_table_row"; block: string; row: number }
  | { op: "duplicate_block"; block: string; name?: string; targetPage?: number; dx?: number; dy?: number }
  | { op: "set_text"; autoFit?: AutoFit; block: string; text: string }
  /** `image` is an index into the `images` list passed with the call. */
  | { op: "set_image"; block: string; image: number }
  | { op: "set_style"; block: string; style: TextStyle }
  | ({ op: "set_table"; block: string } & TablePatch)
  | { op: "set_link"; block: string; link: string }
  /** Absolute position in mm (x, y) and/or a relative shift (dx, dy). */
  | { op: "move"; place?: Place; block: string; x?: number; y?: number; dx?: number; dy?: number }
  | { op: "resize"; block: string; width?: number; height?: number }
  | {
      op: "add_block";
      /** 1-based page number. */
      page: number;
      type: Block["type"];
      x?: number;
      y?: number;
      place?: Place;
      autoFit?: AutoFit;
      width: number;
      height: number;
      text?: string;
      style?: TextStyle;
      image?: number;
      name?: string;
      group?: string;
      format?: string;
      link?: string;
      table?: TablePatch;
    }
  | { op: "delete_block"; block: string }
  | { op: "add_page"; afterPage?: number; width?: number; height?: number }
  | { op: "duplicate_page"; page: number }
  | { op: "delete_page"; page: number }
  | { op: "move_page"; page: number; toPage: number }
  | { op: "align"; blocks: string[]; alignment: BlockAlignment }
  | { op: "distribute"; blocks: string[]; axis: DistributeAxis }
  | { op: "reorder_block"; block: string; order: BlockOrder };

export interface OpResult {
  index: number;
  op: AssetOp["op"];
  block?: string;
  page?: number;
  ok: boolean;
  /** Reason when ok is false. */
  message?: string;
}

/** An image passed with apply_asset_edits, already decoded. */
export interface OpImage {
  dataUrl: string;
  /** Pixel size if known; used to keep the aspect ratio. */
  width?: number;
  height?: number;
}

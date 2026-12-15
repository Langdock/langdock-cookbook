import { z } from "zod/v4";

/**
 * Strict (closed) validation schemas for every Design-mode edit operation.
 * Unknown keys are rejected so a typo can never be silently dropped; the
 * compact published contract lives in `src/edit-contract.ts`.
 */
export const textStyleSchema = z
  .strictObject({
    rotate: z.number().optional(),
    fontName: z
      .string()
      .optional()
      .describe("Font key from the server font registry, e.g. NotoSans-Regular or NotoSans-Bold (text/date/time)."),
    fontSize: z.number().optional().describe("Font size in pt (1–400, text/date/time)."),
    fontColor: z.string().optional().describe("Hex colour as #rrggbb or #rgb (text/date/time)."),
    lineHeight: z.number().optional().describe("Line height multiplier (> 0, text)."),
    alignment: z.enum(["left", "center", "right", "justify"]).optional().describe("Horizontal alignment (text/date/time)."),
    verticalAlignment: z.enum(["top", "middle", "bottom"]).optional().describe("Vertical text alignment (text)."),
    characterSpacing: z.number().optional().describe("Extra letter spacing in pt (text/date/time)."),
    opacity: z.number().optional().describe("Opacity between 0 and 1 (all styled blocks)."),
    borderWidth: z.number().optional().describe("Border width in mm >= 0 (rectangle/ellipse)."),
    borderColor: z.string().optional().describe("Border hex colour #rrggbb/#rgb or empty string for none (rectangle/ellipse)."),
    color: z
      .string()
      .optional()
      .describe(
        "Fill hex colour #rrggbb/#rgb or empty string for transparent (rectangle/ellipse), line colour (line), or check colour (checkbox/radioGroup).",
      ),
    radius: z.number().optional().describe("Corner radius in mm >= 0 (rectangle/ellipse)."),
    backgroundColor: z
      .string()
      .optional()
      .describe("Background hex colour #rrggbb/#rgb (barcodes, or text/date/time with empty string allowed)."),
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
  z.strictObject({
    top: z.number().optional(),
    right: z.number().optional(),
    bottom: z.number().optional(),
    left: z.number().optional(),
  }),
]);

const tableCellStylePatchSchema = z.strictObject({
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

const tableColumnStylesSchema = z.strictObject({
  alignment: z.record(z.string(), z.enum(["left", "center", "right", "justify"])).optional(),
  verticalAlignment: z.record(z.string(), z.enum(["top", "middle", "bottom"])).optional(),
  cellType: z.record(z.string(), z.enum(["text", "image"])).optional(),
  imageHeightMode: z.record(z.string(), z.enum(["fixed", "auto"])).optional(),
  imageHeight: z.record(z.string(), z.number()).optional(),
});

const tablePatchSchema = z.strictObject({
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

export const assetBlockTypeEnum = z.enum([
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


const autoFit = z.enum(["none", "expand_height", "shrink_font"]).optional();
const place = z
  .object({
    relativeTo: z.string(),
    position: z.enum(["below", "above", "left_of", "right_of"]),
    gapMm: z.number().nonnegative().optional(),
    align: z.enum(["start", "center", "end", "left", "right", "top", "bottom"]).optional(),
  })
  .optional();
const row = z.number().int().positive().describe("1-based body row, excluding header");
export const assetOpSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("replace_text"),
    block: z.string().optional(),
    page: z.number().int().positive().optional(),
    find: z.string().min(1),
    replace: z.string(),
    regex: z.boolean().optional(),
    all: z.boolean().optional(),
    autoFit,
  }),
  z.strictObject({ op: z.literal("update_table_cell"), block: z.string(), row, column: z.number().int().positive(), value: z.string() }),
  z.strictObject({ op: z.literal("add_table_row"), block: z.string(), row: row.optional(), values: z.array(z.string()) }),
  z.strictObject({ op: z.literal("delete_table_row"), block: z.string(), row }),
  z.strictObject({
    op: z.literal("duplicate_block"),
    block: z.string(),
    name: z.string().optional(),
    targetPage: z.number().int().positive().optional(),
    dx: z.number().optional(),
    dy: z.number().optional(),
  }),
  z.strictObject({
    op: z.literal("set_text"),
    autoFit,
    block: z.string().describe("Block name from get_asset (text, barcode, checkbox, radioGroup, date, time, or svg)."),
    text: z.string().describe('New content for the block (use "true"/"false" for checkbox/radioGroup, SVG markup for svg).'),
  }),
  z.strictObject({
    op: z.literal("set_image"),
    block: z.string().describe("Image block name from get_asset, e.g. p1-img1."),
    image: z.number().int().min(0).describe("0-based index into `images` (JPEG or PNG only). Keeps the block's box."),
  }),
  z.strictObject({
    op: z.literal("set_style"),
    block: z.string().describe("Block name from get_asset."),
    style: textStyleSchema,
  }),
  z.strictObject({
    op: z.literal("set_table"),
    block: z.string().describe("Table block name from get_asset."),
    ...tablePatchSchema.shape,
  }),
  z.strictObject({
    op: z.literal("set_link"),
    block: z.string().describe("Block name from get_asset."),
    link: z.string().describe("Clickable URI (http:, https:, or mailto:) or empty string to remove."),
  }),
  z.strictObject({
    op: z.literal("move"),
    place,
    block: z.string().describe("Block name from get_asset."),
    x: z.number().optional().describe("Absolute left coordinate in mm from the page's left edge."),
    y: z.number().optional().describe("Absolute top coordinate in mm from the page's top edge."),
    dx: z.number().optional().describe("Relative horizontal shift in mm (positive = right)."),
    dy: z.number().optional().describe("Relative vertical shift in mm (positive = down)."),
  }),
  z.strictObject({
    op: z.literal("resize"),
    block: z.string().describe("Block name from get_asset."),
    width: z.number().optional().describe("New width in mm (> 0)."),
    height: z.number().optional().describe("New height in mm (> 0)."),
  }),
  z.strictObject({
    op: z.literal("add_block"),
    autoFit,
    place,
    page: z.number().int().describe("1-based page number."),
    type: assetBlockTypeEnum.describe(
      "Block type: text, image, rectangle, ellipse, line, qrcode, code128, ean13, code39, upca, pdf417, table, checkbox, radioGroup, date, time, or svg.",
    ),
    x: z.number().optional().describe("Left coordinate in mm from the page's left edge."),
    y: z.number().optional().describe("Top coordinate in mm from the page's top edge."),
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
  z.strictObject({
    op: z.literal("delete_block"),
    block: z.string().describe("Block name from get_asset to remove."),
  }),
  z.strictObject({
    op: z.literal("add_page"),
    afterPage: z.number().int().optional().describe("1-based page after which to insert (0 = before page 1; defaults to end)."),
    width: z.number().optional().describe("New page width in mm (> 0; defaults to adjacent page or 210 mm)."),
    height: z.number().optional().describe("New page height in mm (> 0; defaults to adjacent page or 297 mm)."),
  }),
  z.strictObject({
    op: z.literal("duplicate_page"),
    page: z.number().int().describe("1-based page number to duplicate."),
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
    op: z.literal("align"),
    blocks: z.array(z.string()).describe("At least 2 distinct block names on the same page to align."),
    alignment: z.enum(["left", "center", "right", "top", "middle", "bottom"]).describe("Alignment edge or axis."),
  }),
  z.strictObject({
    op: z.literal("distribute"),
    blocks: z.array(z.string()).describe("At least 3 distinct block names on the same page to distribute evenly."),
    axis: z.enum(["horizontal", "vertical"]).describe("Distribution axis."),
  }),
  z.strictObject({
    op: z.literal("reorder_block"),
    block: z.string().describe("Block name from get_asset to reorder in z-order."),
    order: z.enum(["front", "back", "forward", "backward"]).describe("Z-order movement within its page."),
  }),
]);

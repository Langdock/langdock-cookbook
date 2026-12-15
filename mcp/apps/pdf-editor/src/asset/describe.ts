import { getFontRegistry } from "./fonts.ts";
import { diagnoseAssetPage, type Diagnostic } from "./diagnostics.ts";
import type { AssetDoc, Block, ImportReport, LinearBarcodeType, OpResult, TableBlock } from "./types.ts";

export interface DescribedTextBlock {
  name: string;
  type: "text";
  x: number;
  y: number;
  width: number;
  height: number;
  fontName: string;
  fontSize: number;
  fontColor: string;
  lineHeight: number;
  alignment: string;
  verticalAlignment: string;
  characterSpacing?: number;
  opacity?: number;
  rotate?: number;
  link?: string;
  text: string;
}

export interface DescribedImageBlock {
  name: string;
  type: "image";
  x: number;
  y: number;
  width: number;
  height: number;
  opacity?: number;
  rotate?: number;
  link?: string;
  image: { mime: string; bytes: number };
}

export interface DescribedShapeBlock {
  name: string;
  type: "rectangle" | "ellipse";
  x: number;
  y: number;
  width: number;
  height: number;
  borderWidth: number;
  borderColor: string;
  color: string;
  radius?: number;
  opacity?: number;
  rotate?: number;
  link?: string;
}

export interface DescribedLineBlock {
  name: string;
  type: "line";
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  opacity?: number;
  rotate?: number;
  link?: string;
}

export interface DescribedQrcodeBlock {
  name: string;
  type: "qrcode";
  x: number;
  y: number;
  width: number;
  height: number;
  backgroundColor?: string;
  barColor?: string;
  opacity?: number;
  rotate?: number;
  link?: string;
  content: string;
}

export interface DescribedLinearBarcodeBlock {
  name: string;
  type: LinearBarcodeType;
  x: number;
  y: number;
  width: number;
  height: number;
  backgroundColor?: string;
  barColor?: string;
  textColor?: string;
  includetext?: boolean;
  opacity?: number;
  rotate?: number;
  link?: string;
  content: string;
}

export interface DescribedTableBlock {
  name: string;
  type: "table";
  x: number;
  y: number;
  width: number;
  height: number;
  showHead: boolean;
  repeatHead?: boolean;
  head: string[];
  headWidthPercentages: number[];
  rows: number;
  body: string[][];
  tableStyles: TableBlock["tableStyles"];
  headStyles: TableBlock["headStyles"];
  bodyStyles: TableBlock["bodyStyles"];
  columnStyles: TableBlock["columnStyles"];
  opacity?: number;
  rotate?: number;
  link?: string;
}

export interface DescribedCheckboxBlock {
  name: string;
  type: "checkbox";
  x: number;
  y: number;
  width: number;
  height: number;
  checked: boolean;
  content: "true" | "false";
  color: string;
  opacity?: number;
  rotate?: number;
  link?: string;
}

export interface DescribedRadioGroupBlock {
  name: string;
  type: "radioGroup";
  x: number;
  y: number;
  width: number;
  height: number;
  checked: boolean;
  content: "true" | "false";
  group: string;
  color: string;
  opacity?: number;
  rotate?: number;
  link?: string;
}

export interface DescribedDateBlock {
  name: string;
  type: "date";
  x: number;
  y: number;
  width: number;
  height: number;
  format: string;
  fontName?: string;
  fontSize: number;
  fontColor: string;
  backgroundColor: string;
  alignment: string;
  characterSpacing?: number;
  locale?: string;
  opacity?: number;
  rotate?: number;
  link?: string;
  content: string;
}

export interface DescribedTimeBlock {
  name: string;
  type: "time";
  x: number;
  y: number;
  width: number;
  height: number;
  format: string;
  fontName?: string;
  fontSize: number;
  fontColor: string;
  backgroundColor: string;
  alignment: string;
  characterSpacing?: number;
  locale?: string;
  opacity?: number;
  rotate?: number;
  link?: string;
  content: string;
}

export interface DescribedSvgBlock {
  name: string;
  type: "svg";
  x: number;
  y: number;
  width: number;
  height: number;
  bytes: number;
  opacity?: number;
  rotate?: number;
  link?: string;
}

export type DescribedBlock =
  | DescribedTextBlock
  | DescribedImageBlock
  | DescribedShapeBlock
  | DescribedLineBlock
  | DescribedQrcodeBlock
  | DescribedLinearBarcodeBlock
  | DescribedTableBlock
  | DescribedCheckboxBlock
  | DescribedRadioGroupBlock
  | DescribedDateBlock
  | DescribedTimeBlock
  | DescribedSvgBlock;

export interface DescribedPage {
  blockCount: number;
  shown: number;
  total: number;
  omitted: number;
  page: number;
  width: number;
  height: number;
  blocks: (DescribedBlock | Pick<DescribedBlock, "name" | "type" | "x" | "y" | "width" | "height">)[];
}

export interface DescribedAsset {
  [key: string]: unknown;
  docId: string;
  title: string;
  version: number;
  updatedAt: string;
  lastEditedBy: AssetDoc["lastEditedBy"];
  origin: "top-left";
  pages: DescribedPage[];
}

const DATA_URL_HEADER_RE = /^data:([^;,]+);base64,(.*)$/is;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function fmt1(value: number): string {
  return round1(value).toFixed(1);
}

/** Extract mime type and decoded byte count from an image data URL without returning base64. */
export function inspectImageDataUrl(dataUrl: string): { mime: string; bytes: number } {
  const match = DATA_URL_HEADER_RE.exec(dataUrl);
  if (!match) return { mime: "application/octet-stream", bytes: 0 };
  const mime = match[1]!.toLowerCase();
  const payload = match[2]!.replace(/\s+/g, "");
  return { mime, bytes: Buffer.byteLength(payload, "base64") };
}

function parseTableBodyForDescribe(content: string): string[][] {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((row) =>
      Array.isArray(row)
        ? row.map((cell) => {
            const s = typeof cell === "string" ? cell : String(cell ?? "");
            if (/^data:image\/[^;,]+;base64,/i.test(s)) {
              const info = inspectImageDataUrl(s);
              return `<image ${info.mime}, ${info.bytes} bytes>`;
            }
            return s;
          })
        : [],
    );
  } catch {
    return [];
  }
}

function describeBlock(block: Block): { line: string; structured: DescribedBlock } {
  const x = round1(block.position.x);
  const y = round1(block.position.y);
  const width = round1(block.width);
  const height = round1(block.height);
  const geom = `(${fmt1(x)}, ${fmt1(y)}) ${fmt1(width)}×${fmt1(height)} mm`;
  const linkProp = block.link !== undefined ? { link: block.link } : {};

  if (block.type === "text") {
    const extras: string[] = [];
    if (block.characterSpacing !== undefined && block.characterSpacing !== 0) {
      extras.push(`cs=${block.characterSpacing}`);
    }
    if (block.opacity !== undefined && block.opacity !== 1) {
      extras.push(`opacity=${block.opacity}`);
    }
    if (block.rotate !== undefined && block.rotate !== 0) {
      extras.push(`rot=${block.rotate}°`);
    }
    if (block.link !== undefined) {
      extras.push(`link=${block.link}`);
    }
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [text] ${geom} | ${block.fontName} ${block.fontSize}pt ${block.fontColor} ${block.alignment}/${block.verticalAlignment} lh=${block.lineHeight}${extraStr} | ${JSON.stringify(block.content)}`;
    const structured: DescribedTextBlock = {
      name: block.name,
      type: "text",
      x,
      y,
      width,
      height,
      fontName: block.fontName,
      fontSize: block.fontSize,
      fontColor: block.fontColor,
      lineHeight: block.lineHeight,
      alignment: block.alignment,
      verticalAlignment: block.verticalAlignment,
      ...(block.characterSpacing !== undefined ? { characterSpacing: block.characterSpacing } : {}),
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
      text: block.content,
    };
    return { line, structured };
  }

  if (block.type === "rectangle" || block.type === "ellipse") {
    const fill = block.color ? `fill=${block.color}` : "fill=none";
    const border = block.borderColor && block.borderWidth > 0 ? `border=${block.borderWidth}mm ${block.borderColor}` : "border=none";
    const extras: string[] = [];
    if (block.radius !== undefined && block.radius !== 0) extras.push(`r=${block.radius}mm`);
    if (block.opacity !== undefined && block.opacity !== 1) extras.push(`opacity=${block.opacity}`);
    if (block.rotate !== undefined && block.rotate !== 0) extras.push(`rot=${block.rotate}°`);
    if (block.link !== undefined) extras.push(`link=${block.link}`);
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [${block.type}] ${geom} | ${fill} ${border}${extraStr}`;
    const structured: DescribedShapeBlock = {
      name: block.name,
      type: block.type,
      x,
      y,
      width,
      height,
      borderWidth: block.borderWidth,
      borderColor: block.borderColor,
      color: block.color,
      ...(block.radius !== undefined ? { radius: block.radius } : {}),
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
    };
    return { line, structured };
  }

  if (block.type === "line") {
    const extras: string[] = [];
    if (block.opacity !== undefined && block.opacity !== 1) extras.push(`opacity=${block.opacity}`);
    if (block.rotate !== undefined && block.rotate !== 0) extras.push(`rot=${block.rotate}°`);
    if (block.link !== undefined) extras.push(`link=${block.link}`);
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [line] ${geom} | color=${block.color}${extraStr}`;
    const structured: DescribedLineBlock = {
      name: block.name,
      type: "line",
      x,
      y,
      width,
      height,
      color: block.color,
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
    };
    return { line, structured };
  }

  if (block.type === "qrcode") {
    const bg = block.backgroundColor ?? "#ffffff";
    const fg = block.barColor ?? "#000000";
    const extras: string[] = [];
    if (block.opacity !== undefined && block.opacity !== 1) extras.push(`opacity=${block.opacity}`);
    if (block.rotate !== undefined && block.rotate !== 0) extras.push(`rot=${block.rotate}°`);
    if (block.link !== undefined) extras.push(`link=${block.link}`);
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [qrcode] ${geom} | bar=${fg} bg=${bg}${extraStr} | ${JSON.stringify(block.content)}`;
    const structured: DescribedQrcodeBlock = {
      name: block.name,
      type: "qrcode",
      x,
      y,
      width,
      height,
      ...(block.backgroundColor !== undefined ? { backgroundColor: block.backgroundColor } : {}),
      ...(block.barColor !== undefined ? { barColor: block.barColor } : {}),
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
      content: block.content,
    };
    return { line, structured };
  }

  if (
    block.type === "code128" ||
    block.type === "ean13" ||
    block.type === "code39" ||
    block.type === "upca" ||
    block.type === "pdf417"
  ) {
    const bg = block.backgroundColor ?? "#ffffff";
    const fg = block.barColor ?? "#000000";
    const extras: string[] = [];
    if (block.includetext !== undefined) extras.push(`includetext=${block.includetext}`);
    if (block.textColor !== undefined) extras.push(`text=${block.textColor}`);
    if (block.opacity !== undefined && block.opacity !== 1) extras.push(`opacity=${block.opacity}`);
    if (block.rotate !== undefined && block.rotate !== 0) extras.push(`rot=${block.rotate}°`);
    if (block.link !== undefined) extras.push(`link=${block.link}`);
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [${block.type}] ${geom} | bar=${fg} bg=${bg}${extraStr} | ${JSON.stringify(block.content)}`;
    const structured: DescribedLinearBarcodeBlock = {
      name: block.name,
      type: block.type,
      x,
      y,
      width,
      height,
      ...(block.backgroundColor !== undefined ? { backgroundColor: block.backgroundColor } : {}),
      ...(block.barColor !== undefined ? { barColor: block.barColor } : {}),
      ...(block.textColor !== undefined ? { textColor: block.textColor } : {}),
      ...(block.includetext !== undefined ? { includetext: block.includetext } : {}),
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
      content: block.content,
    };
    return { line, structured };
  }

  if (block.type === "table") {
    const body = parseTableBodyForDescribe(block.content);
    const extras: string[] = [];
    if (!block.showHead) extras.push("showHead=false");
    if (block.repeatHead) extras.push("repeatHead=true");
    if (block.opacity !== undefined && block.opacity !== 1) extras.push(`opacity=${block.opacity}`);
    if (block.rotate !== undefined && block.rotate !== 0) extras.push(`rot=${block.rotate}°`);
    if (block.link !== undefined) extras.push(`link=${block.link}`);
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [table] ${geom} | ${block.head.length} cols × ${body.length} rows head=${JSON.stringify(block.head)}${extraStr}`;
    const structured: DescribedTableBlock = {
      name: block.name,
      type: "table",
      x,
      y,
      width,
      height,
      showHead: block.showHead,
      ...(block.repeatHead !== undefined ? { repeatHead: block.repeatHead } : {}),
      head: [...block.head],
      headWidthPercentages: [...block.headWidthPercentages],
      rows: body.length,
      body,
      tableStyles: structuredClone(block.tableStyles),
      headStyles: structuredClone(block.headStyles),
      bodyStyles: structuredClone(block.bodyStyles),
      columnStyles: structuredClone(block.columnStyles),
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
    };
    return { line, structured };
  }

  if (block.type === "checkbox") {
    const checked = block.content === "true";
    const extras: string[] = [];
    if (block.opacity !== undefined && block.opacity !== 1) extras.push(`opacity=${block.opacity}`);
    if (block.rotate !== undefined && block.rotate !== 0) extras.push(`rot=${block.rotate}°`);
    if (block.link !== undefined) extras.push(`link=${block.link}`);
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [checkbox] ${geom} | checked=${checked} color=${block.color}${extraStr}`;
    const structured: DescribedCheckboxBlock = {
      name: block.name,
      type: "checkbox",
      x,
      y,
      width,
      height,
      checked,
      content: block.content,
      color: block.color,
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
    };
    return { line, structured };
  }

  if (block.type === "radioGroup") {
    const checked = block.content === "true";
    const extras: string[] = [];
    if (block.opacity !== undefined && block.opacity !== 1) extras.push(`opacity=${block.opacity}`);
    if (block.rotate !== undefined && block.rotate !== 0) extras.push(`rot=${block.rotate}°`);
    if (block.link !== undefined) extras.push(`link=${block.link}`);
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [radioGroup] ${geom} | group=${JSON.stringify(block.group)} checked=${checked} color=${block.color}${extraStr}`;
    const structured: DescribedRadioGroupBlock = {
      name: block.name,
      type: "radioGroup",
      x,
      y,
      width,
      height,
      checked,
      content: block.content,
      group: block.group,
      color: block.color,
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
    };
    return { line, structured };
  }

  if (block.type === "date" || block.type === "time") {
    const extras: string[] = [];
    if (block.locale) extras.push(`locale=${block.locale}`);
    if (block.characterSpacing !== undefined && block.characterSpacing !== 0) {
      extras.push(`cs=${block.characterSpacing}`);
    }
    if (block.opacity !== undefined && block.opacity !== 1) extras.push(`opacity=${block.opacity}`);
    if (block.rotate !== undefined && block.rotate !== 0) extras.push(`rot=${block.rotate}°`);
    if (block.link !== undefined) extras.push(`link=${block.link}`);
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const fontLabel = block.fontName ?? "default";
    const line = `- ${block.name} [${block.type}] ${geom} | fmt=${JSON.stringify(block.format)} ${fontLabel} ${block.fontSize}pt ${block.fontColor} ${block.alignment}${extraStr} | ${JSON.stringify(block.content)}`;
    const structured: DescribedDateBlock | DescribedTimeBlock = {
      name: block.name,
      type: block.type,
      x,
      y,
      width,
      height,
      format: block.format,
      ...(block.fontName !== undefined ? { fontName: block.fontName } : {}),
      fontSize: block.fontSize,
      fontColor: block.fontColor,
      backgroundColor: block.backgroundColor,
      alignment: block.alignment,
      ...(block.characterSpacing !== undefined ? { characterSpacing: block.characterSpacing } : {}),
      ...(block.locale !== undefined ? { locale: block.locale } : {}),
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
      content: block.content,
    };
    return { line, structured };
  }

  if (block.type === "svg") {
    const bytes = Buffer.byteLength(block.content, "utf8");
    const extras: string[] = [];
    if (block.opacity !== undefined && block.opacity !== 1) extras.push(`opacity=${block.opacity}`);
    if (block.rotate !== undefined && block.rotate !== 0) extras.push(`rot=${block.rotate}°`);
    if (block.link !== undefined) extras.push(`link=${block.link}`);
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [svg] ${geom} | ${bytes} bytes${extraStr}`;
    const structured: DescribedSvgBlock = {
      name: block.name,
      type: "svg",
      x,
      y,
      width,
      height,
      bytes,
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      ...linkProp,
    };
    return { line, structured };
  }

  const image = inspectImageDataUrl(block.content);
  const extras: string[] = [];
  if (block.link !== undefined) extras.push(`link=${block.link}`);
  const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
  const line = `- ${block.name} [image] ${geom} | ${image.mime}, ${image.bytes} bytes${extraStr}`;
  const structured: DescribedImageBlock = {
    name: block.name,
    type: "image",
    x,
    y,
    width,
    height,
    ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
    ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
    ...linkProp,
    image,
  };
  return { line, structured };
}

/** Complete, compact description of an asset for `get_asset` (never includes base64). */
export type InspectOptions = {
  detail?: "outline" | "full";
  mode?: "outline" | "full";
  pages?: number[];
  blockTypes?: string[];
  blockNames?: string[];
  query?: string;
  includeFonts?: boolean;
  includeDiagnostics?: boolean;
};
export function describeAsset(doc: AssetDoc, options: InspectOptions = {}): { text: string; structured: DescribedAsset } {
  const { pages: filter, blockTypes, blockNames, query } = options;
  const selected = doc.pages.filter((_, i) => !filter?.length || filter.includes(i + 1));
  const dense = selected.length > 5 || selected.reduce((n, p) => n + p.blocks.length, 0) > 50;
  const count = doc.pages.reduce((n, p) => n + p.blocks.length, 0);
  const detail = options.detail ?? options.mode ?? (!blockNames?.length && !query && dense ? "outline" : "full");
  const lines = [`docId: ${doc.id} | title: ${doc.title} | version: ${doc.version} | ${detail} (mm, top-left)`];
  const pages: DescribedPage[] = [];
  const diagnostics: Diagnostic[] = [];
  const fonts = new Set<string>(),
    colors = new Set<string>(),
    sizes = new Set<number>();
  const freeSlots = [];
  for (const [i, p] of doc.pages.entries()) {
    const page = i + 1;
    if (filter?.length && !filter.includes(page)) continue;
    const blocks: DescribedPage["blocks"] = [];
    lines.push(`Page ${page} (${fmt1(p.width)}×${fmt1(p.height)} mm):`);
    let bottom = 0;
    for (const b of [...p.blocks].sort((a, b) => a.position.y - b.position.y)) {
      if (b.position.y - bottom >= 5)
        freeSlots.push({ page, x: 0, y: round1(bottom), width: p.width, height: round1(b.position.y - bottom) });
      bottom = Math.max(bottom, b.position.y + b.height);
    }
    if (p.height - bottom >= 5) freeSlots.push({ page, x: 0, y: round1(bottom), width: p.width, height: round1(p.height - bottom) });
    for (const [zIndex, b] of p.blocks.entries()) {
      if (b.type === "text") {
        fonts.add(b.fontName);
        colors.add(b.fontColor);
        sizes.add(b.fontSize);
      }
      if (typeof b.color === "string" && b.color) colors.add(b.color);
      if ((blockTypes?.length && !blockTypes.includes(b.type)) || (blockNames?.length && !blockNames.includes(b.name))) continue;
      const { line, structured } = describeBlock(b);
      const { name, type, x, y, width, height } = structured;
      const text =
        structured.type === "text"
          ? structured.text
          : structured.type === "table"
            ? [...structured.head, ...structured.body.flat()].join(" ")
            : "content" in structured
              ? structured.content
              : "";
      if (query && !`${name} ${text}`.toLowerCase().includes(query.toLowerCase())) continue;
      const outline = { name, type, x, y, width, height, zIndex, text: text.slice(0, 100) || undefined };
      blocks.push(detail === "outline" ? outline : Object.assign(structured, { zIndex }));
      lines.push(detail === "outline" ? `${name} [${type}] ${outline.text ?? ""}` : line);
    }
    if (options.includeDiagnostics !== false) diagnostics.push(...diagnoseAssetPage(p, page));
    pages.push({ page, width: round1(p.width), height: round1(p.height), blocks,
      blockCount: p.blocks.length, total: blocks.length, shown: blocks.length, omitted: 0 });
  }
  return {
    text: lines.join("\n"),
    structured: {
      docId: doc.id,
      title: doc.title,
      version: doc.version,
      updatedAt: doc.updatedAt,
      lastEditedBy: doc.lastEditedBy,
      mode: "design",
      detail,
      unit: "mm",
      origin: "top-left",
      assetOrigin: doc.origin,
      pageCount: doc.pages.length,
      blockCount: count,
      recentBlockNames: doc.recentBlockNames,
      designTokens: { fonts: [...fonts], colors: [...colors], fontSizes: [...sizes] },
      freeSlots,
      availableFonts: options.includeFonts === false ? undefined : getFontRegistry().entries.map((e) => e.key),
      importWarnings: doc.importWarnings ?? doc.importReport?.warnings ?? [],
      diagnostics: options.includeDiagnostics === false ? undefined : diagnostics,
      pages,
    },
  };
}

/** Short summary for `open_asset_editor` in design mode. */
export function describeOpenAsset(doc: AssetDoc, report?: ImportReport, reopened = false): string {
  const lines: string[] = [];
  if (reopened) {
    lines.push(`Reopened "${doc.title}" in design mode.`);
  } else if (doc.origin === "embedded-source") {
    lines.push(`Opened "${doc.title}" in design mode (restored the editable source saved in this PDF).`);
  } else {
    lines.push(`Opened "${doc.title}" in design mode.`);
  }
  lines.push(`docId: ${doc.id} | mode: design | version: ${doc.version}`);

  const byName = new Map(doc.pages.flatMap((p, i) => p.blocks.map(b => [b.name, { block: b, page: i + 1 }] as const)));
  const recent = doc.recentBlockNames ?? [...byName.keys()].slice(-5);
  for (const name of recent.filter(n => byName.has(n)).slice(0, 10)) {
    const { block, page } = byName.get(name)!;
    const preview = block.type === "text" ? " " + JSON.stringify(block.content.slice(0, 60)) : "";
    lines.push(`${doc.recentBlockNames ? "Recent" : "Block"} on page ${page}: ${name} [${block.type}]${preview}`);
  }

  for (let index = 0; index < doc.pages.length; index++) {
    const page = doc.pages[index]!;
    let textCount = 0;
    let imageCount = 0;
    let shapeCount = 0;
    let qrCount = 0;
    let barcodeCount = 0;
    let tableCount = 0;
    let fieldCount = 0;
    let svgCount = 0;
    for (const block of page.blocks) {
      if (block.type === "text") textCount++;
      else if (block.type === "image") imageCount++;
      else if (block.type === "qrcode") qrCount++;
      else if (
        block.type === "code128" ||
        block.type === "ean13" ||
        block.type === "code39" ||
        block.type === "upca" ||
        block.type === "pdf417"
      ) {
        barcodeCount++;
      } else if (block.type === "table") tableCount++;
      else if (block.type === "checkbox" || block.type === "radioGroup" || block.type === "date" || block.type === "time") {
        fieldCount++;
      } else if (block.type === "svg") svgCount++;
      else shapeCount++;
    }
    const counts = [
      `${textCount} text block${textCount === 1 ? "" : "s"}`,
      `${imageCount} image${imageCount === 1 ? "" : "s"}`,
      ...(shapeCount > 0 ? [`${shapeCount} shape${shapeCount === 1 ? "" : "s"}`] : []),
      ...(qrCount > 0 ? [`${qrCount} QR code${qrCount === 1 ? "" : "s"}`] : []),
      ...(barcodeCount > 0 ? [`${barcodeCount} barcode${barcodeCount === 1 ? "" : "s"}`] : []),
      ...(tableCount > 0 ? [`${tableCount} table${tableCount === 1 ? "" : "s"}`] : []),
      ...(fieldCount > 0 ? [`${fieldCount} field${fieldCount === 1 ? "" : "s"}`] : []),
      ...(svgCount > 0 ? [`${svgCount} SVG${svgCount === 1 ? "" : "s"}`] : []),
    ];
    lines.push(`Page ${index + 1} (${fmt1(page.width)}×${fmt1(page.height)} mm): ${counts.join(", ")}`);
  }

  if (report?.fonts.length) {
    const mappings = report.fonts.map((f) =>
      f.exact ? `${f.pdfFont} → ${f.fontKey} (exact)` : `${f.pdfFont} → ${f.fontKey} (fallback)`,
    );
    lines.push(`Fonts: ${mappings.join("; ")}`);
  }

  if (report?.warnings.length) {
    lines.push(`Warnings: ${report.warnings.join(" | ")}`);
  }

  lines.push("Call get_asset to read blocks and current version before calling apply_asset_edits.");
  return lines.join("\n");
}

/** Short summary when `open_asset_editor` falls back to touch-up mode. */
export function describeTouchupFallback(docId: string, title: string, pageCount: number, report: ImportReport): string {
  const lines = [
    `Opened "${title}" in touch-up mode (${pageCount} page${pageCount === 1 ? "" : "s"}).`,
    `docId: ${docId} | mode: touchup`,
    `Fallback reason: ${report.reason ?? "PDF could not be imported into design mode."}`,
  ];
  if (report.warnings.length) {
    lines.push(`Warnings: ${report.warnings.join(" | ")}`);
  }
  return lines.join("\n");
}

/** Per-op report for `apply_asset_edits`. */
export function describeApplyResults(doc: AssetDoc, results: OpResult[], changed: boolean, visibility?: string): string {
  const applied = results.filter((r) => r.ok).length;
  const rejected = results.length - applied;
  const lines: string[] = [`version: ${doc.version} (${applied} applied, ${rejected} rejected)`];
  lines.push(changed ? visibility ?? `Saved (v${doc.version}).` : "No effective changes were made.");
  for (const r of results) {
    const target = r.block ? ` ${r.block}` : r.page !== undefined ? ` page ${r.page}` : "";
    lines.push(
      r.ok ? `${r.index}. ${r.op}${target}: applied` : `${r.index}. ${r.op}${target}: rejected: ${r.message ?? "invalid op"}`,
    );
  }
  return lines.join("\n");
}

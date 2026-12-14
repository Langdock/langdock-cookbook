import type { AssetPage, Block } from "./asset/types.ts";

const MAX_TEXT = 200;
const MAX_LINES = 40;
/** Below this a position or size difference is rounding noise, not a user action. */
const EPSILON_MM = 0.05;

/** JSON with sorted keys, so two blocks compare equal whatever order a library wrote their keys in. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return item;
  });
}

function quote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return JSON.stringify(flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat);
}

const mm = (value: number) => `${Math.round(value * 10) / 10}`;
const differs = (a: number, b: number) => Math.abs(a - b) > EPSILON_MM;

const GEOMETRY_KEYS = new Set(["position", "width", "height"]);

/** Style keys that changed (everything but name, content and geometry). */
function changedStyle(before: Block, after: Block): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => !GEOMETRY_KEYS.has(key) && key !== "name" && key !== "content" && canonical(before[key]) !== canonical(after[key]));
}

function describeBlock(before: Block, after: Block): string | null {
  const parts: string[] = [];
  if (before.content !== after.content) {
    parts.push(after.type === "text" ? `text is now ${quote(String(after.content))}` : after.type === "qrcode" ? `QR content is now ${quote(String(after.content))}` : "image replaced");
  }
  if (differs(before.position.x, after.position.x) || differs(before.position.y, after.position.y)) {
    parts.push(`moved to (${mm(after.position.x)}, ${mm(after.position.y)}) mm`);
  }
  if (differs(before.width, after.width) || differs(before.height, after.height)) {
    parts.push(`resized to ${mm(after.width)}×${mm(after.height)} mm`);
  }
  const style = changedStyle(before, after);
  if (style.length) parts.push(`restyled (${style.map((key) => `${key} ${JSON.stringify(after[key])}`).join(", ")})`);
  return parts.length ? `${after.name}: ${parts.join("; ")}` : null;
}

/**
 * Snapshot for `ui/update-model-context`: what the user changed by hand
 * compared with `baseline` (the document as it was opened or as the assistant
 * last left it). Never image data. Positions are mm from the top-left.
 */
export function describeAssetChanges(docId: string, version: number, baseline: AssetPage[], current: AssetPage[]): string {
  const lines: string[] = [];
  const before = new Map<string, Block>();
  const after = new Map<string, Block>();
  baseline.forEach((page) => page.blocks.forEach((block) => before.set(block.name, block)));
  current.forEach((page, index) => {
    for (const block of page.blocks) {
      after.set(block.name, block);
      const old = before.get(block.name);
      if (!old) {
        const what =
          block.type === "text"
            ? `text ${quote(String(block.content))}`
            : block.type === "qrcode"
              ? `QR code ${quote(String(block.content))}`
              : block.type === "image"
                ? "an image"
                : `a ${block.type}`;
        lines.push(`${block.name}: added on page ${index + 1}, ${what} at (${mm(block.position.x)}, ${mm(block.position.y)}) mm, ${mm(block.width)}×${mm(block.height)} mm`);
        continue;
      }
      const line = describeBlock(old, block);
      if (line) lines.push(line);
    }
  });
  for (const name of before.keys()) if (!after.has(name)) lines.push(`${name}: deleted`);

  const header = `Design editor: the user edited asset ${docId} by hand; it is saved on the server as version ${version}. Call get_asset before changing it.`;
  if (!lines.length) return `${header}\nNo changes by hand yet.`;
  const shown = lines.slice(0, MAX_LINES);
  const more = lines.length - shown.length;
  return [header, ...shown.map((line) => `- ${line}`), ...(more > 0 ? [`- …and ${more} more`] : [])].join("\n");
}

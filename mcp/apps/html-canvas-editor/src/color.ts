import type { BorderStyle, Deck, SlideComponent } from "./types.ts";

const NAMED_COLORS: Record<string, string> = {
  black: "#000000",
  white: "#ffffff",
  red: "#ef4444",
  blue: "#3b82f6",
  green: "#22c55e",
  yellow: "#eab308",
  orange: "#f97316",
  purple: "#a855f7",
  pink: "#ec4899",
  gray: "#6b7280",
  grey: "#6b7280",
  navy: "#1e3a8a",
  teal: "#14b8a6",
  cyan: "#06b6d4",
  indigo: "#6366f1",
};

export function cssColorToHex(value: string): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "#ffffff";
  const lower = trimmed.toLowerCase();
  if (NAMED_COLORS[lower]) return NAMED_COLORS[lower]!;
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return lower;
  if (/^#[0-9a-fA-F]{8}$/.test(trimmed)) return lower.slice(0, 7);
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const [, a, b, c] = lower;
    return `#${a}${a}${b}${b}${c}${c}`;
  }
  const match = trimmed.match(/rgba?\(\s*(\d+)\s*[ ,]\s*(\d+)\s*[ ,]\s*(\d+)/i);
  if (!match) {
    const embeddedHex = trimmed.match(/#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3}/);
    if (embeddedHex) return cssColorToHex(embeddedHex[0]);
    return "#ffffff";
  }
  return `#${[match[1], match[2], match[3]]
    .map((part) => Math.max(0, Math.min(255, Number(part))).toString(16).padStart(2, "0"))
    .join("")}`;
}

/** Alpha channel of a computed CSS colour (1 when opaque or unknown). */
export function colorAlpha(value: string): number {
  const trimmed = (value ?? "").trim();
  if (/^#[0-9a-fA-F]{8}$/.test(trimmed)) {
    return Math.round(( parseInt(trimmed.slice(7, 9), 16) / 255 ) * 100) / 100;
  }
  const match = trimmed.match(/rgba?\(\s*\d+\s*[ ,]\s*\d+\s*[ ,]\s*\d+\s*(?:[,/]\s*([\d.]+%?))?\s*\)/i);
  if (!match) return 1;
  if (match[1] == null) return 1;
  const raw = match[1].endsWith("%") ? Number(match[1].slice(0, -1)) / 100 : Number(match[1]);
  return Math.max(0, Math.min(1, Number.isFinite(raw) ? raw : 1));
}

/**
 * Keep a computed colour usable as a CSS `background`/`color` value without
 * losing alpha. Opaque colours become hex (nicer in the props panel);
 * translucent ones stay as rgba().
 */
export function cssColorValue(value: string): string {
  return colorAlpha(value) < 1 ? value.trim() : cssColorToHex(value);
}

export function isTransparent(value: string | undefined): boolean {
  const trimmed = (value ?? "").trim().toLowerCase();
  return (
    !trimmed ||
    trimmed === "none" ||
    trimmed === "transparent" ||
    trimmed === "rgba(0, 0, 0, 0)" ||
    trimmed === "rgba(0,0,0,0)" ||
    colorAlpha(trimmed) === 0
  );
}

export function parseBorder(
  border?: string,
  borderWidth?: number,
  borderStyle?: BorderStyle,
  borderColor?: string,
): { width: number; style: BorderStyle; color: string } {
  const raw = (border ?? "").trim();
  const widthMatch = raw.match(/(\d+(?:\.\d+)?)px/i);
  const styleMatch = raw.match(/\b(none|solid|dashed|dotted)\b/i);
  const colorPart = raw
    .replace(/(\d+(?:\.\d+)?)px/gi, "")
    .replace(/\b(none|solid|dashed|dotted)\b/gi, "")
    .trim();
  const width = borderWidth != null ? borderWidth : widthMatch ? Number(widthMatch[1]) : 0;
  const style: BorderStyle =
    borderStyle ?? ((styleMatch?.[1]?.toLowerCase() as BorderStyle | undefined) || (width > 0 ? "solid" : "none"));
  const color = borderColor || (colorPart ? cssColorValue(colorPart) : "#d1d5db");
  return { width, style, color };
}

export function formatBorder(
  width?: number,
  style?: BorderStyle,
  color?: string,
  fallback?: string,
): string | undefined {
  if (width == null && !style && !color) return fallback || undefined;
  const resolved = parseBorder(fallback, width, style, color);
  if (resolved.width <= 0 || resolved.style === "none") return undefined;
  return `${resolved.width}px ${resolved.style} ${resolved.color || "#d1d5db"}`;
}

export function resolveComponentBorder(component: SlideComponent): string {
  if (component.borderWidth != null || component.borderStyle != null || component.borderColor != null) {
    return formatBorder(component.borderWidth, component.borderStyle, component.borderColor, component.border) ?? "";
  }
  return component.border ?? "";
}

export const DEFAULT_SWATCHES = [
  "#111827",
  "#475569",
  "#ffffff",
  "#f8fafc",
  "#4469fc",
  "#2563eb",
  "#0ea5e9",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#8b5cf6",
  "#ec4899",
];

/** Collect unique solid colors used in the current deck + curated palette swatches. */
export function collectDeckColors(deck: Deck, limit = 14): string[] {
  const found: string[] = [];
  const add = (raw: string | undefined) => {
    if (!raw || isTransparent(raw) || /gradient|url\(/i.test(raw)) return;
    const hex = cssColorToHex(raw);
    if (!found.includes(hex)) found.push(hex);
  };
  for (const slide of deck.slides) {
    add(slide.background);
    for (const c of slide.components) {
      add(c.color);
      add(c.background);
      add(c.borderColor ?? parseBorder(c.border).color);
    }
  }
  for (const preset of DEFAULT_SWATCHES) {
    if (found.length >= limit) break;
    add(preset);
  }
  return found.slice(0, limit);
}

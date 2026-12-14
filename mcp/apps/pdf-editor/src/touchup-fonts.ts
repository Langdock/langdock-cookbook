/**
 * Font catalog, normalization, CSS stacks, and PDF font resolution for Touch-Up Mode.
 * Pure TypeScript with no Node-only imports so it runs identically in the browser,
 * Node server, and test suite.
 */

export const TOUCHUP_DEFAULT_FONT_FAMILY = "Helvetica, Arial, sans-serif";

export type TouchUpFontGeneric = "sans-serif" | "serif" | "monospace";

export interface TouchUpFontFamily {
  id: string;
  label: string;
  generic: TouchUpFontGeneric;
}

export const TOUCHUP_BUNDLED_FONT_FAMILIES: readonly TouchUpFontFamily[] = [
  { id: "NotoSans", label: "Noto Sans", generic: "sans-serif" },
  { id: "Inter", label: "Inter", generic: "sans-serif" },
  { id: "Roboto", label: "Roboto", generic: "sans-serif" },
  { id: "OpenSans", label: "Open Sans", generic: "sans-serif" },
  { id: "Lato", label: "Lato", generic: "sans-serif" },
  { id: "Montserrat", label: "Montserrat", generic: "sans-serif" },
  { id: "Poppins", label: "Poppins", generic: "sans-serif" },
  { id: "SourceSans3", label: "Source Sans 3", generic: "sans-serif" },
  { id: "IBMPlexSans", label: "IBM Plex Sans", generic: "sans-serif" },
  { id: "DMSans", label: "DM Sans", generic: "sans-serif" },
  { id: "FiraSans", label: "Fira Sans", generic: "sans-serif" },
  { id: "WorkSans", label: "Work Sans", generic: "sans-serif" },
  { id: "Carlito", label: "Carlito", generic: "sans-serif" },
  { id: "NotoSerif", label: "Noto Serif", generic: "serif" },
  { id: "LiberationSerif", label: "Liberation Serif", generic: "serif" },
  { id: "Merriweather", label: "Merriweather", generic: "serif" },
  { id: "PlayfairDisplay", label: "Playfair Display", generic: "serif" },
  { id: "LiberationMono", label: "Liberation Mono", generic: "monospace" },
  { id: "JetBrainsMono", label: "JetBrains Mono", generic: "monospace" },
] as const;

export const TOUCHUP_FONT_FAMILIES: readonly TouchUpFontFamily[] = [
  { id: TOUCHUP_DEFAULT_FONT_FAMILY, label: "Helvetica", generic: "sans-serif" },
  ...TOUCHUP_BUNDLED_FONT_FAMILIES,
] as const;

export const TOUCHUP_BUNDLED_FONT_IDS: readonly string[] = TOUCHUP_BUNDLED_FONT_FAMILIES.map((f) => f.id);

export const TOUCHUP_SUPPORTED_FONTS_DESCRIPTION = `Font family for text/stamp components. Defaults to Helvetica ("${TOUCHUP_DEFAULT_FONT_FAMILY}"). Also supports bundled embedded fonts: ${TOUCHUP_BUNDLED_FONT_IDS.join(", ")}.`;

const FAMILY_BY_ID = new Map<string, TouchUpFontFamily>(
  TOUCHUP_FONT_FAMILIES.map((family) => [family.id, family]),
);

function compactKey(value: string): string {
  return value.toLowerCase().replace(/[\s_-]+/g, "");
}

const DEFAULT_ALIASES = new Set<string>([
  "helvetica",
  "arial",
  "sansserif",
  "helveticaarialsansserif",
  "helveticabold",
  "helveticaoblique",
  "helveticaboldoblique",
]);

const BUNDLED_BY_COMPACT = new Map<string, string>();
for (const family of TOUCHUP_BUNDLED_FONT_FAMILIES) {
  BUNDLED_BY_COMPACT.set(compactKey(family.id), family.id);
  BUNDLED_BY_COMPACT.set(compactKey(family.label), family.id);
}

const VARIANT_SUFFIX_RE = /-(Regular|Bold|Italic|BoldItalic)$/i;
const BUNDLED_KEY_RE = /^([^-]+)-(Regular|Bold|Italic|BoldItalic)$/;

function stripQuotes(value: string): string {
  return value.trim().replace(/^["']+|["']+$/g, "").trim();
}

/**
 * Normalize a user- or model-supplied font family into either
 * `TOUCHUP_DEFAULT_FONT_FAMILY` or a canonical bundled family ID (e.g. `"OpenSans"`).
 * Returns `null` if the value is empty or does not match any supported font.
 */
export function normalizeTouchUpFontFamily(input?: string): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const fullCompact = compactKey(trimmed.replace(/["',]+/g, ""));
  if (DEFAULT_ALIASES.has(fullCompact)) {
    return TOUCHUP_DEFAULT_FONT_FAMILY;
  }

  const firstToken = stripQuotes(trimmed.split(",")[0] ?? "");
  if (!firstToken) return null;

  const firstCompact = compactKey(firstToken);
  if (DEFAULT_ALIASES.has(firstCompact)) {
    return TOUCHUP_DEFAULT_FONT_FAMILY;
  }

  const withoutVariant = firstToken.replace(VARIANT_SUFFIX_RE, "");
  const matched =
    BUNDLED_BY_COMPACT.get(firstCompact) ?? BUNDLED_BY_COMPACT.get(compactKey(withoutVariant));
  return matched ?? null;
}

/**
 * Return the CSS `font-family` stack for rendering a Touch-Up text component
 * in the browser DOM or HTML5 Canvas.
 */
export function touchUpCssFontFamily(fontFamily?: string): string {
  const normalized = normalizeTouchUpFontFamily(fontFamily);
  if (!normalized || normalized === TOUCHUP_DEFAULT_FONT_FAMILY) {
    return TOUCHUP_DEFAULT_FONT_FAMILY;
  }
  const family = FAMILY_BY_ID.get(normalized);
  if (!family) return TOUCHUP_DEFAULT_FONT_FAMILY;
  return `"${family.id}", ${family.generic}`;
}

/** Human-readable font label (e.g. `"Helvetica"`, `"Open Sans"`). */
export function touchUpFontLabel(fontFamily?: string): string {
  const normalized = normalizeTouchUpFontFamily(fontFamily);
  if (!normalized || normalized === TOUCHUP_DEFAULT_FONT_FAMILY) {
    return "Helvetica";
  }
  return FAMILY_BY_ID.get(normalized)?.label ?? "Helvetica";
}

export type ResolvedTouchUpPdfFont =
  | { kind: "standard"; standardFont: "Helvetica" | "HelveticaBold" }
  | { kind: "bundled"; familyId: string; fontKey: string };

/**
 * Resolve a component's `fontFamily` + `fontWeight` for PDF export:
 * either standard PDF Helvetica/HelveticaBold or a bundled TTF font key.
 */
export function resolveTouchUpPdfFont(
  fontFamily?: string,
  fontWeight?: number,
): ResolvedTouchUpPdfFont {
  const isBold = (fontWeight ?? 400) >= 600;
  const normalized = normalizeTouchUpFontFamily(fontFamily);
  if (!normalized || normalized === TOUCHUP_DEFAULT_FONT_FAMILY) {
    return {
      kind: "standard",
      standardFont: isBold ? "HelveticaBold" : "Helvetica",
    };
  }
  return {
    kind: "bundled",
    familyId: normalized,
    fontKey: `${normalized}-${isBold ? "Bold" : "Regular"}`,
  };
}

/**
 * Parse a registry font key (e.g. `"NotoSans-BoldItalic"`) into CSS `FontFace`
 * descriptor fields so Touch-Up mode can register fonts under `familyId`
 * without colliding with pdfme's variant-keyed `FontFace` names.
 */
export function parseBundledFontKey(
  key: string,
): { familyId: string; weight: "400" | "700"; style: "normal" | "italic" } | null {
  const match = key.match(BUNDLED_KEY_RE);
  if (!match) return null;
  const [, familyId, variant] = match;
  if (!familyId || !variant) return null;
  return {
    familyId,
    weight: variant.includes("Bold") ? "700" : "400",
    style: variant.includes("Italic") ? "italic" : "normal",
  };
}

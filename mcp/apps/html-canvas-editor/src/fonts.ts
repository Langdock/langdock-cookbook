import type { Deck } from "./types.ts";

export type FontCategory = "Sans-Serif" | "Serif & Editorial" | "Monospace" | "System";

export interface FontOption {
  category: FontCategory;
  family: string;
  label: string;
  value: string;
  googleSpec?: string;
}

export const FONT_CATEGORIES: readonly FontCategory[] = [
  "Sans-Serif",
  "Serif & Editorial",
  "Monospace",
  "System",
] as const;

export const FONT_OPTIONS: readonly FontOption[] = [
  // Sans-Serif
  {
    category: "Sans-Serif",
    family: "Inter",
    label: "Modern Sans (Inter)",
    value: "Inter, system-ui, -apple-system, sans-serif",
    googleSpec: "Inter:wght@400;500;600;700",
  },
  {
    category: "Sans-Serif",
    family: "Plus Jakarta Sans",
    label: "Geometric Sans (Plus Jakarta)",
    value: "'Plus Jakarta Sans', Inter, system-ui, sans-serif",
    googleSpec: "Plus+Jakarta+Sans:wght@400;500;600;700",
  },
  {
    category: "Sans-Serif",
    family: "DM Sans",
    label: "Friendly Sans (DM Sans)",
    value: "'DM Sans', Inter, system-ui, sans-serif",
    googleSpec: "DM+Sans:ital,wght@0,400;0,500;0,700;1,400",
  },
  {
    category: "Sans-Serif",
    family: "Space Grotesk",
    label: "Tech Display (Space Grotesk)",
    value: "'Space Grotesk', Inter, system-ui, sans-serif",
    googleSpec: "Space+Grotesk:wght@400;500;600;700",
  },
  {
    category: "Sans-Serif",
    family: "Roboto",
    label: "Classic Neo-Grotesque (Roboto)",
    value: "Roboto, system-ui, Arial, sans-serif",
    googleSpec: "Roboto:ital,wght@0,400;0,500;0,700;1,400",
  },
  {
    category: "Sans-Serif",
    family: "Open Sans",
    label: "Humanist Sans (Open Sans)",
    value: "'Open Sans', system-ui, Arial, sans-serif",
    googleSpec: "Open+Sans:ital,wght@0,400;0,600;0,700;1,400",
  },
  {
    category: "Sans-Serif",
    family: "Montserrat",
    label: "Bold Geometric (Montserrat)",
    value: "Montserrat, system-ui, Arial, sans-serif",
    googleSpec: "Montserrat:wght@400;500;600;700;800",
  },
  // Serif & Editorial
  {
    category: "Serif & Editorial",
    family: "Playfair Display",
    label: "Editorial Display (Playfair)",
    value: "'Playfair Display', Georgia, serif",
    googleSpec: "Playfair+Display:ital,wght@0,400;0,600;0,700;1,400",
  },
  {
    category: "Serif & Editorial",
    family: "Lora",
    label: "Contemporary Serif (Lora)",
    value: "Lora, Georgia, serif",
    googleSpec: "Lora:ital,wght@0,400;0,600;0,700;1,400",
  },
  {
    category: "Serif & Editorial",
    family: "Merriweather",
    label: "Readable Serif (Merriweather)",
    value: "Merriweather, Georgia, serif",
    googleSpec: "Merriweather:ital,wght@0,400;0,700;1,400",
  },
  {
    category: "Serif & Editorial",
    family: "Georgia",
    label: "Classic Serif (Georgia)",
    value: "Georgia, 'Times New Roman', serif",
  },
  // Monospace
  {
    category: "Monospace",
    family: "JetBrains Mono",
    label: "Code & Data (JetBrains Mono)",
    value: "'JetBrains Mono', ui-monospace, monospace",
    googleSpec: "JetBrains+Mono:wght@400;500;700",
  },
  {
    category: "Monospace",
    family: "Fira Code",
    label: "Technical Mono (Fira Code)",
    value: "'Fira Code', ui-monospace, monospace",
    googleSpec: "Fira+Code:wght@400;500;700",
  },
  // System
  {
    category: "System",
    family: "-apple-system",
    label: "System Default",
    value: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  },
  {
    category: "System",
    family: "Arial",
    label: "Standard Sans (Arial)",
    value: "Arial, Helvetica, sans-serif",
  },
] as const;

export const CURATED_GOOGLE_FONTS_URL =
  "https://fonts.googleapis.com/css2?family=DM+Sans:ital,wght@0,400;0,500;0,700;1,400&family=Fira+Code:wght@400;500;700&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;700&family=Lora:ital,wght@0,400;0,600;0,700;1,400&family=Merriweather:ital,wght@0,400;0,700;1,400&family=Montserrat:wght@400;500;600;700;800&family=Open+Sans:ital,wght@0,400;0,600;0,700;1,400&family=Playfair+Display:ital,wght@0,400;0,600;0,700;1,400&family=Plus+Jakarta+Sans:wght@400;500;600;700&family=Roboto:ital,wght@0,400;0,500;0,700;1,400&family=Space+Grotesk:wght@400;500;600;700&display=swap";

/**
 * Standard open-source Google Fonts and system/generic families that have full
 * multi-weight glyph coverage and must NEVER be weight-isolated into `Name-400`
 * synthetic family names by `isolateFontFacesByWeight` / `fontFamilyForWeight`.
 */
const STANDARD_GOOGLE_FONT_SPECS = new Map<string, { canonical: string; googleSpec: string }>([
  ["inter", { canonical: "Inter", googleSpec: "Inter:wght@400;500;600;700" }],
  ["plus jakarta sans", { canonical: "Plus Jakarta Sans", googleSpec: "Plus+Jakarta+Sans:wght@400;500;600;700" }],
  ["dm sans", { canonical: "DM Sans", googleSpec: "DM+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["space grotesk", { canonical: "Space Grotesk", googleSpec: "Space+Grotesk:wght@400;500;600;700" }],
  ["roboto", { canonical: "Roboto", googleSpec: "Roboto:ital,wght@0,400;0,500;0,700;1,400" }],
  ["open sans", { canonical: "Open Sans", googleSpec: "Open+Sans:ital,wght@0,400;0,600;0,700;1,400" }],
  ["montserrat", { canonical: "Montserrat", googleSpec: "Montserrat:wght@400;500;600;700;800" }],
  ["playfair display", { canonical: "Playfair Display", googleSpec: "Playfair+Display:ital,wght@0,400;0,600;0,700;1,400" }],
  ["lora", { canonical: "Lora", googleSpec: "Lora:ital,wght@0,400;0,600;0,700;1,400" }],
  ["merriweather", { canonical: "Merriweather", googleSpec: "Merriweather:ital,wght@0,400;0,700;1,400" }],
  ["jetbrains mono", { canonical: "JetBrains Mono", googleSpec: "JetBrains+Mono:wght@400;500;700" }],
  ["fira code", { canonical: "Fira Code", googleSpec: "Fira+Code:wght@400;500;700" }],
  // Popular additional open-source Google Fonts frequently used in HTML decks
  ["poppins", { canonical: "Poppins", googleSpec: "Poppins:wght@400;500;600;700" }],
  ["lato", { canonical: "Lato", googleSpec: "Lato:ital,wght@0,400;0,700;1,400" }],
  ["nunito", { canonical: "Nunito", googleSpec: "Nunito:wght@400;600;700" }],
  ["nunito sans", { canonical: "Nunito Sans", googleSpec: "Nunito+Sans:wght@400;600;700" }],
  ["work sans", { canonical: "Work Sans", googleSpec: "Work+Sans:wght@400;500;600;700" }],
  ["manrope", { canonical: "Manrope", googleSpec: "Manrope:wght@400;500;600;700" }],
  ["outfit", { canonical: "Outfit", googleSpec: "Outfit:wght@400;500;600;700" }],
  ["sora", { canonical: "Sora", googleSpec: "Sora:wght@400;500;600;700" }],
  ["urbanist", { canonical: "Urbanist", googleSpec: "Urbanist:wght@400;500;600;700" }],
  ["raleway", { canonical: "Raleway", googleSpec: "Raleway:wght@400;500;600;700" }],
  ["ubuntu", { canonical: "Ubuntu", googleSpec: "Ubuntu:wght@400;500;700" }],
  ["rubik", { canonical: "Rubik", googleSpec: "Rubik:wght@400;500;600;700" }],
  ["oswald", { canonical: "Oswald", googleSpec: "Oswald:wght@400;500;600;700" }],
  ["source sans 3", { canonical: "Source Sans 3", googleSpec: "Source+Sans+3:wght@400;600;700" }],
  ["source sans pro", { canonical: "Source Sans Pro", googleSpec: "Source+Sans+3:wght@400;600;700" }],
  ["source serif 4", { canonical: "Source Serif 4", googleSpec: "Source+Serif+4:ital,wght@0,400;0,600;0,700;1,400" }],
  ["source code pro", { canonical: "Source Code Pro", googleSpec: "Source+Code+Pro:wght@400;500;700" }],
  ["ibm plex sans", { canonical: "IBM Plex Sans", googleSpec: "IBM+Plex+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["ibm plex serif", { canonical: "IBM Plex Serif", googleSpec: "IBM+Plex+Serif:ital,wght@0,400;0,600;0,700;1,400" }],
  ["ibm plex mono", { canonical: "IBM Plex Mono", googleSpec: "IBM+Plex+Mono:wght@400;500;600;700" }],
  ["space mono", { canonical: "Space Mono", googleSpec: "Space+Mono:ital,wght@0,400;0,700;1,400" }],
  ["dm serif display", { canonical: "DM Serif Display", googleSpec: "DM+Serif+Display:ital@0;1" }],
  ["instrument serif", { canonical: "Instrument Serif", googleSpec: "Instrument+Serif:ital@0;1" }],
  ["fraunces", { canonical: "Fraunces", googleSpec: "Fraunces:opsz,wght@9..144,400;9..144,600;9..144,700" }],
  ["libre baskerville", { canonical: "Libre Baskerville", googleSpec: "Libre+Baskerville:ital,wght@0,400;0,700;1,400" }],
  ["cormorant garamond", { canonical: "Cormorant Garamond", googleSpec: "Cormorant+Garamond:ital,wght@0,400;0,600;0,700;1,400" }],
  ["eb garamond", { canonical: "EB Garamond", googleSpec: "EB+Garamond:ital,wght@0,400;0,600;0,700;1,400" }],
  ["pt sans", { canonical: "PT Sans", googleSpec: "PT+Sans:ital,wght@0,400;0,700;1,400" }],
  ["pt serif", { canonical: "PT Serif", googleSpec: "PT+Serif:ital,wght@0,400;0,700;1,400" }],
  ["noto sans", { canonical: "Noto Sans", googleSpec: "Noto+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["noto serif", { canonical: "Noto Serif", googleSpec: "Noto+Serif:ital,wght@0,400;0,600;0,700;1,400" }],
  ["figtree", { canonical: "Figtree", googleSpec: "Figtree:wght@400;500;600;700" }],
  ["lexend", { canonical: "Lexend", googleSpec: "Lexend:wght@400;500;600;700" }],
  ["archivo", { canonical: "Archivo", googleSpec: "Archivo:wght@400;500;600;700" }],
  ["syne", { canonical: "Syne", googleSpec: "Syne:wght@400;600;700;800" }],
  ["newsreader", { canonical: "Newsreader", googleSpec: "Newsreader:ital,opsz,wght@0,6..72,400;0,6..72,500;0,6..72,600;0,6..72,700;1,6..72,400" }],
  ["bricolage grotesque", { canonical: "Bricolage Grotesque", googleSpec: "Bricolage+Grotesque:wght@400;500;600;700" }],
  ["dm mono", { canonical: "DM Mono", googleSpec: "DM+Mono:ital,wght@0,400;0,500;1,400" }],
  ["instrument sans", { canonical: "Instrument Sans", googleSpec: "Instrument+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["barlow", { canonical: "Barlow", googleSpec: "Barlow:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["karla", { canonical: "Karla", googleSpec: "Karla:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["mulish", { canonical: "Mulish", googleSpec: "Mulish:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["quicksand", { canonical: "Quicksand", googleSpec: "Quicksand:wght@400;500;600;700" }],
  ["fira sans", { canonical: "Fira Sans", googleSpec: "Fira+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["inconsolata", { canonical: "Inconsolata", googleSpec: "Inconsolata:wght@400;500;600;700" }],
  ["crimson pro", { canonical: "Crimson Pro", googleSpec: "Crimson+Pro:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["spectral", { canonical: "Spectral", googleSpec: "Spectral:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["bodoni moda", { canonical: "Bodoni Moda", googleSpec: "Bodoni+Moda:ital,opsz,wght@0,6..96,400;0,6..96,600;0,6..96,700;1,6..96,400" }],
  ["red hat display", { canonical: "Red Hat Display", googleSpec: "Red+Hat+Display:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["albert sans", { canonical: "Albert Sans", googleSpec: "Albert+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400" }],
  ["geologica", { canonical: "Geologica", googleSpec: "Geologica:wght@400;500;600;700" }],
  ["cabinet grotesk", { canonical: "Cabinet Grotesk", googleSpec: "" }],
  ["satoshi", { canonical: "Satoshi", googleSpec: "" }],
  ["general sans", { canonical: "General Sans", googleSpec: "" }],
  ["clash display", { canonical: "Clash Display", googleSpec: "" }],
]);

const SYSTEM_AND_GENERIC_FONTS = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
  "inherit",
  "initial",
  "unset",
  "-apple-system",
  "blinkmacsystemfont",
  "segoe ui",
  "arial",
  "helvetica",
  "helvetica neue",
  "times",
  "times new roman",
  "georgia",
  "garamond",
  "palatino",
  "palatino linotype",
  "courier",
  "courier new",
  "verdana",
  "tahoma",
  "trebuchet ms",
  "impact",
  "cambria",
  "calibri",
  "consolas",
  "menlo",
  "monaco",
  "sf pro",
  "sf pro display",
  "sf pro text",
  "sf mono",
  "liberation sans",
  "liberation serif",
  "liberation mono",
  "dejavu sans",
  "dejavu serif",
  "dejavu sans mono",
]);

export function unquoteFontFamily(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "").trim();
}

export function primaryFontFamily(fontStack: string | undefined): string {
  if (!fontStack) return "";
  const first = fontStack.split(",")[0] ?? "";
  return unquoteFontFamily(first);
}

export function stripIsolatedWeightSuffix(family: string): string {
  return unquoteFontFamily(family).replace(/-(?:100|200|300|400|500|600|700|800|900)$/, "");
}

export function isStandardOrSystemFont(family: string): boolean {
  const clean = unquoteFontFamily(family).toLowerCase();
  if (!clean) return true;
  return SYSTEM_AND_GENERIC_FONTS.has(clean) || STANDARD_GOOGLE_FONT_SPECS.has(clean);
}

/**
 * Friendly display name for a custom document font (never exposes CSS stack syntax).
 */
export function friendlyFontName(fontFamily: string): string {
  const base = stripIsolatedWeightSuffix(primaryFontFamily(fontFamily));
  return base ? `Document font (${base})` : "Default";
}

export interface CustomFontOption {
  label: string;
  value: string;
  baseFamily: string;
}

/**
 * Discover all custom (non-curated, non-system) font families present in a deck
 * — both from `deck.fontCss` (`@font-face` declarations) and from any
 * component's `fontFamily` or inline HTML `font-family` styles.
 */
function extractInlineFontFamilies(html: string): string[] {
  const out: string[] = [];
  for (const styleAttr of html.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const rawStyle = styleAttr[1] ?? styleAttr[2] ?? "";
    for (const m of rawStyle.matchAll(/font-family\s*:\s*([^;]+)/gi)) {
      if (m[1]) out.push(m[1].trim());
    }
  }
  return out;
}

export function collectDeckCustomFonts(deck: Deck): CustomFontOption[] {
  const curatedByPrimary = new Set<string>();
  const curatedValues = new Set<string>();
  for (const opt of FONT_OPTIONS) {
    curatedValues.add(opt.value.toLowerCase());
    curatedByPrimary.add(opt.family.toLowerCase());
  }

  const seenBase = new Map<string, string>(); // lowerBase -> preferred stack value

  const registerStack = (rawStack: string | undefined) => {
    if (!rawStack) return;
    const trimmed = rawStack.trim();
    if (!trimmed || curatedValues.has(trimmed.toLowerCase())) return;
    const parts = trimmed.split(",").map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return;
    const rawPrimary = unquoteFontFamily(parts[0] ?? "");
    const base = stripIsolatedWeightSuffix(rawPrimary);
    if (!base) return;
    const lowerBase = base.toLowerCase();
    if (curatedByPrimary.has(lowerBase) || SYSTEM_AND_GENERIC_FONTS.has(lowerBase)) return;

    const quotedBase = /\s/.test(base) ? `'${base}'` : base;
    const rest = parts.slice(1).map((p) => p.replaceAll('"', "'"));
    const stack = rest.length ? `${quotedBase}, ${rest.join(", ")}` : `${quotedBase}, system-ui, sans-serif`;
    if (!seenBase.has(lowerBase)) {
      seenBase.set(lowerBase, stack);
    }
  };

  if (deck.fontCss) {
    for (const match of deck.fontCss.matchAll(/@font-face\s*\{([\s\S]*?)\}/gi)) {
      const body = match[1] ?? "";
      const familyMatch = body.match(/font-family\s*:\s*([^;}\n]+)/i);
      if (familyMatch?.[1]) {
        const fam = stripIsolatedWeightSuffix(familyMatch[1]);
        if (fam) registerStack(`${/\s/.test(fam) ? `'${fam}'` : fam}, system-ui, sans-serif`);
      }
    }
  }

  for (const slide of deck.slides) {
    for (const comp of slide.components) {
      if (comp.fontFamily) registerStack(comp.fontFamily);
      if (comp.html) {
        for (const inlineStack of extractInlineFontFamilies(comp.html)) {
          registerStack(inlineStack);
        }
      }
    }
  }

  const results: CustomFontOption[] = [];
  for (const [, value] of seenBase) {
    const baseFamily = stripIsolatedWeightSuffix(primaryFontFamily(value));
    results.push({
      label: `Document font (${baseFamily})`,
      value,
      baseFamily,
    });
  }
  return results;
}

/**
 * Match a component's `fontFamily` (which may have been weight-isolated like
 * `"BrandSans-500", Arial, sans-serif` or use slightly different fallback stacks)
 * to the corresponding option value in `FONT_OPTIONS` or `customFonts`.
 */
export function resolveSelectedFontValue(
  currentFont: string | undefined,
  customFonts: readonly CustomFontOption[],
): string {
  if (!currentFont) return FONT_OPTIONS[0]!.value;
  const trimmed = currentFont.trim();
  const exactCurated = FONT_OPTIONS.find((o) => o.value.toLowerCase() === trimmed.toLowerCase());
  if (exactCurated) return exactCurated.value;
  const exactCustom = customFonts.find((o) => o.value.toLowerCase() === trimmed.toLowerCase());
  if (exactCustom) return exactCustom.value;

  const base = stripIsolatedWeightSuffix(primaryFontFamily(trimmed)).toLowerCase();
  if (!base) return FONT_OPTIONS[0]!.value;

  const byPrimaryCurated = FONT_OPTIONS.find((o) => o.family.toLowerCase() === base);
  if (byPrimaryCurated) return byPrimaryCurated.value;

  const byPrimaryCustom = customFonts.find((o) => o.baseFamily.toLowerCase() === base);
  if (byPrimaryCustom) return byPrimaryCustom.value;

  return trimmed;
}

/* ---------------------------------------------------------------------------
 * Allowed font hosts & customer-configured font URLs / hosts
 * ------------------------------------------------------------------------- */

export const DEFAULT_ALLOWED_FONT_HOSTS: readonly string[] = [
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "fonts.bunny.net",
  "use.typekit.net",
  "p.typekit.net",
  "api.fontshare.com",
  "cdn.fontshare.com",
  "fonts.cdnfonts.com",
  "cdn.jsdelivr.net",
  "unpkg.com",
  "rsms.me",
] as const;

declare global {
  interface Window {
    __CUSTOM_FONT_URLS__?: string[];
    __EXTRA_FONT_HOSTS__?: string[];
  }
}

function readEnvString(key: string): string {
  if (typeof process !== "undefined" && process.env && typeof process.env[key] === "string") {
    return process.env[key] ?? "";
  }
  return "";
}

/**
 * Customer-supplied font stylesheet URLs from `CUSTOM_FONT_URLS` (comma-separated)
 * or injected into `window.__CUSTOM_FONT_URLS__`.
 */
function isSafeFontHref(raw: string): boolean {
  const u = raw.trim();
  if (!u || /["'()<>\s\\\u0000-\u001f\u007f]/.test(u)) return false;
  try {
    const parsed = new URL(u);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function getCustomFontUrls(): string[] {
  const urls: string[] = [];
  const envVal = readEnvString("CUSTOM_FONT_URLS");
  if (envVal) {
    for (const part of envVal.split(",")) {
      const u = part.trim();
      if (isSafeFontHref(u)) {
        urls.push(u);
      }
    }
  }
  if (typeof window !== "undefined" && Array.isArray(window.__CUSTOM_FONT_URLS__)) {
    for (const u of window.__CUSTOM_FONT_URLS__) {
      if (typeof u === "string" && isSafeFontHref(u)) {
        urls.push(u.trim());
      }
    }
  }
  return [...new Set(urls)];
}

/**
 * Additional customer-allowed font hostnames from `EXTRA_FONT_HOSTS` (comma-separated
 * hostnames or URLs) plus the hostnames of any `CUSTOM_FONT_URLS`.
 */
export function getExtraFontHosts(): string[] {
  const hosts = new Set<string>();
  const addHostToken = (raw: string) => {
    const token = raw.trim().toLowerCase();
    if (!token) return;
    try {
      if (token.includes("://")) {
        const parsed = new URL(token);
        if (parsed.hostname) hosts.add(parsed.hostname.toLowerCase());
      } else {
        const hostname = token.split("/")[0]?.split(":")[0]?.trim();
        if (hostname && /^[a-z0-9.-]+$/.test(hostname)) hosts.add(hostname);
      }
    } catch {
      // ignore invalid host token
    }
  };

  const envHosts = readEnvString("EXTRA_FONT_HOSTS");
  if (envHosts) {
    for (const part of envHosts.split(",")) addHostToken(part);
  }
  if (typeof window !== "undefined" && Array.isArray(window.__EXTRA_FONT_HOSTS__)) {
    for (const h of window.__EXTRA_FONT_HOSTS__) {
      if (typeof h === "string") addHostToken(h);
    }
  }
  for (const url of getCustomFontUrls()) {
    addHostToken(url);
  }
  return [...hosts];
}

/**
 * Extract all URLs from CSS `@import` rules, properly handling quoted URLs that
 * contain semicolons (such as Google Fonts CSS2 `wght@300;400;500;600`).
 */
export function extractImportUrls(css: string): string[] {
  const urls: string[] = [];
  if (!css) return urls;
  const re = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^"')\s]+))\s*\)|"([^"]+)"|'([^']+)')[^;]*;/gi;
  for (const match of css.matchAll(re)) {
    const url = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "").trim();
    if (url) urls.push(url);
  }
  return urls;
}

export const extractCssImportUrls = extractImportUrls;

export function isAllowedFontUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || /["'()<>\s\\\u0000-\u001f\u007f]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed, "https://fonts.googleapis.com");
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    if (DEFAULT_ALLOWED_FONT_HOSTS.includes(host)) return true;
    const extra = getExtraFontHosts();
    if (extra.includes(host)) return true;
    return false;
  } catch {
    return false;
  }
}

function addOrigin(origins: Set<string>, rawUrl: string | undefined) {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.origin && parsed.origin !== "null") {
      origins.add(parsed.origin);
    }
  } catch {
    // ignore invalid URLs
  }
}

function getConfiguredPublicUrls(): string[] {
  const urls: string[] = [];
  if (typeof process !== "undefined" && process.env) {
    if (process.env.PUBLIC_BASE_URL) urls.push(process.env.PUBLIC_BASE_URL);
    if (process.env.PUBLIC_URL) urls.push(process.env.PUBLIC_URL);
  }
  return urls;
}

/**
 * Build the list of CSP `connectDomains` origins for the MCP App UI resource
 * so sandboxes allow fetch/EventSource requests back to this canvas server
 * (live SSE updates, autosave PUT, deck fetches, and export snapshots).
 */
export function getCspConnectDomains(baseUrl?: string): string[] {
  const origins = new Set<string>();
  addOrigin(origins, baseUrl);
  for (const url of getConfiguredPublicUrls()) {
    addOrigin(origins, url);
  }
  return [...origins];
}

/**
 * Build the list of CSP `resourceDomains` origins for the MCP App UI resource
 * so sandboxes allow loading standard open-source fonts and any customer-configured
 * font hosts (`CUSTOM_FONT_URLS` / `EXTRA_FONT_HOSTS`).
 */
export function getCspResourceDomains(baseUrl?: string): string[] {
  const origins = new Set<string>([
    "https://fonts.googleapis.com",
    "https://fonts.gstatic.com",
    "https://fonts.bunny.net",
    "https://use.typekit.net",
    "https://p.typekit.net",
    "https://api.fontshare.com",
    "https://cdn.fontshare.com",
    "https://fonts.cdnfonts.com",
    "https://cdn.jsdelivr.net",
    "https://unpkg.com",
    "https://rsms.me",
  ]);
  for (const host of getExtraFontHosts()) {
    origins.add(`https://${host}`);
  }
  for (const url of getCustomFontUrls()) {
    addOrigin(origins, url);
  }
  addOrigin(origins, baseUrl);
  for (const url of getConfiguredPublicUrls()) {
    addOrigin(origins, url);
  }
  return [...origins];
}

/**
 * Combined MCP Apps CSP policy (`_meta.ui.csp`) declaring both `connectDomains`
 * (for live sync, autosave, and export snapshots) and `resourceDomains` (for fonts
 * and static assets).
 */
export function getAppCsp(baseUrl?: string): { connectDomains: string[]; resourceDomains: string[] } {
  return {
    connectDomains: getCspConnectDomains(baseUrl),
    resourceDomains: getCspResourceDomains(baseUrl),
  };
}

/**
 * Ensure all `@import` rules in `fontCss` appear at the top of the stylesheet
 * (CSS ignores `@import` statements placed after `@font-face` or other rules),
 * deduplicating identical rules.
 */
export function normalizeFontCssOrder(fontCss: string | undefined): string | undefined {
  if (!fontCss?.trim()) return undefined;
  const imports: string[] = [];
  const rest: string[] = [];
  const remaining = fontCss.replace(
    /@import\s+(?:url\([^)]+\)|"[^"]+"|'[^']+')[^;]*;/gi,
    (match) => {
      const cleaned = match.trim();
      if (!imports.includes(cleaned)) imports.push(cleaned);
      return "";
    },
  );
  const trimmedRemaining = remaining.trim();
  if (trimmedRemaining) rest.push(trimmedRemaining);
  const combined = [...imports, ...rest].join("\n").trim();
  return combined || undefined;
}

/**
 * Inspect all text components in `deck` and ensure that:
 * 1. Any standard open-source Google Font used on the canvas (beyond Inter, which
 *    is always linked in exported HTML) has its Google Fonts `@import` present in
 *    `deck.fontCss` (unless already provided by an embedded `@font-face`).
 * 2. Any customer-configured `CUSTOM_FONT_URLS` are included as `@import` rules.
 * 3. All `@import` rules sit at the top of `deck.fontCss` before `@font-face` blocks.
 */
export function ensureDeckFontImports(deck: Deck): string | undefined {
  const existingCss = deck.fontCss ?? "";

  // Collect families already defined via @font-face in deck.fontCss
  const definedFaceFamilies = new Set<string>();
  for (const match of existingCss.matchAll(/@font-face\s*\{([\s\S]*?)\}/gi)) {
    const body = match[1] ?? "";
    const familyMatch = body.match(/font-family\s*:\s*([^;}\n]+)/i);
    if (familyMatch?.[1]) {
      const base = stripIsolatedWeightSuffix(familyMatch[1]).toLowerCase();
      if (base) definedFaceFamilies.add(base);
    }
  }

  // Collect Google font specs needed by components
  const neededGoogleSpecs = new Set<string>();
  const checkStack = (stack: string | undefined) => {
    if (!stack) return;
    for (const part of stack.split(",")) {
      const fam = stripIsolatedWeightSuffix(part).toLowerCase();
      if (!fam || fam === "inter" || definedFaceFamilies.has(fam)) continue;
      const spec = STANDARD_GOOGLE_FONT_SPECS.get(fam);
      if (spec?.googleSpec) {
        const escapedCanonical = spec.canonical.replace(/\s+/g, "+");
        const alreadyImported =
          existingCss.toLowerCase().includes(escapedCanonical.toLowerCase()) ||
          existingCss.toLowerCase().includes(encodeURIComponent(spec.canonical).toLowerCase());
        if (!alreadyImported) {
          neededGoogleSpecs.add(spec.googleSpec);
        }
      }
    }
  };

  for (const slide of deck.slides) {
    for (const comp of slide.components) {
      checkStack(comp.fontFamily);
      if (comp.html) {
        for (const inlineStack of extractInlineFontFamilies(comp.html)) {
          checkStack(inlineStack);
        }
      }
    }
  }

  const extraImports: string[] = [];
  for (const customUrl of getCustomFontUrls()) {
    if (!existingCss.includes(customUrl)) {
      extraImports.push(`@import url("${customUrl}");`);
    }
  }
  if (neededGoogleSpecs.size > 0) {
    const familyQuery = [...neededGoogleSpecs].map((s) => `family=${s}`).join("&");
    extraImports.push(`@import url("https://fonts.googleapis.com/css2?${familyQuery}&display=swap");`);
  }

  const merged = [extraImports.join("\n"), existingCss].filter(Boolean).join("\n");
  const normalized = normalizeFontCssOrder(merged);
  deck.fontCss = normalized;
  return normalized;
}

/**
 * Scan CSS sources (e.g. document <style> blocks and inline style attributes)
 * for font-family references to known Google Fonts that are not yet imported
 * or declared via @font-face in `existingCss`, returning `@import` rules so
 * browser flattening can preload them before layout measurement.
 */
export function collectGoogleFontImportsFromCss(
  cssSources: string[],
  existingCss = "",
): string[] {
  const existingLower = existingCss.toLowerCase();
  const definedFaceFamilies = new Set<string>();
  for (const src of [existingCss, ...cssSources]) {
    for (const match of src.matchAll(/@font-face\s*\{([\s\S]*?)\}/gi)) {
      const body = match[1] ?? "";
      const familyMatch = body.match(/font-family\s*:\s*([^;}\n]+)/i);
      if (familyMatch?.[1]) {
        const base = stripIsolatedWeightSuffix(familyMatch[1]).toLowerCase();
        if (base) definedFaceFamilies.add(base);
      }
    }
  }

  const neededGoogleSpecs = new Set<string>();
  for (const src of cssSources) {
    if (!src) continue;
    for (const match of src.matchAll(/font-family\s*:\s*([^;}{\n]+)/gi)) {
      const stack = match[1];
      if (!stack) continue;
      for (const part of stack.split(",")) {
        const fam = stripIsolatedWeightSuffix(part.replace(/!important\b/gi, "")).toLowerCase();
        if (!fam || definedFaceFamilies.has(fam)) continue;
        const spec = STANDARD_GOOGLE_FONT_SPECS.get(fam);
        if (!spec?.googleSpec) continue;
        const escapedCanonical = spec.canonical.replace(/\s+/g, "+").toLowerCase();
        const encodedCanonical = encodeURIComponent(spec.canonical).toLowerCase();
        const alreadyImported =
          existingLower.includes(escapedCanonical) || existingLower.includes(encodedCanonical);
        if (!alreadyImported) {
          neededGoogleSpecs.add(spec.googleSpec);
        }
      }
    }
  }

  if (neededGoogleSpecs.size === 0) return [];
  const familyQuery = [...neededGoogleSpecs].map((spec) => `family=${spec}`).join("&");
  return [`@import url("https://fonts.googleapis.com/css2?${familyQuery}&display=swap");`];
}

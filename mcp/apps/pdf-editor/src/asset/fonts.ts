import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as fontkit from "fontkit";

export interface FontEntry {
  key: string;
  file: string;
  fallback?: boolean;
}

export interface FontRegistry {
  entries: FontEntry[];
  fallbackKey: string;
  /** Map a font name found in a PDF (subset prefix already removed or not) to a registry key. */
  resolve(pdfFontName: string): { fontKey: string; exact: boolean };
  has(key: string): boolean;
  bytes(key: string): Uint8Array;
  /** pdfme `options.font` object: { [key]: { data: Uint8Array, fallback?: true } } */
  pdfmeFonts(): Record<string, { data: Uint8Array; fallback?: boolean }>;
  /** Ascent and descent magnitudes as positive fractions of the em (from the font file), for layout maths. */
  metrics(key: string): { ascent: number; descent: number };
}

interface FontRuleConfig {
  match?: string;
  pattern?: string;
  flags?: string;
  fontKey: string;
  exact?: boolean;
}

interface FontsConfig {
  fonts: FontEntry[];
  rules?: FontRuleConfig[];
}

interface CompiledPatternRule {
  regex: RegExp;
  fontKey: string;
  exact: boolean;
}

const DEFAULT_FONTS_DIR = fileURLToPath(new URL("../../fonts", import.meta.url));
const SUBSET_PREFIX_RE = /^[A-Z]{6}\+/;

/** Remove a 6-uppercase-letter PDF font subset tag (e.g. "ABCDEF+NotoSans-Bold" -> "NotoSans-Bold"). */
export function stripSubsetPrefix(pdfFontName: string): string {
  return pdfFontName.trim().replace(SUBSET_PREFIX_RE, "");
}

function loadFontMetrics(fontBytes: Uint8Array, key: string): { ascent: number; descent: number } {
  const parsed = fontkit.create(Buffer.from(fontBytes.buffer, fontBytes.byteOffset, fontBytes.byteLength));
  const font = "unitsPerEm" in parsed ? parsed : parsed.fonts[0];
  if (!font || !font.unitsPerEm) {
    throw new Error(`Unable to read metrics from font "${key}"`);
  }
  return {
    ascent: font.ascent / font.unitsPerEm,
    descent: Math.abs(font.descent) / font.unitsPerEm,
  };
}

/** Load a FontRegistry from a directory containing `fonts.json` and its TTF files. */
export function loadFontRegistry(fontsDir: string = DEFAULT_FONTS_DIR): FontRegistry {
  const configPath = path.join(fontsDir, "fonts.json");
  const rawConfig = JSON.parse(fs.readFileSync(configPath, "utf8")) as FontsConfig;

  if (!Array.isArray(rawConfig.fonts) || rawConfig.fonts.length === 0) {
    throw new Error(`Font config ${configPath} must define at least one font`);
  }

  const entries: FontEntry[] = [];
  const dataByKey = new Map<string, Uint8Array>();
  const metricsCache = new Map<string, { ascent: number; descent: number }>();
  let fallbackKey: string | null = null;

  for (const item of rawConfig.fonts) {
    if (!item.key || !item.file) {
      throw new Error(`Invalid font entry in ${configPath}: key and file are required`);
    }
    if (dataByKey.has(item.key)) {
      throw new Error(`Duplicate font key "${item.key}" in ${configPath}`);
    }
    if (item.fallback) {
      if (fallbackKey !== null) {
        throw new Error(`Multiple fallback fonts configured in ${configPath}: "${fallbackKey}" and "${item.key}"`);
      }
      fallbackKey = item.key;
    }
    const filePath = path.join(fontsDir, item.file);
    const fileBytes = new Uint8Array(fs.readFileSync(filePath));
    entries.push({ key: item.key, file: item.file, ...(item.fallback ? { fallback: true } : {}) });
    dataByKey.set(item.key, fileBytes);
  }

  if (fallbackKey === null) {
    fallbackKey = entries[0].key;
    entries[0].fallback = true;
  }

  const exactRules = new Map<string, { fontKey: string; exact: boolean }>();
  const patternRules: CompiledPatternRule[] = [];

  for (const rule of rawConfig.rules ?? []) {
    if (!dataByKey.has(rule.fontKey)) {
      throw new Error(`Font rule in ${configPath} references unknown fontKey "${rule.fontKey}"`);
    }
    const exact = Boolean(rule.exact);
    if (typeof rule.match === "string") {
      exactRules.set(rule.match, { fontKey: rule.fontKey, exact });
    } else if (typeof rule.pattern === "string") {
      patternRules.push({ regex: new RegExp(rule.pattern, rule.flags ?? ""), fontKey: rule.fontKey, exact });
    } else {
      throw new Error(`Font rule in ${configPath} must define either "match" or "pattern"`);
    }
  }

  const resolvedFallbackKey = fallbackKey;

  return {
    entries: entries.map((e) => ({ ...e })),
    fallbackKey: resolvedFallbackKey,

    resolve(pdfFontName: string): { fontKey: string; exact: boolean } {
      const cleaned = stripSubsetPrefix(pdfFontName);
      const exactMatch = exactRules.get(cleaned);
      if (exactMatch) return { ...exactMatch };
      // Allow dropping new brand fonts into `fonts` without needing a redundant self-mapping rule.
      if (dataByKey.has(cleaned)) return { fontKey: cleaned, exact: true };
      for (const rule of patternRules) {
        if (rule.regex.test(cleaned)) return { fontKey: rule.fontKey, exact: rule.exact };
      }
      return { fontKey: resolvedFallbackKey, exact: false };
    },

    has(key: string): boolean {
      return dataByKey.has(key);
    },

    bytes(key: string): Uint8Array {
      const data = dataByKey.get(key);
      if (!data) throw new Error(`Unknown font key "${key}"`);
      return data;
    },

    pdfmeFonts(): Record<string, { data: Uint8Array; fallback?: boolean }> {
      const out: Record<string, { data: Uint8Array; fallback?: boolean }> = {};
      for (const entry of entries) {
        const data = dataByKey.get(entry.key)!;
        out[entry.key] = entry.key === resolvedFallbackKey ? { data, fallback: true } : { data };
      }
      return out;
    },

    metrics(key: string): { ascent: number; descent: number } {
      const cached = metricsCache.get(key);
      if (cached) return { ...cached };
      const data = dataByKey.get(key);
      if (!data) throw new Error(`Unknown font key "${key}"`);
      const m = loadFontMetrics(data, key);
      metricsCache.set(key, m);
      return { ...m };
    },
  };
}

let cachedRegistry: FontRegistry | null = null;

/** Cached font registry backed by `fonts/fonts.json` and the TTF files next to it. */
export function getFontRegistry(): FontRegistry {
  if (!cachedRegistry) {
    cachedRegistry = loadFontRegistry();
  }
  return cachedRegistry;
}

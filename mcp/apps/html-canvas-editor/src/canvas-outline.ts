import { componentAction, slideSize, type Deck, type Slide, type SlideComponent } from "./types.ts";

export type LayoutState = "provisional" | "ready";

export type CanvasViewport = {
  yStart: number;
  yEnd: number;
  scrollY?: number;
};

export type FontToken = {
  family: string;
  size: number;
  weight?: number;
};

export type DesignTokens = {
  backgrounds: string[];
  accents: string[];
  textColors: string[];
  headingFont?: FontToken;
  bodyFont?: FontToken;
  cssVars?: Record<string, string>;
};

export type FreeSlot = {
  y: number;
  height: number;
};

export type CanvasOutlineOptions = {
  slideIndex?: number;
  selectedIds?: string[];
  viewport?: CanvasViewport;
  layoutState?: LayoutState;
  limit?: number;
};

export type SectionBand = {
  id: string;
  label: string;
  y: number;
  endY: number;
};

export type CanvasLandmark = {
  id: string;
  kind: SlideComponent["type"];
  role: string;
  groupId?: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type CanvasOutline = {
  slideIndex: number;
  width: number;
  height: number;
  layoutState: LayoutState;
  viewport?: CanvasViewport;
  sections: SectionBand[];
  landmarks: CanvasLandmark[];
  interactive: Array<{ id: string; action: string }>;
  designTokens: DesignTokens;
  freeSlots: FreeSlot[];
  visibleCount: number;
  omittedCount: number;
  truncated: boolean;
};

export function hasRole(c: SlideComponent, role: string) {
  switch (role) {
    case "heading":
      return c.type === "text" && (/^(heading|title|h[1-6])\b/i.test(c.name) || (c.fontSize ?? 0) >= 28);
    case "button":
      return c.interaction?.kind === "button" || /\bbutton\b/i.test(c.name) || !!(c.interaction && c.background);
    case "link":
      return !!c.href || c.interaction?.kind === "link" || c.interaction?.kind === "scroll";
    case "card":
      return c.type === "container";
    case "table":
      return c.groupId?.startsWith("grp-table") || /^Table\b/.test(c.name);
    case "disclosure":
      return c.interaction?.kind === "toggle" || !!c.disclosure;
    case "tab":
      return c.interaction?.kind === "tab" || !!c.tabPanel;
    case "control":
      return c.type === "input" || !!c.controlMeta || !!c.controlDecoration;
    default:
      return c.interaction?.kind === role || c.type === role;
  }
}

export function layerRole(c: SlideComponent) {
  return (
    ["tab", "disclosure", "control", "table", "button", "link", "heading", "card"].find((role) => hasRole(c, role)) ??
    c.interaction?.kind ??
    c.type
  );
}

function cleanLabel(c: SlideComponent): string {
  return (c.text || c.placeholder || c.name || "").slice(0, 80).replace(/\s+/g, " ").trim().slice(0, 44);
}

export function landmark(c: SlideComponent): CanvasLandmark {
  const entry: CanvasLandmark = {
    id: c.id,
    kind: c.type,
    role: layerRole(c),
    label: cleanLabel(c),
    x: c.x,
    y: c.y,
    w: c.width,
    h: c.height,
  };
  if (c.groupId) entry.groupId = c.groupId;
  return entry;
}

function isVisible(c: SlideComponent): boolean {
  return !c.hidden && c.opacity !== 0 && c.tabPanel?.active !== false;
}

function isMeaningfulHeading(c: SlideComponent): boolean {
  const label = cleanLabel(c);
  if (!label) return false;
  if (label.length <= 1 && !/^\d$/.test(label)) return false;
  if (/^[\s\p{P}\p{S}]+$/u.test(label)) return false;
  return true;
}

/**
 * Heading-to-heading bands distributed across the entire document.
 * Guarantees both early and late chapters (e.g. Ch. 7 on long pages) remain represented.
 */
export function sectionBands(slide: Slide, height: number, maxSections = 16): SectionBand[] {
  const visible = slide.components.filter(isVisible);
  const allHeadings = visible
    .filter((c) => layerRole(c) === "heading")
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const meaningful = allHeadings.filter(isMeaningfulHeading);
  const pool = meaningful.length > 0 ? meaningful : allHeadings;

  // Deduplicate headings sitting on the same horizontal row, preferring the largest font.
  const deduped: SlideComponent[] = [];
  for (const h of pool) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(h.y - prev.y) <= 4) {
      if ((h.fontSize ?? 0) > (prev.fontSize ?? 0)) {
        deduped[deduped.length - 1] = h;
      }
      continue;
    }
    deduped.push(h);
  }

  let starts = deduped;
  if (!starts.length && visible.length) {
    starts = [visible[0]!];
  } else if (starts.length > maxSections) {
    // Prefer major headings (top font sizes / H1-H2), always keeping first & last, then sample across full height.
    const fontSizes = [...new Set(starts.map((c) => c.fontSize ?? 0))].sort((a, b) => b - a);
    const majorThreshold = fontSizes.length > 1 ? fontSizes[Math.min(1, fontSizes.length - 1)]! : 0;
    const major = starts.filter((c) => (c.fontSize ?? 0) >= majorThreshold || /^h[12]\b/i.test(c.name));
    const candidates = major.length >= 2 && major.length <= maxSections ? major : starts;
    if (candidates.length <= maxSections) {
      starts = candidates;
    } else {
      const picked: SlideComponent[] = [];
      for (let i = 0; i < maxSections; i++) {
        const idx = Math.round((i * (candidates.length - 1)) / Math.max(1, maxSections - 1));
        const item = candidates[idx];
        if (item && !picked.includes(item)) picked.push(item);
      }
      starts = picked;
    }
  }

  return starts.map((c, i) => ({
    id: c.id,
    label: cleanLabel(c),
    y: c.y,
    endY: starts[i + 1]?.y ?? Math.max(c.y + c.height, height),
  }));
}

export function selectionDetails(c: SlideComponent) {
  const { id, kind, groupId, x, y, w, h } = landmark(c);
  const a = componentAction(c);
  const action =
    a?.kind === "link"
      ? { kind: a.kind, href: a.href.slice(0, 200) }
      : a?.kind === "scroll"
        ? { kind: a.kind, targetAnchor: a.targetAnchor.slice(0, 80) }
        : a?.kind === "tab"
          ? { kind: a.kind, tabId: a.tabId, active: a.active }
          : a?.kind === "toggle"
            ? { kind: a.kind, open: a.open }
            : a?.kind === "slide"
              ? a
              : a
                ? { kind: a.kind }
                : null;
  return {
    id,
    kind,
    ...(groupId ? { groupId } : {}),
    bounds: { x, y, w, h },
    text: (c.text ?? c.placeholder ?? "").slice(0, 160),
    action,
  };
}

function normalizeColor(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "transparent" || lower === "none" || lower === "inherit" || lower === "initial") return null;
  if (/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(?:\.0+)?\s*\)$/.test(lower)) return null;
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(lower)) {
    if (lower.length === 4) {
      return `#${lower[1]}${lower[1]}${lower[2]}${lower[2]}${lower[3]}${lower[3]}`;
    }
    if (lower.length === 9 && lower.endsWith("00")) return null;
    return lower;
  }
  if (lower.startsWith("rgb(") || lower.startsWith("rgba(") || lower.startsWith("hsl(") || lower.startsWith("hsla(")) {
    return lower.replace(/\s+/g, " ");
  }
  if (lower.startsWith("linear-gradient(") || lower.startsWith("radial-gradient(")) {
    // Extract first solid hex/rgb stop from a gradient so tokens stay compact.
    const hexMatch = lower.match(/#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/);
    if (hexMatch) return normalizeColor(hexMatch[0]);
    return null;
  }
  return null;
}

function isNeutralColor(color: string): boolean {
  const hex = color.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const r = parseInt(hex[1]!.slice(0, 2), 16);
    const g = parseInt(hex[1]!.slice(2, 4), 16);
    const b = parseInt(hex[1]!.slice(4, 6), 16);
    const spread = Math.max(r, g, b) - Math.min(r, g, b);
    return spread <= 18;
  }
  const rgb = color.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (rgb) {
    const r = Number(rgb[1]);
    const g = Number(rgb[2]);
    const b = Number(rgb[3]);
    return Math.max(r, g, b) - Math.min(r, g, b) <= 18;
  }
  return false;
}

function topKeys(counts: Map<string, number>, max: number): string[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([key]) => key);
}

function cleanFontFamily(raw: string | undefined): string | null {
  if (!raw) return null;
  const primary = raw
    .split(",")[0]
    ?.trim()
    .replace(/^['"]+|['"]+$/g, "")
    .trim();
  return primary ? primary.slice(0, 60) : null;
}

function pickPrimaryFont(layers: SlideComponent[]): FontToken | undefined {
  const counts = new Map<string, { count: number; token: FontToken }>();
  for (const c of layers) {
    if (c.type !== "text" && c.type !== "input") continue;
    const family = cleanFontFamily(c.fontFamily);
    const size = c.fontSize;
    if (!family && !size) continue;
    const resolvedFamily = family ?? "sans-serif";
    const resolvedSize = Math.round(size ?? 16);
    const weight = c.fontWeight;
    const key = `${resolvedFamily}|${resolvedSize}|${weight ?? ""}`;
    const prev = counts.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      counts.set(key, {
        count: 1,
        token: {
          family: resolvedFamily,
          size: resolvedSize,
          ...(weight ? { weight } : {}),
        },
      });
    }
  }
  const best = [...counts.values()].sort((a, b) => b.count - a.count || b.token.size - a.token.size)[0];
  return best?.token;
}

function extractCssVarsFromText(source: string | undefined): Record<string, string> {
  if (!source) return {};
  const vars: Record<string, string> = {};
  const regex = /(--[a-z0-9_-]{2,40})\s*:\s*([^;{}\n]{1,64})/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source)) !== null) {
    const name = match[1]!.trim();
    const value = match[2]!.trim();
    if (!value || value.includes("url(") || value.startsWith("data:")) continue;
    if (!(name in vars)) {
      vars[name] = value;
      if (Object.keys(vars).length >= 8) break;
    }
  }
  return vars;
}

/** Extract compact palette, typography, and CSS variable tokens from a slide. */
export function extractDesignTokens(deck: Deck, slide: Slide): DesignTokens {
  const visible = slide.components.filter(isVisible);
  const bgCounts = new Map<string, number>();
  const accentCounts = new Map<string, number>();
  const textCounts = new Map<string, number>();

  const slideBg = normalizeColor(slide.background);
  if (slideBg) bgCounts.set(slideBg, (bgCounts.get(slideBg) ?? 0) + 10);

  const headings: SlideComponent[] = [];
  const bodyTexts: SlideComponent[] = [];

  for (const c of visible) {
    const role = layerRole(c);
    const bg = normalizeColor(c.background);
    const color = normalizeColor(c.color);
    const borderColor = normalizeColor(c.borderColor);
    const strokeColor = normalizeColor(c.strokeColor);

    if (bg) {
      if (role === "button" || role === "tab" || (c.interaction && !isNeutralColor(bg))) {
        accentCounts.set(bg, (accentCounts.get(bg) ?? 0) + 3);
      } else {
        bgCounts.set(bg, (bgCounts.get(bg) ?? 0) + 1);
        if (!isNeutralColor(bg)) {
          accentCounts.set(bg, (accentCounts.get(bg) ?? 0) + 1);
        }
      }
    }
    if (borderColor && !isNeutralColor(borderColor)) {
      accentCounts.set(borderColor, (accentCounts.get(borderColor) ?? 0) + 1);
    }
    if (strokeColor) {
      accentCounts.set(strokeColor, (accentCounts.get(strokeColor) ?? 0) + 2);
    }
    if (color && (c.type === "text" || c.type === "input")) {
      textCounts.set(color, (textCounts.get(color) ?? 0) + 1);
      if ((role === "link" || role === "button") && !isNeutralColor(color)) {
        accentCounts.set(color, (accentCounts.get(color) ?? 0) + 2);
      }
    }

    if (c.type === "text") {
      if (role === "heading") {
        headings.push(c);
      } else if ((c.text?.trim().length ?? 0) >= 4) {
        bodyTexts.push(c);
      }
    }
  }

  const backgrounds = topKeys(bgCounts, 5);
  const accents = topKeys(accentCounts, 5);
  const textColors = topKeys(textCounts, 5);
  const headingFont = pickPrimaryFont(headings);
  const bodyFont = pickPrimaryFont(bodyTexts);

  const extractedVars = {
    ...extractCssVarsFromText(deck.fontCss),
    ...extractCssVarsFromText(deck.rawHtml),
  };

  let cssVars: Record<string, string> | undefined;
  if (Object.keys(extractedVars).length > 0) {
    cssVars = extractedVars;
  } else {
    const inferred: Record<string, string> = {};
    if (backgrounds[0]) inferred["--canvas-bg"] = backgrounds[0];
    if (backgrounds[1]) inferred["--canvas-surface"] = backgrounds[1];
    if (accents[0]) inferred["--canvas-accent"] = accents[0];
    if (textColors[0]) inferred["--canvas-text"] = textColors[0];
    if (headingFont) inferred["--canvas-font-heading"] = `${headingFont.family} ${headingFont.size}px`;
    if (bodyFont) inferred["--canvas-font-body"] = `${bodyFont.family} ${bodyFont.size}px`;
    if (Object.keys(inferred).length > 0) cssVars = inferred;
  }

  return {
    backgrounds,
    accents,
    textColors,
    ...(headingFont ? { headingFont } : {}),
    ...(bodyFont ? { bodyFont } : {}),
    ...(cssVars ? { cssVars } : {}),
  };
}

/** Detect top 3–5 open vertical whitespace bands where new blocks fit without overlap. */
export function detectFreeSlots(slide: Slide, height: number, width: number, maxSlots = 5): FreeSlot[] {
  const visible = slide.components.filter(isVisible);
  const intervals: Array<{ start: number; end: number }> = [];

  for (const c of visible) {
    if (c.width <= 0 || c.height <= 0) continue;
    // Ignore full-page backdrop containers so real vertical gaps between sections are visible.
    const isFullPageBackdrop =
      c.type === "container" &&
      !c.text?.trim() &&
      c.width >= width * 0.85 &&
      c.height >= height * 0.75;
    if (isFullPageBackdrop) continue;

    const start = Math.max(0, Math.round(c.y));
    const end = Math.max(start, Math.round(c.y + c.height));
    intervals.push({ start, end });
  }

  if (intervals.length === 0) {
    return height >= 24 ? [{ y: 0, height: Math.round(height) }] : [];
  }

  intervals.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [intervals[0]!];
  for (let i = 1; i < intervals.length; i++) {
    const curr = intervals[i]!;
    const last = merged[merged.length - 1]!;
    if (curr.start <= last.end) {
      last.end = Math.max(last.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }

  const gaps: FreeSlot[] = [];
  if (merged[0]!.start >= 24) {
    gaps.push({ y: 0, height: merged[0]!.start });
  }
  for (let i = 0; i < merged.length - 1; i++) {
    const gapStart = merged[i]!.end;
    const gapHeight = merged[i + 1]!.start - gapStart;
    if (gapHeight >= 24) {
      gaps.push({ y: gapStart, height: gapHeight });
    }
  }
  const trailingStart = merged[merged.length - 1]!.end;
  if (height - trailingStart >= 24) {
    gaps.push({ y: trailingStart, height: Math.round(height - trailingStart) });
  }

  return gaps
    .sort((a, b) => b.height - a.height || a.y - b.y)
    .slice(0, maxSlots)
    .sort((a, b) => a.y - b.y);
}

function isDecorativeOrTinyNoise(c: SlideComponent): boolean {
  const role = layerRole(c);
  const label = cleanLabel(c);
  const hasAction = Boolean(c.interaction || c.href || c.controlMeta || c.type === "input");

  // Tiny decorative dot, divider line, or spacer without text/interaction.
  if (!hasAction && !c.text?.trim() && c.type !== "image") {
    if (c.width * c.height < 400 || Math.min(c.width, c.height) <= 6) {
      return true;
    }
  }

  // Single-character or punctuation-only nav/icon link (e.g. "a", "×", "•", "→").
  if ((role === "link" || c.type === "text") && label.length <= 1) {
    return true;
  }
  if (role === "link" && c.width <= 24 && c.height <= 24 && label.length <= 2) {
    return true;
  }
  return false;
}

function headerNavLinkNoiseSet(visible: SlideComponent[]): Set<string> {
  // Detect repeated top-nav link clusters (4+ short links on the top strip) and keep only 2 representatives.
  const topNavLinks = visible
    .filter((c) => c.y < 110 && c.height <= 48 && layerRole(c) === "link")
    .sort((a, b) => a.y - b.y || a.x - b.x);
  if (topNavLinks.length < 4) return new Set();

  const suppressed = new Set<string>();
  const kept = new Set<string>([topNavLinks[0]!.id, topNavLinks[topNavLinks.length - 1]!.id]);
  for (const link of topNavLinks) {
    if (!kept.has(link.id)) suppressed.add(link.id);
  }
  return suppressed;
}

function overlapsViewport(c: SlideComponent, viewport: CanvasViewport): boolean {
  return c.y + Math.max(1, c.height) >= viewport.yStart && c.y <= viewport.yEnd;
}

function centerDistance(a: SlideComponent, b: SlideComponent): number {
  const ax = a.x + a.width / 2;
  const ay = a.y + a.height / 2;
  const bx = b.x + b.width / 2;
  const by = b.y + b.height / 2;
  return Math.hypot(ax - bx, ay - by);
}

function componentImportanceRank(c: SlideComponent): number {
  const role = layerRole(c);
  if (role === "heading") return 0;
  if (["button", "tab", "disclosure", "control", "table"].includes(role)) return 1;
  if (role === "link") return 2;
  if (c.type === "text" && (c.text?.trim().length ?? 0) >= 8) return 3;
  if (c.type === "image") return 4;
  return 5;
}

/**
 * Build a balanced, viewport-, selection-, and design-token-aware canvas outline.
 * Eliminates top-of-page bias and nav-link noise so long multi-chapter pages
 * always expose every chapter heading, active viewport elements, and selection context.
 */
export function buildCanvasOutline(deck: Deck, options: CanvasOutlineOptions = {}): CanvasOutline {
  const slideIndex = Math.max(0, Math.min(options.slideIndex ?? 0, deck.slides.length - 1));
  const slide = deck.slides[slideIndex]!;
  const { width, height } = slideSize(deck, slide);
  const layoutState: LayoutState = options.layoutState ?? deck.layoutState ?? "ready";
  const limit = Math.max(4, options.limit ?? 28);
  const viewport = options.viewport;
  const visible = slide.components.filter(isVisible);
  const designTokens = extractDesignTokens(deck, slide);

  // While browser flattening is still running, never advertise pre-flatten server-parser IDs.
  if (layoutState === "provisional") {
    return {
      slideIndex,
      width,
      height,
      layoutState,
      ...(viewport ? { viewport } : {}),
      sections: [],
      landmarks: [],
      interactive: [],
      designTokens,
      freeSlots: [],
      visibleCount: visible.length,
      omittedCount: visible.length,
      truncated: visible.length > 0,
    };
  }

  const sections = sectionBands(slide, height, Math.min(16, limit));
  const freeSlots = detectFreeSlots(slide, height, width, 5);
  const byId = new Map(visible.map((c) => [c.id, c]));
  const suppressedNav = headerNavLinkNoiseSet(visible);
  const isSignal = (c: SlideComponent) => !isDecorativeOrTinyNoise(c) && !suppressedNav.has(c.id);

  const picked: SlideComponent[] = [];
  const pickedIds = new Set<string>();
  const add = (c: SlideComponent | undefined): boolean => {
    if (!c || pickedIds.has(c.id) || picked.length >= limit) return false;
    pickedIds.add(c.id);
    picked.push(c);
    return true;
  };

  // Tier 1: Selected elements (preserving order) + nearest 4–6 spatial neighbors.
  const selectedIds = options.selectedIds ?? [];
  const selectedComponents: SlideComponent[] = [];
  for (const id of selectedIds) {
    const comp = byId.get(id);
    if (comp) {
      add(comp);
      selectedComponents.push(comp);
    }
  }
  if (selectedComponents.length > 0 && picked.length < limit) {
    const anchor = selectedComponents[selectedComponents.length - 1]!;
    const neighborBudget = Math.min(5, Math.max(0, limit - picked.length));
    const neighbors = visible
      .filter((c) => !pickedIds.has(c.id) && isSignal(c))
      .map((c) => ({ c, dist: centerDistance(anchor, c) }))
      .sort((a, b) => a.dist - b.dist || a.c.y - b.c.y)
      .slice(0, neighborBudget);
    for (const { c } of neighbors) add(c);
  }

  // Tier 2: ALL major section headings across the entire document (guarantees Ch. 7+ never dropped).
  for (const band of sections) {
    add(byId.get(band.id));
  }

  // Tier 3: Key interactive & body elements inside the current viewport.
  if (viewport && picked.length < limit) {
    const inView = visible
      .filter((c) => !pickedIds.has(c.id) && isSignal(c) && overlapsViewport(c, viewport))
      .sort((a, b) => componentImportanceRank(a) - componentImportanceRank(b) || a.y - b.y || a.x - b.x);
    const viewportBudget = Math.min(inView.length, Math.max(6, Math.ceil((limit - picked.length) * 0.65)));
    for (const c of inView.slice(0, viewportBudget)) {
      add(c);
    }
  }

  // Tier 4: Remaining high-signal landmarks distributed across document vertical bands (no top bias).
  if (picked.length < limit) {
    const remainingPool = visible.filter((c) => !pickedIds.has(c.id) && isSignal(c));
    const bandCount = Math.max(1, Math.min(8, sections.length || 4));
    const bandHeight = Math.max(1, height / bandCount);
    const buckets: SlideComponent[][] = Array.from({ length: bandCount }, () => []);
    for (const c of remainingPool) {
      const idx = Math.max(0, Math.min(bandCount - 1, Math.floor(Math.max(0, c.y) / bandHeight)));
      buckets[idx]!.push(c);
    }
    for (const bucket of buckets) {
      bucket.sort((a, b) => componentImportanceRank(a) - componentImportanceRank(b) || a.y - b.y || a.x - b.x);
    }
    let progressed = true;
    while (picked.length < limit && progressed) {
      progressed = false;
      for (const bucket of buckets) {
        if (picked.length >= limit) break;
        const next = bucket.shift();
        if (next && add(next)) progressed = true;
      }
    }
  }

  // Fallback for tiny synthetic decks where every layer was filtered as noise.
  if (picked.length === 0 && visible.length > 0) {
    for (const c of visible.slice(0, limit)) add(c);
  }

  const landmarks = picked.map(landmark);

  // Interactive list: prioritize viewport & selected interactive elements, skip single-char noise when better exist.
  const allInteractive = visible.filter((c) => c.interaction || c.href || c.controlMeta || c.type === "input");
  const signalInteractive = allInteractive.filter((c) => !isDecorativeOrTinyNoise(c));
  const interactivePool = signalInteractive.length > 0 ? signalInteractive : allInteractive;
  const selectedSet = new Set(selectedIds);
  const interactive = [...interactivePool]
    .sort((a, b) => {
      const aPri = selectedSet.has(a.id) ? 0 : viewport && overlapsViewport(a, viewport) ? 1 : 2;
      const bPri = selectedSet.has(b.id) ? 0 : viewport && overlapsViewport(b, viewport) ? 1 : 2;
      return aPri - bPri || a.y - b.y || a.x - b.x;
    })
    .slice(0, Math.min(12, limit))
    .map((c) => ({
      id: c.id,
      action: componentAction(c)?.kind ?? c.controlMeta?.controlKind ?? "input",
    }));

  const omittedCount = Math.max(0, visible.length - landmarks.length);
  return {
    slideIndex,
    width,
    height,
    layoutState,
    ...(viewport ? { viewport } : {}),
    sections,
    landmarks,
    interactive,
    designTokens,
    freeSlots,
    visibleCount: visible.length,
    omittedCount,
    truncated: omittedCount > 0,
  };
}

/** Share the same measured landmarks between the live app and the outline resource. */
export function pageOutline(
  deck: Deck,
  slideIndex: number,
  selection: string[] = [],
  limit = 36,
  options?: Omit<CanvasOutlineOptions, "slideIndex" | "selectedIds" | "limit">,
) {
  return buildCanvasOutline(deck, {
    ...options,
    slideIndex,
    selectedIds: selection,
    limit,
  });
}

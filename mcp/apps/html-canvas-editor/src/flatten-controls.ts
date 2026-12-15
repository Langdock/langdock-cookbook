import { linkFields, type InteractiveFields, type ControlMeta } from "./types.ts";

/**
 * Standalone form-control, disclosure (`<details>`), and hanging list-marker
 * helpers for the HTML canvas flattener.
 *
 * Pure, dependency-free helpers designed to be wired into `src/flatten.ts`:
 *   - `isInsideClosedDetails`: detects elements hidden inside a closed `<details>`
 *     ancestor (keeping the first direct `<summary>` child visible per HTML spec).
 *   - `describeFormControl`: extracts visual state and display text for `<input>`,
 *     `<textarea>`, `<progress>`, and `<meter>` elements.
 *   - `computeHangingListMarker`: computes a hanging-indent marker box positioned
 *     strictly to the left of `<li>` line-1 text without overlapping it.
 */

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
  right?: number;
  bottom?: number;
}

export type FormControlKind =
  | "text-input"
  | "textarea"
  | "button"
  | "checkbox"
  | "radio"
  | "range"
  | "color"
  | "file"
  | "progress"
  | "meter";

export type MeterState = "optimal" | "suboptimal" | "critical";

export interface FormControlDescriptor {
  kind: FormControlKind;
  tag: "INPUT" | "TEXTAREA" | "PROGRESS" | "METER";
  inputType?: string;
  displayText: string;
  isPlaceholder: boolean;
  multiline: boolean;
  disabled: boolean;
  readOnly: boolean;
  checked?: boolean;
  ratio?: number | null;
  indeterminate?: boolean;
  meterState?: MeterState;
  swatchColor?: string;
  accentColor?: string | null;
}

export interface HangingListMarkerOptions {
  lineHeight?: number;
  gap?: number;
  minLeft?: number;
  paddingLeft?: number;
  paddingTop?: number;
}

export interface HangingListMarkerBox {
  left: number;
  top: number;
  width: number;
  height: number;
  textAlign: "left" | "right";
  text: string;
}

const BUTTON_INPUT_TYPES = new Set(["submit", "reset", "button"]);

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function readAttr(el: Element, name: string): string | null {
  if (typeof el.getAttribute === "function") {
    return el.getAttribute(name);
  }
  return null;
}

function hasAttr(el: Element, name: string): boolean {
  if (typeof el.hasAttribute === "function") {
    return el.hasAttribute(name);
  }
  return readAttr(el, name) !== null;
}

function parseFiniteAttr(el: Element, name: string): number | null {
  const raw = readAttr(el, name);
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveAccentColor(style: CSSStyleDeclaration | null | undefined): string | null {
  const raw = (style?.accentColor || "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === "auto" || lower === "transparent" || lower === "rgba(0, 0, 0, 0)") {
    return null;
  }
  return raw;
}

function isDetailsOpen(details: Element): boolean {
  const openProp = (details as Partial<HTMLDetailsElement>).open;
  if (typeof openProp === "boolean") return openProp;
  return hasAttr(details, "open");
}

function findFirstDirectSummary(details: Element): Element | null {
  const children = details.children;
  if (!children) return null;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child && (child.tagName || "").toUpperCase() === "SUMMARY") {
      return child;
    }
  }
  return null;
}

/**
 * Return `true` when `el` is hidden because any ancestor `<details>` is closed
 * and `el` is not part of that `<details>`'s first direct `<summary>` child.
 *
 * Follows the HTML Living Standard disclosure rule:
 * - Open `<details>` reveals all children (unless a higher ancestor `<details>` is closed).
 * - Closed `<details>` reveals ONLY its first direct `<summary>` child (and descendants).
 * - Additional `<summary>` siblings or nested `<summary>` inside wrappers remain hidden.
 */
export function isInsideClosedDetails(node: Node | null | undefined): boolean {
  if (!node) return false;
  let current: Node | null = node;
  let prev: Node | null = null;
  let guard = 0;

  while (current && guard < 256) {
    guard += 1;
    const curIsEl = current.nodeType === 1 || (current.nodeType == null && typeof (current as Element).tagName === "string");
    if (
      curIsEl &&
      ((current as Element).tagName || "").toUpperCase() === "DETAILS" &&
      !isDetailsOpen(current as Element)
    ) {
      if (prev === null) return false;
      const prevIsEl = prev.nodeType === 1 || (prev.nodeType == null && typeof (prev as Element).tagName === "string");
      if (prevIsEl && ((prev as Element).tagName || "").toUpperCase() === "SUMMARY") {
        const firstSummary = findFirstDirectSummary(current as Element);
        if (prev === firstSummary) {
          prev = current;
          current = current.parentElement;
          continue;
        }
      }
      return true;
    }
    prev = current;
    current = current.parentElement;
  }

  return false;
}

function evaluateMeterState(
  value: number,
  low: number,
  high: number,
  optimum: number,
): MeterState {
  if (optimum < low) {
    if (value <= low) return "optimal";
    if (value <= high) return "suboptimal";
    return "critical";
  }
  if (optimum > high) {
    if (value >= high) return "optimal";
    if (value >= low) return "suboptimal";
    return "critical";
  }
  return value >= low && value <= high ? "optimal" : "suboptimal";
}

function describeInputControl(
  el: Element,
  style: CSSStyleDeclaration | null | undefined,
): FormControlDescriptor | null {
  const inp = el as Partial<HTMLInputElement>;
  const rawType = (readAttr(el, "type") || inp.type || "text").trim().toLowerCase();
  if (rawType === "hidden") return null;

  const disabled = Boolean(inp.disabled) || hasAttr(el, "disabled");
  const readOnly = Boolean(inp.readOnly) || hasAttr(el, "readonly");
  const accentColor = resolveAccentColor(style);

  if (rawType === "checkbox" || rawType === "radio") {
    const checked =
      typeof inp.checked === "boolean" ? inp.checked : hasAttr(el, "checked");
    return {
      kind: rawType,
      tag: "INPUT",
      inputType: rawType,
      displayText: "",
      isPlaceholder: false,
      multiline: false,
      disabled,
      readOnly,
      checked,
      accentColor,
    };
  }

  if (rawType === "range") {
    const minAttr = parseFiniteAttr(el, "min");
    const maxAttr = parseFiniteAttr(el, "max");
    const min = minAttr ?? (inp.min !== undefined && inp.min !== "" && Number.isFinite(Number(inp.min)) ? Number(inp.min) : 0);
    const parsedMax = maxAttr ?? (inp.max !== undefined && inp.max !== "" && Number.isFinite(Number(inp.max)) ? Number(inp.max) : 100);
    const max = parsedMax > min ? parsedMax : min + 100;

    const rawValue = inp.value ?? readAttr(el, "value") ?? "";
    const numericValue = rawValue !== "" && Number.isFinite(Number(rawValue))
      ? Number(rawValue)
      : (min + max) / 2;
    const clampedValue = clamp(numericValue, min, max);
    const ratio = max > min ? round2(clamp((clampedValue - min) / (max - min), 0, 1)) : 0;

    return {
      kind: "range",
      tag: "INPUT",
      inputType: "range",
      displayText: String(clampedValue),
      isPlaceholder: false,
      multiline: false,
      disabled,
      readOnly,
      ratio,
      accentColor,
    };
  }

  if (rawType === "color") {
    const rawVal = (inp.value || readAttr(el, "value") || "#000000").trim();
    const swatchColor = rawVal || "#000000";
    return {
      kind: "color",
      tag: "INPUT",
      inputType: "color",
      displayText: swatchColor,
      isPlaceholder: false,
      multiline: false,
      disabled,
      readOnly,
      swatchColor,
      accentColor,
    };
  }

  if (rawType === "file") {
    const files = inp.files;
    let displayText = "No file chosen";
    if (files && files.length === 1 && files[0]?.name) {
      displayText = files[0].name;
    } else if (files && files.length > 1) {
      displayText = `${files.length} files`;
    } else if (inp.value) {
      displayText = inp.value.replace(/^.*[/\\]/, "") || "No file chosen";
    }
    return {
      kind: "file",
      tag: "INPUT",
      inputType: "file",
      displayText,
      isPlaceholder: !files?.length && !inp.value,
      multiline: false,
      disabled,
      readOnly,
      accentColor,
    };
  }

  if (BUTTON_INPUT_TYPES.has(rawType)) {
    const explicitVal = (inp.value ?? readAttr(el, "value") ?? "").trim();
    const fallback = rawType === "submit" ? "Submit" : rawType === "reset" ? "Reset" : "";
    return {
      kind: "button",
      tag: "INPUT",
      inputType: rawType,
      displayText: explicitVal || fallback,
      isPlaceholder: false,
      multiline: false,
      disabled,
      readOnly,
      accentColor,
    };
  }

  const rawValue = inp.value ?? readAttr(el, "value") ?? "";
  const placeholder = (inp.placeholder ?? readAttr(el, "placeholder") ?? "").trim();

  if (rawType === "password") {
    if (rawValue.length > 0) {
      return {
        kind: "text-input",
        tag: "INPUT",
        inputType: "password",
        displayText: "•".repeat(rawValue.length),
        isPlaceholder: false,
        multiline: false,
        disabled,
        readOnly,
        accentColor,
      };
    }
    return {
      kind: "text-input",
      tag: "INPUT",
      inputType: "password",
      displayText: placeholder,
      isPlaceholder: placeholder.length > 0,
      multiline: false,
      disabled,
      readOnly,
      accentColor,
    };
  }

  const trimmedVal = rawValue.trim();
  const isPlaceholder = trimmedVal.length === 0 && placeholder.length > 0;
  return {
    kind: "text-input",
    tag: "INPUT",
    inputType: rawType,
    displayText: trimmedVal.length > 0 ? rawValue : placeholder,
    isPlaceholder,
    multiline: false,
    disabled,
    readOnly,
    accentColor,
  };
}

function describeTextareaControl(
  el: Element,
  style: CSSStyleDeclaration | null | undefined,
): FormControlDescriptor {
  const ta = el as Partial<HTMLTextAreaElement>;
  const rawValue = typeof ta.value === "string" ? ta.value : (el.textContent ?? "");
  const placeholder = (ta.placeholder ?? readAttr(el, "placeholder") ?? "").trim();
  const hasValue = rawValue.trim().length > 0;
  return {
    kind: "textarea",
    tag: "TEXTAREA",
    displayText: hasValue ? rawValue : placeholder,
    isPlaceholder: !hasValue && placeholder.length > 0,
    multiline: true,
    disabled: Boolean(ta.disabled) || hasAttr(el, "disabled"),
    readOnly: Boolean(ta.readOnly) || hasAttr(el, "readonly"),
    accentColor: resolveAccentColor(style),
  };
}

function describeProgressControl(
  el: Element,
  style: CSSStyleDeclaration | null | undefined,
): FormControlDescriptor {
  const prog = el as Partial<HTMLProgressElement>;
  const maxAttr = parseFiniteAttr(el, "max");
  const rawMax = maxAttr ?? (typeof prog.max === "number" && Number.isFinite(prog.max) ? prog.max : 1);
  const max = rawMax > 0 ? rawMax : 1;

  const valueAttr = parseFiniteAttr(el, "value");
  const hasValueAttr = hasAttr(el, "value");
  const determinate =
    valueAttr !== null ||
    (!hasValueAttr &&
      typeof prog.position === "number" &&
      Number.isFinite(prog.position) &&
      prog.position >= 0);

  let ratio: number | null = null;
  if (determinate) {
    const val = valueAttr !== null ? valueAttr : typeof prog.value === "number" ? prog.value : 0;
    ratio = round2(clamp(val / max, 0, 1));
  }

  return {
    kind: "progress",
    tag: "PROGRESS",
    displayText: ratio !== null ? `${Math.round(ratio * 100)}%` : "",
    isPlaceholder: false,
    multiline: false,
    disabled: false,
    readOnly: true,
    ratio,
    indeterminate: ratio === null,
    accentColor: resolveAccentColor(style),
  };
}

function describeMeterControl(
  el: Element,
  style: CSSStyleDeclaration | null | undefined,
): FormControlDescriptor {
  const meter = el as Partial<HTMLMeterElement>;
  const min =
    parseFiniteAttr(el, "min") ??
    (typeof meter.min === "number" && Number.isFinite(meter.min) ? meter.min : 0);
  const rawMax =
    parseFiniteAttr(el, "max") ??
    (typeof meter.max === "number" && Number.isFinite(meter.max) ? meter.max : 1);
  const max = rawMax >= min ? rawMax : min;

  const rawValue =
    parseFiniteAttr(el, "value") ??
    (typeof meter.value === "number" && Number.isFinite(meter.value) ? meter.value : min);
  const value = clamp(rawValue, min, max);

  const rawLow =
    parseFiniteAttr(el, "low") ??
    (typeof meter.low === "number" && Number.isFinite(meter.low) ? meter.low : min);
  const low = clamp(rawLow, min, max);

  const rawHigh =
    parseFiniteAttr(el, "high") ??
    (typeof meter.high === "number" && Number.isFinite(meter.high) ? meter.high : max);
  const high = clamp(rawHigh, low, max);

  const rawOptimum =
    parseFiniteAttr(el, "optimum") ??
    (typeof meter.optimum === "number" && Number.isFinite(meter.optimum)
      ? meter.optimum
      : (min + max) / 2);
  const optimum = clamp(rawOptimum, min, max);

  const ratio = max > min ? round2(clamp((value - min) / (max - min), 0, 1)) : 0;
  const meterState = evaluateMeterState(value, low, high, optimum);

  return {
    kind: "meter",
    tag: "METER",
    displayText: `${Math.round(ratio * 100)}%`,
    isPlaceholder: false,
    multiline: false,
    disabled: false,
    readOnly: true,
    ratio,
    meterState,
    accentColor: resolveAccentColor(style),
  };
}

/**
 * Inspect `<input>`, `<textarea>`, `<progress>`, or `<meter>` and return a normalized
 * visual descriptor for canvas flattening. Returns `null` for `<input type="hidden">`
 * or unsupported element tags.
 */
export function describeFormControl(
  el: Element,
  style: CSSStyleDeclaration,
): FormControlDescriptor | null {
  const tag = (el?.tagName || "").toUpperCase();
  if (tag === "INPUT") return describeInputControl(el, style);
  if (tag === "TEXTAREA") return describeTextareaControl(el, style);
  if (tag === "PROGRESS") return describeProgressControl(el, style);
  if (tag === "METER") return describeMeterControl(el, style);
  return null;
}

/**
 * Compute a hanging-indent box for an outside list marker (`•`, `1.`, `12.`, `iv.`, etc.)
 * placed strictly to the left of `<li>` line-1 text without overlapping it.
 *
 * Right-aligning the marker box against `textLeft - gap` preserves a consistent visual
 * gutter for both single-glyph bullets and multi-digit ordered markers (`1.`, `10.`, `100.`).
 */
export function computeHangingListMarker(
  liRect: RectLike,
  textRect: RectLike | null,
  markerText: string,
  fontSize: number,
  opts: HangingListMarkerOptions = {},
): HangingListMarkerBox {
  const text = (markerText ?? "").trim();
  const safeFs = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 14;
  const lineHeight = opts.lineHeight && opts.lineHeight > 0 ? opts.lineHeight : 1.25;
  const height = round2(Math.max(safeFs * lineHeight, safeFs));

  const isSingleGlyph = [...text].length <= 1;
  const naturalWidth = isSingleGlyph
    ? Math.max(safeFs * 0.75, 10)
    : Math.max(safeFs * 0.9, [...text].length * safeFs * 0.65 + 4);

  const textLeft = textRect ? textRect.left : liRect.left + (opts.paddingLeft ?? 0);
  const top = round2(textRect ? textRect.top : liRect.top + (opts.paddingTop ?? 0));
  const desiredGap = opts.gap !== undefined && opts.gap >= 0 ? opts.gap : Math.max(4, round2(safeFs * 0.35));

  let width = round2(naturalWidth);
  let left = round2(textLeft - desiredGap - width);

  if (opts.minLeft !== undefined && Number.isFinite(opts.minLeft) && left < opts.minLeft) {
    left = round2(opts.minLeft);
    const availableSpace = textLeft - left;
    if (availableSpace > 1) {
      const effectiveGap = availableSpace > desiredGap + 6 ? desiredGap : Math.min(desiredGap, availableSpace * 0.25);
      width = round2(Math.max(1, Math.min(naturalWidth, availableSpace - effectiveGap)));
    } else {
      width = round2(Math.max(1, Math.min(naturalWidth, safeFs)));
    }
  }

  return {
    left,
    top,
    width,
    height,
    textAlign: "right",
    text,
  };
}

/** Inspect literals only. Handler source never enters the deck or a live event attribute. */
export function detectInteraction(
  tag: string,
  attrs: Record<string, string>,
  label: string,
  nearbyCode = "",
  group = "tabs",
): InteractiveFields {
  const handler = attrs.onclick || "";
  const controlled = attrs["aria-controls"] || attrs["data-target"] || "";
  const tab = attrs["data-tab-target"] || attrs["data-tab"] || controlled;
  if (
    tab &&
    (attrs.role === "tab" ||
      "data-tab" in attrs || "data-tab-target" in attrs ||
      attrs["data-toggle"] === "tab" ||
      ("aria-controls" in attrs && "aria-selected" in attrs))
  ) {
    return {
      interaction: {
        kind: "tab",
        tabGroup: attrs["data-tab-group"] || group,
        tabId: tab.replace(/^#/, ""),
        active: attrs["aria-selected"] === "true" || /\b(?:is-)?active\b/.test(attrs.class || ""),
        panelIds: [(controlled || tab).replace(/^#/, "")],
      },
    };
  }
  if (tag === "summary" || "aria-expanded" in attrs || "data-toggle" in attrs) {
    const targets = (controlled || attrs["data-toggle"] || "").trim().split(/\s+/).filter(Boolean);
    return {
      interaction: {
        kind: "toggle",
        open: attrs["aria-expanded"] === "true",
        targetIds: targets.map((id) => id.replace(/^#/, "")),
      },
    };
  }
  const explicit = attrs["data-clipboard-text"] ?? attrs["data-copy"];
  const literal = handler.match(/(?:clipboard\.writeText|\bcopy\w*)\s*\(\s*(["'`])([\s\S]*?)\1\s*\)/i)?.[2];
  if (
    explicit != null ||
    /clipboard\.writeText|\bcopy\w*\s*\(/i.test(handler) ||
    (/^copy\b/i.test(label) && nearbyCode)
  ) {
    const text = explicit || literal?.replace(/\\n/g, "\n") || nearbyCode;
    if (text) return { interaction: { kind: "copy", text } };
  }
  const hash =
    handler.match(/location\.hash\s*=\s*["']#?([^"']+)["']/)?.[1] ||
    handler.match(/(?:getElementById|querySelector)\(\s*["']#?([^"']+)["']\s*\)\s*\.scrollIntoView/)?.[1];
  const href =
    attrs["data-href"] ||
    attrs.formaction ||
    attrs.href ||
    handler.match(/(?:window\.open\s*\(|location(?:\.href)?\s*=)\s*["']([^"']+)["']/)?.[1] ||
    (hash ? "#" + hash : attrs["data-target"]);
  const link = linkFields(href, attrs.target || attrs.formtarget);
  if (link.href) return link;
  if (
    tag === "button" ||
    attrs.role === "button" ||
    handler ||
    (tag === "input" && BUTTON_INPUT_TYPES.has(attrs.type))
  ) {
    return { interaction: { kind: "button", actionLabel: attrs["aria-label"] || label || "Button" } };
  }
  return {};
}

export function nativeControl(el: Element): ControlMeta | undefined {
  if (!el.matches("input,textarea,select")) return;
  const input = el as HTMLInputElement;
  const common = {
    name: input.name,
    disabled: input.disabled,
    readOnly: input.readOnly,
    placeholder: input.placeholder,
  };
  if (el.matches("select")) {
    const options = [...(el as HTMLSelectElement).options];
    return {
      ...common,
      controlKind: "select",
      value: input.value,
      options: options.map((o) => o.label),
      optionValues: options.map((o) => o.value),
    };
  }
  if (el.matches("textarea")) return { ...common, controlKind: "textarea", value: input.value };
  if (BUTTON_INPUT_TYPES.has(input.type) || ["file", "hidden", "image"].includes(input.type)) return;
  const kind = input.type;
  if (kind === "password") return { ...common, controlKind: kind };
  if (kind === "checkbox" || kind === "radio")
    return { ...common, controlKind: kind, checked: input.checked, value: input.value };
  if (kind === "range" || kind === "color")
    return { ...common, controlKind: kind, value: input.value, min: input.min, max: input.max, step: input.step };
  return { ...common, controlKind: "text", value: input.value };
}

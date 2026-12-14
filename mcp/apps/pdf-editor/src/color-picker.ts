import { cssColorToHex, isTransparent } from "./color.ts";
import type { PdfDoc } from "./types.ts";

export const COLOR_PRESETS: readonly string[] = [
  "#111111",
  "#475569",
  "#64748b",
  "#94a3b8",
  "#cbd5e1",
  "#e2e8f0",
  "#f8fafc",
  "#ffffff",
  "#dc2626",
  "#ea580c",
  "#f59e0b",
  "#ffe066",
  "#15803d",
  "#0284c7",
  "#4469fc",
  "#7c3aed",
];

export type RgbColor = { r: number; g: number; b: number };
export type HsvColor = { h: number; s: number; v: number };

export function parseHexColor(value: string): string | null {
  const trimmed = value.trim();
  const raw = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (/^[0-9a-fA-F]{6}$/.test(raw)) {
    return `#${raw.toLowerCase()}`;
  }
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    const [a, b, c] = raw;
    return `#${a}${a}${b}${b}${c}${c}`.toLowerCase();
  }
  return null;
}

export function normalizeHexColor(value: string, fallback = "#000000"): string {
  return parseHexColor(value) ?? (parseHexColor(fallback) ?? "#000000");
}

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n)));
}

export function rgbToHex(r: number, g: number, b: number): string {
  const rr = clampByte(r).toString(16).padStart(2, "0");
  const gg = clampByte(g).toString(16).padStart(2, "0");
  const bb = clampByte(b).toString(16).padStart(2, "0");
  return `#${rr}${gg}${bb}`;
}

export function hexToRgb(hex: string): RgbColor {
  const normalized = parseHexColor(hex) ?? "#000000";
  return {
    r: parseInt(normalized.slice(1, 3), 16),
    g: parseInt(normalized.slice(3, 5), 16),
    b: parseInt(normalized.slice(5, 7), 16),
  };
}

export function hsvToRgb(h: number, s: number, v: number): RgbColor {
  const hh = ((Number.isFinite(h) ? h : 0) % 360 + 360) % 360;
  const ss = Math.max(0, Math.min(1, Number.isFinite(s) ? s : 0));
  const vv = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hh < 60) {
    r1 = c;
    g1 = x;
  } else if (hh < 120) {
    r1 = x;
    g1 = c;
  } else if (hh < 180) {
    g1 = c;
    b1 = x;
  } else if (hh < 240) {
    g1 = x;
    b1 = c;
  } else if (hh < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }
  return {
    r: clampByte((r1 + m) * 255),
    g: clampByte((g1 + m) * 255),
    b: clampByte((b1 + m) * 255),
  };
}

export function rgbToHsv(r: number, g: number, b: number): HsvColor {
  const rn = clampByte(r) / 255;
  const gn = clampByte(g) / 255;
  const bn = clampByte(b) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  let h = 0;
  if (delta > 0) {
    if (max === rn) {
      h = 60 * (((gn - bn) / delta) % 6);
    } else if (max === gn) {
      h = 60 * ((bn - rn) / delta + 2);
    } else {
      h = 60 * ((rn - gn) / delta + 4);
    }
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : delta / max;
  return { h, s, v: max };
}

export function hsvToHex(h: number, s: number, v: number): string {
  const { r, g, b } = hsvToRgb(h, s, v);
  return rgbToHex(r, g, b);
}

export function hexToHsv(hex: string): HsvColor {
  const { r, g, b } = hexToRgb(hex);
  return rgbToHsv(r, g, b);
}

function extractColorString(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || isTransparent(trimmed)) return null;
  const parsed = parseHexColor(trimmed);
  if (parsed) return parsed;
  if (/^rgba?\(/i.test(trimmed)) {
    return cssColorToHex(trimmed).toLowerCase();
  }
  return null;
}

function extractBorderColor(border: string | undefined): string | null {
  if (!border) return null;
  const hexMatch = border.match(/#[0-9a-fA-F]{3,6}\b/);
  if (hexMatch) return parseHexColor(hexMatch[0]);
  const rgbMatch = border.match(/rgba?\([^)]+\)/i);
  if (rgbMatch) return extractColorString(rgbMatch[0]);
  return null;
}

export function extractDocumentColors(doc: PdfDoc): string[] {
  const seen = new Set<string>();
  const add = (candidate: string | null | undefined) => {
    const hex = extractColorString(candidate);
    if (hex) seen.add(hex);
  };

  for (const page of doc.pages) {
    add(page.background);
    for (const comp of page.components) {
      add(comp.color);
      add(comp.background);
      add(extractBorderColor(comp.border));
    }
  }
  add(doc.watermark?.color);
  add(doc.headerFooter?.color);
  return [...seen];
}

// ---- Floating Popover UI ---------------------------------------------------

export type ColorControlOptions = {
  id?: string;
  value: string;
  ariaLabel?: string;
  compact?: boolean;
  swatches?: readonly string[];
  getDocumentColors?: () => string[];
  onInput?: (hex: string) => void;
  onChange?: (hex: string) => void;
  onEyedropper?: (applyHex: (hex: string) => void) => void;
  disabled?: boolean;
};

export type ColorControl = {
  element: HTMLElement;
  trigger: HTMLButtonElement;
  getValue: () => string;
  setValue: (hex: string, opts?: { emit?: boolean }) => void;
  open: () => void;
  close: () => void;
  destroy: () => void;
};

type ActivePopover = {
  popover: HTMLElement;
  trigger: HTMLButtonElement;
  close: (restoreFocus?: boolean) => void;
};

let activePopover: ActivePopover | null = null;

export function hasOpenColorPopover(): boolean {
  return activePopover !== null;
}

export function hasOpenColorPopoverInside(container: Element | null | undefined): boolean {
  return Boolean(activePopover && container && container.contains(activePopover.trigger));
}

export function closeActiveColorPopover(restoreFocus = false): void {
  activePopover?.close(restoreFocus);
}

const EYEDROPPER_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m2 22 1-1h3l9-9"/><path d="M3 21v-3l9-9"/><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"/></svg>`;

export function createColorControl(options: ColorControlOptions): ColorControl {
  let currentHex = normalizeHexColor(cssColorToHex(options.value || "#111111"), "#111111");
  let hsv: HsvColor = hexToHsv(currentHex);
  let lastCommittedHex = currentHex;

  const root = document.createElement("div");
  root.className = options.compact ? "color-control compact" : "color-control";

  const trigger = document.createElement("button");
  trigger.type = "button";
  if (options.id) trigger.id = options.id;
  trigger.className = options.compact ? "color-trigger compact" : "color-trigger";
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.setAttribute("aria-expanded", "false");
  if (options.ariaLabel) trigger.setAttribute("aria-label", options.ariaLabel);
  if (options.disabled) trigger.disabled = true;

  const swatchEl = document.createElement("span");
  swatchEl.className = "color-trigger-swatch";
  trigger.appendChild(swatchEl);

  const labelEl = document.createElement("span");
  labelEl.className = "color-trigger-hex";
  if (!options.compact) {
    trigger.appendChild(labelEl);
  }

  root.appendChild(trigger);

  const syncTrigger = () => {
    swatchEl.style.backgroundColor = currentHex;
    labelEl.textContent = currentHex;
    trigger.dataset.value = currentHex;
    trigger.title = options.ariaLabel ? `${options.ariaLabel}: ${currentHex}` : currentHex;
  };
  syncTrigger();

  let syncPopoverUI: (() => void) | null = null;

  const commitIfDirty = () => {
    if (currentHex !== lastCommittedHex) {
      lastCommittedHex = currentHex;
      options.onChange?.(currentHex);
    }
  };

  const applyInternal = (nextHex: string, mode: "preview" | "commit", keepHsv = false) => {
    const normalized = normalizeHexColor(nextHex, currentHex);
    currentHex = normalized;
    if (!keepHsv) {
      hsv = hexToHsv(normalized);
    }
    syncTrigger();
    syncPopoverUI?.();
    if (mode === "preview") {
      options.onInput?.(normalized);
    } else {
      options.onInput?.(normalized);
      lastCommittedHex = normalized;
      options.onChange?.(normalized);
    }
  };

  const close = (restoreFocus = false) => {
    if (!activePopover || activePopover.trigger !== trigger) return;
    const { popover } = activePopover;
    commitIfDirty();
    activePopover = null;
    syncPopoverUI = null;
    popover.remove();
    trigger.setAttribute("aria-expanded", "false");
    window.removeEventListener("pointerdown", onWindowPointerDown, true);
    window.removeEventListener("keydown", onWindowKeyDown, true);
    window.removeEventListener("resize", reposition);
    window.removeEventListener("scroll", reposition, true);
    if (restoreFocus && trigger.isConnected) {
      trigger.focus();
    }
  };

  let currentPopover: HTMLElement | null = null;

  const reposition = () => {
    if (!currentPopover || !trigger.isConnected) {
      close(false);
      return;
    }
    const tr = trigger.getBoundingClientRect();
    const pr = currentPopover.getBoundingClientRect();
    const margin = 8;
    const popW = pr.width || 236;
    const popH = pr.height || 300;
    let left = tr.left;
    if (left + popW > window.innerWidth - margin) {
      left = tr.right - popW;
    }
    left = Math.max(margin, Math.min(window.innerWidth - popW - margin, left));

    let top = tr.bottom + 6;
    if (top + popH > window.innerHeight - margin && tr.top - 6 - popH >= margin) {
      top = tr.top - 6 - popH;
    }
    top = Math.max(margin, Math.min(window.innerHeight - popH - margin, top));

    currentPopover.style.left = `${Math.round(left)}px`;
    currentPopover.style.top = `${Math.round(top)}px`;
  };

  const onWindowPointerDown = (event: PointerEvent) => {
    if (!currentPopover) return;
    const target = event.target as Node | null;
    if (!target) return;
    if (currentPopover.contains(target) || trigger.contains(target)) return;
    close(false);
  };

  const onWindowKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  };

  const open = () => {
    if (trigger.disabled) return;
    if (activePopover?.trigger === trigger) {
      close(false);
      return;
    }
    closeActiveColorPopover(false);

    hsv = hexToHsv(currentHex);
    lastCommittedHex = currentHex;

    const popover = document.createElement("div");
    popover.className = "color-popover";
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", options.ariaLabel ? `${options.ariaLabel} picker` : "Color picker");
    currentPopover = popover;

    // 1. 2D Saturation / Value square
    const svBox = document.createElement("div");
    svBox.className = "color-sv";
    svBox.tabIndex = 0;
    svBox.setAttribute("aria-label", "Saturation and brightness");
    const svSat = document.createElement("div");
    svSat.className = "color-sv-sat";
    const svVal = document.createElement("div");
    svVal.className = "color-sv-val";
    const svThumb = document.createElement("div");
    svThumb.className = "color-sv-thumb";
    svBox.append(svSat, svVal, svThumb);

    // 2. Hue slider bar
    const hueTrack = document.createElement("div");
    hueTrack.className = "color-hue";
    hueTrack.tabIndex = 0;
    hueTrack.setAttribute("role", "slider");
    hueTrack.setAttribute("aria-label", "Hue");
    hueTrack.setAttribute("aria-valuemin", "0");
    hueTrack.setAttribute("aria-valuemax", "360");
    const hueThumb = document.createElement("div");
    hueThumb.className = "color-hue-thumb";
    hueTrack.append(hueThumb);

    // 3. Hex input + Eyedropper row
    const toolsRow = document.createElement("div");
    toolsRow.className = "color-popover-row";

    const previewChip = document.createElement("span");
    previewChip.className = "color-popover-chip";

    const hexInput = document.createElement("input");
    hexInput.type = "text";
    hexInput.className = "color-hex-input";
    hexInput.maxLength = 9;
    hexInput.spellcheck = false;
    hexInput.autocomplete = "off";
    hexInput.setAttribute("aria-label", "Hex color value");

    toolsRow.append(previewChip, hexInput);

    if (options.onEyedropper) {
      const eyeBtn = document.createElement("button");
      eyeBtn.type = "button";
      eyeBtn.className = "color-eyedropper-btn";
      eyeBtn.title = "Pick color from page";
      eyeBtn.setAttribute("aria-label", "Pick color from page");
      eyeBtn.innerHTML = EYEDROPPER_SVG;
      eyeBtn.addEventListener("click", () => {
        const pickCb = options.onEyedropper;
        close(false);
        pickCb?.((pickedHex) => {
          const normalized = normalizeHexColor(pickedHex, currentHex);
          currentHex = normalized;
          hsv = hexToHsv(normalized);
          lastCommittedHex = normalized;
          syncTrigger();
          options.onInput?.(normalized);
          options.onChange?.(normalized);
        });
      });
      toolsRow.appendChild(eyeBtn);
    }

    popover.append(svBox, hueTrack, toolsRow);

    // 4. Preset swatches
    const presetList = options.swatches?.length ? [...new Set([...options.swatches, ...COLOR_PRESETS].map((c) => normalizeHexColor(c)))] : COLOR_PRESETS;
    const presetSection = document.createElement("div");
    presetSection.className = "color-swatch-section";
    const presetGrid = document.createElement("div");
    presetGrid.className = "color-swatch-grid";
    const swatchButtons: HTMLButtonElement[] = [];

    const addSwatchBtn = (grid: HTMLElement, hex: string) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "color-swatch-btn";
      btn.dataset.hex = hex;
      btn.style.backgroundColor = hex;
      btn.title = hex;
      btn.setAttribute("aria-label", hex);
      btn.addEventListener("click", () => {
        applyInternal(hex, "commit", false);
      });
      grid.appendChild(btn);
      swatchButtons.push(btn);
    };

    for (const c of presetList.slice(0, 16)) {
      addSwatchBtn(presetGrid, normalizeHexColor(c));
    }
    presetSection.appendChild(presetGrid);
    popover.appendChild(presetSection);

    // 5. Document colors (if available)
    const docColors = (options.getDocumentColors?.() ?? [])
      .map((c) => parseHexColor(c))
      .filter((c): c is string => Boolean(c));
    if (docColors.length > 0) {
      const docSection = document.createElement("div");
      docSection.className = "color-swatch-section";
      const docLabel = document.createElement("div");
      docLabel.className = "color-swatch-label";
      docLabel.textContent = "Document colors";
      const docGrid = document.createElement("div");
      docGrid.className = "color-swatch-grid";
      for (const c of docColors.slice(0, 16)) {
        addSwatchBtn(docGrid, c);
      }
      docSection.append(docLabel, docGrid);
      popover.appendChild(docSection);
    }

    const syncUI = () => {
      const pureHueHex = hsvToHex(hsv.h, 1, 1);
      svBox.style.backgroundColor = pureHueHex;
      svThumb.style.left = `${Math.round(hsv.s * 1000) / 10}%`;
      svThumb.style.top = `${Math.round((1 - hsv.v) * 1000) / 10}%`;
      svThumb.style.backgroundColor = currentHex;
      hueThumb.style.left = `${Math.round((hsv.h / 360) * 1000) / 10}%`;
      hueThumb.style.backgroundColor = pureHueHex;
      hueTrack.setAttribute("aria-valuenow", String(Math.round(hsv.h)));
      previewChip.style.backgroundColor = currentHex;
      if (document.activeElement !== hexInput) {
        hexInput.value = currentHex;
      }
      for (const btn of swatchButtons) {
        btn.classList.toggle("active", btn.dataset.hex === currentHex);
      }
    };
    syncPopoverUI = syncUI;
    syncUI();

    // Dragging inside SV box
    const updateSvFromPointer = (clientX: number, clientY: number, mode: "preview" | "commit") => {
      const r = svBox.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      const s = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
      const v = Math.max(0, Math.min(1, 1 - (clientY - r.top) / r.height));
      hsv = { h: hsv.h, s, v };
      applyInternal(hsvToHex(hsv.h, s, v), mode, true);
    };

    svBox.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      svBox.focus();
      updateSvFromPointer(event.clientX, event.clientY, "preview");
      const onMove = (ev: PointerEvent) => updateSvFromPointer(ev.clientX, ev.clientY, "preview");
      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        updateSvFromPointer(ev.clientX, ev.clientY, "commit");
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });

    svBox.addEventListener("keydown", (event) => {
      const step = event.shiftKey ? 0.1 : 0.02;
      let ds = 0;
      let dv = 0;
      if (event.key === "ArrowLeft") ds = -step;
      else if (event.key === "ArrowRight") ds = step;
      else if (event.key === "ArrowUp") dv = step;
      else if (event.key === "ArrowDown") dv = -step;
      else return;
      event.preventDefault();
      hsv = {
        h: hsv.h,
        s: Math.max(0, Math.min(1, hsv.s + ds)),
        v: Math.max(0, Math.min(1, hsv.v + dv)),
      };
      applyInternal(hsvToHex(hsv.h, hsv.s, hsv.v), "commit", true);
    });

    // Dragging inside Hue track
    const updateHueFromPointer = (clientX: number, mode: "preview" | "commit") => {
      const r = hueTrack.getBoundingClientRect();
      if (r.width < 1) return;
      const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
      const h = Math.min(359.99, ratio * 360);
      hsv = { h, s: hsv.s, v: hsv.v };
      applyInternal(hsvToHex(h, hsv.s, hsv.v), mode, true);
    };

    hueTrack.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      hueTrack.focus();
      updateHueFromPointer(event.clientX, "preview");
      const onMove = (ev: PointerEvent) => updateHueFromPointer(ev.clientX, "preview");
      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        updateHueFromPointer(ev.clientX, "commit");
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });

    hueTrack.addEventListener("keydown", (event) => {
      const step = event.shiftKey ? 15 : 3;
      if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
        event.preventDefault();
        hsv = { h: (hsv.h - step + 360) % 360, s: hsv.s, v: hsv.v };
        applyInternal(hsvToHex(hsv.h, hsv.s, hsv.v), "commit", true);
      } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
        event.preventDefault();
        hsv = { h: (hsv.h + step) % 360, s: hsv.s, v: hsv.v };
        applyInternal(hsvToHex(hsv.h, hsv.s, hsv.v), "commit", true);
      }
    });

    // Hex text input
    hexInput.addEventListener("input", () => {
      if (/^#{2,}/.test(hexInput.value)) {
        const cleaned = "#" + hexInput.value.replace(/^#+/, "");
        hexInput.value = cleaned.slice(0, 7);
      }
      const parsed = parseHexColor(hexInput.value);
      const raw = hexInput.value.trim().replace(/^#/, "");
      if (parsed && raw.length === 6) {
        applyInternal(parsed, "preview", false);
      }
    });

    const commitHexInput = () => {
      const parsed = parseHexColor(hexInput.value);
      if (parsed) {
        hexInput.value = parsed;
        applyInternal(parsed, "commit", false);
      } else {
        hexInput.value = currentHex;
      }
    };

    hexInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commitHexInput();
      }
    });
    hexInput.addEventListener("blur", commitHexInput);

    document.body.appendChild(popover);
    activePopover = { popover, trigger, close };
    trigger.setAttribute("aria-expanded", "true");
    reposition();

    window.addEventListener("pointerdown", onWindowPointerDown, true);
    window.addEventListener("keydown", onWindowKeyDown, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
  };

  trigger.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    open();
  });

  return {
    element: root,
    trigger,
    getValue: () => currentHex,
    setValue: (hex: string, opts?: { emit?: boolean }) => {
      const normalized = normalizeHexColor(cssColorToHex(hex), currentHex);
      currentHex = normalized;
      hsv = hexToHsv(normalized);
      lastCommittedHex = normalized;
      syncTrigger();
      syncPopoverUI?.();
      if (opts?.emit) {
        options.onInput?.(normalized);
        options.onChange?.(normalized);
      }
    },
    open,
    close: () => close(false),
    destroy: () => close(false),
  };
}

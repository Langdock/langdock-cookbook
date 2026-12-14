/**
 * Signature dialog: draw with the pointer or type your name in a cursive
 * font. Either way the result is a transparent PNG data URL that becomes an
 * image layer, so export needs nothing new (pdf-lib embeds the PNG with its
 * alpha). The last signature is remembered per browser for one-click reuse.
 */

export type Signature = { src: string; width: number; height: number };

type Point = { x: number; y: number; t: number };

const STORAGE_KEY = "pdf-editor-signature";
const SCALE = 2;
const PAD = 12;

export const SIGNATURE_FONTS: Array<{ id: string; label: string; family: string; size: number }> = [
  { id: "dancing", label: "Dancing Script", family: '"Dancing Script", cursive', size: 88 },
  { id: "caveat", label: "Caveat", family: "Caveat, cursive", size: 96 },
  { id: "vibes", label: "Great Vibes", family: '"Great Vibes", cursive', size: 96 },
];

const INKS: Array<{ id: string; label: string; color: string }> = [
  { id: "black", label: "Black", color: "#111111" },
  { id: "blue", label: "Blue", color: "#1d3fb8" },
];

function el<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const node = root.querySelector<T>(selector);
  if (!node) throw new Error(`Missing ${selector}`);
  return node;
}

function readStored(): Signature | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Signature;
    return value?.src?.startsWith("data:image/png") && value.width > 0 ? value : null;
  } catch {
    return null;
  }
}

function store(signature: Signature) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(signature));
  } catch {
    /* sandboxed storage, fine */
  }
}

/** Crop a canvas to its inked pixels (plus padding) and return a PNG. */
function trimToPng(canvas: HTMLCanvasElement): Signature | null {
  const ctx = canvas.getContext("2d")!;
  const { width, height } = canvas;
  const data = ctx.getImageData(0, 0, width, height).data;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3]! > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  minX = Math.max(0, minX - PAD);
  minY = Math.max(0, minY - PAD);
  maxX = Math.min(width - 1, maxX + PAD);
  maxY = Math.min(height - 1, maxY + PAD);
  const out = document.createElement("canvas");
  out.width = maxX - minX + 1;
  out.height = maxY - minY + 1;
  out.getContext("2d")!.drawImage(canvas, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
  return { src: out.toDataURL("image/png"), width: out.width, height: out.height };
}

class DrawPad {
  private strokes: Point[][] = [];
  private live: Point[] | null = null;
  private ctx: CanvasRenderingContext2D;
  onChange: (() => void) | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private color: string,
  ) {
    this.ctx = canvas.getContext("2d")!;
    canvas.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      this.live = [this.point(event)];
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!this.live) return;
      const point = this.point(event);
      const last = this.live[this.live.length - 1]!;
      if (Math.hypot(point.x - last.x, point.y - last.y) < 0.7) return;
      this.live.push(point);
      this.redraw();
    });
    const finish = () => {
      if (!this.live) return;
      if (this.live.length === 1) this.live.push({ ...this.live[0]!, x: this.live[0]!.x + 0.5 });
      this.strokes.push(this.live);
      this.live = null;
      this.redraw();
      this.onChange?.();
    };
    canvas.addEventListener("pointerup", finish);
    canvas.addEventListener("pointercancel", finish);
    canvas.addEventListener("pointerleave", finish);
  }

  /** Size the bitmap to the element (called when the dialog opens). */
  fit() {
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(200, Math.round(rect.width)) * SCALE;
    const height = Math.max(120, Math.round(rect.height)) * SCALE;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.redraw();
  }

  setColor(color: string) {
    this.color = color;
    this.redraw();
  }

  clear() {
    this.strokes = [];
    this.live = null;
    this.redraw();
    this.onChange?.();
  }

  undo() {
    this.strokes.pop();
    this.redraw();
    this.onChange?.();
  }

  get empty(): boolean {
    return !this.strokes.length;
  }

  toSignature(): Signature | null {
    return trimToPng(this.canvas);
  }

  private point(event: PointerEvent): Point {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * this.canvas.width,
      y: ((event.clientY - rect.top) / rect.height) * this.canvas.height,
      t: event.timeStamp,
    };
  }

  private redraw() {
    const { ctx, canvas } = this;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = this.color;
    for (const stroke of [...this.strokes, ...(this.live ? [this.live] : [])]) this.drawStroke(stroke);
  }

  /** Pen feel: faster segments get thinner, joined with quadratic curves. */
  private drawStroke(points: Point[]) {
    const { ctx } = this;
    const base = 2.4 * SCALE;
    if (points.length < 2) return;
    let width = base;
    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1]!;
      const b = points[index]!;
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const dt = Math.max(1, b.t - a.t);
      const speed = dist / dt;
      const target = Math.max(base * 0.45, Math.min(base * 1.35, base * (1.25 - speed * 0.35)));
      width = width * 0.7 + target * 0.3;
      ctx.lineWidth = width;
      ctx.beginPath();
      const prev = points[index - 2] ?? a;
      const midPrev = { x: (prev.x + a.x) / 2, y: (prev.y + a.y) / 2 };
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      ctx.moveTo(index === 1 ? a.x : midPrev.x, index === 1 ? a.y : midPrev.y);
      ctx.quadraticCurveTo(a.x, a.y, mid.x, mid.y);
      if (index === points.length - 1) ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }
}

async function typedSignature(text: string, fontId: string, color: string): Promise<Signature | null> {
  const font = SIGNATURE_FONTS.find((item) => item.id === fontId) ?? SIGNATURE_FONTS[0]!;
  const value = text.trim();
  if (!value) return null;
  const size = font.size * SCALE;
  const spec = `${size}px ${font.family}`;
  try {
    await document.fonts.load(spec, value);
  } catch {
    /* falls back to the generic cursive face */
  }
  const measure = document.createElement("canvas").getContext("2d")!;
  measure.font = spec;
  const metrics = measure.measureText(value);
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(metrics.width + size);
  canvas.height = Math.ceil(size * 1.6);
  const ctx = canvas.getContext("2d")!;
  ctx.font = spec;
  ctx.fillStyle = color;
  ctx.textBaseline = "alphabetic";
  ctx.fillText(value, size / 2, size * 1.1);
  return trimToPng(canvas);
}

let dialog: HTMLElement | null = null;
let pad: DrawPad | null = null;
let pending: ((value: Signature | null) => void) | null = null;

function build(): HTMLElement {
  const root = document.createElement("div");
  root.className = "dialog-backdrop";
  root.id = "sig-dialog";
  root.hidden = true;
  root.innerHTML = `
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="sig-title">
      <header class="dialog-head">
        <h3 id="sig-title">Add signature</h3>
        <div class="tabs" role="tablist">
          <button type="button" class="tab active" data-tab="draw" role="tab">Draw</button>
          <button type="button" class="tab" data-tab="type" role="tab">Type</button>
        </div>
        <button type="button" class="btn icon dialog-close" data-act="cancel" aria-label="Close">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </header>
      <section class="dialog-body" data-pane="draw">
        <canvas class="sig-canvas" aria-label="Signature drawing area"></canvas>
        <p class="hint">Sign with your mouse, trackpad or finger.</p>
      </section>
      <section class="dialog-body" data-pane="type" hidden>
        <input class="sig-input" type="text" placeholder="Your name" autocomplete="name" maxlength="60" />
        <div class="sig-fonts" role="radiogroup" aria-label="Style">
          ${SIGNATURE_FONTS.map(
            (font, index) =>
              `<button type="button" class="sig-font ${index === 0 ? "active" : ""}" data-font="${font.id}" style="font-family:${font.family.replaceAll('"', "&quot;")}">Your name</button>`,
          ).join("")}
        </div>
      </section>
      <footer class="dialog-foot">
        <div class="sig-inks" role="radiogroup" aria-label="Ink">
          ${INKS.map((ink, index) => `<button type="button" class="ink ${index === 0 ? "active" : ""}" data-ink="${ink.color}" style="--ink:${ink.color}" title="${ink.label}" aria-label="${ink.label}"></button>`).join("")}
        </div>
        <div class="dialog-actions">
          <button type="button" class="btn ghost" data-act="reuse" hidden>Use last signature</button>
          <button type="button" class="btn ghost" data-act="undo">Undo</button>
          <button type="button" class="btn ghost" data-act="clear">Clear</button>
          <button type="button" class="btn primary" data-act="done" disabled>Place signature</button>
        </div>
      </footer>
    </div>`;
  document.body.append(root);

  const canvas = el<HTMLCanvasElement>(root, ".sig-canvas");
  const input = el<HTMLInputElement>(root, ".sig-input");
  const done = el<HTMLButtonElement>(root, "[data-act=done]");
  const reuse = el<HTMLButtonElement>(root, "[data-act=reuse]");
  let tab: "draw" | "type" = "draw";
  let ink = INKS[0]!.color;
  let fontId = SIGNATURE_FONTS[0]!.id;
  pad = new DrawPad(canvas, ink);

  const refresh = () => {
    done.disabled = tab === "draw" ? pad!.empty : !input.value.trim();
    root.querySelectorAll<HTMLElement>("[data-pane]").forEach((pane) => {
      pane.hidden = pane.dataset.pane !== tab;
    });
    root.querySelectorAll<HTMLElement>(".tab").forEach((button) => {
      button.classList.toggle("active", button.dataset.tab === tab);
      button.setAttribute("aria-selected", String(button.dataset.tab === tab));
    });
    el<HTMLElement>(root, "[data-act=undo]").hidden = tab !== "draw";
    root.querySelectorAll<HTMLElement>(".sig-font").forEach((button) => {
      button.classList.toggle("active", button.dataset.font === fontId);
      button.style.color = ink;
      button.textContent = input.value.trim() || "Your name";
    });
    root.querySelectorAll<HTMLElement>(".ink").forEach((button) => button.classList.toggle("active", button.dataset.ink === ink));
  };
  pad.onChange = refresh;
  input.addEventListener("input", refresh);
  root.querySelectorAll<HTMLButtonElement>(".tab").forEach((button) => {
    button.addEventListener("click", () => {
      tab = button.dataset.tab as "draw" | "type";
      refresh();
      if (tab === "draw") pad!.fit();
      else input.focus();
    });
  });
  root.querySelectorAll<HTMLButtonElement>(".sig-font").forEach((button) => {
    button.addEventListener("click", () => {
      fontId = button.dataset.font!;
      refresh();
    });
  });
  root.querySelectorAll<HTMLButtonElement>(".ink").forEach((button) => {
    button.addEventListener("click", () => {
      ink = button.dataset.ink!;
      pad!.setColor(ink);
      refresh();
    });
  });

  const close = (value: Signature | null) => {
    root.hidden = true;
    const resolve = pending;
    pending = null;
    resolve?.(value);
  };
  el<HTMLElement>(root, "[data-act=cancel]").addEventListener("click", () => close(null));
  root.addEventListener("pointerdown", (event) => {
    if (event.target === root) close(null);
  });
  el<HTMLElement>(root, "[data-act=undo]").addEventListener("click", () => pad!.undo());
  el<HTMLElement>(root, "[data-act=clear]").addEventListener("click", () => {
    if (tab === "draw") pad!.clear();
    else {
      input.value = "";
      refresh();
      input.focus();
    }
  });
  reuse.addEventListener("click", () => {
    const stored = readStored();
    if (stored) close(stored);
  });
  done.addEventListener("click", async () => {
    done.disabled = true;
    const signature = tab === "draw" ? pad!.toSignature() : await typedSignature(input.value, fontId, ink);
    if (!signature) {
      refresh();
      return;
    }
    store(signature);
    close(signature);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !done.disabled) done.click();
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close(null);
    }
  });

  (root as HTMLElement & { __open?: () => void }).__open = () => {
    reuse.hidden = !readStored();
    refresh();
    root.hidden = false;
    if (tab === "draw") requestAnimationFrame(() => pad!.fit());
    else input.focus();
  };
  return root;
}

/** Show the dialog; resolves with the signature, or null when dismissed. */
export function requestSignature(): Promise<Signature | null> {
  dialog ??= build();
  pending?.(null);
  return new Promise((resolve) => {
    pending = resolve;
    (dialog as HTMLElement & { __open: () => void }).__open();
  });
}

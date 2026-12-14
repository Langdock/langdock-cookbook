import sharp from "sharp";
import type { RawImage, Rotation } from "./types.ts";

export const MAX_PNM_PIXELS = 64_000_000;
const isWs = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

/** Parse a binary PGM (P5) or PPM (P6) as written by `pdftoppm`. The pixel data is not copied. */
export function parsePnm(buf: Buffer): RawImage {
  let pos = 0;
  const tokens: string[] = [];
  while (tokens.length < 4 && pos < buf.length) {
    while (pos < buf.length) {
      const b = buf[pos]!;
      if (isWs(b)) pos++;
      else if (b === 0x23 /* # */) {
        while (pos < buf.length && buf[pos] !== 0x0a) pos++;
      } else break;
    }
    if (pos >= buf.length) break;
    const start = pos;
    while (pos < buf.length && !isWs(buf[pos]!) && buf[pos] !== 0x23) pos++;
    tokens.push(buf.subarray(start, pos).toString("ascii"));
  }
  const magic = tokens[0];
  if (tokens.length < 4 || (magic !== "P5" && magic !== "P6")) {
    throw new Error(`Unsupported or corrupt PNM image (magic=${magic ?? "missing"})`);
  }
  const width = Number.parseInt(tokens[1]!, 10);
  const height = Number.parseInt(tokens[2]!, 10);
  const maxval = Number.parseInt(tokens[3]!, 10);
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid PNM dimensions: ${tokens[1]}x${tokens[2]}`);
  }
  if (width * height > MAX_PNM_PIXELS) {
    throw new Error(`PNM dimensions exceed maximum pixel limit (${width}x${height})`);
  }
  if (!Number.isInteger(maxval) || maxval <= 0 || maxval > 255) {
    throw new Error(`Unsupported PNM maxval: ${tokens[3]}`);
  }
  if (pos >= buf.length || !isWs(buf[pos]!)) throw new Error("Malformed PNM header terminator");
  const channels = magic === "P6" ? 3 : 1;
  const dataOffset = pos + 1;
  const need = width * height * channels;
  if (buf.length < dataOffset + need) {
    throw new Error(`Truncated PNM data: expected ${dataOffset + need} bytes, got ${buf.length}`);
  }
  return { data: buf.subarray(dataOffset, dataOffset + need), width, height, channels };
}

/** Serialise as binary PGM (1 channel) or PPM (3 channels). */
export function encodePnm(img: RawImage): Buffer {
  const header = Buffer.from(`${img.channels === 1 ? "P5" : "P6"}\n${img.width} ${img.height}\n255\n`, "ascii");
  return Buffer.concat([header, Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length)]);
}

/** Rotate clockwise by a multiple of 90 degrees (lossless). */
export function rotateRaw(img: RawImage, k: Rotation): RawImage {
  if (k === 0) return img;
  const { width: w, height: h, channels: c, data: src } = img;
  const nw = k === 180 ? w : h;
  const nh = k === 180 ? h : w;
  const out = new Uint8Array(nw * nh * c);
  for (let ny = 0; ny < nh; ny++) {
    for (let nx = 0; nx < nw; nx++) {
      let sx: number;
      let sy: number;
      if (k === 90) {
        sx = ny;
        sy = h - 1 - nx;
      } else if (k === 180) {
        sx = w - 1 - nx;
        sy = h - 1 - ny;
      } else {
        sx = w - 1 - ny;
        sy = nx;
      }
      const s = (sy * w + sx) * c;
      const d = (ny * nw + nx) * c;
      for (let ch = 0; ch < c; ch++) out[d + ch] = src[s + ch]!;
    }
  }
  return { data: out, width: nw, height: nh, channels: c };
}

/** Where pixel (x, y) of an image of size w x h lands after rotating the image clockwise by k degrees. */
export function rotatePoint(x: number, y: number, k: Rotation, w: number, h: number): [number, number] {
  if (k === 90) return [h - y, x];
  if (k === 180) return [w - x, h - y];
  if (k === 270) return [y, w - x];
  return [x, y];
}

export function toGray(img: RawImage): RawImage {
  if (img.channels === 1) return img;
  const n = img.width * img.height;
  const out = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 3) {
    out[i] = (img.data[j]! * 77 + img.data[j + 1]! * 150 + img.data[j + 2]! * 29) >> 8;
  }
  return { data: out, width: img.width, height: img.height, channels: 1 };
}

export async function resizeRaw(img: RawImage, width: number, height: number): Promise<RawImage> {
  const input = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length);
  const { data, info } = await sharp(input, {
    raw: { width: img.width, height: img.height, channels: img.channels },
  })
    .resize(width, height, { fit: "fill", kernel: "lanczos3" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels as 1 | 3 };
}

/**
 * Sample an oriented rectangle (centre, size, angle of its long axis) into an axis-aligned RGB crop of outW x outH
 * with bilinear interpolation. Source pixels outside the image are clamped to the border.
 */
export function sampleOrientedRect(
  img: RawImage,
  cx: number,
  cy: number,
  w: number,
  h: number,
  angle: number,
  outW: number,
  outH: number,
): Uint8Array {
  const out = new Uint8Array(outW * outH * 3);
  const ca = Math.cos(angle);
  const sa = Math.sin(angle);
  const sx = w / outW;
  const sy = h / outH;
  const { data, width: W, height: H, channels: c } = img;
  for (let y = 0; y < outH; y++) {
    const v = (y + 0.5) * sy - h / 2;
    for (let x = 0; x < outW; x++) {
      const u = (x + 0.5) * sx - w / 2;
      const px = cx + u * ca - v * sa - 0.5;
      const py = cy + u * sa + v * ca - 0.5;
      let x0 = Math.floor(px);
      let y0 = Math.floor(py);
      const fx = px - x0;
      const fy = py - y0;
      let x1 = x0 + 1;
      let y1 = y0 + 1;
      x0 = x0 < 0 ? 0 : x0 >= W ? W - 1 : x0;
      x1 = x1 < 0 ? 0 : x1 >= W ? W - 1 : x1;
      y0 = y0 < 0 ? 0 : y0 >= H ? H - 1 : y0;
      y1 = y1 < 0 ? 0 : y1 >= H ? H - 1 : y1;
      const o = (y * outW + x) * 3;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      if (c === 3) {
        const i00 = (y0 * W + x0) * 3;
        const i10 = (y0 * W + x1) * 3;
        const i01 = (y1 * W + x0) * 3;
        const i11 = (y1 * W + x1) * 3;
        out[o] = data[i00]! * w00 + data[i10]! * w10 + data[i01]! * w01 + data[i11]! * w11;
        out[o + 1] = data[i00 + 1]! * w00 + data[i10 + 1]! * w10 + data[i01 + 1]! * w01 + data[i11 + 1]! * w11;
        out[o + 2] = data[i00 + 2]! * w00 + data[i10 + 2]! * w10 + data[i01 + 2]! * w01 + data[i11 + 2]! * w11;
      } else {
        const v0 =
          data[y0 * W + x0]! * w00 + data[y0 * W + x1]! * w10 + data[y1 * W + x0]! * w01 + data[y1 * W + x1]! * w11;
        out[o] = out[o + 1] = out[o + 2] = v0;
      }
    }
  }
  return out;
}

/**
 * Low-contrast rescue. If even the darkest 0.02 % of pixels are lighter than `INK_LEVEL`, the page has no real ink
 * (faint print, washed-out photocopy, grey paper): divide out the slowly varying background and stretch the ink range
 * to the full scale. Returns the input unchanged for normal pages.
 */
const INK_LEVEL = 100;
/**
 * "Darkest" means the darkest 0.02 % of pixels: far fewer than the strokes of a single short word (a one-line page has
 * only ~0.2 % ink in total), yet enough to ignore single hot pixels. A larger share would call a sparse page faint.
 */
const INK_QUANTILE = 0.0002;

export async function autoLevels(img: RawImage): Promise<{ image: RawImage; applied: boolean }> {
  const gray = toGray(img);
  const q = darkQuantile(gray.data, INK_QUANTILE);
  if (q < INK_LEVEL) return { image: img, applied: false };
  const flat = await flattenBackground(gray);
  const lo = darkQuantile(flat.data, INK_QUANTILE);
  const scale = 255 / Math.max(40, 235 - lo);
  const out = new Uint8Array(flat.data.length);
  for (let i = 0; i < out.length; i++) {
    const v = (flat.data[i]! - lo) * scale;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return { image: { data: out, width: flat.width, height: flat.height, channels: 1 }, applied: true };
}

function darkQuantile(data: Uint8Array, q: number): number {
  const hist = new Float64Array(256);
  let total = 0;
  for (let i = 0; i < data.length; i += 7) {
    hist[data[i]!]!++;
    total++;
  }
  let acc = 0;
  for (let p = 0; p < 256; p++) {
    acc += hist[p]!;
    if (acc >= total * q) return p;
  }
  return 255;
}

/** Divide by a closing-based estimate of the paper background (text strokes are thin, so they vanish from it). */
async function flattenBackground(g: RawImage): Promise<RawImage> {
  const f = 4;
  const sw = Math.max(8, Math.round(g.width / f));
  const sh = Math.max(8, Math.round(g.height / f));
  const input = Buffer.from(g.data.buffer, g.data.byteOffset, g.data.length);
  const small = await sharp(input, { raw: { width: g.width, height: g.height, channels: 1 } })
    .resize(sw, sh, { kernel: "linear" })
    .raw()
    .toBuffer();
  const r = Math.max(3, Math.round(Math.max(g.width, g.height) / 400));
  const closed = maxFilter(maxFilter(small, sw, sh, r, true), sw, sh, r, false);
  const bg = await sharp(closed, { raw: { width: sw, height: sh, channels: 1 } })
    .blur(3)
    .resize(g.width, g.height, { kernel: "cubic" })
    .raw()
    .toBuffer();
  const out = new Uint8Array(g.data.length);
  for (let i = 0; i < out.length; i++) {
    const b = Math.max(bg[i]!, 20);
    const v = (g.data[i]! * 255) / b;
    out[i] = v > 255 ? 255 : v;
  }
  return { data: out, width: g.width, height: g.height, channels: 1 };
}

function maxFilter(src: Uint8Array, w: number, h: number, r: number, horizontal: boolean): Buffer {
  const out = Buffer.alloc(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = 0;
      if (horizontal) {
        const a = Math.max(0, x - r);
        const b = Math.min(w - 1, x + r);
        for (let k = a; k <= b; k++) {
          const v = src[y * w + k]!;
          if (v > m) m = v;
        }
      } else {
        const a = Math.max(0, y - r);
        const b = Math.min(h - 1, y + r);
        for (let k = a; k <= b; k++) {
          const v = src[k * w + x]!;
          if (v > m) m = v;
        }
      }
      out[y * w + x] = m;
    }
  }
  return out;
}

import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
} from "pdf-lib";

/**
 * Make a PDF smaller. Node only (uses sharp for the images).
 *
 * Two things do the work:
 * 1. Images are downsampled to a pixel cap and re-encoded as JPEG. That is
 *    where nearly all the bytes in a "heavy" PDF live (scans, photos,
 *    screenshots stored as lossless Flate).
 * 2. The pages are copied into a fresh document, which drops everything
 *    unreferenced (old revisions, thumbnails, XMP, unused fonts) and writes
 *    compressed object streams.
 *
 * Skipped on purpose: stencil masks, indexed/CMYK/separation colour spaces,
 * images with a Decode array, and anything already tiny. Images with a soft
 * mask are re-encoded but not resized so the mask still fits.
 */

export type CompressLevel = "light" | "medium" | "strong";

export type CompressResult = {
  bytes: Uint8Array;
  before: number;
  after: number;
  /** Images that were re-encoded. */
  images: number;
  /** sharp could not be loaded; only the structural pass ran. */
  imagesSkipped?: boolean;
};

const LEVELS: Record<CompressLevel, { maxSide: number; quality: number; mozjpeg: boolean }> = {
  light: { maxSide: 2400, quality: 85, mozjpeg: false },
  medium: { maxSide: 1600, quality: 72, mozjpeg: false },
  strong: { maxSide: 1000, quality: 55, mozjpeg: true },
};

const IMAGE_CONCURRENCY = 5;

const MIN_IMAGE_BYTES = 4 * 1024;
const MAX_IMAGE_DIM = 16_384;
const MAX_IMAGE_PIXELS = 64_000_000;
const MAX_DECODED_IMAGE_BYTES = 128 * 1024 * 1024;

const N = (name: string) => PDFName.of(name);

type Sharp = typeof import("sharp").default;

async function loadSharp(): Promise<Sharp | null> {
  try {
    return (await import("sharp")).default;
  } catch (error) {
    console.warn("sharp unavailable, compressing structure only:", error instanceof Error ? error.message : error);
    return null;
  }
}

export async function compressPdf(input: Uint8Array, level: CompressLevel = "medium"): Promise<CompressResult> {
  const settings = LEVELS[level] ?? LEVELS.medium;
  const pdf = await PDFDocument.load(input, { ignoreEncryption: true, updateMetadata: false });
  const sharp = await loadSharp();
  let images = 0;

  if (sharp) {
    const candidates: Array<[PDFRef, PDFRawStream]> = [];
    for (const [ref, object] of pdf.context.enumerateIndirectObjects()) {
      if (object instanceof PDFRawStream) {
        candidates.push([ref, object]);
      }
    }

    let cursor = 0;
    const workerCount = Math.min(IMAGE_CONCURRENCY, candidates.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < candidates.length) {
          const [ref, stream] = candidates[cursor++]!;
          try {
            if (await recompressImage(pdf, ref, stream, sharp, settings)) images += 1;
          } catch (error) {
            // One odd image must not sink the whole export.
            console.warn(`Skipping image ${ref.toString()}:`, error instanceof Error ? error.message : error);
          }
        }
      }),
    );
  }

  // Fresh document = garbage collection: only what the pages reference survives.
  const out = await PDFDocument.create();
  const title = pdf.getTitle();
  if (title) out.setTitle(title);
  out.setProducer("Langdock PDF editor");
  const pages = await out.copyPages(pdf, pdf.getPageIndices());
  for (const page of pages) out.addPage(page);
  let bytes = await out.save({ useObjectStreams: true });
  if (bytes.length >= input.length) bytes = input;

  return { bytes, before: input.length, after: bytes.length, images, imagesSkipped: !sharp };
}

type ImageInfo = { width: number; height: number; channels: 1 | 3; filter: "dct" | "raw" };

/** Work out whether we can safely touch this image, and how. */
function inspectImage(pdf: PDFDocument, dict: PDFDict): ImageInfo | null {
  if (dict.get(N("Subtype")) !== N("Image")) return null;
  if (dict.has(N("ImageMask")) || dict.has(N("Decode")) || dict.has(N("Mask"))) return null;
  const width = num(dict.get(N("Width")));
  const height = num(dict.get(N("Height")));
  const bpc = num(dict.get(N("BitsPerComponent")));
  if (
    !width ||
    !height ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_IMAGE_DIM ||
    height > MAX_IMAGE_DIM ||
    width * height > MAX_IMAGE_PIXELS ||
    bpc !== 8
  ) {
    return null;
  }

  const channels = colorChannels(pdf, dict.get(N("ColorSpace")));
  if (!channels) return null;

  const filters = filterNames(dict.get(N("Filter")));
  if (filters.length === 1 && filters[0] === "DCTDecode") return { width, height, channels, filter: "dct" };
  if (filters.every((f) => f === "FlateDecode" || f === "LZWDecode" || f === "ASCII85Decode" || f === "ASCIIHexDecode" || f === "RunLengthDecode")) {
    return { width, height, channels, filter: "raw" };
  }
  return null;
}

async function recompressImage(
  pdf: PDFDocument,
  ref: PDFRef,
  stream: PDFRawStream,
  sharp: Sharp,
  settings: { maxSide: number; quality: number; mozjpeg: boolean },
): Promise<boolean> {
  const info = inspectImage(pdf, stream.dict);
  if (!info) return false;
  if (stream.contents.length < MIN_IMAGE_BYTES) return false;

  const hasSoftMask = stream.dict.has(N("SMask"));
  const scale = Math.min(1, settings.maxSide / Math.max(info.width, info.height));
  const resize = !hasSoftMask && scale < 1;
  // Already a modest JPEG at a size we would keep: nothing to gain.
  if (info.filter === "dct" && !resize && stream.contents.length < info.width * info.height * 0.35) return false;

  let pipeline: import("sharp").Sharp;
  if (info.filter === "dct") {
    pipeline = sharp(Buffer.from(stream.contents), { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "error" });
  } else {
    const expected = info.width * info.height * info.channels;
    const maxBytes = Math.min(MAX_DECODED_IMAGE_BYTES, expected + 1024);
    const raw = decodePDFRawStream(stream).getBytes(maxBytes + 1);
    if (raw.length > maxBytes || raw.length < expected) return false;
    pipeline = sharp(Buffer.from(raw.subarray(0, expected)), {
      limitInputPixels: MAX_IMAGE_PIXELS,
      failOn: "error",
      raw: { width: info.width, height: info.height, channels: info.channels },
    });
  }
  if (info.channels === 1) pipeline = pipeline.toColourspace("b-w");
  if (resize) {
    pipeline = pipeline.resize({
      width: Math.max(1, Math.round(info.width * scale)),
      height: Math.max(1, Math.round(info.height * scale)),
      fit: "fill",
    });
  }
  const { data, info: outInfo } = await pipeline
    .jpeg({ quality: settings.quality, mozjpeg: settings.mozjpeg, chromaSubsampling: "4:2:0" })
    .toBuffer({ resolveWithObject: true });
  if (data.length >= stream.contents.length) return false;

  const dict = stream.dict;
  dict.set(N("Width"), PDFNumber.of(outInfo.width));
  dict.set(N("Height"), PDFNumber.of(outInfo.height));
  dict.set(N("BitsPerComponent"), PDFNumber.of(8));
  dict.set(N("ColorSpace"), N(outInfo.channels === 1 ? "DeviceGray" : "DeviceRGB"));
  dict.set(N("Filter"), N("DCTDecode"));
  dict.delete(N("DecodeParms"));
  dict.delete(N("Length"));
  pdf.context.assign(ref, PDFRawStream.of(dict, new Uint8Array(data)));
  return true;
}

function num(value: unknown): number | undefined {
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

function filterNames(value: unknown): string[] {
  if (value instanceof PDFName) return [value.decodeText()];
  if (value instanceof PDFArray) {
    return value.asArray().flatMap((item) => (item instanceof PDFName ? [item.decodeText()] : ["?"]));
  }
  return [];
}

/** 1 for gray, 3 for RGB, null for anything we should leave alone. */
function colorChannels(pdf: PDFDocument, value: unknown): 1 | 3 | null {
  const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
  if (resolved instanceof PDFName) {
    const name = resolved.decodeText();
    if (name === "DeviceRGB" || name === "CalRGB") return 3;
    if (name === "DeviceGray" || name === "CalGray") return 1;
    return null;
  }
  if (resolved instanceof PDFArray && resolved.size() >= 2) {
    const family = resolved.get(0);
    if (!(family instanceof PDFName)) return null;
    const kind = family.decodeText();
    if (kind === "ICCBased") {
      const profile = pdf.context.lookup(resolved.get(1));
      const n = profile instanceof PDFRawStream ? num(profile.dict.get(N("N"))) : undefined;
      if (n === 3) return 3;
      if (n === 1) return 1;
      return null;
    }
    if (kind === "CalRGB") return 3;
    if (kind === "CalGray") return 1;
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

// Shared types of the OCR engine layer. Everything in here is plain data (JSON-serialisable) so it can cross the
// worker IPC boundary unchanged.

export type Point = [number, number];

/**
 * Four corners of a text box in *pixels of the upright page image* (y down), in reading order:
 * top-left, top-right, bottom-right, bottom-left, where "top" is the ascender side of the text. For a tilted line the
 * quad is tilted with it; for a line that is itself upside down the corners follow the text, not the page.
 */
export type Quad = [Point, Point, Point, Point];

export type Rotation = 0 | 90 | 180 | 270;

export type OcrWord = {
  text: string;
  /** Recognition confidence, 0..1. */
  conf: number;
  quad: Quad;
};

export type OcrLine = {
  text: string;
  conf: number;
  quad: Quad;
  words: OcrWord[];
};

export type EngineName = "ppocr" | "tesseract";

export type PageRecognition = {
  engine: EngineName;
  lines: OcrLine[];
  /** Clockwise degrees the page must be turned to be upright; all geometry below is in that upright frame. */
  orientation: Rotation;
  /** Size in pixels of the upright image the quads refer to. */
  width: number;
  height: number;
  /** True if `lines` is already in reading order (the engine did its own layout analysis). */
  ordered: boolean;
};

export type RawImage = {
  data: Uint8Array;
  width: number;
  height: number;
  channels: 1 | 3;
};

export type PageInput = {
  image: RawImage;
  /** Resolution the image was rendered at. */
  dpi: number;
  autoRotate: boolean;
  /** Re-render the same page at another resolution (used by the Tesseract engine's low-confidence retry). */
  renderAt?: (dpi: number) => Promise<RawImage>;
};

export interface OcrEngine {
  readonly name: EngineName;
  recognizePage(input: PageInput): Promise<PageRecognition>;
}

/** What the parent asks a worker to do for one page. */
export type PageTask = {
  pdfPath: string;
  page: number;
  /** Requested render resolution; undefined = derive from the embedded image resolution. */
  dpi?: number;
  autoRotate: boolean;
  /** Page size in PDF points (crop box, after /Rotate), used to cap the raster size. */
  widthPt: number;
  heightPt: number;
};

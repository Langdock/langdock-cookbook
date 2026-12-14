import { promises as fsp } from "node:fs";

/**
 * Read a string from the `metadata_props` (ModelProto field 14: repeated {key=1, value=2}) of an ONNX file without
 * a protobuf dependency. PaddleOCR exports keep the recogniser's character list under the key "character".
 */
export function readMetadataProp(buf: Buffer, key: string): string | undefined {
  let pos = 0;
  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (pos >= buf.length) throw new Error("Truncated ONNX protobuf");
      const b = buf[pos++]!;
      result += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return result;
      shift += 7;
    }
  };
  while (pos < buf.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      varint();
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 2) {
      const len = varint();
      if (field === 14) {
        const entry = parseEntry(buf.subarray(pos, pos + len));
        if (entry.key === key) return entry.value;
      }
      pos += len;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wire}`);
    }
  }
  return undefined;
}

function parseEntry(buf: Buffer): { key?: string; value?: string } {
  let pos = 0;
  const out: { key?: string; value?: string } = {};
  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = buf[pos++]!;
      result += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return result;
      shift += 7;
    }
  };
  while (pos < buf.length) {
    const tag = varint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (wire !== 2) break;
    const len = varint();
    const s = buf.subarray(pos, pos + len).toString("utf8");
    pos += len;
    if (field === 1) out.key = s;
    else if (field === 2) out.value = s;
  }
  return out;
}

/** The recogniser's character list (class i+1 = list[i]; class 0 = CTC blank). */
export async function readRecogniserCharset(modelPath: string): Promise<string[]> {
  const buf = await fsp.readFile(modelPath);
  const raw = readMetadataProp(buf, "character");
  if (!raw) throw new Error(`No "character" metadata in ${modelPath}`);
  const chars = raw.split("\n");
  if (chars[chars.length - 1] === "") chars.pop();
  return chars;
}

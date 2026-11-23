/**
 * PNG reading, writing, and pixel comparison for the visual-regression check (BUILD_PLAN M3-1;
 * SPEC §5.3, §6 rung 2). Standard library only (node:zlib).
 *
 * decodePng reads the 8-bit, non-interlaced RGB and RGBA images a browser screenshot produces;
 * anything else is refused with what it is. encodePng writes RGBA. diffImages counts the pixels
 * that differ by more than a tolerance in any channel (a size difference counts as changed), and
 * draws the changes in red over a faded copy of the first image.
 */
import { deflateSync, inflateSync } from "node:zlib";

export interface Image {
  width: number;
  height: number;
  /** RGBA, row by row. */
  data: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 50_000_000;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of buf) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export class PngError extends Error {
  override name = "PngError";
}

/** Decodes an 8-bit, non-interlaced RGB or RGBA PNG to RGBA. */
export function decodePng(input: Uint8Array): Image {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new PngError("This is not a PNG file.");
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Buffer[] = [];
  for (let at = 8; at < buf.length;) {
    if (at + 12 > buf.length) throw new PngError("The PNG is truncated.");
    const length = buf.readUInt32BE(at);
    const type = buf.toString("latin1", at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + length);
    if (body.length !== length) throw new PngError("The PNG is truncated.");
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const [depth, color, interlace] = [body[8], body[9], body[12]];
      if (depth !== 8 || (color !== 2 && color !== 6) || interlace !== 0)
        throw new PngError(
          `Only 8-bit, non-interlaced RGB and RGBA PNGs are read (this one is depth ${depth}, colour type ${color}, interlace ${interlace}).`,
        );
      channels = color === 6 ? 4 : 3;
      if (width < 1 || height < 1 || width * height > MAX_PIXELS)
        throw new PngError(`The image is ${width}x${height}; it must be at most ${MAX_PIXELS} pixels.`);
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    at += 12 + length;
  }
  if (!channels || !idat.length) throw new PngError("The PNG has no image data.");
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new PngError("The PNG's image data is shorter than its size.");
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y ? pixels.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? (out[x - channels] as number) : 0;
      const b = prev ? (prev[x] as number) : 0;
      const c = prev && x >= channels ? (prev[x - channels] as number) : 0;
      const v = line[x] as number;
      let r: number;
      if (filter === 0) r = v;
      else if (filter === 1) r = v + a;
      else if (filter === 2) r = v + b;
      else if (filter === 3) r = v + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        r = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else throw new PngError(`Row ${y} uses unknown filter ${filter}.`);
      out[x] = r & 0xff;
    }
  }
  if (channels === 4) return { width, height, data: pixels };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < pixels.length; i += 3, j += 4) {
    rgba[j] = pixels[i] as number;
    rgba[j + 1] = pixels[i + 1] as number;
    rgba[j + 2] = pixels[i + 2] as number;
    rgba[j + 3] = 255;
  }
  return { width, height, data: rgba };
}

function chunk(type: string, body: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/** Encodes RGBA pixels as a PNG. */
export function encodePng(image: Image): Buffer {
  const { width, height, data } = image;
  if (data.length !== width * height * 4) throw new PngError(`Expected ${width * height * 4} bytes of RGBA, got ${data.length}.`);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    raw.set(data.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))]);
}

export interface Diff {
  width: number;
  height: number;
  /** Pixels that differ, including the area only one image covers. */
  changed: number;
  total: number;
  /** changed / total, from 0 to 1. */
  ratio: number;
  /** Changes in red over a faded copy of the first image. */
  image: Image;
}

/** Compares two images. A pixel is changed if any channel differs by more than tolerance. */
export function diffImages(a: Image, b: Image, tolerance = 24): Diff {
  const width = Math.max(a.width, b.width);
  const height = Math.max(a.height, b.height);
  const out = new Uint8Array(width * height * 4);
  let changed = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const inA = x < a.width && y < a.height;
      const inB = x < b.width && y < b.height;
      const ia = (y * a.width + x) * 4;
      const ib = (y * b.width + x) * 4;
      let differs = !inA || !inB;
      for (let k = 0; k < 4 && !differs; k++) differs = Math.abs((a.data[ia + k] as number) - (b.data[ib + k] as number)) > tolerance;
      if (differs) {
        changed++;
        out.set([230, 30, 40, 255], o);
      } else {
        const g = Math.round(0.3 * (a.data[ia] as number) + 0.59 * (a.data[ia + 1] as number) + 0.11 * (a.data[ia + 2] as number));
        const faded = Math.round(255 - (255 - g) * 0.25);
        out.set([faded, faded, faded, 255], o);
      }
    }
  }
  const total = width * height;
  return { width, height, changed, total, ratio: total ? changed / total : 0, image: { width, height, data: out } };
}

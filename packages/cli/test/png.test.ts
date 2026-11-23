/**
 * PNG reading, writing, and pixel comparison for the visual-regression check (BUILD_PLAN M3-1).
 * Run: tsx test/png.test.ts
 */
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { decodePng, diffImages, encodePng, PngError, type Image } from "../src/png";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const solid = (width: number, height: number, rgba: [number, number, number, number]): Image => {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return { width, height, data };
};

/** An RGB PNG whose rows use the given filters (0 to 4), from raw pixel rows. */
function rgbPng(rows: number[][], filters: number[]): Buffer {
  const width = (rows[0]?.length ?? 0) / 3;
  const encoded: number[] = [];
  rows.forEach((row, y) => {
    const prev = y ? (rows[y - 1] as number[]) : row.map(() => 0);
    const f = filters[y] as number;
    encoded.push(f);
    row.forEach((v, x) => {
      const a = x >= 3 ? (row[x - 3] as number) : 0;
      const b = prev[x] as number;
      const c = x >= 3 ? (prev[x - 3] as number) : 0;
      const p = a + b - c;
      const paeth =
        Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      const pred = [0, a, b, (a + b) >> 1, paeth][f] as number;
      encoded.push((v - pred) & 0xff);
    });
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(rows.length, 4);
  header[8] = 8;
  header[9] = 2;
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    // The decoder does not check CRCs, so a placeholder is enough here.
    return Buffer.concat([len, Buffer.from(type, "latin1"), body, Buffer.alloc(4)]);
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from(encoded))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("encode then decode returns the same RGBA pixels", () => {
  const img = solid(7, 5, [10, 200, 30, 255]);
  img.data.set([1, 2, 3, 4], 4 * 12);
  const back = decodePng(encodePng(img));
  assert.deepEqual([back.width, back.height], [7, 5]);
  assert.deepEqual(Buffer.from(back.data), Buffer.from(img.data));
});

test("RGB rows with every filter type decode to the same pixels", () => {
  const rows = [
    [10, 20, 30, 40, 50, 60, 70, 80, 90],
    [15, 25, 35, 200, 100, 0, 255, 254, 253],
    [0, 0, 0, 1, 2, 3, 4, 5, 6],
    [90, 80, 70, 60, 50, 40, 30, 20, 10],
    [7, 7, 7, 8, 8, 8, 250, 1, 128],
  ];
  const img = decodePng(rgbPng(rows, [0, 1, 2, 3, 4]));
  assert.deepEqual([img.width, img.height], [3, 5]);
  const expected = rows.flatMap((row) => [0, 1, 2].flatMap((x) => [row[x * 3], row[x * 3 + 1], row[x * 3 + 2], 255]));
  assert.deepEqual([...img.data], expected);
});

test("diffImages counts changed pixels, with a tolerance, and a size difference as changed", () => {
  const a = solid(10, 10, [255, 255, 255, 255]);
  assert.equal(diffImages(a, solid(10, 10, [250, 250, 250, 255])).changed, 0, "within tolerance");
  const b = solid(10, 10, [255, 255, 255, 255]);
  for (let i = 0; i < 20; i++) b.data.set([0, 0, 0, 255], i * 4);
  const d = diffImages(a, b);
  assert.deepEqual([d.changed, d.total, d.ratio], [20, 100, 0.2]);
  assert.deepEqual([...d.image.data.slice(0, 4)], [230, 30, 40, 255], "changes are drawn in red");
  const taller = diffImages(a, solid(10, 12, [255, 255, 255, 255]));
  assert.deepEqual([taller.width, taller.height, taller.changed], [10, 12, 20], "the extra rows count as changed");
});

test("anything that is not an 8-bit RGB or RGBA PNG is refused with what it is", () => {
  assert.throws(() => decodePng(Buffer.from("not a png")), PngError);
  const grey = encodePng(solid(2, 2, [0, 0, 0, 255]));
  grey[8 + 8 + 9] = 0; // colour type 0 (greyscale) in IHDR
  assert.throws(() => decodePng(grey), /colour type 0/);
  assert.throws(() => encodePng({ width: 2, height: 2, data: new Uint8Array(3) }), /Expected 16 bytes/);
});

console.log(`\n${passed} tests passed`);

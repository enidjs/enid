/**
 * Uploads (BUILD_PLAN M3-6; threat T-31): the upload corpus. Scripted SVG and markup, polyglots,
 * metadata, lying magic bytes, damaged files, decompression bombs, oversized files, and who may
 * upload.
 * Run: tsx test/uploads.test.ts
 */
import assert from "node:assert/strict";
import sharp from "sharp";
import { processImage, sniff, uploadService, UploadError, PolicyDeniedError } from "../src/index";
import { Directory, MemoryStore } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const enc = (s: string) => new TextEncoder().encode(s);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};
const solid = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: { r: 40, g: 120, b: 200 } } });
const bytes = async (img: ReturnType<typeof sharp>) => new Uint8Array(await img.toBuffer());
const refused = async (input: Uint8Array, status: number, pattern: RegExp) => {
  await assert.rejects(processImage(input), (e: unknown) => e instanceof UploadError && e.status === status && pattern.test(e.message));
};
const has = (haystack: Uint8Array, needle: string) => Buffer.from(haystack).includes(Buffer.from(needle));

await test("the type comes from the first bytes, never the name: only raster images", async () => {
  assert.deepEqual(sniff(await bytes(solid(4, 4).jpeg())), { ok: true, type: "image/jpeg" });
  assert.deepEqual(sniff(await bytes(solid(4, 4).png())), { ok: true, type: "image/png" });
  assert.deepEqual(sniff(await bytes(solid(4, 4).webp())), { ok: true, type: "image/webp" });
  assert.deepEqual(sniff(await bytes(solid(4, 4).gif())), { ok: true, type: "image/gif" });
  assert.deepEqual(sniff(await bytes(solid(16, 16).avif())), { ok: true, type: "image/avif" });
  const markup = [
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>',
    "﻿  \n<svg><rect/></svg>",
    '<?xml version="1.0"?><!DOCTYPE svg><svg/>',
    "<!doctype html><html><script>alert(1)</script></html>",
  ];
  for (const text of markup) {
    const s = sniff(enc(text));
    assert.ok(!s.ok && /SVG, HTML, or XML/.test(s.error), text);
    await refused(enc(text), 415, /SVG, HTML, or XML/);
  }
  await refused(enc("%PDF-1.7 /JavaScript (app.alert(1))"), 415, /PDF files are not accepted/);
  await refused(enc("MZ\u0090\u0000 this is an executable"), 415, /not an image this site accepts/);
  await refused(enc("PK\u0003\u0004 a zip archive with things"), 415, /not an image this site accepts/);
  await refused(enc("GIF89"), 415, /too short/);
});

await test("T-31: a polyglot does not survive: anything after the image is gone", async () => {
  const jpeg = await bytes(solid(32, 32).jpeg());
  const payload = concat(jpeg, enc("<script>alert(1)</script>"), enc("PK\u0003\u0004evil.php<?php system($_GET[c]); ?>"));
  const out = await processImage(payload);
  assert.equal(out.type, "image/jpeg");
  assert.ok(!has(out.bytes, "<script>") && !has(out.bytes, "<?php") && !has(out.bytes, "evil.php"), "the appended bytes are dropped");
  const png = await bytes(solid(8, 8).png());
  assert.ok(!has((await processImage(concat(png, enc("<html><body onload=alert(1)>")))).bytes, "onload"));
});

await test("T-31: metadata is dropped: camera, GPS, comments", async () => {
  const tagged = await bytes(
    solid(64, 48)
      .withExif({
        IFD0: { Make: "SpyCam", Copyright: "<script>alert(1)</script>" },
        IFD3: { GPSLatitudeRef: "N", GPSLatitude: "51/1 30/1 0/1" },
      })
      .jpeg(),
  );
  assert.ok((await sharp(tagged).metadata()).exif, "the test image does carry EXIF");
  const out = await processImage(tagged);
  const after = await sharp(Buffer.from(out.bytes)).metadata();
  assert.equal(after.exif, undefined, "no EXIF");
  assert.equal(after.xmp, undefined, "no XMP");
  assert.ok(!has(out.bytes, "SpyCam") && !has(out.bytes, "<script>"));
});

await test("T-31: lying magic bytes, damaged files, bombs, and oversized files are refused before they are stored", async () => {
  const png = await bytes(solid(8, 8).png());
  await refused(concat(new Uint8Array([0xff, 0xd8, 0xff]), png.subarray(3)), 400, /could not be read|decodes as/);
  const jpeg = await bytes(solid(64, 64).jpeg());
  await refused(jpeg.subarray(0, Math.floor(jpeg.length / 2)), 400, /could not be (read|re-encoded)/);
  await refused(concat(png.subarray(0, 16), new Uint8Array(64).fill(7)), 400, /could not be read/);
  // A small file that declares a huge image: refused from its header, before decoding.
  const bomb = await bytes(
    sharp({ create: { width: 8000, height: 8000, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png({ compressionLevel: 9 }),
  );
  assert.ok(bomb.length < 1024 * 1024, `the bomb is small on disk (${bomb.length} bytes)`);
  await refused(bomb, 413, /too many pixels/);
  await refused(new Uint8Array(10 * 1024 * 1024 + 1).fill(0xff), 413, /larger than 10 MB/);
});

await test("images are re-made: GIF becomes PNG, large ones are scaled to 4096, orientation is applied", async () => {
  const gif = await processImage(await bytes(solid(20, 10).gif()));
  assert.deepEqual([gif.type, gif.width, gif.height], ["image/png", 20, 10]);
  const big = await processImage(await bytes(solid(6000, 3000).webp()));
  assert.deepEqual([big.type, big.width, big.height], ["image/webp", 4096, 2048]);
  const small = await processImage(await bytes(solid(30, 20).png()));
  assert.deepEqual([small.width, small.height], [30, 20], "never enlarged");
  const rotated = await processImage(await bytes(solid(40, 10).withMetadata({ orientation: 6 }).jpeg()));
  assert.deepEqual([rotated.width, rotated.height], [10, 40], "stored upright, with no orientation tag left");
  assert.match(small.sha256, /^[0-9a-f]{64}$/);
  assert.equal((await processImage(await bytes(solid(30, 20).png()))).sha256, small.sha256, "the same image gives the same hash");
});

await test("uploading needs pages.write, is refused while frozen, is stored once, and is audited by hash", async () => {
  const store = new MemoryStore();
  const dir = new Directory();
  const editor = dir.add({ type: "user", id: "ed" }, { role: "editor", granted: ["pages.write"] });
  const viewer = dir.add({ type: "user", id: "vi" }, { role: "viewer", granted: ["graph.read"] });
  const svc = uploadService({ blobs: store, policy: dir, control: store, audit: (e) => store.appendAudit(e) });
  const png = await bytes(solid(12, 12).png());
  await assert.rejects(svc.upload("site", viewer, png), PolicyDeniedError);
  assert.equal(store.blobs.size, 0);
  const r = await svc.upload("site", editor, png);
  assert.equal(r.url, `/_enid/assets/${r.sha256}.png`);
  assert.deepEqual(r.asset.data, { blob: r.sha256, type: "image/png", width: 12, height: 12 });
  assert.equal((await store.getBlob("site", r.sha256))?.bytes.length, r.bytes);
  await svc.upload("site", editor, png);
  assert.equal(store.blobs.size, 1, "stored once");
  await assert.rejects(svc.upload("site", editor, enc("<svg onload=alert(1)></svg>")), UploadError);
  store.frozen.add("site");
  await assert.rejects(svc.upload("site", editor, png), (e: unknown) => e instanceof PolicyDeniedError && e.reason === "project_frozen");
  assert.deepEqual(
    store.audit.filter((e) => e.action === "asset.upload").map((e) => [e.actor.id, e.decision, e.target ?? null]),
    [
      ["vi", "deny", null],
      ["ed", "allow", `blob:${r.sha256}`],
      ["ed", "allow", `blob:${r.sha256}`],
      ["ed", "deny", null],
    ],
    "audited with the hash, never the bytes; a refused file is not audited as stored",
  );
  assert.match(store.audit.filter((e) => e.action === "asset.upload")[2]?.reason ?? "", /already stored/);
});

console.log(`\n${passed} tests passed`);

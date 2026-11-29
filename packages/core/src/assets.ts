/**
 * Uploaded files and asset nodes (BUILD_PLAN M3-6; threat T-31).
 *
 * An upload is decoded and re-encoded on the server (server/uploads.ts) and stored by the SHA-256
 * of the re-encoded bytes, in a BlobStore. Stored is not published: a file reaches visitors only
 * when a published version (or a preview) has an `asset` node for it, created by a change set
 * like any other node:
 *
 *   { "id": "asset:hero", "type": "asset",
 *     "data": { "blob": "<sha256>", "type": "image/webp", "width": 1600, "height": 900, "alt": "Our team" } }
 *
 * Pages use it as a same-site URL, /_enid/assets/<sha256>.<ext>, e.g. image@1's src. A page
 * that names an asset URL the version does not have is a finding, so a broken or unreviewed
 * file is never linked.
 *
 * Only raster images are accepted: JPEG, PNG, WebP, AVIF (GIF is stored as PNG). SVG is refused.
 */
import { z } from "zod";
import { PlainText } from "./components";
import type { Finding, Id } from "./contracts";

/** What a stored file may be, and its extension in URLs. */
export const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/avif": "avif" } as const;
export type ImageType = keyof typeof IMAGE_TYPES;
export const ImageType = z.enum(Object.keys(IMAGE_TYPES) as [ImageType, ...ImageType[]]);

export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "A blob is the SHA-256 of a stored file: 64 lowercase hex characters.");

/** The most a stored file may be. Uploads larger than this are refused before decoding. */
export const MAX_BLOB_BYTES = 10 * 1024 * 1024;
/** The longest side of a stored image; larger ones are scaled down when re-encoded. */
export const MAX_IMAGE_SIDE = 4096;

export interface StoredBlob {
  sha256: string;
  type: ImageType;
  width: number;
  height: number;
  bytes: Uint8Array;
}

/** Where re-encoded files are kept, by content. Writes are idempotent; nothing is updated or deleted. */
export interface BlobStore {
  /** Stores a file once; created is false when the same bytes were stored before. */
  putBlob(projectId: Id, blob: StoredBlob): Promise<{ created: boolean }>;
  getBlob(projectId: Id, sha256: string): Promise<StoredBlob | null>;
}

export const AssetData = z
  .object({
    /** The stored file, by the SHA-256 of its bytes. */
    blob: Sha256,
    type: ImageType,
    width: z.number().int().min(1).max(MAX_IMAGE_SIDE),
    height: z.number().int().min(1).max(MAX_IMAGE_SIDE),
    /** A description of the image, kept with it. No primitive renders it: an image@1 instance shows its own `alt`. */
    alt: PlainText(300).optional(),
  })
  .strict();
export type AssetData = z.infer<typeof AssetData>;

export const ASSET_PATH = "/_enid/assets/";
/** The URL of a stored file: /_enid/assets/<sha256>.<ext>. */
export const assetUrl = (sha256: string, type: ImageType) => `${ASSET_PATH}${sha256}.${IMAGE_TYPES[type]}`;
const ASSET_URL = /^\/_enid\/assets\/([0-9a-f]{64})\.(jpg|png|webp|avif)$/;

/** The blob and extension an asset URL names, or null. */
export function parseAssetUrl(url: string): { sha256: string; ext: string } | null {
  const m = ASSET_URL.exec(url);
  return m ? { sha256: m[1] as string, ext: m[2] as string } : null;
}

/** Every string inside a value that starts with the asset path, capped. */
function assetStrings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length > 1000 || depth > 32) return out;
  if (typeof value === "string") {
    if (value.startsWith(ASSET_PATH)) out.push(value);
  } else if (Array.isArray(value)) for (const v of value) assetStrings(v, out, depth + 1);
  else if (value && typeof value === "object") for (const v of Object.values(value)) assetStrings(v, out, depth + 1);
  return out;
}

/**
 * A page or composite that names an asset URL must name one of the version's assets, with its
 * extension. `assets` maps a blob to its asset data in the version.
 */
export function assetFindings(nodeId: Id, data: unknown, assets: ReadonlyMap<string, AssetData>): Finding[] {
  const out: Finding[] = [];
  for (const url of new Set(assetStrings(data))) {
    const ref = parseAssetUrl(url);
    const asset = ref ? assets.get(ref.sha256) : undefined;
    if (ref && asset && IMAGE_TYPES[asset.type] === ref.ext) continue;
    out.push({
      level: "error",
      step: "structural",
      code: "asset.unknown",
      nodeId,
      message: asset
        ? `"${url}" names a ${asset.type} file with the wrong extension. Use ${assetUrl(asset.blob, asset.type)}.`
        : `"${url.slice(0, 120)}" is not a file in this version. Upload it (POST /_enid/api/uploads) and add its asset node in the same change.`,
    });
    if (out.length >= 20) break;
  }
  return out;
}

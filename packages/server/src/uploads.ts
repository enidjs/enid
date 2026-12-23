/**
 * Uploads (BUILD_PLAN M3-6; threat T-31): POST /_enid/api/uploads.
 *
 * An uploaded file is untrusted. Nothing about it is believed until it has been re-made:
 * - Its type comes from its first bytes, never from its name or Content-Type. Only raster images
 *   are accepted: JPEG, PNG, GIF, WebP, AVIF. SVG, HTML, XML, PDF, and anything unrecognized are
 *   refused, with what to send instead.
 * - It is decoded and re-encoded with sharp (libvips): orientation applied, every bit of metadata
 *   dropped (camera, GPS, comments, embedded thumbnails), anything after the image data gone, so a
 *   polyglot does not survive. GIF becomes PNG (its first frame). The pixel count is capped before
 *   decoding (a decompression bomb is refused), the longest side is scaled to at most 4096, and
 *   encoding has a time limit.
 * - The re-encoded bytes are checked again and stored by their SHA-256 (BlobStore). Storing is
 *   not publishing: the file is served only once a version has an asset node for it.
 *
 * Uploading is a pages.write action for signed-in callers, decided through decide() (a frozen
 * project refuses it; a caller whose writes wait for a person, such as a connected agent, may not
 * upload, since there is no change set to wait) and audited with the file's hash, never its bytes.
 */
import {
  assetUrl,
  costOf,
  decide,
  MAX_BLOB_BYTES,
  MAX_IMAGE_SIDE,
  type ActorRef,
  type AuditEvent,
  type BlobStore,
  type BudgetStore,
  type Classification,
  type CostLedger,
  type Prices,
  type Id,
  type ImageType,
  type PolicyContextProvider,
  type ProjectControl,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { frozenAware } from "./policy";

export class UploadError extends Error {
  override name = "UploadError";
  constructor(
    readonly status: 400 | 402 | 413 | 415 | 503,
    message: string,
  ) {
    super(message);
  }
}

type Sniffed = ImageType | "image/gif";

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/** The type a file's first bytes show, or why it is refused. */
export function sniff(bytes: Uint8Array): { ok: true; type: Sniffed } | { ok: false; error: string } {
  if (bytes.length < 12) return { ok: false, error: "This file is too short to be an image." };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ok: true, type: "image/jpeg" };
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => bytes[i] === v)) return { ok: true, type: "image/png" };
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") return { ok: true, type: "image/gif" };
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return { ok: true, type: "image/webp" };
  if (ascii(bytes, 4, 8) === "ftyp" && ["avif", "avis"].includes(ascii(bytes, 8, 12))) return { ok: true, type: "image/avif" };
  // Text that a browser might read as markup: SVG, HTML, XML, with or without a byte-order mark.
  let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (i < bytes.length && i < 1024 && [0x20, 0x09, 0x0a, 0x0d].includes(bytes[i] as number)) i++;
  if (bytes[i] === 0x3c)
    return {
      ok: false,
      error: "This looks like SVG, HTML, or XML. Those can carry script, so they are not accepted: export the image as PNG or WebP.",
    };
  if (ascii(bytes, 0, 4) === "%PDF")
    return { ok: false, error: "PDF files are not accepted. Upload an image: JPEG, PNG, GIF, WebP, or AVIF." };
  return { ok: false, error: "This is not an image this site accepts. Upload JPEG, PNG, GIF, WebP, or AVIF." };
}

interface SharpImage {
  metadata(): Promise<{ format?: string; width?: number; height?: number }>;
  rotate(): SharpImage;
  resize(o: Record<string, unknown>): SharpImage;
  jpeg(o: Record<string, unknown>): SharpImage;
  png(o: Record<string, unknown>): SharpImage;
  webp(o: Record<string, unknown>): SharpImage;
  avif(o: Record<string, unknown>): SharpImage;
  timeout(o: { seconds: number }): SharpImage;
  toBuffer(o: { resolveWithObject: true }): Promise<{ data: Uint8Array; info: { width: number; height: number } }>;
}
type Sharp = (input: Uint8Array, options: Record<string, unknown>) => SharpImage;

let loaded: Promise<Sharp> | null = null;
/** sharp, loaded on first use. It is an optional peer dependency: Next.js apps have it already. */
function sharpLib(): Promise<Sharp> {
  loaded ??= import("sharp").then(
    (m) => (m as unknown as { default: Sharp }).default,
    () => {
      loaded = null;
      throw new UploadError(
        503,
        "Uploads need the sharp package on the server. Install it: pnpm add sharp (Next.js apps usually have it).",
      );
    },
  );
  return loaded;
}

const FORMAT_OF: Record<Sniffed, string> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "heif",
};
/** The pixel count sharp may decode: about 50 megapixels. A larger declared size is refused before decoding. */
const MAX_INPUT_PIXELS = 50_000_000;

export interface ProcessedImage {
  sha256: string;
  type: ImageType;
  width: number;
  height: number;
  bytes: Uint8Array;
}

const TOO_MANY_PIXELS = "This image has too many pixels (more than about 50 megapixels). Scale it down and upload it again.";
/** What a decoding failure means for the uploader. sharp's own pixel limit is a bomb, not damage. */
function readError(
  e: unknown,
  otherwise = "This image could not be read: it is damaged, or not what its first bytes say. Export it again and upload that.",
) {
  return /pixel limit/i.test(e instanceof Error ? e.message : "") ? new UploadError(413, TOO_MANY_PIXELS) : new UploadError(400, otherwise);
}

/** Re-makes an uploaded image: decoded, re-encoded without metadata, checked again, and hashed. */
export async function processImage(input: Uint8Array): Promise<ProcessedImage> {
  if (input.length > MAX_BLOB_BYTES)
    throw new UploadError(413, `This file is larger than ${MAX_BLOB_BYTES / 1024 / 1024} MB. Upload a smaller image.`);
  const sniffed = sniff(input);
  if (!sniffed.ok) throw new UploadError(415, sniffed.error);
  const sharp = await sharpLib();
  const options = { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error", animated: false, sequentialRead: true };
  let meta: Awaited<ReturnType<SharpImage["metadata"]>>;
  try {
    meta = await sharp(input, options).metadata();
  } catch (e) {
    throw readError(e);
  }
  if (meta.format !== FORMAT_OF[sniffed.type])
    throw new UploadError(
      400,
      `This file starts like ${sniffed.type} but decodes as ${meta.format ?? "something else"}. Export it again and upload that.`,
    );
  if (!meta.width || !meta.height || meta.width * meta.height > MAX_INPUT_PIXELS) throw new UploadError(413, TOO_MANY_PIXELS);

  const type: ImageType = sniffed.type === "image/gif" ? "image/png" : sniffed.type;
  let out: { data: Uint8Array; info: { width: number; height: number } };
  try {
    let img = sharp(input, options)
      .timeout({ seconds: 15 })
      .rotate()
      .resize({ width: MAX_IMAGE_SIDE, height: MAX_IMAGE_SIDE, fit: "inside", withoutEnlargement: true });
    img =
      type === "image/jpeg"
        ? img.jpeg({ quality: 85, mozjpeg: true })
        : type === "image/png"
          ? img.png({ compressionLevel: 9 })
          : type === "image/webp"
            ? img.webp({ quality: 85 })
            : img.avif({ quality: 60 });
    out = await img.toBuffer({ resolveWithObject: true });
  } catch (e) {
    throw readError(e, "This image could not be re-encoded. Export it again (or as PNG) and upload that.");
  }
  const bytes = new Uint8Array(out.data);
  const check = sniff(bytes);
  if (!check.ok || check.type !== type)
    throw new UploadError(400, "The re-encoded image did not check out. Export it again and upload that.");
  if (bytes.length > MAX_BLOB_BYTES)
    throw new UploadError(413, "This image is still too large after re-encoding. Scale it down and upload it again.");
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const sha256 = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { sha256, type, width: out.info.width, height: out.info.height, bytes };
}

const UPLOAD: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

export interface UploadServiceDeps {
  blobs: BlobStore;
  policy: PolicyContextProvider;
  control: ProjectControl;
  audit: (event: AuditEvent) => Promise<void>;
  now?: () => Date;
  /** Storage costs (M3-10): bytes are recorded in the ledger; when priced, charged to "project" first. */
  budgets?: BudgetStore;
  ledger?: CostLedger;
  prices?: Prices;
}

export interface UploadResult {
  sha256: string;
  type: ImageType;
  width: number;
  height: number;
  bytes: number;
  /** Where it is served once a version has its asset node. */
  url: string;
  /** The operation that adds its asset node, to propose with the pages that use it. */
  asset: { op: "createNode"; nodeId: string; type: "asset"; data: { blob: string; type: ImageType; width: number; height: number } };
}

export function uploadService(deps: UploadServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const policy = frozenAware(deps.policy, deps.control);
  return {
    /** Authorizes, re-makes, and stores one image. */
    async upload(projectId: Id, by: ActorRef, input: Uint8Array): Promise<UploadResult> {
      const ctx = await policy.policyContext(projectId, by, UPLOAD);
      const d = ctx
        ? decide({ ...ctx, capability: "pages.write", classification: UPLOAD })
        : { decision: "deny" as const, reason: "unknown_actor" };
      const audit = (decision: "allow" | "deny", reason: string, sha256?: string) =>
        deps.audit({
          at: now().toISOString(),
          projectId,
          actor: ctx?.actor ?? { type: by.type, id: by.id },
          action: "asset.upload",
          decision,
          reason,
          ...(sha256 ? { target: `blob:${sha256}`, inputHash: sha256 } : {}),
        });
      // Storing changes nothing visitors see (the asset node does, through a change set), so it
      // needs the grant but no approval. A caller whose every write waits for a person (a connected
      // agent) stores nothing: an upload is not a change set, so nobody would be asked.
      if (d.decision !== "allow") {
        const reason = d.decision === "deny" ? d.reason : "upload_needs_person";
        await audit("deny", reason);
        throw new PolicyDeniedError(reason);
      }
      const image = await processImage(input);
      // A priced upload is charged before it is stored; a budget that refuses stops it (402).
      const usd = costOf("storage", image.bytes.length, deps.prices);
      if (usd > 0) {
        const spent = deps.budgets ? await deps.budgets.spend(projectId, ["project"], usd) : null;
        if (!spent?.ok) {
          await audit("deny", "budget_stopped", image.sha256);
          throw new UploadError(
            402,
            spent && !spent.ok && spent.reason === "exhausted"
              ? "budget_stopped: the project's budget is spent, so this upload was not stored. An owner can raise it with enid budget set project month <usd>."
              : "budget_stopped: the project has no budget, so nothing that costs money runs. An owner sets one with enid budget set project month <usd>.",
          );
        }
      }
      const { created } = await deps.blobs.putBlob(projectId, image);
      await deps.ledger?.recordCost({ projectId, scope: "project", kind: "storage", quantity: image.bytes.length, costUsd: usd });
      await audit("allow", created ? d.reason : `${d.reason}; already stored`, image.sha256);
      return {
        sha256: image.sha256,
        type: image.type,
        width: image.width,
        height: image.height,
        bytes: image.bytes.length,
        url: assetUrl(image.sha256, image.type),
        asset: {
          op: "createNode",
          nodeId: `asset:${image.sha256.slice(0, 16)}`,
          type: "asset",
          data: { blob: image.sha256, type: image.type, width: image.width, height: image.height },
        },
      };
    },
  };
}

export type UploadService = ReturnType<typeof uploadService>;

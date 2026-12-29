/**
 * An image registry in memory for tests: the push half of the OCI distribution API, as strict as a
 * real one. It takes a blob only if its bytes match its digest, and a manifest only if every blob
 * it names is there.
 */
import { createHash } from "node:crypto";
import { must } from "./helpers";

const sha256 = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const bytes = async (body: RequestInit["body"]) => Buffer.from(await new Response(body ?? null).arrayBuffer());

export class SimRegistry {
  readonly blobs = new Map<string, Buffer>();
  readonly manifests = new Map<string, Buffer>();
  readonly requests: string[] = [];
  /** Where uploads are told to go. Default here, as a relative address. */
  uploadTo: string | undefined;
  constructor(readonly password: string) {}

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    this.requests.push(`${method} ${u.pathname}`);
    const auth = (init.headers as Record<string, string>).authorization;
    if (auth !== `Basic ${Buffer.from(`x:${this.password}`).toString("base64")}`) return new Response("no", { status: 401 });
    const [, , repository, kind, last] = u.pathname.split("/");
    if (kind === "blobs" && method === "HEAD") return new Response(null, { status: this.blobs.has(`${repository}/${last}`) ? 200 : 404 });
    if (kind === "blobs" && method === "POST")
      return new Response(null, { status: 202, headers: { location: this.uploadTo ?? `/v2/${repository}/blobs/uploads/u1?state=x` } });
    if (kind === "blobs" && method === "PUT") {
      const body = await bytes(init.body);
      const digest = must(u.searchParams.get("digest"));
      if (sha256(body) !== digest || u.searchParams.get("state") !== "x") return new Response("digest", { status: 400 });
      this.blobs.set(`${repository}/${digest}`, body);
      return new Response(null, { status: 201 });
    }
    const key = `${repository}/${last}`;
    if (kind === "manifests" && method === "PUT") {
      const body = await bytes(init.body);
      const m = JSON.parse(body.toString("utf8")) as {
        config: { digest: string; size: number };
        layers: { digest: string; size: number }[];
      };
      if (sha256(body) !== last) return new Response("digest", { status: 400 });
      for (const b of [m.config, ...m.layers])
        if (this.blobs.get(`${repository}/${b.digest}`)?.length !== b.size) return new Response("blob", { status: 400 });
      this.manifests.set(key, body);
      return new Response(null, { status: 201 });
    }
    const found = this.manifests.get(key);
    return found ? new Response(new Uint8Array(found)) : new Response("no", { status: 404 });
  };

  /** The image as the files of an OCI layout, which docker load reads. */
  layout(reference: string, tag: string): Map<string, Buffer> {
    const at = must(/^registry\.fly\.io\/([a-z0-9-]+)@(sha256:[0-9a-f]{64})$/.exec(reference), "an image by digest");
    const [repository, digest] = [must(at[1]), must(at[2])];
    const manifest = must(this.manifests.get(`${repository}/${digest}`));
    const file = (d: string) => `blobs/sha256/${d.slice("sha256:".length)}`;
    const m = JSON.parse(manifest.toString("utf8")) as { mediaType: string; config: { digest: string }; layers: { digest: string }[] };
    const index = {
      schemaVersion: 2,
      manifests: [{ mediaType: m.mediaType, digest, size: manifest.length, annotations: { "io.containerd.image.name": tag } }],
    };
    return new Map([
      ["oci-layout", Buffer.from('{"imageLayoutVersion":"1.0.0"}')],
      ["index.json", Buffer.from(JSON.stringify(index))],
      [file(digest), manifest],
      ...[m.config, ...m.layers].map((b): [string, Buffer] => [file(b.digest), must(this.blobs.get(`${repository}/${b.digest}`))]),
    ]);
  }
}

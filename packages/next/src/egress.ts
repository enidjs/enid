/**
 * Node's half of the egress guard (BUILD_PLAN M3-9): name resolution and a transport that
 * connects to the address the guard checked. Security-critical: change only with tests.
 *
 * - nodeResolve returns every address a name has (dns.lookup with all), so the guard can refuse
 *   a name if any one of them is private.
 * - nodeTransport connects to the pinned address through a lookup function that returns only
 *   that address, so Node cannot resolve the name again (no rebinding between check and
 *   connect). TLS still checks the certificate against the host name. No agent, no keep-alive,
 *   no proxy from the environment, no redirects, no decompression; the body stops at maxBytes.
 */
import { lookup } from "node:dns/promises";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { EgressError, type Resolve, type Transport } from "@enidjs/server";

export const nodeResolve: Resolve = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));

export interface NodeTransportOptions {
  /** Extra certificate authorities to trust, in PEM. For tests against a local server only. */
  ca?: string;
}

export function nodeTransport(options: NodeTransportOptions = {}): Transport {
  return (req) =>
    new Promise((resolve, reject) => {
      const pinned: LookupFunction = (_hostname, opts, callback) => {
        if (opts.all)
          (callback as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: req.address, family: req.family }]);
        else callback(null, req.address, req.family);
      };
      let settled = false;
      const fail = (e: unknown) => {
        if (settled) return;
        settled = true;
        reject(e);
      };
      const r = https.request(
        {
          host: req.host,
          servername: req.host,
          port: req.port,
          method: req.method,
          path: req.path,
          headers: { ...req.headers, ...(req.body ? { "content-length": String(req.body.length) } : {}) },
          lookup: pinned,
          family: req.family,
          agent: false,
          signal: req.signal,
          ...(options.ca ? { ca: options.ca } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > req.maxBytes) {
              fail(new EgressError("too_large", `The response from ${req.host} is larger than ${req.maxBytes} bytes.`));
              res.destroy();
              r.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            const headers: [string, string][] = [];
            for (let i = 0; i + 1 < res.rawHeaders.length; i += 2)
              headers.push([res.rawHeaders[i] as string, res.rawHeaders[i + 1] as string]);
            resolve({ status: res.statusCode ?? 0, headers, body: new Uint8Array(Buffer.concat(chunks)) });
          });
          res.on("error", fail);
          res.on("aborted", () => fail(new Error("The response was cut off.")));
        },
      );
      r.on("error", fail);
      r.end(req.body ? Buffer.from(req.body) : undefined);
    });
}

export {
  EgressError,
  secretHeader,
  webhook,
  type EgressFetch,
  type EgressRequest,
  type EgressResponse,
  type SecretHeader,
  type WebhookOptions,
} from "@enidjs/server";

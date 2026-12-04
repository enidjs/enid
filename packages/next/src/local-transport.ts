/**
 * Node's transport for the declared local model endpoint (the AI options design, A4), and only for
 * it: the one transport that may speak plain http. Security-critical: change only with tests.
 *
 * Built by the gateway's wiring for localModelEgress, never for the app's guard (which keeps
 * nodeTransport, https only). Like nodeTransport it connects to the address the guard checked,
 * through a lookup that returns only that address (no second resolution), with no agent, no
 * keep-alive, no proxy from the environment, no redirects, no decompression, and a body that stops
 * at maxBytes. Not exported from @enidjs/next: only @enidjs/next/internal has it.
 */
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { EgressError, type Transport } from "@enidjs/server";

export function nodeLocalTransport(protocol: "http:" | "https:"): Transport {
  const mod = protocol === "http:" ? http : https;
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
      const r = mod.request(
        {
          host: req.host,
          // TLS names a host, never an address (RFC 6066).
          ...(protocol === "https:" && !isIP(req.host) ? { servername: req.host } : {}),
          port: req.port,
          method: req.method,
          path: req.path,
          headers: { ...req.headers, ...(req.body ? { "content-length": String(req.body.length) } : {}) },
          lookup: pinned,
          family: req.family,
          agent: false,
          signal: req.signal,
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

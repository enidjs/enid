/**
 * Fly.io's Machines API, as far as the Fly driver and builder use it (security-critical: the
 * platform's Fly token and every app's secrets go through here).
 *
 * - The token is resolved through the SecretBroker for each request, and sent only to the API's
 *   own address over HTTPS. A redirect is refused, never followed, so it reaches no other host.
 * - An error says what was being done, the HTTP status, and Fly's own message with the token and
 *   every secret given taken out. A request that carried secrets never repeats Fly's message.
 * - Answers are parsed. Fly adds fields over time, so unknown ones are dropped here, not refused
 *   (what a caller gives us is still held to strict schemas); a missing or wrong one is an error.
 */
import type { SecretBroker } from "@enidjs/core";
import { z } from "zod";
import { redact } from "./env";
import { HostingError } from "./schemas";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface FlyApiOptions {
  /** The SecretBroker holding the platform's Fly token. */
  secrets: SecretBroker;
  /** The token's reference: an organization token (fly tokens create org), whole, with its "FlyV1 ". */
  tokenRef: string;
  /** For tests. Default the global fetch. */
  fetch?: Fetch;
  /** For tests. Default setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

export const MACHINES_API = "https://api.machines.dev/v1";
/** Where Fly keeps an app's recent logs: what `fly logs` reads. Documented by Fly, without a promise that it stays. */
export const LOGS_API = "https://api.fly.io/api/v1";
const TIMEOUT_MS = 75_000;
const MAX_ANSWER = 4 * 1024 * 1024;
const TRIES = 5;

export interface FlyRequest<S extends z.ZodType> {
  method?: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  /** What is being done, for errors: "Creating the app of riverside". */
  what: string;
  schema: S;
  /** Give null instead of an error for a 404. */
  missing?: boolean;
  /** The body holds secret values: Fly's message is left out of any error, since it may repeat them. */
  secret?: boolean;
  base?: typeof MACHINES_API | typeof LOGS_API;
}

export interface FlyApi {
  request<S extends z.ZodType>(r: FlyRequest<S> & { missing: true }): Promise<z.output<S> | null>;
  request<S extends z.ZodType>(r: FlyRequest<S>): Promise<z.output<S>>;
}

/** Reads at most `max` bytes, so an answer cannot fill the control plane's memory. */
export async function readCapped(response: Response, max: number, what: string): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body)
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > max) throw new HostingError("server", `${what} failed: the answer was larger than ${max} bytes.`);
      chunks.push(chunk);
    }
  return Buffer.concat(chunks);
}

const messageOf = (text: string): string => {
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object" && "error" in v && typeof v.error === "string") return v.error;
  } catch {
    // Not JSON: a proxy's page. Its first line is enough.
  }
  return text.split("\n")[0] ?? "";
};
// Fly's message is shown to an operator: one line, no control characters, and not long.
const oneLine = (s: string) =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim()
    .slice(0, 300);

/** Fly could not be reached, or stopped answering part way: nothing is known of what was done. */
class NoAnswer extends Error {}

export function flyApi(options: FlyApiOptions): FlyApi {
  const send = options.fetch ?? ((url, init) => fetch(url, init));
  const sleep = options.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));

  const exchange = async (url: string, init: RequestInit, what: string): Promise<[Response, string]> => {
    try {
      const response = await send(url, init);
      return [response, (await readCapped(response, MAX_ANSWER, what)).toString("utf8")];
    } catch (e) {
      if (e instanceof HostingError) throw e;
      throw new NoAnswer();
    }
  };

  const once = (r: FlyRequest<z.ZodType>) =>
    options.secrets.use(options.tokenRef, async (stored) => {
      const token = stored.trim();
      if (!/^[\x21-\x7e]+(?: [\x21-\x7e]+)?$/.test(token))
        throw new HostingError(
          "invalid_input",
          `The Fly token (${options.tokenRef}) is empty or not one line. Store the whole line \`fly tokens create org\` prints, "FlyV1 " included.`,
        );
      const [response, text] = await exchange(
        `${r.base ?? MACHINES_API}${r.path}`,
        {
          method: r.method ?? "GET",
          headers: {
            authorization: token.startsWith("FlyV1 ") ? token : `Bearer ${token}`,
            accept: "application/json",
            ...(r.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(r.body === undefined ? {} : { body: JSON.stringify(r.body) }),
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
        r.what,
      );
      const said = response.ok || r.secret ? "" : oneLine(redact([messageOf(text)], [token, token.replace(/^FlyV1 /, "")])[0] ?? "");
      return { status: response.status, ok: response.ok, text: response.ok ? text : "", said };
    });

  async function request(r: FlyRequest<z.ZodType>): Promise<unknown> {
    const method = r.method ?? "GET";
    for (let n = 1; ; n++) {
      let answer: Awaited<ReturnType<typeof once>>;
      try {
        answer = await once(r);
      } catch (e) {
        if (!(e instanceof NoAnswer)) throw e;
        // Reading and deleting can be asked again. A change may have been made: the caller looks first.
        if (method !== "POST" && n < TRIES) {
          await sleep(500 * 2 ** n);
          continue;
        }
        throw new HostingError("server", `${r.what} failed: Fly's API did not answer. Run the step again.`);
      }
      if (answer.ok) {
        let value: unknown = {};
        if (answer.text.trim())
          try {
            value = JSON.parse(answer.text);
          } catch {
            throw new HostingError("server", `${r.what} failed: Fly's API answered with something that is not JSON.`);
          }
        const parsed = r.schema.safeParse(value);
        if (parsed.success) return parsed.data;
        const where = parsed.error.issues
          .slice(0, 3)
          .map((i) => i.path.join(".") || "the answer")
          .join(", ");
        throw new HostingError(
          "server",
          `${r.what} failed: Fly's API answered in a shape this driver does not know (${where}). Update the driver.`,
        );
      }
      if (answer.status === 404 && r.missing) return null;
      // 429: nothing was done (Fly allows about one request a second for each action on a machine).
      if (n < TRIES && (answer.status === 429 || (answer.status >= 500 && method !== "POST"))) {
        await sleep(500 * 2 ** n);
        continue;
      }
      const detail = answer.said ? ` Fly said: ${answer.said}` : "";
      if (answer.status === 401 || answer.status === 403)
        throw new HostingError(
          "server",
          `${r.what} failed: Fly refused the token (${answer.status}). Check ${options.tokenRef}: an organization token that has not expired.${detail}`,
        );
      throw new HostingError(
        answer.status === 404 ? "not_found" : answer.status === 409 || answer.status === 412 ? "conflict" : "server",
        `${r.what} failed: Fly answered ${answer.status}.${detail}`,
      );
    }
  }
  return { request } as FlyApi;
}

/* ---------- what Fly answers with ---------- */

export const FlyApp = z.object({
  name: z.string(),
  network: z.string().optional(),
  organization: z.object({ slug: z.string() }),
});

export const FlyMachine = z.object({
  id: z.string().regex(/^[a-z0-9]{1,64}$/),
  name: z.string(),
  state: z.string(),
  region: z.string().optional(),
  config: z.object({ image: z.string().nullish() }).nullish(),
  events: z
    .array(
      z.object({
        type: z.string().optional(),
        status: z.string().optional(),
        source: z.string().optional(),
        timestamp: z.number().optional(),
      }),
    )
    .nullish(),
});
export type FlyMachine = z.infer<typeof FlyMachine>;

export const FlyAddresses = z.object({
  ips: z
    .array(
      z.object({
        ip: z.string(),
        shared: z.boolean().optional(),
        egress: z.boolean().optional(),
        // An object with the name in it for a private address (seen 2026-12-25), where Fly's reference has a string.
        network: z.union([z.string(), z.object({ name: z.string() }).transform((n) => n.name)]).nullish(),
      }),
    )
    .nullish(),
});

export const FlyAddress = z.object({ ip: z.string().regex(/^fdaa:[0-9a-f:]{1,40}$/) });

export const FlySecrets = z.object({
  secrets: z.array(z.object({ name: z.string(), digest: z.string().optional() })).nullish(),
  version: z.number().optional(),
  Version: z.number().optional(),
});

const Strings = z.array(z.string()).nullish();
export const FlyCertificate = z.object({
  hostname: z.string(),
  configured: z.boolean().optional(),
  certificates: z.array(z.object({ source: z.string().optional(), issued: z.array(z.unknown()).nullish() })).nullish(),
  validation: z.object({ alpn_configured: z.boolean().optional(), http_configured: z.boolean().optional() }).nullish(),
  dns_requirements: z
    .object({
      a: Strings,
      aaaa: Strings,
      cname: z.string().nullish(),
      ownership: z.object({ name: z.string().nullish(), app_value: z.string().nullish() }).nullish(),
    })
    .nullish(),
  dns_records: z.object({ resolved_addresses: Strings }).nullish(),
});

const Port = z.object({ protocol: z.string(), port: z.number().optional() });
export const FlyPolicyId = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
export const FlyPolicy = z.object({
  ...FlyPolicyId.shape,
  name: z.string().optional(),
  // Sent as selector, and read back as netpolSelector (seen 2026-12-25; not in Fly's reference).
  selector: z.object({ all: z.boolean().optional() }).nullish(),
  netpolSelector: z.object({ all: z.boolean().optional() }).nullish(),
  rules: z.array(z.object({ action: z.string().optional(), direction: z.string().optional(), ports: z.array(Port).nullish() })).nullish(),
});
export type FlyPolicy = z.infer<typeof FlyPolicy>;
/** The list's shape is not in Fly's reference: a bare array, or an array under one of these names. */
export const FlyPolicies = z.union([
  z.array(FlyPolicy),
  z.object({ network_policies: z.array(FlyPolicy).nullable() }).transform((v) => v.network_policies ?? []),
  z.object({ policies: z.array(FlyPolicy).nullable() }).transform((v) => v.policies ?? []),
]);

export const Anything = z.unknown();

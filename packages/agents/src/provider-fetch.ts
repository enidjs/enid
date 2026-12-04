/**
 * What an adapter needs from the gateway's egress: one fetch, bound to the gateway's caller, over a
 * guard that allows only that provider (providerEgress) or the one declared local endpoint
 * (localModelEgress). Adapters never touch the network or a key themselves.
 */

/** A header whose value the guard fills from the secret broker (the egress guard's secretHeader). */
export interface ProviderSecretHeader {
  readonly secret: string;
  readonly format: string;
}

export type ProviderFetch = (request: {
  url: string;
  method: "POST";
  headers: Record<string, string | ProviderSecretHeader>;
  body: string;
  timeoutMs: number;
  maxBytes: number;
  redirects: 0;
  signal?: AbortSignal;
}) => Promise<{ status: number; headers: Readonly<Record<string, string>>; body: Uint8Array }>;

/**
 * Egress refusals that happen before a byte is sent (or on a redirect answer), so the provider
 * cannot have billed the call. "network" is not one: a connection can break after the request went.
 */
export const NOT_SENT: ReadonlySet<string> = new Set([
  "denied",
  "invalid_request",
  "destination_not_allowed",
  "address_blocked",
  "dns_failed",
  "circuit_open",
  "too_many_redirects",
  "secret",
  "budget_stopped",
]);

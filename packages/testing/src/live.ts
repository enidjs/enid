/**
 * The real model, for live and record evals and the weekly smoke job: the Anthropic adapter over
 * the gateway's own egress guard (only api.anthropic.com, the key from its own broker), exactly as
 * createEnidApp builds it. Needs ENID_ANTHROPIC_API_KEY.
 */
import { ANTHROPIC_SECRET, anthropicTransport, type ProviderFetch } from "@enidjs/agents/anthropic";
import type { ModelTransport } from "@enidjs/agents";
import type { Actor } from "@enidjs/core";
import { nodeResolve, nodeTransport } from "@enidjs/next/internal";
import { envSecretBroker, secretHeader } from "@enidjs/server";
import { providerEgress } from "@enidjs/server/internal";

export const MODEL_KEY_ENV = "ENID_ANTHROPIC_API_KEY";

export function liveTransport(env: Readonly<Record<string, string | undefined>>): ModelTransport {
  if (!env[MODEL_KEY_ENV]?.trim()) throw new Error(`${MODEL_KEY_ENV} is not set: a live eval calls the model. Set it, or run with --fake.`);
  const secrets = envSecretBroker({ [ANTHROPIC_SECRET]: { env: MODEL_KEY_ENV, hosts: ["api.anthropic.com"] } }, (n) => env[n]);
  const guard = providerEgress({ projectId: "eval", resolve: nodeResolve, transport: nodeTransport(), secrets });
  const fetch = guard.fetchFor({ actor: { type: "system", id: "system:model-gateway" } as Actor, granted: [] }) as unknown as ProviderFetch;
  return anthropicTransport({ fetch, keyHeader: secretHeader(ANTHROPIC_SECRET) });
}

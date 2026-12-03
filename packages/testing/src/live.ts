/**
 * The real model, for live and record evals and the weekly smoke job: the Anthropic adapter over
 * the gateway's own egress guard (only api.anthropic.com, the key from its own broker), exactly as
 * createEnidApp builds it. Needs ENID_ANTHROPIC_API_KEY. evalRoute is any model the site names in
 * enid/models.ts (enid eval --model), built by the same wiring as the site's gateway.
 */
import { ANTHROPIC_SECRET, anthropicTransport, type ProviderFetch } from "@enidjs/agents/anthropic";
import { builtinModels, resolveModels, type ModelTransport, type TierRoute } from "@enidjs/agents";
import type { Actor } from "@enidjs/core";
import { modelRoute, nodeResolve, nodeTransport } from "@enidjs/next/internal";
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

/**
 * The route for one of the site's models, as its gateway would build it: its provider's adapter
 * over a guard that reaches only that provider (or the declared local endpoint), its key from the
 * environment through the provider's own broker, and its price. config is enid/models.ts's default
 * export; without one, the built-in models.
 */
export function evalRoute(env: Readonly<Record<string, string | undefined>>, config: unknown, name: string): TierRoute {
  const models = config === undefined ? builtinModels() : resolveModels(config);
  const m = models.models.get(name);
  if (!m) {
    const known = [...models.models.keys()];
    throw new Error(
      `There is no model "${name}"${config === undefined ? " (the site has no enid/models.ts)" : " in enid/models.ts"}. Name one of: ${known.join(", ")}.`,
    );
  }
  const keyEnv = m.provider.keyEnv;
  if (keyEnv && !env[keyEnv]?.trim())
    throw new Error(
      `${keyEnv} is not set: model "${name}" calls ${m.provider.id === "builtin" ? "Anthropic" : `provider "${m.provider.id}"`} with that key. Set it.`,
    );
  return modelRoute({ projectId: "eval", env: () => env, resolve: nodeResolve, transport: nodeTransport() }, m);
}

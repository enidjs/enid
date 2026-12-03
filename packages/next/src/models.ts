/**
 * The app's ModelGateway (M4-1; the AI options design §1). Not exported from the package: app code
 * never gets it. Its only users are the agent runner and model review, wired inside createEnidApp;
 * tests reach it through modelGatewayOf.
 *
 * - Without enid/models.ts it is built when ENID_ANTHROPIC_API_KEY is set: Anthropic for both
 *   tiers, as before.
 * - With it, each tier routes to its model: the built-in provider, the owner's own key for
 *   Anthropic or an OpenAI-compatible provider, or the one declared local endpoint.
 * - Each provider gets its own guard, which reaches only that provider (providerEgress, or
 *   localModelEgress for the local endpoint), and its own secret broker, which holds only its key
 *   and sends it only there. A key is read when a call needs it; a missing one fails that call,
 *   refunded, with the variable to set.
 */
import type { Actor, AuditEvent, ModelGateway } from "@enidjs/core";
import type { AgentRunner } from "@enidjs/agents";
import {
  BUILTIN_PROVIDER,
  modelGateway,
  type ModelTransport,
  type ResolvedModel,
  type ResolvedModels,
  type ResolvedProvider,
  type TierRoute,
} from "@enidjs/agents";
import { ANTHROPIC_SECRET, anthropicTransport, type ProviderFetch } from "@enidjs/agents/anthropic";
import { completionsUrl, openaiCompatibleTransport } from "@enidjs/agents/openai";
import {
  EGRESS_LIMITS,
  envSecretBroker,
  secretHeader,
  type PinnedRequest,
  type ResolvedAddress,
  type Transport,
  type TransportResponse,
} from "@enidjs/server";
import { localModelEgress, providerEgress } from "@enidjs/server/internal";
import { nodeLocalTransport } from "./local-transport";

/** The environment variable that holds the built-in provider's key. Never a declared secret of the app. */
export const MODEL_KEY_ENV = "ENID_ANTHROPIC_API_KEY";

/** The gateway calls out as the system, with a fixed host and body; no app or agent grant applies. */
const GATEWAY_CALLER = Object.freeze({ actor: Object.freeze({ type: "system", id: "system:model-gateway" }) as Actor, granted: [] });

export interface ModelWiring {
  projectId: string;
  env: () => Readonly<Record<string, string | undefined>>;
  resolve: (host: string) => Promise<ResolvedAddress[]>;
  transport: (req: PinnedRequest) => Promise<TransportResponse>;
  audit?: (e: AuditEvent) => Promise<void>;
  /** The site's models (enid/models.ts), resolved. Without them: the built-in provider, when its key is set. */
  models?: ResolvedModels;
  /** @internal For tests: a transport in place of every provider. */
  modelTransport?: ModelTransport;
  /** @internal For tests: the local endpoint's network, in place of Node's. */
  localTransport?: Transport;
}

/** The secret id of a provider's key in its own broker. */
const secretId = (p: ResolvedProvider) => (p.id === BUILTIN_PROVIDER ? ANTHROPIC_SECRET : `model-${p.id}`);

/** The adapter for one provider, over a guard that reaches only it. */
export function providerTransport(w: ModelWiring, p: ResolvedProvider): ModelTransport {
  if (w.modelTransport) return w.modelTransport;
  const sid = secretId(p);
  const common = { projectId: w.projectId, resolve: w.resolve, ...(w.audit ? { audit: w.audit } : {}) };
  if (p.kind === "anthropic") {
    const secrets = envSecretBroker({ [sid]: { env: p.keyEnv, hosts: ["api.anthropic.com"] } }, (name) => w.env()[name]);
    const guard = providerEgress({ ...common, transport: w.transport, secrets });
    const fetch = guard.fetchFor(GATEWAY_CALLER) as unknown as ProviderFetch;
    return anthropicTransport({ fetch, keyHeader: secretHeader(sid) });
  }
  const key = p.keyEnv ? { keyHeader: secretHeader(sid, "Bearer {secret}") } : {};
  if (p.kind === "openai") {
    const host = p.host.replace(/:\d+$/, "");
    const secrets = p.keyEnv ? envSecretBroker({ [sid]: { env: p.keyEnv, hosts: [host] } }, (name) => w.env()[name]) : undefined;
    const guard = providerEgress({ ...common, transport: w.transport, hosts: [p.host], ...(secrets ? { secrets } : {}) });
    const fetch = guard.fetchFor(GATEWAY_CALLER) as unknown as ProviderFetch;
    return openaiCompatibleTransport({ baseUrl: p.baseUrl, fetch, tokenLimit: p.tokenLimit, ...key });
  }
  // The local endpoint: the guard's one exception, built here and nowhere else.
  const url = completionsUrl(p.baseUrl);
  const protocol = new URL(url).protocol as "http:" | "https:";
  const secrets = p.keyEnv ? envSecretBroker({ [sid]: { env: p.keyEnv, hosts: [] } }, (name) => w.env()[name]) : undefined;
  const local = localModelEgress({
    ...common,
    transport: w.localTransport ?? nodeLocalTransport(protocol),
    url,
    ...(secrets ? { secrets, secret: sid } : {}),
  });
  return openaiCompatibleTransport({
    baseUrl: p.baseUrl,
    fetch: local.fetch as unknown as ProviderFetch,
    tokenLimit: p.tokenLimit,
    ...key,
  });
}

/** The route for one model: its name at the provider, its price, and its provider's adapter (one per provider). */
export function modelRoute(w: ModelWiring, m: ResolvedModel, adapters = new Map<string, ModelTransport>()): TierRoute {
  let transport = adapters.get(m.provider.id);
  if (!transport) {
    transport = providerTransport(w, m.provider);
    adapters.set(m.provider.id, transport);
  }
  return { model: m.model, price: m.price, transport };
}

/** The gateway, or null when the site configures no models and the built-in key is not set. */
export function buildModelGateway(w: ModelWiring): ModelGateway | null {
  if (w.models) {
    const adapters = new Map<string, ModelTransport>();
    return modelGateway({ tiers: { 3: modelRoute(w, w.models.tiers[3], adapters), 4: modelRoute(w, w.models.tiers[4], adapters) } });
  }
  if (w.modelTransport) return modelGateway({ transport: w.modelTransport });
  const key = w.env()[MODEL_KEY_ENV]?.trim();
  if (!key) return null;
  if (key.length < EGRESS_LIMITS.minSecretLength)
    throw new Error(`${MODEL_KEY_ENV} is too short to be a key. Set it to your Anthropic API key, or unset it to run without models.`);
  const secrets = envSecretBroker({ [ANTHROPIC_SECRET]: { env: MODEL_KEY_ENV, hosts: ["api.anthropic.com"] } }, (name) => w.env()[name]);
  const guard = providerEgress({
    projectId: w.projectId,
    resolve: w.resolve,
    transport: w.transport,
    secrets,
    ...(w.audit ? { audit: w.audit } : {}),
  });
  const fetch = guard.fetchFor(GATEWAY_CALLER) as unknown as ProviderFetch;
  return modelGateway({ transport: anthropicTransport({ fetch, keyHeader: secretHeader(ANTHROPIC_SECRET) }) });
}

const GATEWAYS = new WeakMap<object, ModelGateway>();
export const registerModelGateway = (app: object, gateway: ModelGateway | null) => {
  if (gateway) GATEWAYS.set(app, gateway);
};
/** @internal The gateway an app built, for the runner's wiring and for tests. */
export const modelGatewayOf = (app: object): ModelGateway | null => GATEWAYS.get(app) ?? null;

const RUNNERS = new WeakMap<object, AgentRunner>();
export const registerAgentRunner = (app: object, runner: AgentRunner | null) => {
  if (runner) RUNNERS.set(app, runner);
};
/** @internal The agent runner an app built (when a model is configured), for tests and the operator routes to come. */
export const agentRunnerOf = (app: object): AgentRunner | null => RUNNERS.get(app) ?? null;

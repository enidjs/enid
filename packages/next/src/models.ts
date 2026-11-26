/**
 * The app's ModelGateway (M4-1). Built when ENID_ANTHROPIC_API_KEY is set, with its own egress
 * guard (only the provider's host, the key from its own broker) and the app's budgets. Not
 * exported from the package: app code never gets it. Its only user is the agent runner (M4-2),
 * wired inside createEnidApp; tests reach it through modelGatewayOf.
 */
import type { Actor, AuditEvent, ModelGateway } from "@enidjs/core";
import type { AgentRunner } from "@enidjs/agents";
import { modelGateway, type ModelTransport } from "@enidjs/agents";
import { ANTHROPIC_SECRET, anthropicTransport, type ProviderFetch } from "@enidjs/agents/anthropic";
import {
  EGRESS_LIMITS,
  envSecretBroker,
  secretHeader,
  type PinnedRequest,
  type ResolvedAddress,
  type TransportResponse,
} from "@enidjs/server";
import { providerEgress } from "@enidjs/server/internal";

/** The environment variable that holds the provider key. Never a declared secret of the app. */
export const MODEL_KEY_ENV = "ENID_ANTHROPIC_API_KEY";

/** The gateway calls out as the system, with a fixed host and body; no app or agent grant applies. */
const GATEWAY_CALLER = Object.freeze({ actor: Object.freeze({ type: "system", id: "system:model-gateway" }) as Actor, granted: [] });

export interface ModelWiring {
  projectId: string;
  env: () => Readonly<Record<string, string | undefined>>;
  resolve: (host: string) => Promise<ResolvedAddress[]>;
  transport: (req: PinnedRequest) => Promise<TransportResponse>;
  audit: (e: AuditEvent) => Promise<void>;
  /** @internal For tests: a transport in place of the provider. */
  modelTransport?: ModelTransport;
}

/** The gateway, or null when no key is set (and no test transport is given). */
export function buildModelGateway(w: ModelWiring): ModelGateway | null {
  if (w.modelTransport) return modelGateway({ transport: w.modelTransport });
  const key = w.env()[MODEL_KEY_ENV]?.trim();
  if (!key) return null;
  if (key.length < EGRESS_LIMITS.minSecretLength)
    throw new Error(`${MODEL_KEY_ENV} is too short to be a key. Set it to your Anthropic API key, or unset it to run without models.`);
  const secrets = envSecretBroker({ [ANTHROPIC_SECRET]: { env: MODEL_KEY_ENV, hosts: ["api.anthropic.com"] } }, (name) => w.env()[name]);
  const guard = providerEgress({ projectId: w.projectId, resolve: w.resolve, transport: w.transport, secrets, audit: w.audit });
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

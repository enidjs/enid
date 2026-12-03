/**
 * A site's models (the AI options design §1): which providers it may call, the models it names,
 * and the model each tier uses. It lives in enid/models.ts, so the app (createEnidApp({ models }))
 * and `enid eval --model <name>` read the same file. Parsed strictly at startup (AGENTS.md rule 6);
 * every problem is a sentence that says what to change.
 *
 *   providers: { box: { api: "openai", url: "http://10.0.0.5:11434/v1", local: true },
 *                acme: { api: "anthropic", key: { env: "ACME_ANTHROPIC_KEY" } } },
 *   models:    { qwen: { provider: "box", model: "qwen3:8b" }, opus: { provider: "builtin", model: "claude-opus-5-5" } },
 *   tiers:     { 3: "qwen", 4: "opus" },
 *
 * - "builtin" is Enid's own provider: Anthropic with ENID_ANTHROPIC_API_KEY.
 * - A key is a reference to an environment variable, read only by the gateway's secret broker.
 * - At most one provider is local; its URL may be a private address (the egress guard's one
 *   exception). Every other OpenAI-compatible provider is https at a public host name.
 * - Every model has a price: Anthropic's known models have theirs, a local model's is 0, and any
 *   other must state one, so a budget can be reserved before each call.
 */
import { z } from "zod";
import { allowlistEntryProblem, localEndpointProblem, normalHost } from "@enidjs/core";
import { DEFAULT_MODELS, MODEL_PRICES, priceProblem, type ModelPrice } from "./gateway";

export const BUILTIN_PROVIDER = "builtin";
/** The built-in provider's key: Enid's own Anthropic key (or, self-hosted, the owner's). */
export const BUILTIN_KEY_ENV = "ENID_ANTHROPIC_API_KEY";

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A key's variable: its name says it holds a key, so a provider is never sent DATABASE_URL or another setting. */
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,120}_(KEY|TOKEN)$/;

const KeyRef = z.object({ env: z.string().max(128) }).strict();
const Provider = z.discriminatedUnion("api", [
  z.object({ api: z.literal("anthropic"), key: KeyRef }).strict(),
  z
    .object({
      api: z.literal("openai"),
      url: z.string().max(2048),
      key: KeyRef.optional(),
      local: z.literal(true).optional(),
      tokenLimit: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
    })
    .strict(),
]);
const ModelEntry = z.object({ provider: z.string().max(64), model: z.string().min(1).max(200), price: z.unknown().optional() }).strict();
const Config = z
  .object({
    providers: z.record(z.string(), Provider).optional(),
    models: z.record(z.string(), ModelEntry),
    tiers: z.object({ 3: z.string(), 4: z.string() }).strict(),
  })
  .strict();

export type ModelsConfig = z.input<typeof Config>;

/** Identity, for types: export default defineModels({ providers, models, tiers }). */
export const defineModels = <const T extends ModelsConfig>(config: T): T => config;

/** A provider, resolved. */
export type ResolvedProvider =
  | { id: string; kind: "anthropic"; keyEnv: string }
  | {
      id: string;
      kind: "openai";
      /** The API's base, without a trailing slash. */
      baseUrl: string;
      keyEnv: string | null;
      /** The host (and port when not 443) the provider guard allows: a public host name. */
      host: string;
      tokenLimit: "max_tokens" | "max_completion_tokens";
    }
  | { id: string; kind: "local"; baseUrl: string; keyEnv: string | null; tokenLimit: "max_tokens" | "max_completion_tokens" };

export interface ResolvedModel {
  name: string;
  provider: ResolvedProvider;
  model: string;
  price: ModelPrice;
}

export interface ResolvedModels {
  providers: ReadonlyMap<string, ResolvedProvider>;
  models: ReadonlyMap<string, ResolvedModel>;
  tiers: Readonly<Record<3 | 4, ResolvedModel>>;
  /** Every key's environment variable, so the app can refuse an app secret that names one. */
  keyEnvs: readonly string[];
  /** The hosted providers' hosts, which the app's own guard refuses. */
  providerHosts: readonly string[];
}

const BUILTIN: ResolvedProvider = Object.freeze({ id: BUILTIN_PROVIDER, kind: "anthropic", keyEnv: BUILTIN_KEY_ENV });

/** Problems with a site's models, each a sentence that says what to change. */
export function modelsProblems(input: unknown): string[] {
  try {
    resolveModels(input);
    return [];
  } catch (e) {
    return (e as ModelsConfigError).problems ?? [(e as Error).message];
  }
}

export class ModelsConfigError extends Error {
  override name = "ModelsConfigError";
  constructor(readonly problems: string[]) {
    super(`models: ${problems.join(" ")}`);
  }
}

/** The site's models, parsed and checked. Throws ModelsConfigError with every problem found. */
export function resolveModels(input: unknown): ResolvedModels {
  const parsed = Config.safeParse(input);
  if (!parsed.success) {
    const problems = parsed.error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "(models)"}: ${i.message}.`);
    throw new ModelsConfigError([
      ...problems,
      "Write models as { providers, models, tiers: { 3: name, 4: name } }; unknown keys are refused.",
    ]);
  }
  const c = parsed.data;
  const problems: string[] = [];
  const providers = new Map<string, ResolvedProvider>();
  const keyEnvs = new Set<string>([BUILTIN_KEY_ENV]);
  const providerHosts: string[] = [];
  let local: string | null = null;

  for (const [id, p] of Object.entries(c.providers ?? {})) {
    const at = `Provider "${id}"`;
    if (id === BUILTIN_PROVIDER) {
      problems.push(`${at}: "builtin" is Enid's own provider (Anthropic with ${BUILTIN_KEY_ENV}); give yours another name.`);
      continue;
    }
    if (!PROVIDER_ID.test(id)) problems.push(`${at}: a provider's name is lowercase letters, digits, and "-", starting with a letter.`);
    let keyEnv: string | null = null;
    if (p.key) {
      const env = p.key.env;
      if (!ENV_NAME.test(env))
        problems.push(
          `${at}: key.env names the environment variable that holds the key, ending in _KEY or _TOKEN, such as ACME_OPENAI_KEY.`,
        );
      else if (env.startsWith("NEXT_PUBLIC_")) problems.push(`${at}: ${env} would be sent to browsers. Use a name without NEXT_PUBLIC_.`);
      else if (env.startsWith("ENID_"))
        problems.push(`${at}: ENID_ variables are the framework's own. Name your key's variable something like ACME_OPENAI_KEY.`);
      else {
        keyEnv = env;
        keyEnvs.add(env);
      }
    }
    if (p.api === "anthropic") {
      if (keyEnv) providers.set(id, { id, kind: "anthropic", keyEnv });
      continue;
    }
    const tokenLimit = p.tokenLimit ?? "max_tokens";
    const baseUrl = p.url.replace(/\/+$/, "");
    if (p.local) {
      if (local) {
        problems.push(`${at}: only one provider may be local, and "${local}" already is. A site declares one local endpoint.`);
        continue;
      }
      local = id;
      const why = localEndpointProblem(p.url);
      if (why) problems.push(`${at}: ${why}.`);
      else providers.set(id, { id, kind: "local", baseUrl, keyEnv, tokenLimit });
      continue;
    }
    let u: URL;
    try {
      u = new URL(p.url);
    } catch {
      problems.push(`${at}: "${p.url.slice(0, 200)}" is not an absolute URL such as https://api.openai.com/v1.`);
      continue;
    }
    if (u.protocol !== "https:") {
      problems.push(
        `${at}: a hosted provider is reached over https. A model server on your own network is local: add local: true (and only one provider may be).`,
      );
      continue;
    }
    if (u.username || u.password || u.search || u.hash || p.url.includes("?") || p.url.includes("#")) {
      problems.push(`${at}: give the API's base URL alone, with no user name, password, query, or fragment; give a key as key: { env }.`);
      continue;
    }
    const host = normalHost(u.hostname) + (u.port ? `:${u.port}` : "");
    const why = allowlistEntryProblem(host);
    if (why) {
      problems.push(`${at}: ${why} A model server at a private address is local: add local: true.`);
      continue;
    }
    providerHosts.push(host);
    providers.set(id, { id, kind: "openai", baseUrl, keyEnv, host, tokenLimit });
  }

  const models = new Map<string, ResolvedModel>();
  for (const [name, m] of Object.entries(c.models)) {
    const at = `Model "${name}"`;
    if (!MODEL_NAME.test(name)) {
      problems.push(`${at}: a model's name is lowercase letters, digits, ".", "_", and "-".`);
      continue;
    }
    const provider = m.provider === BUILTIN_PROVIDER ? BUILTIN : providers.get(m.provider);
    if (!provider) {
      if (!Object.hasOwn(c.providers ?? {}, m.provider))
        problems.push(`${at}: there is no provider "${m.provider}". Declare it in providers, or use "builtin".`);
      continue;
    }
    let price: ModelPrice | undefined;
    if (m.price !== undefined) {
      const why = priceProblem(m.price);
      if (why) {
        problems.push(`${at}: ${why}.`);
        continue;
      }
      price = m.price as ModelPrice;
      if (provider.kind !== "local" && price.input === 0 && price.output === 0) {
        problems.push(
          `${at}: a hosted model's price is above 0, so a budget can stop it; give its real price in USD per million tokens. Only a local model is free.`,
        );
        continue;
      }
    } else if (provider.kind === "anthropic") price = MODEL_PRICES[m.model];
    else if (provider.kind === "local") price = { input: 0, output: 0 };
    if (!price) {
      problems.push(
        `${at}: give its price, price: { input, output } in USD per million tokens, so a budget can be reserved before each call.`,
      );
      continue;
    }
    models.set(name, { name, provider, model: m.model, price });
  }

  const tiers = {} as Record<3 | 4, ResolvedModel>;
  for (const tier of [3, 4] as const) {
    const name = c.tiers[tier];
    const m = models.get(name);
    if (m) tiers[tier] = m;
    else if (!Object.hasOwn(c.models, name)) problems.push(`tiers.${tier}: there is no model "${name}". Add it to models.`);
  }
  if (problems.length) throw new ModelsConfigError(problems);
  return { providers, models, tiers, keyEnvs: [...keyEnvs], providerHosts };
}

/** The built-in models when a site writes no models: Anthropic with ENID_ANTHROPIC_API_KEY, as before. */
export function builtinModels(): ResolvedModels {
  const model = (tier: 3 | 4): ResolvedModel => ({
    name: DEFAULT_MODELS[tier],
    provider: BUILTIN,
    model: DEFAULT_MODELS[tier],
    price: MODEL_PRICES[DEFAULT_MODELS[tier]] as ModelPrice,
  });
  const tiers = { 3: model(3), 4: model(4) };
  return {
    providers: new Map(),
    models: new Map([
      [tiers[3].name, tiers[3]],
      [tiers[4].name, tiers[4]],
    ]),
    tiers,
    keyEnvs: [BUILTIN_KEY_ENV],
    providerHosts: [],
  };
}

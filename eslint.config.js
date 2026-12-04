// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

/** AGENTS.md rule 1: packages/core is host-agnostic. */
const CORE_FORBIDDEN = [
  { group: ["next", "next/*"], message: "core is host-agnostic: put Next.js code in packages/next." },
  { group: ["react-dom", "react-dom/*"], message: "core is host-agnostic: put rendering code in packages/react." },
  { group: ["node:*"], message: "core runs on any host: no Node-only modules. Pass what you need in through an adapter interface." },
  {
    group: ["pg", "pg/*", "postgres", "@electric-sql/*", "@neondatabase/*", "kysely", "drizzle-orm", "drizzle-orm/*"],
    message: "core has no storage driver: use the StorageAdapter interface.",
  },
];
const NODE_BUILTINS = ["fs", "path", "os", "crypto", "http", "https", "net", "child_process", "worker_threads", "url", "stream", "buffer"];

/**
 * BUILD_PLAN M0-5 / AGENTS.md rule 7: no queries outside withTenant.
 * Only packages/postgres/src/connect.ts may open a database connection; everything else gets a
 * transaction from withTenant(orgId, fn). Tests may use drivers to set up databases.
 * (core has its own, stricter list below, which takes precedence for core files.)
 */
// Anchored regex: a gitignore-style "postgres" pattern would also match "@enidjs/postgres".
const DB_DRIVERS = String.raw`^(pg|pg-[^/]+|postgres|kysely|drizzle-orm|mysql2?|better-sqlite3|@vercel/postgres)(/.*)?$|^@(electric-sql|neondatabase|prisma)/`;

/**
 * AGENTS.md rule 11: no model call outside the ModelGateway. The provider SDK is imported only by
 * the Anthropic adapter, whose fetch goes through the gateway's own egress guard, and by the docs
 * eval harness. A separate rule id from no-restricted-imports, so it adds to the lists above
 * instead of replacing them, and it covers tests too.
 */
const MODEL_SDKS = [
  {
    // Anchored, like DB_DRIVERS: a gitignore-style "ai" would also refuse "./ai".
    regex: String.raw`^(@anthropic-ai|@ai-sdk|@mistralai|@langchain)/|^(openai|ai|ollama|cohere-ai|groq-sdk|replicate|@google/genai|@google/generative-ai|@google-cloud/vertexai|@aws-sdk/client-bedrock-runtime|@azure/openai)(/.*)?$`,
    message:
      "Model calls go through the ModelGateway (@enidjs/agents), which reserves the budget and keeps untrusted text out of instructions. Only packages/agents/src/anthropic.ts imports a provider SDK.",
  },
];

/**
 * AGENTS.md rule 14: outbound requests go through the egress guard. @enidjs/server/internal (the
 * model provider's own guard) and @enidjs/next/internal (the raw, pinned transport) are for Enid's
 * own wiring: the ModelGateway in @enidjs/next and the live model transport in @enidjs/testing.
 * Anywhere else, app code included, importing them is refused. Same rule id as MODEL_SDKS, so the
 * blocks below give each file the full list it needs.
 */
const INTERNAL_MESSAGE =
  "Enid's internal subpaths are for its own wiring (the ModelGateway and the live eval transport), never for app code. Reach the network through the egress guard: createEnidApp({ egress }) or an action's ctx.fetch.";
/** The package subpath, or any path (relative or absolute) into either package's internal module. */
const INTERNAL_SOURCE = String.raw`^@enidjs/[^/]+/internal$|(^|/)(next|server)/src/internal(\.[cm]?[jt]sx?)?$`;
const INTERNAL = { regex: INTERNAL_SOURCE, message: INTERNAL_MESSAGE };
const asSelector = (re) => re.replace(/\//g, "\\/");
/**
 * The same paths where the import rules do not look: given to import() or to any call (require,
 * an alias of it, createRequire's, module.require, require.call), or written in a template. A
 * guard rail, not a boundary: a path built from pieces at run time gets past it.
 */
const INTERNAL_SYNTAX = [
  { selector: `ImportExpression[source.value=/${asSelector(INTERNAL_SOURCE)}/]`, message: INTERNAL_MESSAGE },
  { selector: `CallExpression > Literal[value=/${asSelector(INTERNAL_SOURCE)}/]`, message: INTERNAL_MESSAGE },
  {
    selector: `TemplateElement[value.raw=/${asSelector(String.raw`@enidjs/(next|server)/internal|(next|server)/src/internal`)}/]`,
    message: INTERNAL_MESSAGE,
  },
];
/** Inside the two packages, their own internal module by a relative path. */
const INTERNAL_LOCAL = { regex: String.raw`^\.{1,2}/(.*/)?internal(\.[cm]?[jt]sx?)?$`, message: INTERNAL_MESSAGE };
const INTERNAL_USERS = [
  "packages/next/src/models.ts",
  "packages/testing/src/live.ts",
  "packages/agents/test/anthropic.test.ts",
  // It writes the paths as probe code, to show the rule refuses them.
  "tools/lint-rules.test.mjs",
];
const SDK_USERS = ["packages/agents/src/anthropic.ts", "apps/docs/eval/**"];

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/.turbo/**", "**/.next/**"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ["packages/**/*.{ts,tsx,mts,cts,js,mjs,cjs}", "apps/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"],
    ignores: ["packages/postgres/src/connect.ts", "**/test/**", "**/*.test.ts", "**/*.test.mjs"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: DB_DRIVERS,
              message:
                "Only packages/postgres/src/connect.ts opens database connections. Run queries through withTenant(orgId, fn) from @enidjs/postgres.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/core/src/**/*.ts"],
    ignores: ["packages/core/src/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: CORE_FORBIDDEN,
          paths: NODE_BUILTINS.map((name) => ({ name, message: "core runs on any host: no Node-only modules." })),
        },
      ],
      // AGENTS.md rule 13.
      "no-eval": "error",
      "no-new-func": "error",
      "no-implied-eval": "error",
    },
  },
  {
    // @enidjs/identity: pure types and rules of Enid Auth, with no dependencies at all (plan
    // 2026-12-01-enid-identity-phase-1, Part 1). Only its own files, by relative path.
    files: ["packages/identity/src/**/*.ts"],
    ignores: ["packages/identity/src/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: String.raw`^(?!\.{1,2}/)`,
              message: "@enidjs/identity imports nothing outside itself: no packages, no node:*. Put host code in @enidjs/auth.",
            },
          ],
        },
      ],
      "no-eval": "error",
      "no-new-func": "error",
      "no-implied-eval": "error",
    },
  },
  {
    // contracts.ts is security-critical (AGENTS.md) and kept identical to the reviewed draft.
    // Its two `\-` escapes in character classes are harmless; remove them in a reviewed PR.
    files: ["packages/core/src/contracts.ts"],
    rules: { "no-useless-escape": "off" },
  },
  {
    files: ["**/*.{ts,tsx,mts,cts,js,mjs,cjs}"],
    ignores: [...SDK_USERS, ...INTERNAL_USERS],
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", { patterns: [...MODEL_SDKS, INTERNAL] }],
      "no-restricted-syntax": ["error", ...INTERNAL_SYNTAX],
    },
  },
  {
    files: ["packages/next/src/**/*.{ts,tsx}", "packages/server/src/**/*.{ts,tsx}"],
    ignores: [...INTERNAL_USERS, "packages/next/src/internal.ts", "packages/server/src/internal.ts"],
    rules: { "@typescript-eslint/no-restricted-imports": ["error", { patterns: [...MODEL_SDKS, INTERNAL, INTERNAL_LOCAL] }] },
  },
  {
    files: INTERNAL_USERS,
    rules: { "@typescript-eslint/no-restricted-imports": ["error", { patterns: MODEL_SDKS }] },
  },
  {
    files: SDK_USERS,
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", { patterns: [INTERNAL] }],
      "no-restricted-syntax": ["error", ...INTERNAL_SYNTAX],
    },
  },
  {
    files: ["**/*.mjs", "**/*.js"],
    languageOptions: { globals: { console: "readonly", URL: "readonly", process: "readonly" } },
  },
);

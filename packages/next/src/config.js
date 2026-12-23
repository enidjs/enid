/**
 * withEnid(nextConfig): the Next.js config wrapper (BUILD_PLAN M1-6).
 *
 * Plain JavaScript on purpose: Next.js loads next.config with Node, which does not strip types
 * from files inside node_modules. Import it as "@enidjs/next/config".
 *
 * - Compiles the @enidjs packages, which ship TypeScript source.
 * - Adds baseline security headers on every route, and no-store / noindex on /_enid routes.
 * - Serves the front door (M3-13) at the addresses agents look for: /llms.txt, /<path>.md,
 *   /.well-known/agent-card.json, and /.well-known/ai-catalog.json, rewritten to /_enid. So is
 *   /.well-known/oauth-authorization-server, where an agent finds how to sign in (R1-3). The app's
 *   own rewrites keep working; ours run after its files and before its dynamic routes.
 * - Refuses cacheComponents: it turns on Partial Prerendering, which the Next.js docs call
 *   incompatible with a nonce-based Content-Security-Policy (guides/content-security-policy.md).
 */
const ENID_PACKAGES = [
  "@enidjs/core",
  "@enidjs/identity",
  "@enidjs/react",
  "@enidjs/server",
  "@enidjs/auth",
  "@enidjs/identity-react",
  "@enidjs/agents",
  "@enidjs/next",
  "@enidjs/postgres",
  "@enidjs/starter-marketing",
  "@enidjs/starter-blank",
];

/** The front door's public addresses (M3-13). A page path is at most 120 characters; .md is added. */
const FRONT_DOOR = [
  { source: "/llms.txt", destination: "/_enid/llms.txt" },
  { source: "/.well-known/agent-card.json", destination: "/_enid/agent-card.json" },
  { source: "/.well-known/ai-catalog.json", destination: "/_enid/ai-catalog.json" },
  { source: "/.well-known/oauth-authorization-server", destination: "/_enid/connect/metadata" },
  { source: "/:path+.md", destination: "/_enid/md/:path+.md" },
];

/**
 * @param {import("next").NextConfig} [config]
 * @returns {import("next").NextConfig}
 */
export function withEnid(config = {}) {
  if (config.cacheComponents) {
    throw new Error(
      "withEnid: cacheComponents turns on Partial Prerendering, which Next.js documents as incompatible with Enid's nonce-based Content-Security-Policy. Remove cacheComponents.",
    );
  }
  const userHeaders = config.headers;
  const userRewrites = config.rewrites;
  return {
    ...config,
    poweredByHeader: false,
    transpilePackages: [...new Set([...(config.transpilePackages ?? []), ...ENID_PACKAGES])],
    async rewrites() {
      const theirs = userRewrites ? await userRewrites() : [];
      if (Array.isArray(theirs)) return { beforeFiles: [], afterFiles: [...FRONT_DOOR, ...theirs], fallback: [] };
      return {
        beforeFiles: theirs.beforeFiles ?? [],
        afterFiles: [...FRONT_DOOR, ...(theirs.afterFiles ?? [])],
        fallback: theirs.fallback ?? [],
      };
    },
    async headers() {
      return [
        {
          source: "/:path*",
          headers: [
            { key: "X-Content-Type-Options", value: "nosniff" },
            { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
            { key: "X-Frame-Options", value: "DENY" },
          ],
        },
        {
          // Every handler is noindex, except the stylesheet, its fonts, and uploaded files (M3-6).
          source: "/_enid/:path((?!theme\\.css$|fonts/|assets/).*)",
          headers: [{ key: "X-Robots-Tag", value: "noindex" }],
        },
        {
          // Every handler is uncached, except the stylesheet, its fonts, uploaded files, and the
          // front door's artifacts (M3-13), which set their own caching per published version.
          source: "/_enid/:path((?!theme\\.css$|fonts/|assets/|llms\\.txt$|agent-card\\.json$|ai-catalog\\.json$|md/).*)",
          headers: [{ key: "Cache-Control", value: "no-store" }],
        },
        ...(userHeaders ? await userHeaders() : []),
      ];
    },
  };
}

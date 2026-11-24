/**
 * withEnid(nextConfig): the Next.js config wrapper (BUILD_PLAN M1-6).
 *
 * Plain JavaScript on purpose: Next.js loads next.config with Node, which does not strip types
 * from files inside node_modules. Import it as "@enidjs/next/config".
 *
 * - Compiles the @enidjs packages, which ship TypeScript source.
 * - Adds baseline security headers on every route, and no-store / noindex on /_enid routes.
 * - Refuses cacheComponents: it turns on Partial Prerendering, which the Next.js docs call
 *   incompatible with a nonce-based Content-Security-Policy (guides/content-security-policy.md).
 */
const ENID_PACKAGES = ["@enidjs/core", "@enidjs/react", "@enidjs/server", "@enidjs/next"];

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
  return {
    ...config,
    poweredByHeader: false,
    transpilePackages: [...new Set([...(config.transpilePackages ?? []), ...ENID_PACKAGES])],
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
          // Every handler is uncached and noindex, except the stylesheet and uploaded files (M3-6),
          // which set their own caching.
          source: "/_enid/:path((?!theme\\.css$|assets/).*)",
          headers: [
            { key: "Cache-Control", value: "no-store" },
            { key: "X-Robots-Tag", value: "noindex" },
          ],
        },
        ...(userHeaders ? await userHeaders() : []),
      ];
    },
  };
}

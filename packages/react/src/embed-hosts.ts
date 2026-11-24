/**
 * The video players embed@1 may frame (BUILD_PLAN M3-14; threat T-05). A small module of its own
 * so the Content-Security-Policy (csp.ts, used by the proxy) reads it without the renderer.
 */
export const EMBED_PROVIDERS = ["youtube", "vimeo"] as const;
export type EmbedProvider = (typeof EMBED_PROVIDERS)[number];

/** Each provider's player origin: the only hosts frame-src ever names. */
export const EMBED_HOSTS: Readonly<Record<EmbedProvider, string>> = {
  youtube: "https://www.youtube-nocookie.com",
  vimeo: "https://player.vimeo.com",
};

/**
 * embed@1: a video from an allowed player (BUILD_PLAN M3-14; threat T-05).
 *
 * The graph names a provider and a video id, never a URL: the player address is built here from
 * the two, so no graph value can point a frame anywhere else. Ids are checked per provider. A site
 * allows providers with `embeds` (SitePolicy, the proxy's CSP); an embed for a provider it does
 * not allow fails compileTree, so a page never asks for a frame its policy blocks.
 *
 * The frame is lazy-loaded, sandboxed, sends only the origin as referrer, and sits in a fixed
 * 16:9 box so the page does not shift when it loads.
 */
import { createElement } from "react";
import { z } from "zod";
import { defineComponent, PlainText } from "@enidjs/core";
import { EMBED_HOSTS, EMBED_PROVIDERS, type EmbedProvider } from "./embed-hosts";

export { EMBED_HOSTS, EMBED_PROVIDERS, type EmbedProvider } from "./embed-hosts";

const ID_FORMAT: Readonly<Record<EmbedProvider, { pattern: RegExp; message: string }>> = {
  youtube: {
    pattern: /^[A-Za-z0-9_-]{11}$/,
    message: "YouTube video ids are 11 characters: letters, digits, - and _ (the v= part of the link).",
  },
  vimeo: { pattern: /^[0-9]{1,12}$/, message: "Vimeo video ids are digits (the number at the end of the link)." },
};

/** The player address for a video: the provider's host, its embed path, and the start time. */
export function embedSrc(provider: EmbedProvider, id: string, start?: number): string {
  const at = start === undefined || start === 0 ? "" : provider === "youtube" ? `?start=${start}` : `#t=${start}s`;
  return provider === "youtube" ? `${EMBED_HOSTS.youtube}/embed/${id}${at}` : `${EMBED_HOSTS.vimeo}/video/${id}${at}`;
}

export const embed = defineComponent({
  id: "embed",
  version: 1,
  props: z
    .object({
      provider: z.enum(EMBED_PROVIDERS),
      /** The video's id on the provider, e.g. "dQw4w9WgXcQ" or "76979871". */
      id: z.string().max(32),
      /** What the video is, for screen readers. Required. */
      title: PlainText(120).refine((t) => t.trim().length > 0, "Give the video a title: what it shows, for screen readers."),
      /** Where to start, in seconds. */
      start: z.number().int().min(0).max(86_400).optional(),
    })
    .check((ctx) => {
      // Checks run even when another field failed: only an allowed provider with a string id is checked here.
      const f = (ID_FORMAT as Partial<Record<string, { pattern: RegExp; message: string }>>)[String(ctx.value.provider)];
      if (f && typeof ctx.value.id === "string" && !f.pattern.test(ctx.value.id))
        ctx.issues.push({ code: "custom", path: ["id"], message: f.message, input: ctx.value.id });
    }),
  render: (p) =>
    createElement(
      "div",
      { className: "enid-embed" },
      createElement("iframe", {
        src: embedSrc(p.provider, p.id, p.start),
        title: p.title,
        loading: "lazy",
        sandbox: "allow-scripts allow-same-origin allow-presentation",
        referrerPolicy: "strict-origin-when-cross-origin",
        allow: "encrypted-media; picture-in-picture; fullscreen",
        allowFullScreen: true,
      }),
    ),
});

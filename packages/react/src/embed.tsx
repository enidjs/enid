/**
 * embed@1: a video from an allowed player (BUILD_PLAN M3-14; threat T-05).
 *
 * The graph names a provider and a video id, never a URL: the player address is built here from
 * the two, so no graph value can point a frame anywhere else. Ids are checked per provider. A site
 * allows providers with `embeds` (SitePolicy, the proxy's CSP); an embed for a provider it does
 * not allow fails compileTree, so a page never asks for a frame its policy blocks.
 *
 * The page carries a click-to-load placeholder (embed-player.tsx), not the player: a button named
 * by the title, over the site's own poster image if one is given, so a visitor who never plays the
 * video loads nothing from the player's host (A3.8: about 1 MB of script for YouTube). Pressed, it
 * becomes the frame (embed-frame.ts): lazy-loaded, sandboxed, sending only the origin as referrer.
 * Both sit in a fixed 16:9 box, so the page does not shift.
 */
import { createElement } from "react";
import { z } from "zod";
import { defineComponent, ImageUrl, PlainText } from "@enidjs/core";
import { EMBED_HOSTS, EMBED_PROVIDERS, type EmbedProvider } from "./embed-hosts";
import { EmbedPlayer } from "./embed-player";

export { EMBED_HOSTS, EMBED_PROVIDERS, type EmbedProvider } from "./embed-hosts";
export { EMBED_SANDBOX, embedFrame } from "./embed-frame";

/**
 * The components in this package that run in the browser: React client components, which use
 * hooks. Code that evaluates a tree by calling each component as a plain function, outside React's
 * renderer (the API Monitor's page probe), must not call these: a hook there has no renderer to
 * run in. Add every new client component here; packages/next/test/probe.test.ts checks the list
 * against the "use client" files.
 */
export const CLIENT_COMPONENTS: ReadonlySet<unknown> = new Set<unknown>([EmbedPlayer]);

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
      /** A still shown until the video is played: a same-site path or one of the site's image hosts. */
      poster: ImageUrl.optional(),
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
      createElement(EmbedPlayer, {
        src: embedSrc(p.provider, p.id, p.start),
        title: p.title,
        ...(p.poster ? { poster: p.poster } : {}),
      }),
    ),
});

/**
 * What a hosted site starts with (ops/site-image/README.md), from two settings the host gives it:
 *   ENID_STARTER    marketing (the default), restaurant, salon, trades, or blank (the welcome page)
 *   ENID_SITE_NAME  the site's name: in page titles, and in place of the starter's sample name
 *
 * build-context.mjs copies this file to enid/first-content.ts in the image's app, and writes
 * enid/starters/ beside it from create-enid-app's own starters. docker/entrypoint.sh checks both
 * settings before the site starts.
 *
 * The content is published once, while the site has none. The page titles and what a connected site
 * may ask for (links) are read at every start, so a host keeps both settings for the site's life.
 */
import type { EnidAppOptions } from "@enidjs/next";
import { initialGraph as marketing } from "./seed";
import { builtinAgents } from "./starters/agents";
import { SAMPLE_NAME, STARTERS } from "./starters/index";

type Graph = ReturnType<NonNullable<EnidAppOptions["initialGraph"]>>;

const id = process.env.ENID_STARTER || "marketing";
const name = process.env.ENID_SITE_NAME?.trim() || undefined;
const starter = Object.hasOwn(STARTERS, id) ? STARTERS[id as keyof typeof STARTERS] : undefined;
/** The name in the first content's texts, or null for the welcome page, which has none. */
const sample = starter ? SAMPLE_NAME : id === "blank" ? null : "Riverside Plumbing";
/** What the site is called: its own name, or its starter's until it has one. */
const siteName = name ?? starter?.name ?? sample;

/** The value with the sample name replaced in every text. Keys, and so ids, stay as they are. */
function named<T>(value: T, from: string, to: string): T {
  if (typeof value === "string") return value.split(from).join(to) as T;
  if (Array.isArray(value)) return value.map((v) => named(v, from, to)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, named(v, from, to)])) as T;
  return value;
}

const content = (): Graph => {
  const graph = starter ? { ...(starter.graph as unknown as Graph), ...builtinAgents } : marketing();
  return (sample && siteName ? named(graph, sample, siteName) : graph) as Graph;
};

/** Spread into createEnidApp in enid/site.ts. */
export const firstContent: Pick<EnidAppOptions, "initialGraph" | "seo" | "links"> = {
  ...(id === "blank" ? {} : { initialGraph: content }),
  ...(siteName ? { seo: { siteName, titleTemplate: `%s | ${siteName}` } } : {}),
  ...(starter ? { links: starter.links } : {}),
};

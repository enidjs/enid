/** The test site: a fixed, read-only storage with a published version and a draft. */
import { z } from "zod";
import { createRegistry, defineAction, graphFrom, type Graph, type JsonObject, type StorageAdapter } from "@enid/core";
import { actionRunner, memoryIdempotencyStore } from "@enid/server";
import { PRIMITIVES } from "@enid/react";
import { createEnidSite } from "../../src/index";

const PROJECT = "test-site";
const box = (id: string, component: string, props: JsonObject, children?: JsonObject[]) =>
  (children ? { id, component, props, slots: { children } } : { id, component, props }) as JsonObject;

const home = (headline: string) => ({
  type: "page" as const,
  data: {
    title: "Home",
    description: "The Enid test site",
    slots: {
      main: [
        box("hero", "box@1", { as: "section" }, [
          box("h", "text@1", { text: headline, as: "h1" }),
          box("img", "image@1", { src: "https://cdn.example.com/hero.jpg", alt: "Hero" }),
          box("go", "link@1", { href: "/pricing", text: "Pricing" }),
        ]),
      ],
    },
  },
});
const pricing = {
  type: "page" as const,
  data: {
    title: "Pricing",
    slots: {
      main: [
        box("rt", "richtext@1", {
          doc: {
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text: "<b>Plans</b>", marks: [{ type: "bold" }] }] }],
          },
        }),
      ],
    },
  },
};
const route = (page: string) => ({ type: "route" as const, data: { page } });

function build(nodes: Parameters<typeof graphFrom>[0]): Graph {
  const r = graphFrom(nodes);
  if (!r.ok) throw new Error(r.finding.message);
  return r.graph;
}
const VERSIONS: Record<string, Graph> = {
  "v-published": build({ home: home("Welcome to Enid"), pricing, "route:/": route("home"), "route:/pricing": route("pricing") }),
  "v-draft": build({ home: home("Draft headline"), "route:/": route("home") }),
};

const storage: StorageAdapter = {
  async getPublishedVersion(projectId, env) {
    return projectId === PROJECT && env === "production" ? "v-published" : null;
  },
  async readNode(projectId, version, nodeId) {
    const graph = projectId === PROJECT ? VERSIONS[version] : undefined;
    if (!graph) throw new Error(`Version ${version} is not in project ${projectId}.`);
    const n = graph.get(nodeId);
    return n ? { type: n.type, data: n.data } : null;
  },
  commit: () => Promise.reject(new Error("read-only test storage")),
  publish: () => Promise.reject(new Error("read-only test storage")),
  changeSetsSince: () => Promise.reject(new Error("read-only test storage")),
  appendAudit: () => Promise.reject(new Error("read-only test storage")),
  trySpend: () => Promise.reject(new Error("read-only test storage")),
};

const echo = defineAction({
  id: "site.echo",
  description: "Echo a message (test)",
  input: z.object({ message: z.string().max(100) }),
  requires: "graph.read",
  expose: "anonymous",
  run: ({ input }) => ({ echoed: input.message }),
});

export const site = createEnidSite({
  projectId: PROJECT,
  storage,
  registry: createRegistry(PRIMITIVES),
  policy: { imageHosts: ["cdn.example.com"] },
  // Test only: an AuthAdapter trusting a header. A real app maps its verified session (SPEC §12);
  // devAuth refuses to run here because next start is production.
  auth: {
    authenticate: async (request) => {
      const who = request.headers.get("x-test-user");
      if (who === "editor") return { actor: { type: "user", id: "eddie", role: "editor" } };
      if (who === "viewer") return { actor: { type: "user", id: "vic", role: "viewer" } };
      return null;
    },
  },
  actions: {
    runner: actionRunner({
      projectId: PROJECT,
      actions: [echo],
      policy: { policyContext: async (_p, actor) => (actor.id === "anonymous" ? { actor: { ...actor }, granted: ["graph.read"] } : null) },
      idempotency: memoryIdempotencyStore(),
      audit: async () => undefined,
    }),
    exposure: (id) => (id === "site.echo" ? "anonymous" : undefined),
  },
});

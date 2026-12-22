/** The change-set service publish.test.ts and its child process publish with: one owner who may do everything here. */
import { z } from "zod";
import { actorKey, createRegistry, defineComponent, type ActorRef } from "@enidjs/core";
import { changeSetService, versionService } from "@enidjs/server";
import type { PostgresStorageAdapter } from "../src/index";

export const owner: ActorRef = { type: "user", id: "owner" };
const registry = createRegistry([
  defineComponent({
    id: "box",
    version: 1,
    props: z.object({ label: z.string().optional() }),
    slots: ["content"],
    render: () => null,
  }),
]);
const policy = {
  policyContext: async (_project: string, actor: ActorRef) =>
    actorKey(actor) === actorKey(owner)
      ? {
          actor: { ...owner, role: "owner" as const },
          granted: ["pages.write" as const, "publish" as const, "rollback" as const],
          stepUp: true,
        }
      : null,
};
export const publisher = (store: PostgresStorageAdapter) =>
  changeSetService({ storage: store, changeSets: store, control: store, history: store, policy, registry });
export const versions = (store: PostgresStorageAdapter) =>
  versionService({ storage: store, history: store, policy, registry, changeSets: store });

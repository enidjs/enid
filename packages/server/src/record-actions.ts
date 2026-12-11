/**
 * The generic records actions (Track A2): records.create, records.update and records.archive,
 * through the shared action runner, so a page's form, an outside client, and MCP all take the same
 * path: strict input, decide(), idempotency, audit.
 *
 * Each requires records.own.write, which no one holds by default. The runner asks recordAccess for
 * the collection's rule (read from the published graph, never from the caller), and decide()
 * allows it only for a signed-in visitor and only where the rule is "own". The action then calls
 * appRecordsService as the caller, which decides again and names the visitor as owner in every
 * store call. Outputs carry ids and flags only, never a record's text.
 */
import { z } from "zod";
import { CollectionNameSchema, FieldNameSchema, type ActionDef, type RecordAccessRule, type RecordOp } from "@enidjs/core";
import { ActionError } from "./actions";
import { AppRecordsError, type AppRecordsService } from "./app-records";
import { PolicyDeniedError } from "./changesets";

const RecordId = z.string().regex(/^[0-9a-fA-F-]{36}$/, "A record id, as the records actions return it.");
const Values = z
  .record(FieldNameSchema, z.union([z.string().max(20_000), z.number().finite(), z.boolean(), z.null()]))
  .refine((v) => Object.keys(v).length <= 100, "At most 100 fields.");

/** Which operation each records action is, for the runner's rule. */
const OPS: Readonly<Record<string, RecordOp>> = { "records.create": "create", "records.update": "update", "records.archive": "archive" };
export const RECORD_ACTION_IDS = Object.keys(OPS);

async function hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The service's refusals as the runner reports them: 4xx to the caller, never internals. */
async function asCaller<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof PolicyDeniedError) throw new ActionError(403, e.message);
    if (e instanceof AppRecordsError) throw new ActionError(e.status, e.message);
    throw e;
  }
}

export function appRecordActions(service: AppRecordsService) {
  const create: ActionDef<
    { collection: string; values: Record<string, string | number | boolean | null> },
    { id: string; created: boolean }
  > = {
    id: "records.create",
    description: "Store a record you own in a collection that lets visitors create their own.",
    input: z.object({ collection: CollectionNameSchema, values: Values }).strict(),
    output: z.object({ id: RecordId, created: z.boolean() }).strict(),
    requires: "records.own.write",
    run: ({ input, ctx }) =>
      asCaller(async () => {
        // The record's own key: this caller's call key, so a retry stores it once and another caller's never finds it.
        const key = await hex(`${ctx.principal.type}:${ctx.principal.id}|${ctx.idempotencyKey}`);
        return service.create(ctx.projectId, ctx.principal, { collection: input.collection, values: input.values, idempotencyKey: key });
      }),
  };
  const update: ActionDef<
    { collection: string; id: string; values: Record<string, string | number | boolean | null> },
    { id: string; updated: boolean }
  > = {
    id: "records.update",
    description: "Change fields of a record you own. Fields not sent keep their values; a field sent as null is cleared.",
    input: z.object({ collection: CollectionNameSchema, id: RecordId, values: Values }).strict(),
    output: z.object({ id: RecordId, updated: z.boolean() }).strict(),
    requires: "records.own.write",
    run: ({ input, ctx }) =>
      asCaller(async () => {
        const after = await service.update(ctx.projectId, ctx.principal, input);
        if (!after) throw new ActionError(404, `You have no record ${input.id} in "${input.collection}". Check the id.`);
        return { id: after.id, updated: true };
      }),
  };
  const archive: ActionDef<{ collection: string; id: string }, { archived: boolean }> = {
    id: "records.archive",
    description: "Archive a record you own. It leaves your lists and can no longer change.",
    input: z.object({ collection: CollectionNameSchema, id: RecordId }).strict(),
    output: z.object({ archived: z.boolean() }).strict(),
    requires: "records.own.write",
    run: ({ input, ctx }) => asCaller(() => service.archive(ctx.projectId, ctx.principal, input)),
  };
  return [create, update, archive] as const;
}

/**
 * The runner's recordAccess hook for the records actions: the published collection's rule for the
 * action's operation. Null for any other action, so a host's own action is never granted this way.
 */
export function recordActionAccess(service: AppRecordsService, projectId: string) {
  return async (actionId: string, input: unknown): Promise<RecordAccessRule | null> => {
    const op = Object.hasOwn(OPS, actionId) ? OPS[actionId] : undefined;
    if (!op) return null;
    const name = (input as { collection?: unknown } | null)?.collection;
    if (typeof name !== "string") return "none";
    return (await service.access(projectId, name))?.[op] ?? "none";
  };
}

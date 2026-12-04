/**
 * The dev store: development only, and a restart keeps the graph (BUILD_PLAN M2-2).
 * Run: tsx test/dev-store.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineComponent } from "@enidjs/core";
import { changeSetService, devStore, freezeService, tokenScoped, tokenService } from "../src/index";
import { Directory } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const registry = createRegistry([defineComponent({ id: "core.box", version: 1, props: z.object({}), render: () => null })]);
const settle = () => new Promise((r) => setTimeout(r, 10));

await test("the dev store refuses to run in production", async () => {
  await assert.rejects(devStore({ nodeEnv: "production" }), /development only.*PostgreSQL/s);
  assert.ok(await devStore({ nodeEnv: "development" }));
});

await test("with persistence, every change is saved and a new store restores all of it", async () => {
  let saved: string | null = null;
  let saves = 0;
  const persistence = {
    load: () => saved,
    save: (text: string) => {
      saved = text;
      saves++;
    },
  };
  const dir = new Directory();
  const owner = dir.add(
    { type: "user", id: "owner" },
    { role: "owner", granted: ["graph.read", "pages.write", "publish", "policy.manage"], stepUp: true },
  );

  const first = await devStore({ persistence, nodeEnv: "development" });
  first.bootstrap(P);
  const changes = changeSetService({ storage: first, changeSets: first, control: first, policy: dir, registry });
  const r = await changes.propose(
    { projectId: P, intent: "Add home", ops: [{ op: "createNode", nodeId: "home", type: "page", data: { title: "Hi" } }] },
    owner,
  );
  const published = await changes.publish(P, r.id, "production");
  assert.equal(published.status, "published");
  const tokens = tokenService({
    tokens: first,
    policy: tokenScoped(dir, first),
    control: first,
    audience: "http://localhost:3000",
    audit: (e) => first.appendAudit(e),
  });
  const minted = await tokens.mint(P, owner, { scopes: ["graph.read"] });
  await freezeService({ control: first, policy: dir, audit: (e) => first.appendAudit(e) }).set(P, true, owner);
  await settle();
  assert.ok(saves > 0 && saved);

  const second = await devStore({ persistence, nodeEnv: "development" });
  assert.equal(await second.getPublishedVersion(P, "production"), published.status === "published" ? published.version : "");
  assert.deepEqual(second.live(P).get("home"), { type: "page", data: { title: "Hi" } });
  assert.equal((await second.getChangeSet(P, r.id))?.status, "published");
  assert.equal(await second.isFrozen(P), true);
  const again = tokenService({
    tokens: second,
    policy: tokenScoped(dir, second),
    control: second,
    audience: "http://localhost:3000",
    audit: async () => undefined,
  });
  assert.ok((await again.verify(P, minted.token)).ok, "a token survives the restart");
  assert.equal((await second.listVersions(P, 10))[0]?.intent, "Add home");
  assert.ok(second.audit.some((e) => e.action === "project.freeze"));
});

await test("a snapshot in an unknown format is refused with a fix", async () => {
  await assert.rejects(
    devStore({ persistence: { load: () => JSON.stringify({ format: 9 }), save: () => undefined }, nodeEnv: "development" }),
    /format 9.*Delete it/,
  );
});

/* ---------- several processes sharing one snapshot (next dev) ---------- */

/** One snapshot "file" and one lock, as dev-file.ts gives every process of next dev. */
function sharedFile() {
  let text: string | null = null;
  let version = 0;
  let held: Promise<void> = Promise.resolve();
  const saves: number[] = [];
  return {
    saves,
    persistence: (who: number) => ({
      load: () => text,
      save: (t: string) => {
        text = t;
        version++;
        saves.push(who);
      },
      stamp: async () => (text === null ? null : String(version)),
      async exclusive<T>(fn: () => Promise<T>): Promise<T> {
        const before = held;
        let release!: () => void;
        held = new Promise<void>((r) => (release = r));
        await before;
        try {
          return await fn();
        } finally {
          release();
        }
      },
    }),
  };
}

await test("processes sharing a snapshot: one seeds, another started early still serves the seeded page", async () => {
  const file = sharedFile();
  const a = await devStore({ persistence: file.persistence(1), nodeEnv: "development" });
  const b = await devStore({ persistence: file.persistence(2), nodeEnv: "development" });
  // The CI failure: b loaded after a's bootstrap, before a's welcome page, and never looked again.
  await a.bootstrap(P);
  assert.ok(await b.getPublishedVersion(P, "production"), "b sees the bootstrap");
  const dir = new Directory();
  const owner = dir.add({ type: "user", id: "owner" }, { role: "owner", granted: ["graph.read", "pages.write", "publish"], stepUp: true });
  const changes = changeSetService({ storage: a, changeSets: a, control: a, policy: dir, registry });
  const r = await changes.propose(
    { projectId: P, intent: "Welcome", ops: [{ op: "createNode", nodeId: "home", type: "page", data: { title: "Hi" } }] },
    owner,
  );
  const published = await changes.publish(P, r.id, "production");
  assert.equal(published.status, "published");
  const version = (await b.getPublishedVersion(P, "production")) as string;
  assert.deepEqual(
    await b.readNode(P, version, "home"),
    { type: "page", data: { title: "Hi" }, tainted: false },
    "b serves the welcome page",
  );
});

await test("processes sharing a snapshot: concurrent changes from each are all kept", async () => {
  const file = sharedFile();
  const stores = await Promise.all([1, 2, 3].map((n) => devStore({ persistence: file.persistence(n), nodeEnv: "development" })));
  await stores[0]?.bootstrap(P);
  const event = (n: number, i: number) => ({
    at: new Date(0).toISOString(),
    projectId: P,
    actor: { type: "user" as const, id: `u${n}` },
    action: `a.${i}`,
    decision: "allow" as const,
  });
  await Promise.all(stores.flatMap((st, n) => Array.from({ length: 20 }, (_, i) => st.appendAudit(event(n, i)))));
  const fresh = await devStore({ persistence: file.persistence(9), nodeEnv: "development" });
  const kept = fresh.audit.map((e) => `${e.actor.id}:${e.action}`);
  assert.equal(new Set(kept).size, 60, "no process overwrote another's events");
  assert.ok(new Set(file.saves).size >= 3, "every process saved");
  assert.equal(typeof fresh.snapshot(), "string", "the readers stay synchronous");
  fresh.clock = () => new Date(5);
  assert.equal(fresh.clock().getTime(), 5, "hooks set on the store still work");
});

await test("processes sharing a snapshot: a scheduled slot is claimed once among them", async () => {
  const file = sharedFile();
  const stores = await Promise.all([1, 2, 3].map((n) => devStore({ persistence: file.persistence(n), nodeEnv: "development" })));
  const slot = new Date("2026-11-24T09:00:00Z");
  const claims = await Promise.all(stores.flatMap((st) => [st.claimTaskSlot(P, "report", slot), st.claimTaskSlot(P, "report", slot)]));
  assert.equal(claims.filter(Boolean).length, 1, "six claims from three processes, one winner");
  await stores[2]?.finishTaskRun(P, "report", slot, { ok: true });
  assert.equal((await stores[0]?.listTaskRuns(P, 5))?.[0]?.status, "succeeded", "every process sees how it ended");
});

await test("maintenance cases (M4-13): once per key, a person's decision only, the same refusals as 0022, and kept across a restart", async () => {
  let saved: string | null = null;
  const persistence = { load: () => saved, save: (t: string) => void (saved = t) };
  const st = await devStore({ persistence, nodeEnv: "development" });
  const v = await st.bootstrap(P);
  const vOther = await st.bootstrap("other");
  const key = (n: number) => n.toString(16).padStart(32, "0");
  const base = {
    projectId: P,
    source: "monitor" as const,
    kind: "action" as const,
    target: "action:leads.refer",
    foundBy: "run-1",
    failingVersion: v,
    goodVersion: v,
    diagnosis: { tier: 1 as const, remedy: { kind: "code" as const, action: "leads.refer" }, summary: "It throws." },
    test: { kind: "file" as const, path: "test/regressions/x.test.ts", source: "test()" },
    fix: null,
    status: "code_waiting" as const,
    reason: null,
    changeSetId: null,
    runId: null,
    costUsd: 0,
  };
  const id = await st.createMaintenanceCase({ ...base, key: key(1) });
  assert.ok(id);
  assert.equal(await st.createMaintenanceCase({ ...base, key: key(1) }), null, "one case per key");
  assert.equal(await st.getMaintenanceCase("other", id), null, "another project's case is not found");
  await assert.rejects(st.createMaintenanceCase({ ...base, key: key(2), status: "proposed" }), /names its change set/);
  await assert.rejects(st.createMaintenanceCase({ ...base, key: key(3), test: null }), /carries its failing test/);
  await assert.rejects(st.createMaintenanceCase({ ...base, key: key(4), status: "approved" }), /only a person's decision/);
  await assert.rejects(st.createMaintenanceCase({ ...base, key: key(5), reason: "Free text" }), /short code/);
  await assert.rejects(st.createMaintenanceCase({ ...base, key: "nope" }), /32 hex digits/);
  await assert.rejects(st.createMaintenanceCase({ ...base, key: key(6), goodVersion: vOther }), /not a version of project/);
  await assert.rejects(st.decideMaintenanceCase(P, id, { status: "approved", decidedBy: "" }), /who decided/);
  // As the Postgres adapter (the review of c75a1b0): the same checks, in the same order.
  for (const [bad, why] of [
    [{ costUsd: Number.NaN }, /costUsd/],
    [{ costUsd: 1e6 }, /costUsd/],
    [{ fix: { files: [{ path: "a.ts", content: "x".repeat(600_000) }] } }, /KiB/],
    [{ diagnosis: [] }, /JSON object/],
    [{ target: "a\u0000b" }, /NUL/],
  ] as const)
    await assert.rejects(st.createMaintenanceCase({ ...base, key: key(7), ...(bad as object) } as never), why);
  assert.ok(
    await st.createMaintenanceCase({ ...base, key: key(8), target: "🙂".repeat(150) }),
    "150 characters, as PostgreSQL counts them",
  );
  assert.equal(
    await st.createMaintenanceCase({ ...base, key: key(1), goodVersion: vOther }),
    null,
    "a duplicate writes nothing, whatever else it names",
  );
  await assert.rejects(st.decideMaintenanceCase(P, id, { status: "skipped", decidedBy: "agent:x" } as never), /not "skipped"/);
  const cheap = await st.createMaintenanceCase({ ...base, key: key(9), costUsd: 4e-7 });
  assert.equal((await st.getMaintenanceCase(P, cheap as string))?.costUsd, 0, "numeric(12, 6)");
  assert.ok((await st.listMaintenanceCases(P, Number.NaN)).length > 0);
  assert.equal(await st.decideMaintenanceCase(P, id, { status: "pr_opened", pullRequest: "https://git.example/pr/1" }), false);
  assert.equal(await st.decideMaintenanceCase("other", id, { status: "approved", decidedBy: "user:owner" }), false);
  assert.equal(await st.decideMaintenanceCase(P, id, { status: "approved", decidedBy: "user:owner" }), true);
  assert.equal(await st.decideMaintenanceCase(P, id, { status: "declined", decidedBy: "user:other" }), false, "decided once");
  await assert.rejects(st.decideMaintenanceCase(P, id, { status: "pr_opened", pullRequest: "http://git.example/pr/1" }), /https/);
  assert.equal(await st.decideMaintenanceCase(P, id, { status: "pr_opened", pullRequest: "https://git.example/pr/1" }), true);
  await settle();

  const again = await devStore({ persistence, nodeEnv: "development" });
  const got = await again.getMaintenanceCase(P, id);
  assert.deepEqual([got?.status, got?.decidedBy, got?.pullRequest], ["pr_opened", "user:owner", "https://git.example/pr/1"]);
  assert.deepEqual([...(await again.maintenanceKeys(P, [key(1), key(2)]))], [key(1)]);
  assert.equal((await again.listMaintenanceCases(P, 10)).length, 3, "every case was kept");
});

await test("breachedWatches (M4-13): closed as breached since a time, newest first, this project only", async () => {
  const st = await devStore({ nodeEnv: "development" });
  const v = await st.bootstrap(P);
  const watch = (at: string) => ({
    projectId: P,
    changeSetId: "cs",
    env: "production" as const,
    version: v,
    previousVersion: v,
    author: { type: "user" as const, id: "owner" },
    autoRollback: false,
    targets: ["route:/"],
    startedAt: at,
    nextCheckAt: at,
    baseline: { probes: [], before: { calls: 0, errors: 0 }, atStart: { calls: 0, errors: 0 } },
  });
  const close = async (id: string, status: "breached" | "kept", at: string) =>
    st.advanceWatch(P, id, 0, {
      checksDone: 1,
      nextCheckAt: null,
      results: [],
      status,
      breach: status === "breached" ? { kind: "probe", target: "route:/", detail: "fails" } : null,
      closedAt: at,
    });
  const [a, b, c, open] = await Promise.all(["01", "02", "03", "04"].map((d) => st.createWatch(watch(`2026-12-${d}T10:00:00.000Z`))));
  await close(a as string, "breached", "2026-12-01T11:00:00.000Z");
  await close(b as string, "breached", "2026-12-02T11:00:00.000Z");
  await close(c as string, "kept", "2026-12-03T11:00:00.000Z");
  assert.ok(open);
  assert.deepEqual(
    (await st.breachedWatches(P, "2026-12-01T00:00:00.000Z", 10)).map((w) => w.id),
    [b, a],
  );
  assert.deepEqual(
    (await st.breachedWatches(P, "2026-12-02T00:00:00.000Z", 10)).map((w) => w.id),
    [b],
  );
  assert.deepEqual(await st.breachedWatches("other", "2000-01-01T00:00:00.000Z", 10), []);
});

console.log(`\n${passed} tests passed`);

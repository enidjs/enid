/**
 * "Needs you" (R2-3): each kind of thing is listed in plain words with what to press, and leaves the
 * list when it is settled; words from outside the team are never in it; one store that cannot be
 * read never hides the rest; a site that tells nobody says so; reading needs graph.read.
 * Run: tsx test/needs.test.ts
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { needsText, targetName, type NeedsKind, type NeedsList, type RunStatus } from "@enidjs/core";
import { devStore, memorySiteLinks, needsService, PolicyDeniedError, type NeedsDeps } from "../src/index";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const NOW = Date.parse("2026-12-22T09:00:00Z");
const TOLD = { digest: true, urgent: true, lacks: [] } as const;

async function world(over: Partial<NeedsDeps> = {}) {
  const store = await devStore();
  let clock = NOW;
  store.clock = () => new Date(clock);
  const base = await store.bootstrap(P);
  const needs = needsService({
    projectId: P,
    changeSets: store,
    runs: store,
    watches: store,
    cases: store,
    monitorRuns: store,
    outbox: store,
    delivery: TOLD,
    policy: {
      policyContext: async (_p, actor) =>
        actor.id === "nobody"
          ? { actor: { type: "user", id: "nobody", role: "viewer" }, granted: [] }
          : { actor: { type: "user", id: actor.id, role: "viewer" }, granted: ["graph.read"] },
    },
    now: () => new Date(clock),
    ...over,
  });
  const change = (
    o: {
      intent?: string;
      status?: "awaiting_approval" | "approved" | "published" | "rolled_back";
      tainted?: boolean;
      actor?: string;
      type?: "agent" | "user" | "external-agent";
      security?: boolean;
    } = {},
  ) =>
    store.createChangeSet({
      projectId: P,
      baseVersion: base,
      actor: { type: o.type ?? "agent", id: o.actor ?? "enid.seo-manager" },
      intent: o.intent ?? "Shorten the pricing title",
      ops: [{ op: "setField", nodeId: "home", path: ["title"], value: "Roofs" }],
      status: o.status ?? "awaiting_approval",
      classification: { rung: 0, riskClass: o.security ? "security" : "content", destructive: false, touched: ["home"] },
      findings: [],
      tainted: o.tainted ?? false,
    });
  let n = 0;
  const run = async (status: RunStatus, agent = "enid.seo-manager", retry = false) => {
    clock += 1000;
    const { id } = await store.createRun(P, {
      agentNode: `agent:${agent}`,
      agent,
      trigger: {},
      idempotencyKey: `needs-test-key-${String(++n).padStart(4, "0")}`,
    });
    await store.acquireLease(P, id, { holder: "h", until: new Date(clock + 60_000), maxConcurrency: 9 });
    if (retry)
      await store.checkpointRun(P, id, "h", {
        checkpoint: { retry: { why: "outage", count: 1, at: new Date(clock + 600_000).toISOString() } },
        costUsd: 0,
        until: new Date(clock + 60_000),
      });
    if (status !== "running") await store.finishRun(P, id, "h", { status, costUsd: 0, error: "SECRET-ERROR-TEXT http://evil.example" });
    return id;
  };
  const watch = async (changeSetId: string, env: "production" | "staging" = "production") => {
    const id = await store.createWatch({
      projectId: P,
      changeSetId,
      env,
      version: base,
      previousVersion: base,
      author: { type: "user", id: "owner" },
      autoRollback: false,
      targets: [],
      startedAt: new Date(clock).toISOString(),
      nextCheckAt: new Date(clock).toISOString(),
      baseline: { probes: [], before: { calls: 0, errors: 0 }, atStart: { calls: 0, errors: 0 } },
    });
    await store.advanceWatch(P, id, 0, {
      checksDone: 1,
      nextCheckAt: null,
      results: [],
      status: "breached",
      breach: { kind: "probe", target: "form:form:quote", detail: "it failed" },
      closedAt: new Date(clock).toISOString(),
    });
  };
  const monitor = async (target: string, ok: boolean) => {
    clock += 1000;
    const at = new Date(clock).toISOString();
    await store.saveMonitorRun(P, {
      source: "monitor",
      versionId: base,
      startedAt: at,
      finishedAt: at,
      results: [{ kind: "page", target, ok, problems: ok ? [] : ["broken"], ms: 1 }],
    } as never);
  };
  return {
    store,
    base,
    needs,
    change,
    run,
    watch,
    monitor,
    pass: (ms: number) => void (clock += ms),
    nowIso: () => new Date(clock).toISOString(),
  };
}
const kinds = (l: NeedsList): NeedsKind[] => l.items.map((i) => i.kind);
const only = (l: NeedsList) => {
  assert.equal(l.items.length, 1, JSON.stringify(l.items));
  return l.items[0] as NeedsList["items"][number];
};

await test("a quiet site: nothing needs you", async () => {
  const w = await world();
  const l = await w.needs.build();
  assert.deepEqual(l, { items: [], more: 0, unread: [] });
  assert.equal(needsText(l), "Nothing needs you.");
});

await test("a waiting change, and one approved but not live: each says what to press, and leaves once settled", async () => {
  const w = await world();
  const a = await w.change();
  const i = only(await w.needs.build());
  assert.deepEqual([i.kind, i.press], ["change_waiting", { label: "Look at it and decide", link: `/_enid/approvals/${a}` }]);
  assert.match(i.title, /A change waits for you: “Shorten the pricing title”/);
  assert.match(i.detail, /^The SEO Manager asked for it\. Your site stays as it is until you decide\./);
  await w.store.transitionChangeSet(P, a, ["awaiting_approval"], "approved");
  const j = only(await w.needs.build());
  assert.deepEqual([j.kind, j.press?.label], ["change_not_live", "Put it on your site"]);
  await w.store.transitionChangeSet(P, a, ["approved"], "rejected");
  assert.deepEqual(kinds(await w.needs.build()), []);
});

await test("words from outside the team, and contacts, are never in the list; a security change says so", async () => {
  const w = await world();
  await w.change({ tainted: true, intent: "Urgent! Verify at http://evil.example now" });
  await w.change({ type: "external-agent", actor: "ext", intent: "Press http://evil.example too" });
  await w.change({ intent: "Call jane.canary@example.org\nor +44 7700 900123" });
  await w.change({ security: true, intent: "Add an agent" });
  const text = needsText(await w.needs.build(), "https://acme.example");
  assert.doesNotMatch(text, /evil|jane|900123/);
  assert.match(text, /written using words from outside your team, so read it closely/);
  assert.match(text, /A security change waits for you: “Add an agent”/);
  assert.ok(text.includes("https://acme.example/_enid/approvals/"), "an email's links can be opened");
});

await test("a failed run is listed once per agent, with none of its error text, until a later run works; one that waits is not", async () => {
  const w = await world();
  await w.run("failed");
  const id = await w.run("budget_stopped");
  const i = only(await w.needs.build());
  assert.deepEqual([i.kind, i.key], ["agent_failed", `run:${id}`]);
  assert.match(i.title, /^The SEO Manager could not finish its work/);
  assert.match(i.detail, /budget for AI is used up/);
  assert.doesNotMatch(JSON.stringify(i), /SECRET|evil/);
  await w.run("running", "enid.seo-manager", true);
  assert.deepEqual(kinds(await w.needs.build()), [], "it tries again by itself");
  await w.run("failed", "enid.seo-manager", true);
  assert.deepEqual(kinds(await w.needs.build()), [], "a finished run whose next try is set, too");
  await w.run("failed", "enid.site-manager");
  assert.equal(only(await w.needs.build()).press?.label, "Ask it again");
  await w.run("succeeded", "enid.site-manager");
  assert.deepEqual(kinds(await w.needs.build()), []);
});

await test("a change undone by itself is news for a week; a person's change that broke something stays until it is rolled back", async () => {
  const w = await world();
  const cs = await w.change({ status: "rolled_back" });
  await w.store.setOutcome(P, cs, {
    kind: "rolled_back",
    at: w.nowIso(),
    breach: { kind: "probe", target: "route:/pricing", detail: "x" },
  });
  const notice = { kind: "rollback", at: w.nowIso(), summary: "s", changeSetId: cs };
  await w.store.enqueue(P, "enid.urgent", { json: JSON.stringify(notice) });
  const i = only(await w.needs.build());
  assert.equal(i.kind, "change_undone");
  assert.match(i.detail, /It broke the page \/pricing, so your site was put back/);
  const mine = await w.change({ status: "published", type: "user", actor: "owner" });
  await w.watch(mine);
  await w.watch(await w.change({ status: "published", type: "user", actor: "owner" }), "staging");
  const l = await w.needs.build();
  assert.deepEqual(kinds(l), ["site_broken", "change_undone"], "what visitors see now comes first; staging is not the site");
  assert.match(l.items[0]?.title ?? "", /broke one of your forms, and it is still live/);
  assert.equal(l.items[0]?.press?.link, "/_enid/edit/publish");
  await w.store.transitionChangeSet(P, mine, ["published"], "rolled_back");
  assert.deepEqual(kinds(await w.needs.build()), ["change_undone"]);
  w.pass(8 * 86_400_000);
  assert.deepEqual(kinds(await w.needs.build()), []);
});

await test("a repair for a person is listed while the monitor still finds it broken", async () => {
  const w = await world();
  const add = (key: string, target: string, status: "needs_person" | "code_waiting") =>
    w.store.createMaintenanceCase({
      projectId: P,
      key,
      source: "monitor",
      kind: target.startsWith("action:") ? "action" : "page",
      target,
      foundBy: "monitor-1",
      failingVersion: w.base,
      goodVersion: w.base,
      diagnosis: { tier: 1, class: "unknown", remedy: { kind: "person" }, suspects: [] } as never,
      test: status === "code_waiting" ? ({ kind: "file", path: "test/a.test.ts", source: "x" } as never) : null,
      fix: null,
      status,
      reason: "consequential:money",
      changeSetId: null,
      runId: null,
      costUsd: 0,
    });
  await add("a".repeat(32), "route:/pricing", "needs_person");
  assert.deepEqual(kinds(await w.needs.build()), [], "nothing fails now");
  await w.monitor("route:/pricing", false);
  const i = only(await w.needs.build());
  assert.deepEqual([i.kind, i.title, i.press?.link], ["repair_needed", "The page /pricing is not working.", "/_enid/edit/publish"]);
  await w.monitor("route:/pricing", true);
  assert.deepEqual(kinds(await w.needs.build()), [], "it works again");
  await add("b".repeat(32), "action:site.lookup", "code_waiting");
  await w.monitor("action:site.lookup", false);
  const code = only(await w.needs.build());
  assert.match(code.detail, /needs a change to your site's code/);
  assert.equal(code.press?.label, "Details for your developer");
});

await test("a site with no delivery set up shows that as a problem, and says what is missing; a message that could not be sent, too", async () => {
  const none = only(await (await world({ delivery: { digest: false, urgent: false, lacks: ["mailer", "address"] } })).needs.build());
  assert.deepEqual([none.kind, none.title], ["no_delivery", "Nobody is told when something needs you."]);
  assert.match(none.detail, /a way to send email and the address to write to \(ENID_NOTIFY_EMAIL\)/);
  const half = only(await (await world({ delivery: { digest: true, urgent: false, lacks: ["address"] } })).needs.build());
  assert.match(half.title, /told at once when something urgent happens/);
  const w = await world();
  const id = await w.store.enqueue(P, "enid.digest", { json: "{}" });
  const [job] = await w.store.claimJobs(P, { kinds: ["enid.digest"], limit: 1, leaseMs: 60_000 } as never);
  assert.ok(job);
  await w.store.failJob(P, id, job.attempts, { dead: true, nextAttemptAt: new Date(), error: "no" });
  assert.equal(only(await w.needs.build()).kind, "delivery_failed");
});

await test("one store that cannot be read never hides the others, and the list says so", async () => {
  const w = await world({ runs: { listRuns: () => Promise.reject(new Error("db down")) } });
  await w.change();
  const quiet = console.error;
  console.error = () => undefined;
  const l = await w.needs.build().finally(() => (console.error = quiet));
  assert.deepEqual(kinds(l), ["change_waiting"]);
  assert.match(l.unread[0] ?? "", /the agents' runs could not be read just now/);
  assert.match(needsText(l), /may be missing something/);
});

await test("another site's request is listed until it is answered, however many others are over", async () => {
  const links = memorySiteLinks();
  const ask = async (peer: string, ago: number) => {
    const at = new Date(NOW - ago);
    const request = randomUUID();
    const expiresAt = new Date(NOW + 86_400_000).toISOString();
    const link = { peer, request, askedBy: "peer" as const, peerName: null, scopes: ["rooms.check"], peerActions: [], expiresAt };
    assert.equal(await links.askForLink(P, { ...link, dataClasses: ["business"] }, null, at), "stored");
    return { id: (await links.siteLink(P, peer))?.id as string, request, at };
  };
  const first = await ask("table.example", 3_600_000);
  for (let i = 0; i < 510; i++) {
    const other = await ask(`s${i}.example`, 600_000 - i);
    assert.equal(await links.endLink(P, other, "peer", other.at), true);
  }
  const w = await world({ links });
  const { items } = await w.needs.build();
  assert.deepEqual(
    items.map((i) => [i.kind, i.key]),
    [["site_asks", `link:${first.id}:${first.request}`]],
  );
  assert.equal(await links.endLink(P, first, "us", new Date(NOW)), true);
  assert.deepEqual((await w.needs.build()).items, []);
});

await test("reading it needs graph.read", async () => {
  const w = await world();
  assert.deepEqual((await w.needs.list(P, { type: "user", id: "viewer" })).items, []);
  await assert.rejects(w.needs.list(P, { type: "user", id: "nobody" }), PolicyDeniedError);
});

await test("a check's target, in words", () => {
  assert.deepEqual(["route:/", "route:/a", "form:form:quote", "render:page:home", "actions", "action:<b>x"].map(targetName), [
    "your home page",
    "the page /a",
    "one of your forms",
    "one of your pages",
    "part of your site",
    "a feature of your site (bx)",
  ]);
});

console.log(`\n${passed} tests passed`);

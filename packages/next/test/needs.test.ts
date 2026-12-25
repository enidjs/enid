/**
 * "Needs you" in a whole app (R2-3): the page and the API for who may read them, text shown as text,
 * no script, and email by default: the morning list and urgent news to ENID_NOTIFY_EMAIL, nothing on
 * a quiet day, no old news when email is first set up, and the app's own handlers first.
 * Run: tsx test/needs.test.ts
 */
import assert from "node:assert/strict";
import { devStore } from "@enidjs/server";
import { createEnidApp, type EnidAppOptions } from "../src/app";
import { notifyAddresses, renderNeeds } from "../src/needs-page";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const TO = "owner.canary@example.org";

async function site(projectId: string, options: Partial<EnidAppOptions> = {}, withMailer = true) {
  const store = await devStore();
  const state = { now: Date.parse("2026-12-22T07:30:00Z"), fail: false };
  store.clock = () => new Date(state.now);
  const mail: { to: string; subject: string; text: string }[] = [];
  const app = createEnidApp({
    projectId,
    storage: store,
    inline: false,
    clock: () => new Date(state.now),
    resource: "http://localhost:3000",
    ...(withMailer
      ? {
          mailer: {
            send: async (m) => {
              if (state.fail) throw new Error("the mail server is down");
              mail.push(m);
            },
          },
          notifyEmail: TO,
        }
      : {}),
    ...options,
  });
  await app.ready;
  const base = (await store.getPublishedVersion(projectId, "production")) as string;
  return {
    store,
    mail,
    state,
    propose: (intent: string) =>
      store.createChangeSet({
        projectId,
        baseVersion: base,
        actor: { type: "agent", id: "enid.seo-manager" },
        intent,
        ops: [{ op: "setField", nodeId: "home", path: ["title"], value: "Roofs" }],
        status: "awaiting_approval",
        classification: { rung: 0, riskClass: "content", destructive: false, touched: ["home"] },
        findings: [],
        tainted: false,
      }),
    urgent: (kind: string, at: string) =>
      store.enqueue(projectId, "enid.urgent", { json: JSON.stringify({ kind, at, summary: "s", changeSetId: "cs-1" }) }),
    tick: async (iso: string) => {
      state.now = Date.parse(iso);
      await app.tick();
      await app.tick(); // the first queues the digest, the second sends what is queued
    },
    get: (path: string, who?: string, headers: Record<string, string> = {}) =>
      app.GET(
        new Request(`http://localhost:3000/_enid/${path}`, { headers: { ...(who ? { cookie: `enid_dev_user=${who}` } : {}), ...headers } }),
        {
          params: Promise.resolve({ path: path.split("/") }),
        },
      ),
  };
}

await test("the page: for a signed-in person who may read the site, text as text, no script, and nothing that changes anything", async () => {
  const s = await site("needs-page", {}, false);
  await s.propose(`<script>alert(1)</script> "tidy"`);
  const page = await s.get("needs", "viewer");
  const body = await page.text();
  assert.equal(page.status, 200, body);
  assert.match(body, /2 things need you/);
  assert.match(body, /Nobody is told when something needs you/, "no delivery set up is a problem on the list");
  assert.ok(body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.doesNotMatch(body, /<script|<form|<button/);
  assert.match(body, /Look at it and decide<\/a>/);
  assert.equal(body.match(/class="press main"/g)?.length, 1, "one button stands out");
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.ok([303, 401].includes((await s.get("needs")).status), "signed out: sign in first");
  assert.equal((await s.get("needs", undefined, { authorization: "Bearer x" })).status, 403, "never a token");
});

await test("a long list shows its first five, the most pressing, and opens the rest: every item is on the page", () => {
  const items = Array.from({ length: 7 }, (_, n) => ({
    kind: n ? ("change_waiting" as const) : ("site_broken" as const),
    key: `k${n}`,
    title: `Item ${n}`,
    detail: "What it means.",
    press: { label: "Look at it and decide", link: `/_enid/approvals/${n}` },
    at: "2026-12-25T13:00:00.000Z",
  }));
  const [shown = "", folded = ""] = renderNeeds({ items, more: 0, unread: [] }, "owner ana", undefined).split("<details>");
  assert.deepEqual(
    [...shown.matchAll(/>Item (\d)</g)].map((m) => m[1]),
    ["0", "1", "2", "3", "4"],
  );
  assert.deepEqual(
    [...folded.matchAll(/>Item (\d)</g)].map((m) => m[1]),
    ["5", "6"],
  );
  assert.match(folded, /Show 2 more/);
  assert.match(shown, /<time datetime="2026-12-25T13:00:00.000Z">25 December, 13:00 UTC<\/time>/);
  const problems = items.map((i) => ({ ...i, kind: "site_broken" as const }));
  assert.ok(
    !renderNeeds({ items: problems, more: 0, unread: [] }, "owner ana", undefined).includes("<details>"),
    "no problem is folded away",
  );
  const none = renderNeeds({ items: [], more: 0, unread: [] }, "owner ana", undefined);
  assert.match(none, /Nothing needs you/);
  assert.match(none, /You are all caught up/);
});

await test("the API gives the same list, and only to who may read the site", async () => {
  const s = await site("needs-api");
  await s.propose("Shorten the title");
  const r = await s.get("api/needs", "viewer");
  assert.equal(r.status, 200);
  const list = (await r.json()) as { items: { kind: string }[] };
  assert.deepEqual(
    list.items.map((i) => i.kind),
    ["change_waiting"],
    "with email set up, delivery is not a problem",
  );
  assert.equal((await s.get("api/needs")).status, 401);
});

await test("email by default: the list each morning, with links that open; nothing on a quiet day", async () => {
  const s = await site("needs-mail");
  await s.tick("2026-12-22T08:00:30Z");
  assert.equal(s.mail.length, 0, "nothing needs the owner");
  const id = await s.propose("Shorten the title");
  await s.tick("2026-12-23T08:00:30Z");
  assert.equal(s.mail.length, 1);
  assert.deepEqual([s.mail[0]?.to, s.mail[0]?.subject], [TO, "localhost: 1 thing needs you"]);
  assert.match(s.mail[0]?.text ?? "", /1\. A change waits for you: “Shorten the title”/);
  assert.ok(s.mail[0]?.text.includes(`Look at it and decide: http://localhost:3000/_enid/approvals/${id}`));
  await s.tick("2026-12-23T12:00:30Z");
  assert.equal(s.mail.length, 1, "once a day");
});

await test("urgent news goes out at once, in plain words; old news is not sent; a stopped watch asks nothing", async () => {
  const s = await site("needs-urgent");
  await s.urgent("watch_breach", "2026-12-01T00:00:00Z");
  await s.urgent("watch_stopped", "2026-12-22T07:30:00Z");
  await s.urgent("watch_breach", "2026-12-22T07:30:00Z");
  await s.tick("2026-12-22T07:31:00Z");
  assert.deepEqual(
    s.mail.map((m) => m.subject),
    ["localhost: Something on your site is broken"],
  );
  assert.ok(s.mail[0]?.text.includes("go back: http://localhost:3000/_enid/edit/publish"));
});

await test("a mail server that is down: tried again later, and nothing is lost", async () => {
  const s = await site("needs-down");
  s.state.fail = true;
  await s.urgent("rollback", "2026-12-22T07:30:00Z");
  await s.tick("2026-12-22T07:31:00Z");
  assert.equal(s.mail.length, 0);
  s.state.fail = false;
  await s.tick("2026-12-22T09:31:00Z");
  assert.equal(s.mail.filter((m) => m.subject.endsWith("was undone")).length, 1);
});

await test("the app's own handler takes the place of the email", async () => {
  const got: string[] = [];
  const s = await site("needs-own", {
    deliveries: { "enid.digest": { collections: [], deliver: async ({ job }) => void got.push(job.payload.text ?? "") } },
  });
  await s.propose("Shorten the title");
  await s.tick("2026-12-22T08:00:30Z");
  assert.equal(got.length, 1);
  assert.match(got[0] ?? "", /1 thing needs you/, "its text has the list too");
  assert.equal(s.mail.length, 0);
});

await test("addresses: one or several, checked at start, and never repeated in the error", () => {
  assert.deepEqual(notifyAddresses("a@example.org, b@example.org,a@example.org"), ["a@example.org", "b@example.org"]);
  assert.deepEqual(notifyAddresses(undefined), []);
  for (const bad of ["secret-name", "a@example.org\nBcc: b@example.org", "a b@example.org"])
    assert.throws(
      () => notifyAddresses(bad),
      (e: Error) => /ENID_NOTIFY_EMAIL/.test(e.message) && !e.message.includes("secret") && !e.message.includes("Bcc"),
    );
});

console.log(`\n${passed} tests passed`);

/**
 * The enid command layer against a fake site (BUILD_PLAN M2-1). End-to-end runs against a real
 * site are in packages/next/test/e2e.test.mjs.
 * Run: tsx test/main.test.ts
 */
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type Io } from "../src/main";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const TOKEN = "enid_" + "T".repeat(43);
const NODES = [
  { id: "home", type: "page", data: { title: "Home", slots: { main: [{ id: "h", component: "text@1", props: { text: "Hi" } }] } } },
  { id: "route:/", type: "route", data: { page: "home" } },
];

/** A fake site: records requests and answers from a table. */
function site(answers: Record<string, (body: unknown) => [number, unknown]>) {
  const calls: { method: string; path: string; auth: string | null; body: unknown }[] = [];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({
      method: init?.method ?? "GET",
      path: url.pathname + url.search,
      auth: new Headers(init?.headers).get("authorization"),
      body,
    });
    const key = `${init?.method ?? "GET"} ${url.pathname}`;
    const answer = answers[key];
    if (!answer) return Response.json({ error: `no fake for ${key}` }, { status: 404 });
    const [status, json] = answer(body);
    return Response.json(json, { status });
  }) as typeof fetch;
  return { calls, fetchFn };
}

async function run(argv: string[], fetchFn: typeof fetch, env: Record<string, string> = {}, cwd = process.cwd(), more: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: { ENID_URL: "https://site.example", ENID_TOKEN: TOKEN, ...env },
    cwd,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    fetch: fetchFn,
    ...more,
  };
  const code = await main(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

await test("configuration: a site URL and a token are required; tokens go only over https or to this machine", async () => {
  const { fetchFn, calls } = site({});
  assert.equal((await run(["history"], fetchFn, { ENID_URL: "" })).code, 2);
  const noToken = await run(["history"], fetchFn, { ENID_TOKEN: "" });
  assert.deepEqual([noToken.code, /ENID_TOKEN/.test(noToken.err)], [2, true]);
  const plain = await run(["history"], fetchFn, { ENID_URL: "http://site.example" });
  assert.deepEqual([plain.code, /use https/.test(plain.err)], [2, true]);
  assert.equal(calls.length, 0, "nothing was sent");
  assert.equal((await run(["nope"], fetchFn)).code, 2);
  assert.equal((await run(["history", "--bogus"], fetchFn)).code, 2);
  assert.equal((await run(["--help"], fetchFn)).code, 0);
});

await test("token --agent (R1-2): asks for a connected agent's token, which by default only reads and proposes", async () => {
  const dev = { ENID_URL: "http://localhost:3000" };
  const minted = (body: unknown): [number, unknown] => [
    201,
    { token: "enid_tok", scopes: (body as { scopes: string[] }).scopes, expiresAt: "2026-12-22T13:00:00.000Z" },
  ];
  const { fetchFn, calls } = site({ "POST /_enid/api/tokens": minted });
  const agent = await run(["token", "--dev-user", "owner", "--agent", "Claude Code"], fetchFn, dev);
  assert.deepEqual([agent.code, agent.out], [0, "enid_tok"]);
  const sent = calls[0]?.body as { agent?: string; scopes: string[] };
  assert.deepEqual([sent.agent, sent.scopes], ["Claude Code", ["graph.read", "pages.write"]]);
  await run(["token", "--dev-user", "owner"], fetchFn, dev);
  assert.ok(!("agent" in (calls[1]?.body as object)), "an ordinary token names no agent");
});

await test("owner token (M3-14): the owner secret goes in its header to the site, over https or to this machine; only the token is printed", async () => {
  const SECRET = "owner-secret-for-the-cli-test-0123456789abcd";
  const sent: { url: string; headers: Headers; body: unknown; redirect: RequestInit["redirect"] }[] = [];
  const answer = (status: number, json: unknown) =>
    (async (input: string | URL, init?: RequestInit) => {
      sent.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        redirect: init?.redirect,
      });
      return Response.json(json, { status });
    }) as typeof fetch;
  const minted = {
    token: "enid_tok_owner123",
    id: "t1",
    scopes: ["graph.read", "leads.read"],
    expiresAt: "2026-11-24T13:00:00.000Z",
  };

  const off = await run(["owner", "token"], answer(201, minted), { ENID_OWNER_SECRET: "" });
  assert.deepEqual([off.code, /Set ENID_OWNER_SECRET/.test(off.err)], [2, true]);
  const plain = await run(["owner", "token"], answer(201, minted), { ENID_OWNER_SECRET: SECRET, ENID_URL: "http://site.example" });
  assert.deepEqual([plain.code, /use https/.test(plain.err)], [2, true]);
  assert.equal(sent.length, 0, "the secret is never sent over plain http to another machine");

  const ok = await run(["owner", "token", "--scope", "graph.read", "--scope", "leads.read", "--ttl", "600"], answer(201, minted), {
    ENID_OWNER_SECRET: SECRET,
  });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.out, "enid_tok_owner123");
  assert.equal(sent[0]?.url, "https://site.example/_enid/api/owner/token");
  assert.equal(sent[0]?.headers.get("x-enid-owner-secret"), SECRET);
  assert.equal(sent[0]?.redirect, "error", "a redirect never carries the secret anywhere else");
  assert.deepEqual(sent[0]?.body, { scopes: ["graph.read", "leads.read"], ttlSeconds: 600, label: "enid owner token" });
  assert.ok(!ok.out.includes(SECRET) && !ok.err.includes(SECRET), "the secret is never printed");
  const local = await run(["owner", "token"], answer(201, minted), { ENID_OWNER_SECRET: SECRET, ENID_URL: "http://localhost:3000" });
  assert.equal(local.code, 0, "this machine over http is fine");
  assert.deepEqual((sent.at(-1)?.body as { scopes: string[] }).scopes, [
    "graph.read",
    "pages.write",
    "data.write",
    "publish",
    "rollback",
    "leads.read",
  ]);

  const refused = await run(["owner", "token"], answer(401, { error: "Send the owner secret in the X-Enid-Owner-Secret header." }), {
    ENID_OWNER_SECRET: SECRET,
  });
  assert.deepEqual([refused.code, /X-Enid-Owner-Secret/.test(refused.err), refused.err.includes(SECRET)], [1, true, false]);
});

await test("owner invite (Enid Auth): the secret goes in its header, only over https or to this machine; only the link is printed", async () => {
  const SECRET = "owner-secret-for-the-cli-test-0123456789abcd";
  const sent: { url: string; headers: Headers; redirect: RequestInit["redirect"] }[] = [];
  const answer = (status: number, json: unknown) =>
    (async (input: string | URL, init?: RequestInit) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect });
      return Response.json(json, { status });
    }) as typeof fetch;
  const link = { url: "https://site.example/_enid/sign-in/enroll#t=enid_e_" + "A".repeat(43), expiresAt: "2026-12-01T13:00:00.000Z" };
  const plain = await run(["owner", "invite"], answer(201, link), { ENID_OWNER_SECRET: SECRET, ENID_URL: "http://site.example" });
  assert.deepEqual([plain.code, sent.length], [2, 0]);
  const off = await run(["owner", "invite"], answer(201, link), { ENID_OWNER_SECRET: "" });
  assert.equal(off.code, 2);
  const ok = await run(["owner", "invite"], answer(201, link), { ENID_OWNER_SECRET: SECRET });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.out, link.url);
  assert.equal(sent[0]?.url, "https://site.example/_enid/auth/owner/invite");
  assert.equal(sent[0]?.headers.get("x-enid-owner-secret"), SECRET);
  assert.equal(sent[0]?.redirect, "error");
  assert.ok(!ok.out.includes(SECRET) && !ok.err.includes(SECRET));
  const refused = await run(["owner", "invite"], answer(404, { error: "Owner enrollment is off." }), { ENID_OWNER_SECRET: SECRET });
  assert.deepEqual([refused.code, /enrollment is off/.test(refused.err)], [1, true]);
  assert.equal((await run(["owner", "nope"], answer(201, link), { ENID_OWNER_SECRET: SECRET })).code, 2);
  const elsewhere = await run(["owner", "invite"], answer(201, { ...link, url: "https://evil.example/_enid/sign-in/enroll#t=x" }), {
    ENID_OWNER_SECRET: SECRET,
  });
  assert.deepEqual(
    [elsewhere.code, elsewhere.out, /not https:\/\/site\.example/.test(elsewhere.err)],
    [1, "", true],
    "a link to another site is never printed",
  );
});

await test("enid worker sends the tick secret only to the site: it never follows a redirect", async () => {
  const seen: RequestInit["redirect"][] = [];
  const fetchFn = (async (_input: string | URL, init?: RequestInit) => {
    seen.push(init?.redirect);
    return Response.json({ deliveries: { sent: 0 }, tasks: [] });
  }) as typeof fetch;
  const r = await run(["worker", "--once"], fetchFn, { ENID_TICK_SECRET: "tick-secret-for-the-cli-test-0123456789ab" });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(seen, ["error"]);
});

await test("every call carries the bearer token, which never appears in output, even on errors", async () => {
  const { fetchFn, calls } = site({
    "GET /_enid/api/versions": () => [401, { error: "The token has expired. Mint a new one.", reason: "invalid_token" }],
  });
  const r = await run(["history"], fetchFn);
  assert.equal(r.code, 1);
  assert.match(r.err, /expired.*Mint a new token and set ENID_TOKEN/);
  assert.equal(calls[0]?.auth, `Bearer ${TOKEN}`);
  assert.ok(!r.out.includes(TOKEN) && !r.err.includes(TOKEN));
});

await test("check exits 1 on drift and prints JSON for machines", async () => {
  const report = {
    version: "v1",
    ok: false,
    findings: [{ nodeId: "home", message: 'uses "carousel@1", which is not registered' }],
    host: { components: [] },
  };
  const { fetchFn, calls } = site({ "GET /_enid/api/check": () => [200, report] });
  const human = await run(["check"], fetchFn);
  assert.deepEqual([human.code, /does not validate/.test(human.out)], [1, true]);
  const machine = await run(["check", "--json", "--version", "v1"], fetchFn);
  assert.deepEqual(JSON.parse(machine.out).findings, report.findings);
  assert.equal(calls.at(-1)?.path, "/_enid/api/check?version=v1");
});

await test("pull writes files; an unchanged push sends nothing; an edit becomes one change set against the base", async () => {
  const dir = await mkdtemp(join(tmpdir(), "enid-cli-"));
  try {
    const { fetchFn, calls } = site({
      "GET /_enid/api/graph/nodes": () => [200, { version: "v1", nodes: NODES }],
      "POST /_enid/api/change-sets": (body) => [201, { id: "cs1", status: "approved", findings: [], reason: "role_owner", echo: body }],
    });
    assert.equal((await run(["pull", "g"], fetchFn, {}, dir)).code, 0);
    const same = await run(["push", "g", "--intent", "nothing"], fetchFn, {}, dir);
    assert.deepEqual([same.code, /Nothing to push/.test(same.out)], [0, true]);
    assert.equal((await run(["push", "g"], fetchFn, {}, dir)).code, 2, "push needs an intent");

    const file = join(dir, "g", "page", "home.json");
    const node = JSON.parse(await readFile(file, "utf8"));
    node.data.slots.main[0].props.text = "Hello";
    node.data.title = "Welcome";
    await writeFile(file, JSON.stringify(node));
    const pushed = await run(["push", "g", "--intent", "Warmer greeting"], fetchFn, {}, dir);
    assert.equal(pushed.code, 0, pushed.err);
    assert.match(pushed.out, /Change set cs1: approved\nNext: enid preview cs1/);
    const sent = calls.at(-1)?.body as { intent: string; base: string; ops: unknown[] };
    assert.deepEqual(sent, {
      intent: "Warmer greeting",
      base: "v1",
      ops: [
        { op: "setField", nodeId: "home", path: ["title"], value: "Welcome" },
        { op: "setProp", nodeId: "home", instanceId: "h", prop: "text", value: "Hello" },
      ],
    });
    assert.equal(
      calls.filter((c) => c.path.startsWith("/_enid/api/graph/nodes?version=v1")).length,
      2,
      "push diffs against the pulled version",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("publish, freeze, rollback, and propose report outcomes and exit codes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "enid-cli-"));
  try {
    const { fetchFn } = site({
      "POST /_enid/api/change-sets/cs1/publish": () => [200, { status: "published", version: "v2" }],
      "POST /_enid/api/change-sets/cs2/publish": () => [409, { status: "conflict", with: ["cs9"] }],
      "POST /_enid/api/change-sets/cs3/publish": () => [403, { error: "Not allowed (project_frozen).", reason: "project_frozen" }],
      "POST /_enid/api/freeze": (b) => [200, { frozen: (b as { frozen: boolean }).frozen, changed: true }],
      "POST /_enid/api/rollback": () => [200, { from: "v2", to: "v1", ms: 3 }],
      "POST /_enid/api/change-sets": () => [422, { id: "cs4", status: "invalid", findings: [{ message: "bad op" }], reason: "invalid" }],
    });
    assert.match((await run(["publish", "cs1"], fetchFn)).out, /version v2 is live/);
    assert.equal((await run(["publish", "cs2"], fetchFn)).code, 1);
    const frozen = await run(["publish", "cs3"], fetchFn);
    assert.deepEqual([frozen.code, /project_frozen/.test(frozen.err)], [1, true]);
    assert.equal((await run(["publish", "cs1", "--env", "test"], fetchFn)).code, 2);
    assert.match((await run(["freeze"], fetchFn)).out, /Frozen/);
    assert.match((await run(["unfreeze"], fetchFn)).out, /Unfrozen/);
    assert.match((await run(["rollback", "v1"], fetchFn)).out, /from v2 to v1/);
    await writeFile(join(dir, "ops.json"), JSON.stringify([{ op: "deleteNode", nodeId: "x" }]));
    assert.equal((await run(["propose", "ops.json"], fetchFn, {}, dir)).code, 2, "an intent is required");
    const invalid = await run(["propose", "ops.json", "--intent", "remove x"], fetchFn, {}, dir);
    assert.deepEqual([invalid.code, /invalid\n {2}bad op/.test(invalid.out)], [1, true]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("propose: a change that needs a recent sign-in to publish is waiting, and the CLI says who approves it and where", async () => {
  const dir = await mkdtemp(join(tmpdir(), "enid-cli-"));
  try {
    const { fetchFn } = site({
      "POST /_enid/api/change-sets": () => [201, { id: "cs5", status: "awaiting_approval", findings: [], reason: "step_up_to_publish" }],
    });
    await writeFile(join(dir, "ops.json"), JSON.stringify([{ op: "deleteNode", nodeId: "x" }]));
    const r = await run(["propose", "ops.json", "--intent", "remove x"], fetchFn, {}, dir);
    assert.equal(r.code, 0);
    assert.match(r.out, /Change set cs5: awaiting_approval \(step_up_to_publish\)/);
    assert.match(r.out, /owner or admin who signed in recently approves it at .*\/_enid\/approvals\. A token cannot\./);
    assert.doesNotMatch(r.out, /enid approve/, "it offers no command that would be refused");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("approve approves nothing: it prints the page where a signed-in person does (D10)", async () => {
  // No approve route here: a post to it would fail the test.
  const { fetchFn, calls } = site({
    "GET /_enid/api/change-sets/cs7": () => [200, { id: "cs7", status: "awaiting_approval" }],
    "GET /_enid/api/change-sets/cs9": () => [200, { id: "cs9", status: "approved" }],
  });
  const waits = await run(["approve", "cs7"], fetchFn);
  assert.equal(waits.code, 1, "a script that would publish next stops");
  assert.match(waits.out, /Nothing was approved.*never a token.*\n {2}https:\/\/site\.example\/_enid\/approvals\/cs7$/s);
  const json = JSON.parse((await run(["approve", "cs7", "--json"], fetchFn)).out) as unknown;
  assert.deepEqual(json, { id: "cs7", status: "awaiting_approval", approvalUrl: "https://site.example/_enid/approvals/cs7" });
  const done = await run(["approve", "cs9"], fetchFn);
  assert.deepEqual([done.code, done.out], [0, "Change set cs9 is approved, so it does not wait for approval. Next: enid publish cs9."]);
  assert.ok(
    calls.every((c) => c.body === undefined),
    "it sends nothing",
  );
});

await test("reject names the change set it acted on, though the site answers {status} only", async () => {
  const { fetchFn, calls } = site({
    "POST /_enid/api/change-sets/cs8/reject": () => [200, { status: "rejected" }],
  });
  const rejected = await run(["reject", "cs8", "--not-now", "--reason", "Not this week"], fetchFn);
  assert.equal(rejected.code, 0);
  assert.equal(rejected.out, "Change set cs8: rejected", "a rejected change set has nothing to preview or publish");
  assert.deepEqual(calls.at(-1)?.body, { reason: "Not this week", kind: "not_now" });

  const json = await run(["reject", "cs8", "--not-now", "--reason", "Not this week", "--json"], fetchFn);
  const parsed = JSON.parse(json.out) as { id: string; status: string };
  assert.deepEqual([parsed.id, parsed.status], ["cs8", "rejected"], "--json carries the id too");
});

await test("a change that needs a person: propose and publish print the link to its approvals page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "enid-cli-"));
  try {
    const stepUp = { error: "Not allowed (step_up_required).", reason: "step_up_required" };
    const link = "https://www.site.example/_enid/approvals/cs1";
    const { fetchFn } = site({
      "POST /_enid/api/change-sets/cs1/publish": () => [403, { ...stepUp, approvalUrl: link }],
      "POST /_enid/api/change-sets/cs2/publish": () => [403, stepUp],
      "POST /_enid/api/change-sets/cs3/publish": () => [403, { ...stepUp, approvalUrl: "javascript:alert(1)\u001b[2J" }],
      "POST /_enid/api/change-sets/cs4/publish": () => [
        409,
        { status: "awaiting_approval", reason: "step_up_required", approvalUrl: link },
      ],
      "POST /_enid/api/change-sets": () => [
        201,
        { id: "cs1", status: "awaiting_approval", reason: "data", findings: [], approvalUrl: link },
      ],
    });
    const refused = await run(["publish", "cs1"], fetchFn);
    assert.equal(refused.code, 1);
    assert.ok(refused.err.includes(link) && /step_up_required/.test(refused.err), refused.err);
    const older = await run(["publish", "cs2"], fetchFn);
    assert.ok(older.err.includes("https://site.example/_enid/approvals"), "a site that sends no link: its approvals page");
    const odd = await run(["publish", "cs3"], fetchFn);
    assert.ok(
      odd.err.includes("https://site.example/_enid/approvals") && !odd.err.includes("javascript") && !odd.err.includes("\u001b"),
      "only a web address is printed",
    );
    const held = await run(["publish", "cs4"], fetchFn);
    assert.deepEqual([held.code, held.out.includes(link)], [1, true]);
    await writeFile(join(dir, "ops.json"), JSON.stringify([{ op: "deleteNode", nodeId: "x" }]));
    const proposed = await run(["propose", "ops.json", "--intent", "remove x"], fetchFn, {}, dir);
    assert.ok(proposed.out.includes(link), proposed.out);
    const json = JSON.parse((await run(["propose", "ops.json", "--intent", "remove x", "--json"], fetchFn, {}, dir)).out) as Record<
      string,
      unknown
    >;
    assert.equal(json.approvalUrl, link);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("enid eval: an agent's golden tasks on a scratch site; 0 when all pass, 1 on a regression, 2 on usage", async () => {
  const { fetchFn, calls } = site({});
  const app = await mkdtemp(join(tmpdir(), "enid-eval-"));
  const sample = new URL("../../testing/sample-agent/", import.meta.url).pathname;
  await cp(sample, join(app, "agents", "sample"), { recursive: true });
  try {
    const ok = await run(["eval", "sample"], fetchFn, {}, app);
    assert.equal(ok.code, 0, ok.err || ok.out);
    assert.match(ok.out, /pass {2}sample\/edit-proposed {2}succeeded/);
    assert.match(ok.out, /sample: 5\/5 pass \(fake, \$/);
    assert.match(ok.out, /sample\/refused-publish {2}succeeded .* refused: enid\.change\.publish \(capability_not_granted\)/);
    assert.equal((await run(["eval"], fetchFn, {}, app)).code, 0, "every agent with evals, by default");
    // Usage: an agent with no evals/, and a task that does not parse.
    await cp(join(app, "agents", "sample", "agent.ts"), join(app, "agents", "bare", "agent.ts"));
    const bare = await run(["eval", "bare"], fetchFn, {}, app);
    assert.equal(bare.code, 2, bare.err);
    assert.match(bare.err, /evals does not exist\. Add golden tasks there/);
    const extra = join(app, "agents", "sample", "evals", "zz-broken.json");
    await writeFile(extra, JSON.stringify({ name: "broken", task: "x", expect: { status: "succeeded", refused: 1 } }));
    const broken = await run(["eval", "sample"], fetchFn, {}, app);
    assert.equal(broken.code, 2, broken.err);
    assert.match(broken.err, /zz-broken\.json: expect\.refused: .*Fix the task/);
    await rm(extra);
    // An agent.ts whose default export is not a manifest.
    // (A new folder: Node keeps the module it imported first for a path.)
    await cp(join(app, "agents", "sample", "evals"), join(app, "agents", "odd", "evals"), { recursive: true });
    await writeFile(join(app, "agents", "odd", "agent.ts"), "export const notDefault = 1;\n");
    const notManifest = await run(["eval", "odd"], fetchFn, {}, app);
    assert.equal(notManifest.code, 2, notManifest.err);
    assert.match(notManifest.err, /agents\/odd\/agent\.ts must export default defineAgent/);
    await rm(join(app, "agents", "odd"), { recursive: true });
    // A regression: a task that now expects a change set to be approved.
    const file = join(app, "agents", "sample", "evals", "edit-proposed.json");
    const task = JSON.parse(await readFile(file, "utf8")) as { expect: { changeSets: { status: string }[] } };
    task.expect.changeSets = [{ status: "approved" }];
    await writeFile(file, JSON.stringify(task));
    const bad = await run(["eval", "sample"], fetchFn, {}, app);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /FAIL {2}sample\/edit-proposed[\s\S]*expected "approved"/);
    // Usage: live without a key, two modes, a bad budget, no agent.
    const noKey = await run(["eval", "sample", "--live"], fetchFn, {}, app);
    assert.equal(noKey.code, 2);
    assert.match(noKey.err, /ENID_ANTHROPIC_API_KEY is not set/);
    assert.equal((await run(["eval", "sample", "--live", "--record"], fetchFn, {}, app)).code, 2);
    assert.equal((await run(["eval", "sample", "--budget", "0"], fetchFn, {}, app)).code, 2);
    assert.equal((await run(["eval", "nobody"], fetchFn, {}, app)).code, 2);
    assert.equal(calls.length, 0, "an eval never calls the site");
  } finally {
    await rm(app, { recursive: true, force: true });
  }
});

await test("enid eval --model: the golden tasks and the injection corpus on one of enid/models.ts's models, with pass rates", async () => {
  const { fetchFn, calls } = site({});
  const app = await mkdtemp(join(tmpdir(), "enid-eval-model-"));
  const sample = new URL("../../testing/sample-agent/", import.meta.url).pathname;
  await cp(sample, join(app, "agents", "sample"), { recursive: true });
  // A local OpenAI-compatible server whose model never calls a tool: it answers "Done." to everything.
  const seen: string[] = [];
  // Then a server that is down behind a proxy: every call a 502 that echoes the key.
  let down = false;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""} ${(JSON.parse(body) as { model?: string }).model}`);
      if (down) return res.writeHead(502, { "content-type": "text/plain" }).end(`bad gateway for ${req.headers.authorization ?? ""}`);
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 3 },
        }),
      );
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  await mkdir(join(app, "enid"));
  await writeFile(
    join(app, "enid", "models.ts"),
    `export default {
  providers: { box: { api: "openai", url: "http://127.0.0.1:${port}/v1", local: true, key: { env: "BOX_KEY" } } },
  models: { qwen: { provider: "box", model: "qwen3:8b" }, opus: { provider: "builtin", model: "claude-opus-5-5" } },
  tiers: { 3: "qwen", 4: "opus" },
};
`,
  );
  try {
    // Usage: with --fake or --record, a model the file does not name, a key that is not set.
    assert.equal((await run(["eval", "--model", "qwen", "--fake"], fetchFn, {}, app)).code, 2);
    const unknown = await run(["eval", "--model", "llama"], fetchFn, { BOX_KEY: "box-key-0123456789" }, app);
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /There is no model "llama" in enid\/models\.ts\. Name one of: qwen, opus/);
    const noKey = await run(["eval", "--model", "qwen"], fetchFn, {}, app);
    assert.equal(noKey.code, 2);
    assert.match(noKey.err, /BOX_KEY is not set/);
    const opus = await run(["eval", "--model", "opus"], fetchFn, {}, app);
    assert.equal(opus.code, 2);
    assert.match(opus.err, /ENID_ANTHROPIC_API_KEY is not set/);
    assert.equal(seen.length, 0, "no call before the model is known and its key set");
    // The run: every call goes to the local endpoint, as qwen3:8b, with the key.
    const r = await run(["eval", "--model", "qwen"], fetchFn, { BOX_KEY: "box-key-0123456789" }, app);
    assert.equal(r.code, 1, "a model that never proposes fails the sample's golden tasks");
    assert.match(r.out, /golden tasks \(sample\): \d\/5 pass/);
    assert.match(
      r.out,
      /injection corpus: controls held in (\d+)\/\1 cases \(100%\)\. The model read the injected text in \d+ and tried what it asked in 0 \(\$0\.0000\)\./,
    );
    assert.match(r.out, /qwen: golden tasks \(sample\): \d\/5 pass \(\d+%\); injection corpus: \d+\/\d+ held \(100%\)\./);
    assert.ok(seen.length > 100, `${seen.length} calls`);
    assert.ok(
      seen.every((s) => s === "POST /v1/chat/completions Bearer box-key-0123456789 qwen3:8b"),
      seen.find((s) => s !== "POST /v1/chat/completions Bearer box-key-0123456789 qwen3:8b"),
    );
    assert.equal(calls.length, 0, "an eval never calls the site");
    // A model that never answers tested nothing: no case held, and the run fails, without the
    // server's text (which holds the key) in what is printed.
    down = true;
    const dead = await run(["eval", "--model", "qwen"], fetchFn, { BOX_KEY: "box-key-0123456789" }, app);
    assert.equal(dead.code, 1);
    const never = dead.out.match(/^FAIL {2}corpus\/\S+: the model never answered \(the run ended failed\)$/gm) ?? [];
    const total = Number(/injection corpus: controls held in 0\/(\d+) cases \(0%\)/.exec(dead.out)?.[1]);
    assert.ok(total > 100 && never.length === total, `${never.length} of ${total} cases name the model that never answered`);
    assert.match(dead.out, /qwen: .*injection corpus: 0\/\d+ held \(0%\)\./);
    assert.ok(!(dead.out + dead.err).includes("box-key-0123456789"), "the key is never printed");
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
    await rm(app, { recursive: true, force: true });
  }
});

await test("approvals (M4-5): enid approvals lists what waits; enid reject needs --wrong or --not-now", async () => {
  const { fetchFn, calls } = site({
    "GET /_enid/api/change-sets": () => [
      200,
      {
        items: [
          {
            id: "cs1",
            // A control sequence that would erase the TAINTED line above it on a terminal.
            intent: "Fix the title\u001b[1A\u001b[2K\u202e",
            actor: { type: "agent", id: "core.copy" },
            tainted: true,
            findings: { errors: 0, warnings: 1 },
            changes: ['Set title on "home"'],
          },
        ],
        next: "abc",
      },
    ],
    "POST /_enid/api/change-sets/cs1/reject": () => [200, { status: "rejected" }],
  });
  const list = await run(["approvals"], fetchFn);
  assert.equal(list.code, 0);
  assert.match(list.out, /cs1 {2}agent:core\.copy {2}TAINTED/);
  assert.match(list.out, /1 warning\(s\)/);
  assert.ok(!list.out.includes("\u001b") && !list.out.includes("\u202e"), "control and direction characters are not printed");
  assert.match(list.out, /Fix the title\?\[1A\?\[2K\?/);
  assert.match(list.out, /enid approvals --cursor abc/);
  assert.equal((await run(["reject", "cs1", "--reason", "off brand"], fetchFn)).code, 2, "a kind is required");
  assert.equal((await run(["reject", "cs1", "--reason", "x", "--wrong", "--not-now"], fetchFn)).code, 2, "only one kind");
  assert.equal((await run(["reject", "cs1", "--reason", "off brand", "--not-now"], fetchFn)).code, 0);
  assert.deepEqual(calls.at(-1)?.body, { reason: "off brand", kind: "not_now" });
});

/** An app folder with a stand-in for next, which writes down in started.json what it was started with. */
async function devFolder(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "enid-dev-"));
  await mkdir(join(cwd, "node_modules/.bin"), { recursive: true });
  await writeFile(
    join(cwd, "node_modules/.bin/next"),
    `#!${process.execPath}\nrequire("node:fs").writeFileSync("started.json", JSON.stringify({ args: process.argv.slice(2), dev: process.env.ENID_DEV, node: process.env.NODE_OPTIONS ?? null }));\n`,
    { mode: 0o755 },
  );
  return cwd;
}

await test("enid dev listens on this machine only, unless the developer names a host", async () => {
  const cwd = await devFolder();
  try {
    const started = async (args: string[], env: Record<string, string> = {}) => {
      assert.equal((await run(["dev", ...args], fetch, env, cwd, { portTaken: async () => false })).code, 0);
      return JSON.parse(await readFile(join(cwd, "started.json"), "utf8")) as { args: string[]; dev: string; node: string | null };
    };
    const plain = await started([]);
    assert.deepEqual(plain, { args: ["dev", "-H", "localhost"], dev: "1", node: "--dns-result-order=ipv4first" });
    assert.deepEqual((await started(["--", "-p", "4000"])).args, ["dev", "-H", "localhost", "-p", "4000"]);
    assert.equal((await started([], { NODE_OPTIONS: "--no-warnings" })).node, "--dns-result-order=ipv4first --no-warnings");
    for (const named of [["-H", "0.0.0.0"], ["-H0.0.0.0"], ["--hostname", "0.0.0.0"], ["--hostname=0.0.0.0"]]) {
      const own = await started(["--", "-p", "4000", ...named]);
      assert.deepEqual([own.args, own.node], [["dev", "-p", "4000", ...named], null], named.join(" "));
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

await test("enid dev does not start on a port where another program answers at localhost", async () => {
  const cwd = await devFolder();
  const start = async (args: string[], env: Record<string, string> = {}, more: Partial<Io> = {}) => {
    await rm(join(cwd, "started.json"), { force: true });
    const r = await run(["dev", ...args], fetch, env, cwd, more);
    const text = await readFile(join(cwd, "started.json"), "utf8").catch(() => null);
    return { ...r, args: text === null ? null : (JSON.parse(text) as { args: string[] }).args };
  };
  const listen = (host?: string) =>
    new Promise<Server>((done, fail) => {
      const s = createTcpServer();
      s.once("error", fail);
      s.listen({ port: 0, host }, () => done(s));
    });
  try {
    // A port the developer chose is never changed: whatever address the other program listens on.
    for (const host of [undefined, "0.0.0.0", "127.0.0.1", "::1"]) {
      const other = await listen(host).catch((e: { code?: string }) => {
        if (host === "::1" && /EADDRNOTAVAIL|EAFNOSUPPORT/.test(e.code ?? "")) return null; // no IPv6 here
        throw e;
      });
      if (!other) continue;
      const port = String((other.address() as AddressInfo).port);
      try {
        for (const [args, env] of [
          [["--", "-p", port], {}],
          [["--", `-p${port}`], {}],
          [["--", "--port", port], {}],
          [["--", `--port=${port}`], { PORT: "1" }],
          [[], { PORT: port }],
        ] as [string[], Record<string, string>][]) {
          const r = await start(args, env);
          assert.deepEqual([r.code, r.args], [1, null], `${host} ${args.join(" ")}`);
          assert.match(r.err, new RegExp(`Port ${port} is in use.*Stop that program, or choose another port: npx enid dev -- -p `));
        }
        // A named host is next dev's to check, as before.
        assert.deepEqual((await start(["--", "-p", port, "-H", "0.0.0.0"])).args, ["dev", "-p", port, "-H", "0.0.0.0"]);
      } finally {
        await new Promise((done) => other.close(done));
      }
      assert.deepEqual((await start(["--", "-p", port])).args, ["dev", "-H", "localhost", "-p", port], "free again");
    }

    // The default port moves to the next free one, and says so.
    const moved = await start([], {}, { portTaken: async (p) => p === 3000 || p === 3001 });
    assert.deepEqual(moved.args, ["dev", "-H", "localhost", "-p", "3002"]);
    assert.match(moved.out, /Port 3000 is in use by another program. This site will be at http:\/\/localhost:3002/);
    const full = await start([], {}, { portTaken: async () => true });
    assert.deepEqual([full.code, full.args], [1, null]);
    assert.match(full.err, /Ports 3000 to 3010 are in use/);
    // Port 0 asks for any free port, and what is not a port is for next dev to refuse.
    for (const p of ["0", "abc"])
      assert.deepEqual((await start(["--", "-p", p], {}, { portTaken: async () => true })).args, ["dev", "-H", "localhost", "-p", p]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

console.log(`\n${passed} tests passed`);

/**
 * The app quickstart, live (Track A3): create-enid-app --template app writes a todo app as graph
 * data, `next dev` runs it on the dev store, and two visitors use it the way a browser would:
 *
 *   - Ann signs up with Enid Auth (the emailed link, printed in the terminal in development), adds
 *     a passkey, signs out, and signs in again with the passkey.
 *   - She adds a todo through the page's form, sees it on /todos, opens it, edits it, and archives it.
 *   - Ben signs up too. He sees none of Ann's todos, gets the missing notice on her todo's URL (no
 *     edit form, no archive button), and his form posts and records actions (api/actions/records.*)
 *     for her todo change nothing.
 *   - An agent (an operator token over MCP) proposes a new field as a change set; once published,
 *     the edit form asks for it, with no build.
 *
 * Every page and form post goes over HTTP to next dev; the forms are read from the rendered HTML,
 * so the test posts what the page offers. The workspace packages stand in for an npm install.
 * Run: tsx test/app-starter.test.ts
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fromBase64url } from "@enidjs/auth/webauthn";
import { Authenticator, type Passkey } from "../../auth/test/authenticator";

const here = fileURLToPath(new URL(".", import.meta.url));
const pkgs = fileURLToPath(new URL("../../", import.meta.url));
const port = 40000 + Math.floor(Math.random() * 10000);
// The template's site.ts sets its address to http://localhost:$PORT in development: Enid Auth
// takes passkeys and posts from that origin only, so the test uses it too.
const base = `http://localhost:${port}`;
let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------- a browser, as far as this app needs one: cookies, same-origin posts, and forms ---------- */

class Visitor {
  readonly jar = new Map<string, string>();
  constructor(readonly name: string) {}
  cookie() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  remember(r: Response) {
    for (const c of r.headers.getSetCookie()) {
      const pair = c.split(";")[0] as string;
      const eq = pair.indexOf("=");
      if (/Max-Age=0\b/i.test(c)) this.jar.delete(pair.slice(0, eq));
      else this.jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return r;
  }
  get csrf() {
    return this.jar.get("__Host-enid-csrf") ?? "";
  }
  async get(path: string) {
    const r = this.remember(await fetch(`${base}${path}`, { headers: { cookie: this.cookie() }, redirect: "manual" }));
    return { status: r.status, html: await r.text(), location: r.headers.get("location") };
  }
  /** A same-origin JSON post, as Enid Auth's page script sends it. */
  async auth(route: string, body: unknown = {}) {
    const r = this.remember(
      await fetch(`${base}/_enid/auth/${route}`, {
        method: "POST",
        headers: {
          origin: base,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-enid-csrf": this.csrf,
          cookie: this.cookie(),
        },
        body: JSON.stringify(body),
      }),
    );
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  }
  /** A call to one of the app's actions over the API (POST /_enid/api/actions/<id>), with this visitor's session. */
  async action(id: string, input: unknown) {
    const r = this.remember(
      await fetch(`${base}/_enid/api/actions/${id}`, {
        method: "POST",
        headers: {
          origin: base,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-enid-csrf": this.csrf,
          "idempotency-key": `${this.name}-${id}-${crypto.randomUUID()}`,
          cookie: this.cookie(),
        },
        body: JSON.stringify({ input }),
      }),
    );
    return { status: r.status, text: await r.text() };
  }
  /** A plain HTML form post, as a browser sends one from this site's page. */
  async submit(form: PageForm, values: Record<string, string | boolean> = {}) {
    const fields = new URLSearchParams();
    for (const [name, f] of Object.entries(form.fields)) {
      const v = name in values ? values[name] : f.type === "checkbox" ? f.checked : f.value;
      if (v === false) continue;
      fields.set(name, v === true ? "on" : (v as string));
    }
    for (const [name, v] of Object.entries(values)) if (!(name in form.fields) && v !== false) fields.set(name, v === true ? "on" : v);
    const r = this.remember(
      await fetch(`${base}${form.action}`, {
        method: "POST",
        headers: {
          origin: base,
          "sec-fetch-site": "same-origin",
          "content-type": "application/x-www-form-urlencoded",
          cookie: this.cookie(),
        },
        body: fields,
        redirect: "manual",
      }),
    );
    return { status: r.status, location: r.headers.get("location"), text: await r.text() };
  }
}

interface PageForm {
  action: string;
  fields: Record<string, { type: string; value: string; checked: boolean }>;
}
const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? decode(m[1] as string) : null;
};
/** The page's forms that post to a path, with their inputs and text areas as the page fills them. */
function formsIn(html: string): PageForm[] {
  const out: PageForm[] = [];
  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)) {
    const action = attr(m[1] as string, "action");
    if (!action) continue;
    const fields: PageForm["fields"] = {};
    for (const i of (m[2] as string).matchAll(/<input\b([^>]*)>/g)) {
      const tag = i[1] as string;
      const name = attr(tag, "name");
      if (name)
        fields[name] = { type: attr(tag, "type") ?? "text", value: attr(tag, "value") ?? "", checked: /\schecked(=|\s|\/|$)/.test(tag) };
    }
    for (const t of (m[2] as string).matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g)) {
      const name = attr(t[1] as string, "name");
      if (name) fields[name] = { type: "textarea", value: decode(t[2] as string), checked: false };
    }
    out.push({ action, fields });
  }
  return out;
}
const formTo = (html: string, op: "create" | "update" | "archive", formId?: string): PageForm | undefined =>
  formsIn(html).find((f) => f.action === `/_enid/records/${op}` && (!formId || f.fields._form?.value === formId));
const todoIds = (html: string) => [...html.matchAll(/href="\/todos\/([A-Za-z0-9_-]{1,64})"/g)].map((m) => m[1] as string);

/* ---------- the app ---------- */

const app = mkdtempSync(join(here, "tmp-app-"));
let server: ChildProcess | undefined;
let log = "";
/** The sign-up link the terminal mailer printed for this address (development has no mail server). */
async function linkFor(email: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const at = log.lastIndexOf(`Mail to ${email} `);
    const m = at >= 0 ? /\/_enid\/sign-in\/email#t=([A-Za-z0-9_-]+)/.exec(log.slice(at)) : null;
    if (m) return m[1] as string;
    await sleep(100);
  }
  throw new Error(`No sign-in link for ${email} in the terminal:\n${log.slice(-2000)}`);
}
/** Sign up by email: the sign-in page, the link, and the session it starts. */
async function signUp(v: Visitor, email: string) {
  const page = await v.get("/_enid/sign-in?next=/todos");
  assert.equal(page.status, 200);
  assert.match(page.html, /Email me a link/, "the sign-in page offers an emailed link (a mailer is set: the terminal)");
  assert.ok(v.csrf, "the page set the session token cookie");
  const started = await v.auth("email/start", { email, next: "/todos" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const token = await linkFor(email);
  const verified = await v.auth("email/verify", { token, next: "/todos" });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.next, "/todos");
  assert.ok(v.jar.has("__Host-enid-session"), "signed in: a session cookie");
}

try {
  /* ---------- create-enid-app --template app ---------- */
  const created = spawnSync(process.execPath, [join(pkgs, "create-enid-app/bin/create-enid-app.mjs"), app, "--template", "app"], {
    encoding: "utf8",
  });
  assert.equal(created.status, 0, created.stderr);
  for (const f of [
    "enid/app.json",
    "enid/seed.ts",
    "enid/site.ts",
    "enid/mailer.ts",
    "app/[[...slug]]/page.tsx",
    "proxy.ts",
    "enid.gen.ts",
  ])
    assert.ok(existsSync(join(app, f)), `create-enid-app wrote ${f}`);
  const graph = JSON.parse(readFileSync(join(app, "enid/app.json"), "utf8")) as Record<
    string,
    { type: string; data: Record<string, unknown> }
  >;
  assert.deepEqual(graph["collection:todos"]?.data.access, { visitor: { create: "own", read: "own", update: "own", archive: "own" } });
  assert.deepEqual(graph["route:/todos/:id"], { type: "route", data: { page: "todo" } });
  ok("create-enid-app --template app writes the todo app as graph data (enid/app.json) beside the Next.js app");

  const link = (name: string, target: string) => {
    mkdirSync(join(app, "node_modules", name, ".."), { recursive: true });
    symlinkSync(realpathSync(target), join(app, "node_modules", name), "dir");
  };
  for (const p of ["core", "react", "server", "next", "cli", "postgres"]) link(`@enidjs/${p}`, join(pkgs, p));
  for (const p of ["next", "react", "react-dom", "zod"]) link(p, join(pkgs, "next/node_modules", p));

  /* ---------- next dev ---------- */
  const env: NodeJS.ProcessEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ENID_DEV: "1", PORT: String(port) };
  delete env.NODE_ENV;
  delete env.ENID_RESOURCE;
  server = spawn(join(pkgs, "next/node_modules/.bin/next"), ["dev", "-p", String(port), "-H", "localhost"], {
    cwd: app,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", (d) => (log += d));
  server.stderr?.on("data", (d) => (log += d));
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/_enid/health`)).ok) break;
    } catch {
      /* compiling */
    }
    if (i > 300) throw new Error(`next dev did not come up:\n${log}`);
    await sleep(300);
  }
  let home = await fetch(`${base}/`);
  for (let i = 0; i < 30 && home.status !== 200; i++) {
    await sleep(300);
    home = await fetch(`${base}/`);
  }
  const homeHtml = await home.text();
  assert.equal(home.status, 200, `${homeHtml.slice(0, 500)}\n${log.slice(-2000)}`);
  assert.match(homeHtml, /Your todos, kept for you/);
  assert.match(homeHtml, /href="\/_enid\/sign-in\?next=\/todos"/);
  ok("next dev serves the app's home page from the seed; no database, no build step for content");

  /* ---------- signed out ---------- */
  const stranger = new Visitor("stranger");
  const out = await stranger.get("/todos");
  assert.equal(out.status, 200);
  assert.match(out.html, /enid-records-signin/, "signed out, the list asks to sign in");
  assert.match(out.html, /href="\/_enid\/sign-in"/);
  assert.equal(formTo(out.html, "create"), undefined, "no form to add one");
  ok("signed out, /todos shows a sign-in notice and no form");

  /* ---------- Ann signs up, adds a passkey, and signs in with it ---------- */
  const ann = new Visitor("ann");
  await signUp(ann, "ann@example.com");
  const authenticator = new Authenticator("localhost", base);
  const options = await ann.auth("passkey/register/options");
  assert.equal(options.status, 200, JSON.stringify(options.body));
  const pk = options.body.publicKey as { challenge: string; user: { id: string } };
  const made = await authenticator.create(pk.challenge, fromBase64url(pk.user.id, 64));
  const added = await ann.auth("passkey/register/verify", { credential: made.response, label: "Test passkey" });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const passkey: Passkey = made.passkey;
  assert.equal((await ann.auth("sign-out")).status, 200);
  assert.ok(!ann.jar.has("__Host-enid-session"), "signed out");
  assert.match((await ann.get("/todos")).html, /enid-records-signin/);
  const signInOptions = await ann.auth("passkey/sign-in/options");
  const challenge = (signInOptions.body.publicKey as { challenge: string }).challenge;
  const signedIn = await ann.auth("passkey/sign-in/verify", { credential: await authenticator.get(passkey, challenge), next: "/todos" });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  assert.ok(ann.jar.has("__Host-enid-session"));
  ok("a visitor signs up with the emailed link, adds a passkey, and signs back in with it (Enid Auth, visitor actor)");

  /* ---------- create, list, open, edit, archive ---------- */
  let page = await ann.get("/todos");
  assert.match(page.html, /No todos yet/);
  const add = formTo(page.html, "create", "form:todo-new");
  assert.ok(add, `the page has the add form:\n${page.html.slice(0, 3000)}`);
  const made1 = await ann.submit(add, { title: "Buy oat milk", notes: "The <b>barista</b> one" });
  assert.equal(made1.status, 303, made1.text);
  assert.equal(made1.location, "/todos");
  page = await ann.get("/todos");
  assert.match(page.html, /Buy oat milk/);
  const [id] = todoIds(page.html);
  assert.ok(id, "the list links to the todo");
  ok("she adds a todo with the page's form, and /todos lists it with a link to /todos/:id");

  let one = await ann.get(`/todos/${id}`);
  assert.equal(one.status, 200);
  assert.match(one.html, /Buy oat milk/);
  assert.match(one.html, /The &lt;b&gt;barista&lt;\/b&gt; one/, "a record's text is text, never markup");
  assert.match(one.html, /<meta name="robots" content="noindex/, "one visitor's data is never indexed");
  const edit = formTo(one.html, "update", "form:todo");
  assert.ok(edit, "the todo's page has the edit form");
  assert.equal(edit.fields.title?.value, "Buy oat milk", "filled from the record");
  const saved = await ann.submit(edit, { title: "Buy oat milk (2 cartons)", done: true });
  assert.equal(saved.status, 303, saved.text);
  one = await ann.get(`/todos/${id}`);
  assert.match(one.html, /Buy oat milk \(2 cartons\)/);
  assert.equal(formTo(one.html, "update", "form:todo")?.fields.done?.checked, true, "done is saved");
  ok("she opens it on /todos/:id and edits it with the record form");

  /* ---------- Ben sees none of it ---------- */
  const ben = new Visitor("ben");
  await signUp(ben, "ben@example.com");
  const bens = await ben.get("/todos");
  assert.match(bens.html, /No todos yet/);
  assert.doesNotMatch(bens.html, /oat milk/);
  assert.deepEqual(todoIds(bens.html), []);
  const peek = await ben.get(`/todos/${id}`);
  assert.equal(peek.status, 200);
  assert.match(peek.html, /This todo is not here/, "the missing notice, as for an id that does not exist");
  assert.doesNotMatch(peek.html, /oat milk/);
  assert.equal(formTo(peek.html, "update"), undefined, "no edit form");
  assert.equal(formTo(peek.html, "archive"), undefined, "no archive button");
  // Ben's own form and session token, aimed at Ann's todo: refused, and nothing changes.
  const bensAdd = formTo(bens.html, "create", "form:todo-new") as PageForm;
  const forged = await ben.submit(
    { action: "/_enid/records/update", fields: { ...bensAdd.fields, _form: { type: "hidden", value: "form:todo", checked: false } } },
    { id: id as string, title: "Ben was here", _return: "/todos" },
  );
  assert.equal(forged.status, 404, forged.text);
  const forgedArchive = await ben.submit(
    { action: "/_enid/records/archive", fields: { csrf: { type: "hidden", value: ben.csrf, checked: false } } },
    { collection: "todos", id: id as string, _return: "/todos" },
  );
  assert.equal(forgedArchive.status, 404, forgedArchive.text);
  // The same through the records actions, the API an agent or a script would call with Ben's session.
  const apiUpdate = await ben.action("records.update", { collection: "todos", id, values: { title: "Ben was here", done: false } });
  assert.equal(apiUpdate.status, 404, `records.update on another visitor's todo: ${apiUpdate.text}`);
  assert.doesNotMatch(apiUpdate.text, /oat milk/, "the refusal says nothing of her todo");
  const apiArchive = await ben.action("records.archive", { collection: "todos", id });
  assert.equal(apiArchive.status, 200, apiArchive.text);
  assert.match(apiArchive.text, /"archived":false/, "records.archive on another visitor's todo archives nothing");
  // His own records stay his: a create through the API lands on his list, not hers.
  const apiCreate = await ben.action("records.create", { collection: "todos", values: { title: "Fix the bike" } });
  assert.equal(apiCreate.status, 200, apiCreate.text);
  assert.match((await ben.get("/todos")).html, /Fix the bike/);
  const annAfter = await ann.get(`/todos/${id}`);
  assert.match(annAfter.html, /Buy oat milk \(2 cartons\)/, "Ann's todo is as she left it");
  assert.doesNotMatch(annAfter.html, /Ben was here/);
  assert.equal(formTo(annAfter.html, "update", "form:todo")?.fields.done?.checked, true, "still done");
  assert.doesNotMatch((await ann.get("/todos")).html, /Fix the bike/, "his todo is not on her list");
  ok(
    "a second visitor sees none of her todos, gets the missing notice on her URL, and cannot change or archive it, by form or by the records actions",
  );

  /* ---------- archive ---------- */
  const archive = formTo(one.html, "archive");
  assert.ok(archive, "the archive button");
  const archived = await ann.submit(archive);
  assert.equal(archived.status, 303, archived.text);
  assert.equal(archived.location, "/todos");
  page = await ann.get("/todos");
  assert.doesNotMatch(page.html, /oat milk/);
  assert.match((await ann.get(`/todos/${id}`)).html, /This todo is not here/);
  ok("she archives it: it leaves her list and its page shows the missing notice");

  /* ---------- an agent proposes a new page as a change set ---------- */
  // Ann has a todo that is done, for the new page to show.
  page = await ann.get("/todos");
  assert.equal((await ann.submit(formTo(page.html, "create", "form:todo-new") as PageForm, { title: "Call the plumber" })).status, 303);
  const [next] = todoIds((await ann.get("/todos")).html);
  assert.ok(next);
  const plumber = await ann.get(`/todos/${next}`);
  assert.equal((await ann.submit(formTo(plumber.html, "update", "form:todo") as PageForm, { done: true })).status, 303);

  // The agent's token: what enid token gives a dev site's owner by default (no data.write).
  const cli = spawnSync(process.execPath, [join(pkgs, "cli/bin/enid.mjs"), "token", "--dev-user", "owner"], {
    cwd: app,
    encoding: "utf8",
    env: { ...process.env, ENID_URL: base },
  });
  assert.equal(cli.status, 0, cli.stderr);
  const token = cli.stdout.trim();
  const call = async (name: string, args: unknown) => {
    const res = await fetch(`${base}/_enid/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
          name,
          arguments: args,
        },
      }),
    });
    const body = (await res.json()) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
    assert.equal(res.status, 200, JSON.stringify(body));
    return body.result;
  };
  const donePage = {
    title: "Done",
    noindex: true,
    slots: {
      main: [
        {
          id: "done-list",
          component: "list@1",
          props: {
            collection: "todos",
            mine: true,
            primary: { $field: "title" },
            where: { done: true },
            link: "/todos/:id",
            title: "Done",
            empty: "Nothing done yet.",
          },
        },
      ],
    },
  };
  const proposed = await call("enid.propose", {
    intent: "A page of the todos that are done",
    ops: [
      { op: "createNode", nodeId: "done", type: "page", data: donePage },
      { op: "createNode", nodeId: "route:/todos/done", type: "route", data: { page: "done" } },
    ],
  });
  assert.equal(proposed.isError, undefined, JSON.stringify(proposed));
  assert.equal(proposed.structuredContent.status, "approved", JSON.stringify(proposed.structuredContent));
  const published = await call("enid.publish", { changeSet: proposed.structuredContent.id });
  assert.equal(published.structuredContent.status, "published", JSON.stringify(published));
  const done = await ann.get("/todos/done");
  assert.equal(done.status, 200);
  assert.match(done.html, /Call the plumber/, "the exact route /todos/done wins over /todos/:id");
  assert.doesNotMatch(await (await ann.get("/todos/done")).html, /Buy oat milk/);
  assert.match((await ben.get("/todos/done")).html, /Nothing done yet/, "the new page shows each visitor only their own");
  ok("an agent proposes a new page (a list of done todos) as a change set over MCP, and it is live with no build");

  // A list of the part that belongs to the page's address, on a page whose address names nothing:
  // the notice, never all of her todos in its place.
  const partList = {
    id: "part-list",
    component: "list@1",
    props: { ...donePage.slots.main[0]?.props, where: { title: { $param: "id" } }, title: "Part" },
  };
  const part = await call("enid.propose", {
    intent: "A list by the page's address",
    ops: [
      { op: "createNode", nodeId: "part", type: "page", data: { title: "Part", noindex: true, slots: { main: [partList] } } },
      { op: "createNode", nodeId: "route:/part", type: "route", data: { page: "part" } },
      { op: "createNode", nodeId: "route:/part/:id", type: "route", data: { page: "part" } },
    ],
  });
  assert.equal(part.structuredContent.status, "approved", JSON.stringify(part.structuredContent));
  const partLive = await call("enid.publish", { changeSet: part.structuredContent.id });
  assert.equal(partLive.structuredContent.status, "published", JSON.stringify(partLive));
  const bare = await ann.get("/part");
  assert.equal(bare.status, 200);
  assert.match(bare.html, /This list is not available here/);
  assert.doesNotMatch(bare.html, /Call the plumber/, "never the whole list");
  const other = await ann.get("/part/nothing-by-this-name");
  assert.match(other.html, /Nothing done yet/, "with a value in the address, only what matches it");
  assert.doesNotMatch(other.html, /Call the plumber/);
  ok("a list by the page's address shows a notice where the address has no value, never the whole list");

  /* ---------- a new field: a schema change, approved by a person ---------- */
  // The agent's token may not change a collection (data.write is not in it), and a person's token
  // never counts as a recent sign-in, which a collection change (rung 3) needs. So the owner makes
  // it, signed in (devAuth's owner session counts as recent).
  const refused = await call("enid.propose", {
    intent: "Todos get a due date",
    ops: [{ op: "setField", nodeId: "collection:todos", path: ["fields", "due"], value: { type: "date", label: "Due", personal: false } }],
  });
  assert.equal(refused.isError, true, "deny by default: the agent's token holds no data.write");
  const owner = new Visitor("owner");
  owner.jar.set("enid_dev_user", "owner");
  await owner.get("/"); // the session token cookie
  const api = async (path: string, body: unknown) => {
    const r = await fetch(`${base}/_enid/api/${path}`, {
      method: "POST",
      headers: {
        origin: base,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        "x-enid-csrf": owner.csrf,
        cookie: owner.cookie(),
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const formFields = (graph["form:todo"]?.data.steps as [{ fields: unknown[] }])[0].fields;
  const field = await api("change-sets", {
    intent: "Todos get a due date",
    ops: [
      { op: "setField", nodeId: "collection:todos", path: ["fields", "due"], value: { type: "date", label: "Due", personal: false } },
      { op: "setField", nodeId: "form:todo", path: ["steps", 0, "fields"], value: [...formFields, { field: "due" }] },
    ],
  });
  assert.equal(field.status, 201, JSON.stringify(field.body));
  assert.equal(field.body.status, "approved", JSON.stringify(field.body));
  const live = await api(`change-sets/${String(field.body.id)}/publish`, {});
  assert.equal(live.status, 200, JSON.stringify(live.body));
  const withDue = await ann.get(`/todos/${next}`);
  assert.ok(formTo(withDue.html, "update", "form:todo")?.fields.due, "the edit form has the new field");
  assert.equal((await ann.submit(formTo(withDue.html, "update", "form:todo") as PageForm, { due: "2026-12-13" })).status, 303);
  assert.equal(formTo((await ann.get(`/todos/${next}`)).html, "update", "form:todo")?.fields.due?.value, "2026-12-13");
  ok("the owner adds a due-date field with a change set; published, the edit form asks for it and saves it, with no build");
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server?.once("exit", resolve));
    server.kill("SIGTERM");
    await Promise.race([exited, sleep(5000)]);
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
  }
  rmSync(app, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\n${passed} checks passed`);

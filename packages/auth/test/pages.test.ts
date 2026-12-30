/**
 * Enid Auth's pages (plan Task 5.1; threats T-05, T-06, T-32, T-40): no inline script, a strict CSP,
 * every shown value escaped (the XSS corpus through the site's name and "next"), same-site "next"
 * only, no-store and no-referrer, the per-session token cookie set when missing, and a script that
 * writes data only as text. Security-critical.
 * Run: tsx test/pages.test.ts
 */
import assert from "node:assert/strict";
import { Script, createContext } from "node:vm";
import { CLIENT_JS, PAGE_CSP, SESSION_COOKIE, isAuthPath } from "../src/index";
import { STRINGS } from "../../react/test/corpus";
import { Browser, enrollOwner, ORIGIN, site } from "./harness";

let passed = 0;
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const PAGES = [
  "/_enid/sign-in",
  "/_enid/sign-in?step-up=1&next=/_enid/approvals",
  "/_enid/sign-in/email",
  "/_enid/sign-in/enroll",
  "/_enid/account",
];
const get = async (s: ReturnType<typeof site>, path: string, cookie = "") => {
  const r = await s.auth.handle(new Request(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} }), { address: "x" });
  assert.ok(r, path);
  return r;
};
const DANGEROUS = [/<img/i, /<svg/i, /<iframe/i, /<a href=javascript/i, /\son\w+\s*=/i, /<style/i, /<body onload/i, /javascript:/i];

await test("each page: 200, a strict CSP, no-store, no-referrer, nosniff, no framing", async () => {
  const s = site();
  for (const path of PAGES) {
    const r = await get(s, path);
    assert.equal(r.status, 200, path);
    assert.equal(r.headers.get("content-security-policy"), PAGE_CSP);
    assert.match(PAGE_CSP, /default-src 'none'; script-src 'self';/);
    assert.ok(!/unsafe-inline|unsafe-eval|\*/.test(PAGE_CSP));
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    const body = await r.text();
    assert.equal((body.match(/<script/g) ?? []).length, 1, `${path}: one script`);
    assert.match(body, /<script src="\/_enid\/auth\/client\.js"><\/script>/);
    for (const d of DANGEROUS) assert.ok(!d.test(body), `${path}: ${d}`);
  }
});

await test("the XSS corpus through every shown value (the site's name and next) stays text: the markup never changes shape", async () => {
  // Every character that can open or close a tag or an attribute is counted: a page made with a
  // payload has exactly as many as the same page made with plain words, so nothing escaped into markup.
  const shape = (html: string) => ["<", ">", '"', "'"].map((c) => html.split(c).length - 1).join(",");
  for (const path of PAGES) {
    const join = path.includes("?") ? "&" : "?";
    const plain = await (
      await get(site({ rp: { id: "site.example", origins: [ORIGIN], name: "Plain" } }), `${path}${join}next=%2Fplain`)
    ).text();
    for (const payload of STRINGS) {
      const s = site({ rp: { id: "site.example", origins: [ORIGIN], name: payload } });
      const body = await (await get(s, `${path}${join}next=${encodeURIComponent(`/${payload}`)}`)).text();
      assert.equal(shape(body), shape(plain), `${JSON.stringify(payload)} on ${path}`);
    }
  }
});

await test("a hosted site offers its hosting service first, as a plain link, and keeps its own ways in", async () => {
  const host = { name: "Example Hosting", url: "https://hosting.example/open/my-site" };
  const s = site({ host });
  const next = encodeURIComponent("/_enid/approvals?x=1");
  const plain = await (await get(s, `/_enid/sign-in?next=${next}`)).text();
  assert.ok(plain.includes(`<a class="button primary" href="${host.url}?next=${next}">Continue with Example Hosting</a>`), plain);
  assert.ok(plain.includes('id="passkey"') && plain.includes('id="code-form"') && plain.includes("Other ways to sign in"));
  const stepUp = await (await get(s, `/_enid/sign-in?step-up=1&next=${next}`)).text();
  assert.ok(stepUp.includes(`href="${host.url}?next=${next}&amp;confirm=1">Confirm with Example Hosting</a>`));
  assert.ok(stepUp.includes('id="passkey"') && !stepUp.includes('id="code-form"') && !stepUp.includes('id="email-form"'));
  const landing = await get(s, `/_enid/sign-in/host?next=${next}`);
  assert.equal(landing.headers.get("content-security-policy"), PAGE_CSP);
  assert.equal(landing.headers.get("referrer-policy"), "no-referrer");
  assert.match(await landing.text(), /data-page="host"/);
  const elsewhere = await (await get(s, `/_enid/sign-in?next=${encodeURIComponent("//evil.example")}`)).text();
  assert.ok(elsewhere.includes(`${host.url}?next=%2F"`) && !elsewhere.includes("evil.example"));
  const shape = (html: string) => ["<", ">", '"', "'"].map((c) => html.split(c).length - 1).join(",");
  for (const path of ["/_enid/sign-in", "/_enid/sign-in?step-up=1", "/_enid/sign-in/host", "/_enid/account"]) {
    const words = shape(await (await get(site({ host: { ...host, name: "Plain" } }), path)).text());
    for (const payload of STRINGS) {
      const name = payload.slice(0, 40).trim();
      let hostile;
      try {
        hostile = site({ host: { ...host, name } });
      } catch {
        continue; // refused as a name
      }
      assert.equal(shape(await (await get(hostile, path)).text()), words, `${JSON.stringify(name)} on ${path}`);
    }
  }
});

await test("next is a same-site path or /", async () => {
  const s = site();
  for (const [next, want] of [
    ["/_enid/approvals?x=1", "/_enid/approvals?x=1"],
    ["https://evil.example", "/"],
    ["//evil.example", "/"],
    ["/\\evil.example", "/"],
    ["javascript:alert(1)", "/"],
  ] as const) {
    const body = await (await get(s, `/_enid/sign-in?next=${encodeURIComponent(next)}`)).text();
    assert.match(body, new RegExp(`data-next="${want.replace(/[?]/g, "\\?")}"`), next);
  }
});

await test("the per-session token cookie is set when the browser has none, and kept when it has one", async () => {
  const s = site();
  const fresh = await get(s, "/_enid/sign-in");
  assert.match(fresh.headers.getSetCookie()[0] ?? "", /^__Host-enid-csrf=[A-Za-z0-9_-]{43}; Path=\/; Secure; SameSite=Strict$/);
  const kept = await get(s, "/_enid/sign-in", `__Host-enid-csrf=${"k".repeat(43)}`);
  assert.deepEqual(kept.headers.getSetCookie(), []);
  // With that cookie, a page's post passes the cross-site check (as the script sends it).
  const b = new Browser(s);
  assert.equal((await b.post("passkey/sign-in/options")).status, 200);
});

await test("the step-up page offers only a passkey; without a mailer there is no email form", async () => {
  const s = site();
  const stepUp = await (await get(s, "/_enid/sign-in?step-up=1")).text();
  assert.ok(stepUp.includes("Confirm it is you") && !stepUp.includes('id="email-form"') && !stepUp.includes('id="code-form"'));
  // It says where a passkey comes from and how to get in without one, in the same words for everyone.
  const plain = await (await get(s, "/_enid/sign-in")).text();
  for (const page of [stepUp, plain]) assert.ok(page.includes("Never made one?") && page.includes("No link, or it stopped working?"));
  const next = encodeURIComponent("/_enid/approvals?x=1");
  const asked = `/_enid/sign-in?step-up=1&next=${next}`;
  const signedOut = await (await get(s, asked)).text();
  assert.ok(signedOut.includes(`<a href="/_enid/sign-in?next=${next}">Sign in another way</a>`));
  await enrollOwner(s);
  const known = await (await get(s, asked, `${SESSION_COOKIE}=enid_s_${"x".repeat(43)}`)).text();
  assert.equal(known, signedOut, "the page is the same whether or not an account or a passkey exists");
  const elsewhere = await (await get(s, `/_enid/sign-in?step-up=1&next=${encodeURIComponent("//evil.example")}`)).text();
  assert.ok(!elsewhere.includes("evil.example") && elsewhere.includes('href="/_enid/sign-in?next=%2F"'));
  assert.ok(plain.includes('id="email-form"') && plain.includes('id="code-form"'));
  const noMail = await (await get(site({ mailer: undefined }), "/_enid/sign-in")).text();
  assert.ok(!noMail.includes('id="email-form"') && noMail.includes('id="code-form"'));
  const noMailStepUp = await (await get(site({ mailer: undefined }), "/_enid/sign-in?step-up=1")).text();
  assert.ok(stepUp.includes("a link by email") && !noMailStepUp.includes("a link by email"), "email is offered only where it works");
});

await test("the script: valid JavaScript, data written only as text, tokens read from the fragment and removed", async () => {
  new Script(CLIENT_JS); // compiles; never run here
  for (const banned of [
    "innerHTML",
    "outerHTML",
    "insertAdjacentHTML",
    "document.write",
    "eval(",
    "Function(",
    'setTimeout("',
    "location.search.match",
  ])
    assert.ok(!CLIENT_JS.includes(banned), banned);
  assert.ok(CLIENT_JS.includes("history.replaceState"), "the fragment is removed from the address bar");
  // The script's own redirect check is the same rule as the server's safeNext.
  const go = /\.test\(to\)/.test(CLIENT_JS) ? new RegExp(String.raw`^\/(?![\/\\])[^\\\u0000-\u001f\u007f]*$`) : null;
  assert.ok(
    go && CLIENT_JS.includes(String.raw`/^\/(?![\/\\])[^\\\u0000-\u001f\u007f]*$/.test(to)`),
    "go() refuses //, backslashes, and control characters",
  );
  for (const bad of ["//evil.example", "/\t/evil.example", "/\\evil"]) assert.ok(!go?.test(bad), bad);
  assert.ok(/location\.hash/.test(CLIENT_JS) && !/[?&]t=/.test(CLIENT_JS), "a token comes from the fragment, never the query");
  const s = site();
  const js = await get(s, "/_enid/auth/client.js");
  assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(await js.text(), CLIENT_JS);
  assert.equal((await get(s, "/_enid/auth/style.css")).headers.get("content-type"), "text/css; charset=utf-8");
});

await test("pages answer GET only; isAuthPath names exactly Enid Auth's paths", async () => {
  const s = site();
  const post = await s.auth.handle(new Request(`${ORIGIN}/_enid/sign-in`, { method: "POST" }), { address: "x" });
  assert.equal(post, null, "a POST to a page is not Enid Auth's");
  for (const p of ["/_enid/auth/me", "/_enid/sign-in", "/_enid/sign-in/email", "/_enid/account"]) assert.ok(isAuthPath(p), p);
  for (const p of ["/_enid/approvals", "/_enid/sign-inx", "/_enid/accounts", "/sign-in", "/_enid/api/tokens"]) assert.ok(!isAuthPath(p), p);
});

await test("signing out everywhere leaves the page only when it worked; otherwise the page says what the site said", async () => {
  for (const [status, body, shown, left] of [
    [200, { ok: true }, "", ["/"]],
    [
      503,
      { error: "The agents you connected are still connected.", reason: "agents_not_ended" },
      "The agents you connected are still connected.",
      [],
    ],
    [null, {}, "Something went wrong. Try again.", []],
  ] as const) {
    const notice = { textContent: "", className: "" };
    const pressed: Record<string, () => void> = {};
    const went: string[] = [];
    new Script(CLIENT_JS).runInContext(
      createContext({
        document: {
          cookie: "",
          body: { getAttribute: (name: string) => (name === "data-page" ? "account" : null) },
          getElementById: (id: string) =>
            id === "notice" ? notice : { addEventListener: (_: string, fn: () => void) => (pressed[id] = fn) },
        },
        location: { search: "", hash: "", pathname: "/_enid/account", assign: (to: string) => went.push(to) },
        fetch: (path: string) => {
          if (path.endsWith("/me")) return new Promise(() => undefined); // the page is still loading its lists
          return status === null ? Promise.reject(new Error("offline")) : Promise.resolve({ status, json: async () => body });
        },
      }),
    );
    pressed["sign-out-all"]?.();
    await new Promise((done) => setTimeout(done, 5));
    assert.deepEqual([notice.textContent, went], [shown, left]);
  }
});

console.log(`\n${passed} tests passed`);

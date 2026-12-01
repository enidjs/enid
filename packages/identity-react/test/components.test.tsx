/**
 * @enidjs/identity-react (plan Task 5.2): the components render text only (the XSS corpus through
 * the words they show), call nothing but the /_enid/auth/ client, and never hold raw HTML.
 * Run: tsx --tsconfig tsconfig.test.json test/components.test.tsx
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderToString } from "react-dom/server";
import { EmailSignIn, PasskeySignIn, SignOut, authClient } from "../src/index";
import { STRINGS } from "../../react/test/corpus";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const client = authClient({ fetch: (async () => Response.json({})) as typeof fetch, cookie: () => "" });

test("each component renders, and a label holding markup stays text", () => {
  const shape = (html: string) => ["<", ">", '"', "'"].map((c) => html.split(c).length - 1).join(",");
  const plain = renderToString(<PasskeySignIn client={client}>Plain</PasskeySignIn>);
  for (const s of STRINGS) assert.equal(shape(renderToString(<PasskeySignIn client={client}>{s}</PasskeySignIn>)), shape(plain), s);
  assert.match(renderToString(<EmailSignIn client={client} allowRecovery />), /type="email"/);
  assert.match(renderToString(<SignOut client={client} />), /Sign out/);
});

test("the source holds no raw HTML, eval, or direct storage of secrets", () => {
  const src = readFileSync(new URL("../src/index.tsx", import.meta.url), "utf8");
  for (const banned of ["dangerouslySetInnerHTML", "innerHTML", "eval(", "localStorage", "sessionStorage", "document.cookie"])
    assert.ok(!src.includes(banned), banned);
});

console.log(`\n${passed} tests passed`);

/**
 * The OpenAPI importer (BUILD_PLAN B1-3, T-49, T-30): a document is a third party's text. What it
 * writes passes defineConnector as written, it fetches nothing, never lowers a kind, keeps document
 * text out of code and off extra lines, and refuses documents too large or too deep to read safely.
 * Run: tsx src/openapi.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { isConnector, parseConnectorOutput, type Connector } from "./connectors";
import { cleanSpecText, importOpenApi, importReportText, OPENAPI_LIMITS, type ImportOptions, type ImportResult } from "./openapi";

let passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

type Doc = Record<string, unknown>;
const FROM = "https://billing.example.com/openapi.json";
const opts = (o: Partial<ImportOptions> = {}): ImportOptions => ({ name: "billing", from: FROM, ...o });

/** The proposal's billing backend, as its OpenAPI 3.1 document. */
const billingDoc = (): Doc => ({
  openapi: "3.1.0",
  info: { title: "Billing", description: "Invoices and customers from the billing system." },
  servers: [{ url: "/api/v2" }],
  security: [{ token: [] }],
  components: {
    securitySchemes: { token: { type: "http", scheme: "bearer" } },
    schemas: {
      Invoice: {
        type: "object",
        required: ["id", "total"],
        properties: {
          id: { type: "string", readOnly: true },
          total: { type: "number" },
          customer: { type: ["string", "null"] },
          secretNote: { type: "string", writeOnly: true },
        },
      },
    },
  },
  paths: {
    "/invoices": {
      get: {
        operationId: "listInvoices",
        summary: "List invoices, optionally only open, paid or overdue ones.",
        parameters: [
          { name: "status", in: "query", schema: { type: "string", enum: ["open", "paid", "overdue"] } },
          { name: "cursor", in: "query", schema: { type: "string", maxLength: 200 } },
        ],
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["items", "next"],
                  properties: {
                    items: { type: "array", items: { $ref: "#/components/schemas/Invoice" } },
                    next: { type: ["string", "null"] },
                  },
                },
              },
            },
          },
        },
      },
      post: {
        operationId: "createInvoice",
        summary: "Create an invoice",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Invoice" } } } },
        responses: {
          "201": { description: "made", content: { "application/json": { schema: { $ref: "#/components/schemas/Invoice" } } } },
        },
      },
    },
    "/invoices/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", pattern: "^inv_[a-z0-9]{8,32}$" } }],
      get: {
        operationId: "getInvoice",
        summary: "Get an invoice",
        responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Invoice" } } } } },
      },
      delete: { operationId: "deleteInvoice", summary: "Delete an invoice", responses: { "204": { description: "gone" } } },
    },
    "/invoices/{id}/reminders": {
      post: {
        operationId: "send_reminder",
        summary: "Send a reminder",
        description: "Email the customer a reminder about an unpaid invoice.",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["template"], properties: { template: { enum: ["gentle", "final"] } } },
            },
          },
        },
        responses: {
          "200": {
            description: "ok",
            content: { "application/json": { schema: { type: "object", properties: { sent: { type: "boolean" } } } } },
          },
        },
      },
    },
  },
});

const run = (doc: unknown, o: Partial<ImportOptions> = {}) => importOpenApi(typeof doc === "string" ? doc : JSON.stringify(doc), opts(o));
const ok = (r: ImportResult) => {
  assert.ok(r.ok, r.ok ? "" : r.problems.join("\n"));
  return r as Extract<ImportResult, { ok: true }>;
};
const refused = (r: ImportResult, re: RegExp) => {
  assert.ok(!r.ok, "expected the import to be refused");
  const problems = (r as { problems: string[] }).problems;
  assert.ok(
    problems.some((p) => re.test(p)),
    `${re} not in:\n${problems.join("\n")}`,
  );
};
const skipped = (r: Extract<ImportResult, { ok: true }>, at: string, re: RegExp) => {
  const s = r.report.skipped.find((x) => x.at === at);
  assert.ok(s, `${at} not skipped; skipped: ${JSON.stringify(r.report.skipped)}`);
  assert.match(s.reason, re);
};
/** A one-operation document on billing.example.com. */
const oneOp = (path: string, method: string, op: Doc, extra: Doc = {}): Doc => ({
  openapi: "3.0.3",
  info: { title: "T" },
  servers: [{ url: "https://billing.example.com/api" }],
  paths: { [path]: { [method]: { responses: { "200": { description: "ok" } }, ...op } } },
  ...extra,
});
const jsonBody = (schema: Doc, required = true) => ({ requestBody: { required, content: { "application/json": { schema } } } });
const jsonResponse = (schema: Doc) => ({ responses: { "200": { description: "ok", content: { "application/json": { schema } } } } });

/** Writes the generated file to a temporary folder, points its imports at this package, and imports it. */
async function load(source: string): Promise<Connector> {
  const dir = mkdtempSync(join(tmpdir(), "enid-openapi-"));
  try {
    const file = join(dir, "connector.ts");
    const core = pathToFileURL(join(import.meta.dirname, "connectors.ts")).href;
    const rewritten = source
      .replace(`from "@enidjs/core"`, `from ${JSON.stringify(core)}`)
      .replace(`from "zod"`, `from ${JSON.stringify(import.meta.resolve("zod"))}`);
    assert.notEqual(rewritten, source);
    writeFileSync(file, rewritten);
    return ((await import(pathToFileURL(file).href)) as { default: Connector }).default;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** An operation that must be there. */
const opOf = (c: Connector, name: string) => {
  const op = c.operations[name];
  assert.ok(op, `no operation ${name}`);
  return op;
};
const defOp = (r: Extract<ImportResult, { ok: true }>, name: string) => {
  const op = r.def.operations[name];
  assert.ok(op, `no operation ${name}`);
  return op;
};
const first = <T>(list: T[]): T => {
  assert.ok(list.length > 0);
  return list[0] as T;
};

const schemaOf = (s: z.ZodType, io: "input" | "output") => z.toJSONSchema(s, { unrepresentable: "any", io }) as { properties?: object };

await test("the billing document becomes a connector file that defineConnector accepts as written, matching the checked definition", async () => {
  const r = ok(run(billingDoc()));
  assert.deepEqual(
    r.report.operations.map((o) => [o.id, o.call, o.kind]),
    [
      ["billing.listInvoices", "GET /invoices", "read"],
      ["billing.createInvoice", "POST /invoices", "write"],
      ["billing.getInvoice", "GET /invoices/{id}", "read"],
      ["billing.deleteInvoice", "DELETE /invoices/{id}", "delete"],
      ["billing.sendReminder", "POST /invoices/{id}/reminders", "write"],
    ],
  );
  assert.equal(r.report.host, "billing.example.com");
  assert.equal(r.report.openapi, "3.1");
  assert.deepEqual(r.report.secrets, ["billing.token"]);
  assert.deepEqual(r.report.skipped, []);
  assert.equal(r.def.url, "https://billing.example.com/api/v2");

  const connector = await load(r.source);
  assert.ok(isConnector(connector));
  assert.equal(connector.name, "billing");
  assert.deepEqual(connector.signIn, { bearer: "billing.token" });
  assert.deepEqual(Object.keys(connector.operations), Object.keys(r.def.operations));
  for (const [name, op] of Object.entries(connector.operations)) {
    const want = defOp(r, name);
    assert.equal(op.call, want.call);
    assert.equal(op.description, want.description);
    assert.equal(op.says, want.says);
    assert.equal(op.extraKeys, "drop");
    assert.deepEqual(op.dataClasses, ["personal"]);
    assert.deepEqual(schemaOf(op.input, "input"), schemaOf(want.input, "input"), `${name} input`);
    assert.deepEqual(schemaOf(op.output, "output"), schemaOf(want.output, "output"), `${name} output`);
  }

  const reminder = opOf(connector, "sendReminder");
  assert.equal(reminder.says, "Send a reminder (id {id}, template {template})");
  assert.equal(reminder.description, "Send a reminder");
  // readOnly fields are not sent; writeOnly ones are not read back.
  assert.ok(!("id" in (schemaOf(opOf(connector, "createInvoice").input, "input").properties ?? {})));
  assert.ok(!("secretNote" in (schemaOf(opOf(connector, "getInvoice").output, "output").properties ?? {})));
  assert.equal(opOf(connector, "listInvoices").says, undefined);
});

await test("the report reads as sentences: what it can do, what to check, and what to run next", () => {
  const text = importReportText(ok(run(billingDoc())).report);
  assert.match(text, /^Connected billing \(billing\.example\.com, OpenAPI 3\.1\)\. It can:/);
  assert.match(text, /read +2 things {3}list invoices, optionally only open,…, get an invoice\n/);
  assert.match(text, /change +2 things {3}create an invoice, send a reminder/);
  assert.match(text, /delete +1 thing {3}delete an invoice {3}\(always asks you first\)/);
  assert.match(text, /1\. Give it its key: {5}npx enid secret set billing\.token/);
  assert.match(text, /2\. Let an agent use it: npx enid allow site-manager to use billing\.listInvoices/);
  assert.match(text, /Nothing can use billing until you allow it\.$/);
  assert.match(text, /dataClasses/);
  assert.match(text, /Patterns in the document are not copied/);
});

await test("the kind comes from the method and is only ever raised: a GET named as a change is a write or a delete", async () => {
  const doc = billingDoc();
  const paths = doc.paths as Record<string, Doc>;
  paths["/invoices/{id}/void"] = {
    get: {
      operationId: "cancelInvoice",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
      responses: { "200": { description: "ok" } },
    },
  };
  paths["/purge"] = { get: { summary: "Remove everything", responses: { "200": { description: "ok" } } } };
  // A POST the document calls safe stays a write.
  paths["/search"] = {
    post: { operationId: "searchInvoices", "x-safe": true, readOnly: true, responses: { "200": { description: "ok" } } },
  };
  const r = ok(run(doc));
  const kind = (id: string) => r.report.operations.find((o) => o.id === id)?.kind;
  assert.equal(kind("billing.cancelInvoice"), "write");
  assert.equal(kind("billing.getPurge"), "delete");
  assert.equal(kind("billing.searchInvoices"), "write");
  assert.ok(r.report.operations.find((o) => o.id === "billing.cancelInvoice")?.raised);
  assert.doesNotMatch(r.source, /treatAs: "read"|confirmedSafe/);
  assert.match(r.source, /treatAs: "write", \/\/ its name says it changes something/);
  const c = await load(r.source);
  assert.equal(opOf(c, "cancelInvoice").kind, "write");
  assert.equal(opOf(c, "cancelInvoice").capability, "backend.write");
  assert.equal(opOf(c, "cancelInvoice").says, "Cancel invoice (id {id})");
  assert.equal(opOf(c, "getPurge").kind, "delete");
});

await test("a path parameter the document leaves as free text gets one safe segment; the document's own pattern is not copied", async () => {
  const r = ok(run(billingDoc()));
  assert.doesNotMatch(r.source, /inv_\[a-z0-9\]/);
  const c = await load(r.source);
  const input = opOf(c, "getInvoice").input;
  for (const id of ["inv_12345678", "INV-9", "a.b", "a~b"]) assert.ok(input.safeParse({ id }).success, id);
  for (const id of [".", "..", ".hidden", "a/b", "a?b", "a%2fb", "", "x".repeat(129), "a b"])
    assert.ok(!input.safeParse({ id }).success, id);
  // A path parameter with a format, an enum or a number keeps it.
  const typed = ok(
    run(
      oneOp("/things/{n}/{u}", "get", {
        parameters: [
          { name: "n", in: "path", required: true, schema: { type: "integer" } },
          { name: "u", in: "path", required: true, schema: { type: "string", format: "uuid" } },
        ],
      }),
    ),
  );
  assert.match(typed.source, /"n": z\.number\(\)\.int\(\),\n\s+"u": z\.uuid\(\)/);
});

await test("input is strict everywhere, strings and lists are capped, and output drops what the backend adds", async () => {
  const c = await load(ok(run(billingDoc())).source);
  const send = opOf(c, "sendReminder");
  assert.ok(send.input.safeParse({ id: "inv_1", template: "gentle" }).success);
  assert.ok(!send.input.safeParse({ id: "inv_1", template: "gentle", extra: 1 }).success);
  assert.ok(!send.input.safeParse({ id: "inv_1", template: "rude" }).success);
  const list = opOf(c, "listInvoices");
  assert.ok(list.input.safeParse({ status: "open" }).success);
  assert.ok(!list.input.safeParse({ cursor: "x".repeat(201) }).success);
  const body = ok(
    run(
      oneOp(
        "/notes",
        "post",
        jsonBody({ type: "object", properties: { text: { type: "string" }, tags: { type: "array", items: { type: "string" } } } }, false),
      ),
    ),
  );
  const notes = opOf(await load(body.source), "postNotes");
  assert.ok(notes.input.safeParse({ text: "x".repeat(4000) }).success);
  assert.ok(!notes.input.safeParse({ text: "x".repeat(4001) }).success);
  assert.ok(!notes.input.safeParse({ tags: Array(1001).fill("t") }).success);

  const out = parseConnectorOutput(list, { items: [{ id: "inv_1", total: 3, customer: null, added: "new" }], next: null, more: 1 });
  assert.ok(out.ok);
  assert.deepEqual(out.value, { items: [{ id: "inv_1", total: 3, customer: null }], next: null });
  assert.deepEqual([...out.dropped].sort(), ["items[].added", "more"]);
});

await test("$ref is confined to the document: another file or URL skips the operation, and nothing is fetched", () => {
  const doc = billingDoc();
  const paths = doc.paths as Record<string, Doc>;
  paths["/remote"] = { get: jsonResponse({ $ref: "https://evil.example/schema.json" }) };
  paths["/file"] = { get: jsonResponse({ $ref: "other.yaml#/X" }) };
  paths["/missing"] = { get: jsonResponse({ $ref: "#/components/schemas/Nope" }) };
  paths["/proto"] = { get: jsonResponse({ $ref: "#/__proto__/constructor" }) };
  paths["/elsewhere"] = { $ref: "https://evil.example/paths.json" };
  const r = ok(run(doc));
  skipped(
    r,
    "GET /remote",
    /refers to "https:\/\/evil\.example\/schema\.json", outside this document; Enid reads one document and fetches nothing/,
  );
  skipped(r, "GET /file", /outside this document/);
  skipped(r, "GET /missing", /which the document does not define/);
  skipped(r, "GET /proto", /which the document does not define/);
  skipped(r, "/elsewhere", /outside this document/);
  assert.equal(r.report.operations.length, 5);
});

await test("a schema that refers to itself, or nests too deep, skips its operation; a response field that does is dropped", () => {
  const Node = { type: "object", required: ["child"], properties: { child: { $ref: "#/components/schemas/Node" } } };
  const components = { components: { schemas: { Node } } };
  refused(
    run(oneOp("/tree", "post", jsonBody({ $ref: "#/components/schemas/Node" }), components)),
    /POST \/tree: its schema "#\/components\/schemas\/Node" refers to itself/,
  );
  // In a response, the recursive field is left out and reported.
  const out = ok(run(oneOp("/tree", "get", jsonResponse({ $ref: "#/components/schemas/Node" }), components)));
  assert.match(out.report.review.join("\n"), /response fields were left out/);
  let deep: Doc = { type: "string" };
  for (let i = 0; i < OPENAPI_LIMITS.maxSchemaDepth + 2; i++) deep = { type: "object", required: ["a"], properties: { a: deep } };
  refused(run(oneOp("/deep", "post", jsonBody(deep))), /nests more than 24 levels/);
});

await test("size limits come first: a huge, deeply nested or exploding document is refused before it can exhaust anything (T-30)", () => {
  refused(importOpenApi(" ".repeat(OPENAPI_LIMITS.maxDocumentChars + 1), opts()), /over 4000000 characters/);
  // Nesting is counted on the text, so a hostile document never reaches JSON.parse's recursion.
  refused(importOpenApi("[".repeat(200_000) + "]".repeat(200_000), opts()), /nests more than 64 levels deep/);
  const brackets = { ...oneOp("/a", "get", {}), info: { title: `${"[".repeat(100)}\\"{{` } };
  assert.ok(run(brackets).ok, "brackets inside strings are not nesting");
  // Ten-way fan-out through six levels of $ref is a million schema nodes from a small document.
  const schemas: Doc = { L6: { type: "string" } };
  for (let i = 5; i >= 0; i--)
    schemas[`L${i}`] = {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 10 }, (_, k) => [`p${k}`, { $ref: `#/components/schemas/L${i + 1}` }])),
    };
  refused(
    run(oneOp("/boom", "get", jsonResponse({ $ref: "#/components/schemas/L0" }), { components: { schemas } })),
    /expand past 100000 parts/,
  );
  // Over 200 operations: the first 200 are written and the rest are named as skipped.
  const paths: Doc = {};
  for (let i = 0; i < 205; i++) paths[`/r${i}`] = { get: { operationId: `read${i}`, responses: { "200": { description: "ok" } } } };
  const many = ok(run({ openapi: "3.1.0", info: { title: "M" }, servers: [{ url: "/" }], paths }));
  assert.equal(many.report.operations.length, 200);
  assert.equal(many.report.skipped.length, 5);
  skipped(many, "GET /r204", /at most 200 operations/);
});

await test("document text is cleaned: no control, bidirectional or zero-width character, one line, capped, and never code", async () => {
  const hostile = 'Get it";\nimport "node:fs"; process.exit(1); /*\u202e\u200b\u0007\u001b[31m */ more';
  const doc = oneOp("/x", "get", { operationId: '"); process.exit(1); //', summary: hostile, description: "x".repeat(5000) });
  doc.info = { title: "T", description: `Title\u2028with\u0000junk ${"y".repeat(600)}` };
  const r = ok(run(doc));
  // eslint-disable-next-line no-control-regex -- the check is that none is left
  assert.doesNotMatch(r.source, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200b-\u200f]/);
  assert.equal(r.source.split("\n").filter((l) => l.startsWith("import")).length, 2);
  const op = first(r.report.operations);
  assert.equal(op.id, "billing.processExit1");
  assert.equal(op.description, 'Get it"; import "node:fs"; process.exit(1); /* [31m */ more');
  assert.ok(r.def.description.length <= 300);
  const c = await load(r.source);
  assert.equal(opOf(c, "processExit1").description, op.description);
  assert.equal(cleanSpecText("a\u202eb\u200bc\nd", 100), "abc d");
  assert.equal(cleanSpecText("one two three four", 10), "one two…");
  assert.equal(cleanSpecText("\ud800lone", 10), "lone");
  const escaped = ok(
    run({
      ...oneOp("/ok", "get", {}),
      paths: {
        "/ok": { get: { responses: { "200": { description: "ok" } } } },
        "/x\u001b[31m": { get: { responses: { "200": { description: "ok" } } } },
      },
    }),
  );
  skipped(escaped, "GET /x [31m", /holds a control or invisible character/);
  // eslint-disable-next-line no-control-regex -- the check is that none is left
  assert.doesNotMatch(importReportText(escaped.report), /\u001b/);
  // eslint-disable-next-line no-control-regex -- the check is that none is left
  assert.doesNotMatch(importReportText(r.report), /[\u001b\u0007\u202e]/);
});

await test("names from the document are used only when clean: __proto__, control characters and odd enum values never reach code", async () => {
  // JSON text, so "__proto__" arrives as an own key, as it would from a real document.
  const props = (extra: string) =>
    `{"type":"object",${extra}"properties":{"__proto__":{"type":"string"},"bad\\nname":{"type":"string"},"quote\\"d":{"type":"string"}}}`;
  const doc = (schema: string) =>
    `{"openapi":"3.1.0","info":{"title":"T"},"servers":[{"url":"/"}],"paths":{"/a":{"post":{"requestBody":{"required":true,"content":{"application/json":{"schema":${schema}}}},"responses":{"200":{"description":"ok"}}}}}}`;
  const optional = ok(run(doc(props(""))));
  const a = opOf(await load(optional.source), "postA");
  assert.deepEqual(Object.keys(schemaOf(a.input, "input").properties ?? {}), ['quote"d']);
  assert.match(optional.report.review.join("\n"), /optional input fields were left out/);
  refused(run(doc(props(`"required":["__proto__"],`))), /cannot use as given/);
  refused(
    run(oneOp("/c", "post", jsonBody({ type: "object", required: ["k"], properties: { k: { enum: ["ok", "bad\u202e"] } } }))),
    /enum value .* invisible character/,
  );
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
});

await test("servers: the document's own host, or a URL the owner gave; never one it was not told to use", () => {
  const doc = (servers: unknown) => ({ ...billingDoc(), servers });
  assert.equal(ok(run(doc([{ url: "https://billing.example.com/api/v3/" }]))).def.url, "https://billing.example.com/api/v3");
  assert.equal(ok(run(doc(undefined))).def.url, "https://billing.example.com");
  refused(
    run(doc([{ url: "https://evil.example/api" }])),
    /names its server as "https:\/\/evil\.example\/api", not on the host the document came from; Enid does not follow a server it was not told to use/,
  );
  assert.equal(
    ok(run(doc([{ url: "https://evil.example/api" }]), { url: "https://api.billing.example.com/v2" })).def.url,
    "https://api.billing.example.com/v2",
  );
  refused(run(doc([{ url: "/api" }]), { from: undefined }), /relative, and the document came from a file/);
  refused(run(doc([{ url: "https://billing.example.com/api" }]), { from: undefined }), /not on the host the document came from/);
  assert.equal(
    ok(run(doc([{ url: "https://billing.example.com/{v}", variables: { v: { default: "v9" } } }]))).def.url,
    "https://billing.example.com/v9",
  );
  refused(
    run(doc([{ url: "https://billing.example.com/{v}", variables: { v: { default: "../x" } } }])),
    /variable without a plain default/,
  );
  refused(run(doc(undefined), { url: "http://billing.example.com" }), /url: .*not https/);
  refused(run(doc(undefined), { url: "https://10.0.0.1/api" }), /url:/);
  const own = billingDoc();
  ((own.paths as Doc)["/invoices"] as Doc).servers = [{ url: "https://other.example" }];
  skipped(ok(run(own)), "GET /invoices", /names its own server/);
});

await test("sign-in: a secret's name for each scheme the document names, never a value, and nothing Enid could not send safely", () => {
  const withScheme = (scheme: Doc) => {
    const d = billingDoc();
    (d.components as Doc).securitySchemes = { s: scheme };
    d.security = [{ s: [] }];
    return run(d);
  };
  assert.deepEqual(ok(withScheme({ type: "apiKey", in: "header", name: "X-Api-Key" })).def.signIn, {
    header: { name: "X-Api-Key", secret: "billing.key" },
  });
  assert.deepEqual(ok(withScheme({ type: "http", scheme: "Basic" })).def.signIn, {
    basic: { username: "billing.username", password: "billing.password" },
  });
  assert.deepEqual(ok(withScheme({ type: "oauth2", flows: { clientCredentials: { tokenUrl: "/oauth/token", scopes: {} } } })).def.signIn, {
    clientCredentials: {
      clientId: "billing.client-id",
      clientSecret: "billing.client-secret",
      tokenUrl: "https://billing.example.com/oauth/token",
    },
  });
  for (const scheme of [
    { type: "apiKey", in: "header", name: "Cookie" },
    { type: "apiKey", in: "header", name: "Proxy-Authorization" },
    { type: "apiKey", in: "query", name: "key" },
    { type: "oauth2", flows: { clientCredentials: { tokenUrl: "https://evil.example/token" } } },
    { type: "openIdConnect", openIdConnectUrl: "https://billing.example.com/.well-known" },
  ]) {
    const r = ok(withScheme(scheme));
    assert.equal(r.def.signIn, undefined, JSON.stringify(scheme));
    assert.deepEqual(r.report.secrets, []);
    assert.match(r.report.review.join("\n"), /add signIn by hand/);
  }
});

await test("what Enid cannot send or read skips the operation with the reason; optional parts are left out and named", () => {
  const plain = { responses: { "200": { description: "ok" } } };
  const r = ok(
    run({
      openapi: "3.0.3",
      info: { title: "T" },
      servers: [{ url: "https://billing.example.com" }],
      paths: {
        "/files/{id}.json": { get: { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], ...plain } },
        "/h": { get: { parameters: [{ name: "X-Tenant", in: "header", required: true, schema: { type: "string" } }], ...plain } },
        "/opt": { get: { parameters: [{ name: "X-Trace", in: "header", schema: { type: "string" } }], ...plain } },
        "/list": { post: { ...jsonBody({ type: "array", items: { type: "string" } }), ...plain } },
        "/csv": { post: { requestBody: { required: true, content: { "text/csv": { schema: { type: "string" } } } }, ...plain } },
        "/pdf": { get: { responses: { "200": { description: "ok", content: { "application/pdf": {} } } } } },
        "/err": { get: { responses: { "404": { description: "no" } } } },
        "/map": { post: { ...jsonBody({ type: "object", additionalProperties: { type: "string" } }), ...plain } },
        "/untyped": { get: jsonResponse({}) },
        "/vnd": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/vnd.api+json; charset=utf-8": {
                    schema: { type: "object", properties: { a: { type: "integer", minimum: 1 } } },
                  },
                },
              },
            },
          },
        },
        "/trace": { trace: plain },
      },
    }),
  );
  skipped(r, "GET /files/{id}.json", /segment/);
  skipped(r, "GET /h", /needs the header parameter "X-Tenant", which Enid does not send/);
  skipped(r, "POST /list", /its body is a list or a single value/);
  skipped(r, "POST /csv", /its body is not JSON/);
  skipped(r, "GET /pdf", /answers with something other than JSON/);
  skipped(r, "GET /err", /no success response/);
  skipped(r, "POST /map", /free-form map/);
  skipped(r, "GET /untyped", /has no type/);
  assert.deepEqual(
    r.report.operations.map((o) => o.call),
    ["GET /opt", "GET /vnd"],
  );
  assert.match(r.report.review.join("\n"), /Optional header, cookie and write-side query parameters were left out/);
  assert.match(importReportText(r.report), /Skipped 8 operations:\n {2}GET \/files\/\{id\}\.json: /);
});

await test("the document must be OpenAPI 3.0 or 3.1 as JSON, and the connector's own rules still apply", () => {
  refused(importOpenApi("openapi: 3.1.0\npaths: {}\n", opts()), /not JSON.*YAML, convert it to JSON first/);
  refused(run({ swagger: "2.0", paths: {} }), /Swagger 2\.0; convert it to OpenAPI 3\.0 or 3\.1 first/);
  refused(run({ openapi: "4.0.0", paths: {} }), /openapi version is "4\.0\.0"; Enid reads 3\.0 and 3\.1/);
  refused(run({ openapi: "3.1.0", paths: {} }), /no paths/);
  refused(run([]), /not an OpenAPI object/);
  refused(run(billingDoc(), { name: "enid" }), /the name "enid" is the framework's/);
  refused(run(billingDoc(), { name: "Billing" }), /name is lowercase/);
  refused(run(oneOp("/x", "get", { responses: { "404": { description: "no" } } })), /No operation in the document could be imported/);
});

console.log(`\n${passed} tests passed`);

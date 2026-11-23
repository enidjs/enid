/**
 * Tests for the component registry, tree validation, and URL prop types (BUILD_PLAN M1-4, T-05).
 * Run: npx tsx src/components.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, hostManifest, ImageUrl, RegistryError, SafeUrl, unsafeUrlReason, validateTree } from "./components";
import { checkAgainstHost } from "./composites";
import { defineComponent, type Instance } from "./contracts";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const ch = (code: number) => String.fromCharCode(code);

/* ---------------- URL prop types ---------------- */

test("SafeUrl allows https:, mailto:, tel:, same-site paths, and anchors", () => {
  for (const url of [
    "https://example.com",
    "https://example.com/a/b?c=1#d",
    "https://sub.example.co.uk:8443/x",
    "https://xn--bcher-kva.example",
    "mailto:hello@example.com",
    "tel:+1-555-0100",
    "tel:(555)0100",
    "/",
    "/pricing",
    "/a/b?x=1#y",
    "/%2F%2Fevil.example",
    "#contact",
  ]) {
    assert.equal(unsafeUrlReason(url), null, url);
    assert.ok(SafeUrl.safeParse(url).success, url);
  }
});

test("SafeUrl refuses script, other schemes, other sites, and disguises", () => {
  const refused: [string, RegExp][] = [
    ["javascript:alert(1)", /javascript: scheme is not allowed/],
    ["JaVaScRiPt:alert(1)", /javascript: scheme/],
    [" javascript:alert(1)", /whitespace/],
    ["java" + ch(9) + "script:alert(1)", /whitespace/],
    ["java" + ch(10) + "script:alert(1)", /whitespace/],
    [ch(0) + "javascript:alert(1)", /control/],
    [ch(0xfeff) + "javascript:alert(1)", /whitespace|control/],
    [ch(0x2028) + "javascript:alert(1)", /whitespace|control/],
    ["data:text/html,<script>alert(1)</script>", /angle brackets/],
    ["data:text/plain,hello", /data: scheme/],
    ["vbscript:msgbox(1)", /vbscript: scheme/],
    ["http://example.com", /http: scheme is not allowed/],
    ["ftp://example.com", /ftp: scheme/],
    ["//evil.example", /another site/],
    ["/" + ch(92) + "evil.example", /backslash/],
    [ch(92) + ch(92) + "evil.example", /backslash/],
    ["https://user@evil.example", /not a valid https/],
    ["https:/evil.example", /not a valid https/],
    ["https://", /not a valid https/],
    ["about", /relative path/],
    ["", /empty/],
    ["mailto:not-an-address", /mailto/],
    ['mailto:a@b.c" onclick="x', /whitespace|mailto/],
    ["tel:+1<script>", /angle brackets/],
    ['https://evil.example/"onmouseover="alert(1)', /quotes/],
    ["https://example.com/a`b", /backticks/],
    ["https://example.com/" + "a".repeat(2048), /longer than 2048/],
  ];
  for (const [url, reason] of refused) {
    assert.match(unsafeUrlReason(url) ?? "allowed", reason, JSON.stringify(url));
    const r = SafeUrl.safeParse(url);
    assert.ok(!r.success && /is refused because/.test(r.error.issues[0]?.message ?? ""), JSON.stringify(url));
  }
});

test("ImageUrl allows https: and same-site paths only", () => {
  assert.ok(ImageUrl.safeParse("https://cdn.example.com/a.jpg").success);
  assert.ok(ImageUrl.safeParse("/media/a.jpg").success);
  for (const url of ["mailto:a@b.c", "tel:+15550100", "#x", "data:image/svg+xml,<svg onload=alert(1)>", "javascript:alert(1)"]) {
    assert.equal(ImageUrl.safeParse(url).success, false, url);
  }
});

/* ---------------- registry ---------------- */

const card = defineComponent({
  id: "marketing.card",
  version: 1,
  props: z.object({ title: z.string().max(80), href: SafeUrl.optional() }),
  slots: ["body"],
  render: () => null,
});
const card2 = defineComponent({ ...card, version: 2 });
const plain = defineComponent({ id: "plain", version: 1, props: z.object({}), render: () => null });

test("the registry refuses bad ids, versions, non-object prop schemas, and duplicates", () => {
  assert.throws(
    () => createRegistry([{ ...card, id: "Marketing.Card" }]),
    (e: Error) => e instanceof RegistryError && /lowercase/.test(e.message),
  );
  assert.throws(() => createRegistry([{ ...card, version: 0 }]), /whole number from 1/);
  assert.throws(() => createRegistry([{ ...card, version: 1.5 }]), /whole number/);
  assert.throws(() => createRegistry([{ ...card, props: z.string() } as never]), /z\.object/);
  assert.throws(() => createRegistry([card, card]), /registered twice/);
  const r = createRegistry([card, card2, plain]);
  assert.deepEqual(r.refs(), ["marketing.card@1", "marketing.card@2", "plain@1"]);
  assert.equal(r.get("marketing.card@2"), card2);
  assert.equal(r.get("marketing.card"), undefined);
});

/* ---------------- validation ---------------- */

const registry = createRegistry([card, card2, plain]);
const inst = (id: string, component: string, props: Record<string, unknown> = {}, slots?: Record<string, Instance[]>): Instance =>
  slots ? { id, component, props, slots } : { id, component, props };

test("a valid tree has no findings", () => {
  assert.deepEqual(
    validateTree(registry, { main: [inst("c1", "marketing.card@1", { title: "Hi", href: "/x" }, { body: [inst("p1", "plain@1")] })] }),
    [],
  );
  assert.deepEqual(validateTree(registry, undefined), []);
});

test("an unknown component, prop, or slot is rejected, never dropped, with a fix", () => {
  const findings = validateTree(
    registry,
    {
      main: [
        inst("a", "marketing.card@9", { title: "x" }),
        inst("b", "nope@1"),
        inst("c", "marketing.card@1", { title: "x", onClick: "alert(1)", style: "color:red" }),
        inst("d", "marketing.card@1", { title: "x" }, { header: [inst("e", "plain@1")] }),
        inst("f", "plain@1", {}, { children: [inst("g", "plain@1")] }),
      ],
    },
    "home",
  );
  const by = (id: string) => findings.filter((f) => f.instanceId === id).map((f) => `${f.code}: ${f.message}`);
  assert.match(by("a").join(), /component\.unknown.*Use marketing\.card@1 or marketing\.card@2/);
  assert.match(by("b").join(), /component\.unknown.*Register it/);
  assert.equal(by("c").length, 2);
  assert.match(by("c").join(), /prop\.unknown: .*"onClick".*use one of: title, href/);
  assert.match(by("c").join(), /prop\.unknown: .*"style"/);
  assert.match(by("d").join(), /slot\.unknown: .*"header".*Use body/);
  assert.match(by("f").join(), /slot\.unknown: .*It takes no children/);
  assert.ok(findings.every((f) => f.nodeId === "home" && f.step === "structural" && f.level === "error"));
});

test("invalid props are reported per prop, and nested instances are checked too", () => {
  const findings = validateTree(registry, {
    main: [
      inst("c1", "marketing.card@1", { title: "x".repeat(81), href: "javascript:alert(1)" }, { body: [inst("deep", "plain@1", { x: 1 })] }),
    ],
  });
  assert.deepEqual(
    findings.map((f) => [f.instanceId, f.code]),
    [
      ["c1", "prop.invalid"],
      ["c1", "prop.invalid"],
      ["deep", "prop.unknown"],
    ],
  );
  assert.match(findings[1]?.message ?? "", /prop "href": This URL is refused because the javascript: scheme is not allowed/);
  assert.match(validateTree(registry, { main: [inst("m", "marketing.card@1")] })[0]?.message ?? "", /prop "title"/);
});

test("findings are capped at 50", () => {
  const many = Array.from({ length: 200 }, (_, i) => inst(`i${i}`, "nope@1"));
  assert.equal(validateTree(registry, { main: many }).length, 50);
});

/* ---------------- drift (M2-6, T-33, A2.6) ---------------- */

test("the host manifest lists every registered component version", () => {
  assert.deepEqual(hostManifest(registry).components, ["marketing.card@1", "marketing.card@2", "plain@1"]);
});

test("a version that references a component this host lacks fails the whole-version check", () => {
  const page = (id: string, main: Instance[]) => ({ id, type: "page" as const, data: { slots: { main } } as never });
  const nodes = [
    page("home", [inst("c1", "marketing.card@1", { title: "Hi" })]),
    page("about", [inst("c2", "marketing.card@2", { title: "x" }, { body: [inst("gone", "marketing.carousel@1")] })]),
    {
      id: "lib.hero",
      type: "component" as const,
      data: { name: "lib.hero", version: 1, props: {}, slots: { root: [inst("old", "marketing.card@3", { title: "x" })] } } as never,
    },
    { id: "route:/", type: "route" as const, data: { page: "home", slots: { main: [inst("ignored", "nope@1")] } } as never },
  ];
  const findings = checkAgainstHost(registry, nodes);
  assert.deepEqual(
    findings.map((f) => [f.nodeId, f.instanceId, f.code]),
    [
      ["lib.hero", "old", "component.unknown"],
      ["about", "gone", "component.unknown"],
    ],
    "every composite and page is checked (composites first), nested instances too; other node types are not trees",
  );
  assert.match(findings[0]?.message ?? "", /^In composite lib\.hero@1: .*Use marketing\.card@1 or marketing\.card@2/);
  assert.deepEqual(checkAgainstHost(registry, nodes.slice(0, 1)), []);
  assert.deepEqual(checkAgainstHost(registry, []), []);
});

test("props that no longer validate against this host's schema are drift too, and findings stay capped", () => {
  const page = { id: "home", type: "page" as const, data: { slots: { main: [inst("c1", "marketing.card@1", { title: 5 })] } } as never };
  assert.equal(checkAgainstHost(registry, [page])[0]?.code, "prop.invalid");
  const many = Array.from({ length: 5 }, (_, n) => ({
    id: `p${n}`,
    type: "page" as const,
    data: { slots: { main: Array.from({ length: 20 }, (_, i) => inst(`i${i}`, "nope@1")) } } as never,
  }));
  assert.equal(checkAgainstHost(registry, many).length, 50);
});

console.log(`\n${passed} tests passed`);

/**
 * Composite components (BUILD_PLAN M3-1; SPEC §7): the node schema, bindings and their types,
 * outlets, names, cycles, depth, and the whole-version check.
 * Run: tsx src/composites.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, ImageUrl, PlainText, SafeUrl, validateTree } from "./components";
import { bindProps, buildComposites, checkAgainstHost, isComposite, MAX_COMPOSITE_DEPTH, OUTLET, treeRefs } from "./composites";
import { defineComponent, type Instance, type NodeType } from "./contracts";
import type { JsonObject } from "./graph";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const nothing = () => null;
const base = createRegistry([
  defineComponent({
    id: "t",
    version: 1,
    props: z.object({ text: PlainText(200), as: z.enum(["p", "h1", "h2"]).default("p") }),
    render: nothing,
  }),
  defineComponent({ id: "img", version: 1, props: z.object({ src: ImageUrl, alt: PlainText(300) }), render: nothing }),
  defineComponent({ id: "btn", version: 1, props: z.object({ label: PlainText(60), href: SafeUrl.optional() }), render: nothing }),
  defineComponent({ id: "cols", version: 1, props: z.object({ n: z.number().int().min(1).max(4) }), render: nothing }),
  defineComponent({ id: "box", version: 1, props: z.object({}), slots: ["children"], render: nothing }),
]);
const inst = (id: string, component: string, props: Record<string, unknown> = {}, slots?: Record<string, Instance[]>): Instance =>
  slots ? { id, component, props, slots } : { id, component, props };
const node = (id: string, data: Record<string, unknown>) => ({ id, type: "component" as NodeType, data: data as JsonObject });
const hero = (extra: Record<string, unknown> = {}) =>
  node("component:hero", {
    name: "site.hero",
    version: 1,
    props: {
      title: { type: "text", max: 120 },
      cta: { type: "text", max: 40, default: "Get in touch" },
      href: { type: "url", default: "/contact" },
    },
    accepts: ["children"],
    slots: {
      root: [
        inst(
          "wrap",
          "box@1",
          {},
          {
            children: [
              inst("h", "t@1", { text: { $prop: "title" }, as: "h1" }),
              inst("body", OUTLET, { slot: "children" }),
              inst("go", "btn@1", { label: { $prop: "cta" }, href: { $prop: "href" } }),
            ],
          },
        ),
      ],
    },
    ...extra,
  });
const codes = (nodes: ReturnType<typeof node>[]) => buildComposites(base, nodes).findings.map((f) => f.code);

test("a valid composite joins the registry as a component like any other", () => {
  const built = buildComposites(base, [hero()]);
  assert.deepEqual(built.findings, []);
  const def = built.registry.get("site.hero@1");
  assert.ok(isComposite(def), "it is a composite");
  assert.deepEqual(def.slots, ["children"]);
  assert.ok(built.registry.refs().includes("site.hero@1") && built.registry.refs().includes("t@1"));
  assert.deepEqual(validateTree(built.registry, { main: [inst("x", "site.hero@1", { title: "Hello" })] }), [], "a page may use it");
  const bad = validateTree(built.registry, { main: [inst("x", "site.hero@1", { title: "y".repeat(121), color: "red" }, { footer: [] })] });
  assert.deepEqual(bad.map((f) => f.code).sort(), ["prop.invalid", "prop.unknown", "slot.unknown"], "its props and slots are checked");
});

test("bindProps fills bindings; a binding to a value left out leaves the prop out", () => {
  assert.deepEqual(bindProps({ text: { $prop: "title" }, as: "h1", label: { $prop: "cta" } }, { title: "Hi", cta: undefined }), {
    text: "Hi",
    as: "h1",
  });
  assert.deepEqual(bindProps({ v: { $prop: "__proto__" } }, {}), {}, "only the composite's own props");
});

test("bindings are type-checked at their boundaries against the prop they fill", () => {
  const one = (props: Record<string, unknown>, tree: Instance[]) =>
    codes([node("c", { name: "c", version: 1, props, slots: { root: tree } })]);
  assert.deepEqual(one({ title: { type: "text", max: 200 } }, [inst("a", "t@1", { text: { $prop: "title" } })]), []);
  assert.deepEqual(
    one({ title: { type: "text", max: 500 } }, [inst("a", "t@1", { text: { $prop: "title" } })]),
    ["composite.binding_type"],
    "500 characters into a 200-character prop",
  );
  assert.deepEqual(
    one({ title: { type: "text" } }, [inst("a", "t@1", { text: { $prop: "title" } })]),
    ["composite.binding_type"],
    "the default max is 500",
  );
  assert.deepEqual(
    one({ link: { type: "url" } }, [inst("a", "img@1", { src: { $prop: "link" }, alt: "" })]),
    ["composite.binding_type"],
    "a link (mailto:) is not an image",
  );
  assert.deepEqual(one({ pic: { type: "image" } }, [inst("a", "img@1", { src: { $prop: "pic" }, alt: "" })]), []);
  assert.deepEqual(one({ level: { type: "enum", options: ["p", "h2"] } }, [inst("a", "t@1", { text: "x", as: { $prop: "level" } })]), []);
  assert.deepEqual(
    one({ level: { type: "enum", options: ["p", "h3"] } }, [inst("a", "t@1", { text: "x", as: { $prop: "level" } })]),
    ["composite.binding_type"],
    "h3 is not an option of as",
  );
  assert.deepEqual(one({ n: { type: "number", min: 1, max: 4, integer: true } }, [inst("a", "cols@1", { n: { $prop: "n" } })]), []);
  assert.deepEqual(
    one({ n: { type: "number", min: 1, max: 4 } }, [inst("a", "cols@1", { n: { $prop: "n" } })]),
    ["composite.binding_type"],
    "1.5 is not a whole number",
  );
  assert.deepEqual(
    one({ n: { type: "number", min: 0, max: 4, integer: true } }, [inst("a", "cols@1", { n: { $prop: "n" } })]),
    ["composite.binding_type"],
    "0 is below the target's min",
  );
  assert.deepEqual(
    one({ label: { type: "text", max: 40, optional: true } }, [inst("a", "btn@1", { label: { $prop: "label" } })]),
    ["composite.binding_type"],
    "left out, but label is required",
  );
  assert.deepEqual(
    one({ href: { type: "url", optional: true } }, [inst("a", "btn@1", { label: "Go", href: { $prop: "href" } })]),
    [],
    "left out is fine where the target is optional",
  );
  assert.deepEqual(one({}, [inst("a", "t@1", { text: { $prop: "missing" } })]), ["composite.binding"]);
  const message =
    buildComposites(base, [
      node("c", {
        name: "c",
        version: 1,
        props: { title: { type: "text", max: 500 } },
        slots: { root: [inst("a", "t@1", { text: { $prop: "title" } })] },
      }),
    ]).findings[0]?.message ?? "";
  assert.match(
    message,
    /binds "text" \(t@1\) to "title" \(text up to 500 characters\), but "text" refuses a 500-character text: .*Narrow "title" to what "text" accepts/,
  );
});

test("the node schema: a closed set of prop types, and no HTML anywhere", () => {
  const bad = (data: Record<string, unknown>) =>
    codes([node("c", { name: "c", version: 1, props: {}, slots: { root: [inst("a", "t@1", { text: "x" })] }, ...data })]);
  for (const props of [
    { body: { type: "html" } },
    { body: { type: "text", max: 0 } },
    { Body: { type: "text" } },
    { body: { type: "enum", options: [] } },
    { body: { type: "text", script: true } },
  ])
    assert.ok(bad({ props }).every((c) => c === "composite.invalid") && bad({ props }).length > 0, JSON.stringify(props));
  assert.deepEqual(bad({ props: { k: { type: "enum", options: ["a", "b"], default: "c" } } }), ["composite.prop"]);
  assert.deepEqual(bad({ props: { k: { type: "number", min: 5, max: 1 } } }), ["composite.prop"]);
  assert.deepEqual(bad({ name: "Bad Name" }), ["composite.invalid"]);
  assert.deepEqual(bad({ slots: { root: [], other: [] } }), ["composite.invalid", "composite.invalid"]);
  assert.deepEqual(bad({ extra: 1 }), ["composite.invalid"]);
});

test("outlets: only for declared slots, and never with children of their own", () => {
  assert.deepEqual(codes([hero({ accepts: [] })]), ["component.unknown"], "no accepts: outlet@1 is not a component");
  assert.deepEqual(codes([hero({ accepts: ["footer"] })]), ["prop.invalid"], "the outlet names a slot the composite does not accept");
  const withKids = node("k", {
    name: "k",
    version: 1,
    props: {},
    accepts: ["children"],
    slots: { root: [inst("o", OUTLET, { slot: "children" }, { x: [inst("t", "t@1", { text: "x" })] })] },
  });
  assert.ok(codes([withKids]).includes("composite.outlet"));
  assert.deepEqual(
    validateTree(base, { main: [inst("o", OUTLET, { slot: "children" })] }).map((f) => f.code),
    ["component.unknown"],
    "a page cannot use an outlet",
  );
});

test("names: a composite cannot take a coded component's name, and two cannot share one", () => {
  assert.deepEqual(codes([node("c", { name: "t", version: 1, props: {}, slots: { root: [inst("a", "box@1")] } })]), ["composite.taken"]);
  assert.deepEqual(
    codes([node("t2", { name: "t", version: 2, props: {}, slots: { root: [inst("a", "box@1")] } })]),
    [],
    "a new version of the name is fine",
  );
  const dup = (id: string) => node(id, { name: "same", version: 1, props: {}, slots: { root: [inst("a", "box@1")] } });
  assert.deepEqual(codes([dup("a"), dup("b")]), ["composite.duplicate", "composite.duplicate"]);
  assert.equal(buildComposites(base, [dup("a"), dup("b")]).registry.get("same@1"), undefined, "neither is used");
});

test("composites use composites, in any order; cycles and deep nesting are refused", () => {
  const uses = (id: string, name: string, child?: string) =>
    node(id, { name, version: 1, props: {}, slots: { root: [child ? inst("a", child) : inst("a", "box@1")] } });
  const built = buildComposites(base, [uses("outer", "outer", "middle@1"), uses("middle", "middle", "inner@1"), uses("inner", "inner")]);
  assert.deepEqual(built.findings, []);
  assert.deepEqual([...built.valid].sort(), ["inner", "middle", "outer"]);
  assert.deepEqual(codes([uses("a", "a", "b@1"), uses("b", "b", "a@1")]), ["composite.cycle"]);
  assert.deepEqual(codes([uses("self", "self", "self@1")]), ["composite.cycle"]);
  const chain = Array.from({ length: MAX_COMPOSITE_DEPTH + 1 }, (_, i) => uses(`c${i}`, `c${i}`, i ? `c${i - 1}@1` : undefined));
  assert.ok(codes(chain).includes("composite.depth"), `more than ${MAX_COMPOSITE_DEPTH} deep`);
  assert.deepEqual(codes(chain.slice(0, MAX_COMPOSITE_DEPTH)), [], `${MAX_COMPOSITE_DEPTH} deep is fine`);
  const broken = buildComposites(base, [uses("top", "top", "gone@1"), uses("user", "user", "top@1")]);
  assert.deepEqual(broken.registry.get("user@1"), undefined, "a composite using an invalid one is invalid too");
});

test("the whole-version check builds the version's composites, then checks pages against them", () => {
  const page = (id: string, main: Instance[]) => ({ id, type: "page" as NodeType, data: { slots: { main } } as never });
  assert.deepEqual(checkAgainstHost(base, [hero(), page("home", [inst("h", "site.hero@1", { title: "Hi" })])]), []);
  const broken = checkAgainstHost(base, [hero({ props: {} }), page("home", [inst("h", "site.hero@1", { title: "Hi" })])]);
  assert.deepEqual(
    broken.map((f) => [f.nodeId, f.code]),
    [
      ["component:hero", "composite.binding"],
      ["component:hero", "composite.binding"],
      ["component:hero", "composite.binding"],
      ["home", "component.unknown"],
    ],
    "an invalid composite is reported, and the page using it fails validation, not rendering",
  );
  assert.deepEqual([...treeRefs({ main: [inst("a", "box@1", {}, { children: [inst("b", "t@1", { text: "x" })] })] })].sort(), [
    "box@1",
    "t@1",
  ]);
});

console.log(`\n${passed} tests passed`);

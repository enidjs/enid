/**
 * The bundled docs match the code they describe (BUILD_PLAN M2-7). Each check reads the real
 * definition, so a change to the code without the docs (or the reverse) fails here.
 * Run: tsx test/docs.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "@enidjs/core";
import { CAPABILITIES, classify, decide, type NodeType, type Operation } from "@enidjs/core";
import { PRIMITIVES } from "@enidjs/react";
import * as server from "@enidjs/server";
import { operatorTools, ROLE_CAPABILITIES } from "@enidjs/server";
import { skillText } from "../../cli/src/agents-md";
import { main as cli } from "../../cli/src/main";

let passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const docsDir = fileURLToPath(new URL("../docs/", import.meta.url));
const doc = (name: string) => readFileSync(join(docsDir, name), "utf8");
const mdFiles = readdirSync(docsDir)
  .filter((f) => f.endsWith(".md"))
  .sort();
/** The table row that starts with this cell. */
const row = (text: string, firstCell: string) => text.split("\n").find((l) => l.startsWith(`| ${firstCell} |`)) ?? "";

await test("llms.txt follows the format and lists every doc, each with a description, and nothing else", () => {
  const llms = doc("llms.txt");
  assert.match(llms, /^# Enid\n\n> .+\n/);
  const links = [...llms.matchAll(/^- \[[^\]]+\]\(([^)]+)\): \S.+$/gm)].map((m) => m[1]);
  assert.deepEqual([...links].sort(), mdFiles);
});

await test("the skill for agents names only tools, docs and links that exist in this version", () => {
  const skill = skillText("1.2.3");
  const mcp = doc("mcp.md");
  const tools = [...skill.matchAll(/`(enid\.[a-z_]+)`/g)].map((m) => m[1] as string);
  assert.ok(tools.length >= 5);
  for (const t of tools) assert.notEqual(row(mcp, `\`${t}\``), "", `${t} is an operator tool`);
  for (const [, f] of skill.matchAll(/`([a-z-]+\.md)`/g)) assert.ok(mdFiles.includes(f as string), `${f} is a doc`);
  for (const said of ["approvalUrl", "previewUrl"]) assert.ok(skill.includes(said) && mcp.includes(said), said);
  assert.ok(skill.length < 6_000, "short enough to read every time");
});

await test("every doc has one title and every relative link resolves", () => {
  for (const f of mdFiles) {
    const text = doc(f);
    assert.match(text, /^# \S/, `${f} starts with its title`);
    assert.equal((text.match(/^# /gm) ?? []).length, 1, `${f} has one title`);
    for (const m of text.matchAll(/\]\(([a-z0-9-]+\.md)(#[^)]*)?\)/g))
      assert.ok(existsSync(join(docsDir, m[1] as string)), `${f} links to ${m[1]}`);
  }
});

await test("the CLI reference and the CLI's own help name the same commands", async () => {
  const out: string[] = [];
  await cli(["--help"], { env: {}, cwd: process.cwd(), out: (l) => out.push(l), err: () => undefined });
  const help = new Set([...out.join("\n").matchAll(/(?:^ {2}|\| {2})([a-z][a-z-]*)\b/gm)].map((m) => m[1] as string));
  const reference = doc("cli.md");
  const documented = new Set([...reference.matchAll(/`enid ([a-z][a-z-]*)/g)].map((m) => m[1] as string));
  for (const c of help) assert.ok(documented.has(c), `cli.md documents enid ${c}`);
  for (const c of documented) assert.ok(help.has(c), `enid ${c} (in cli.md) is a real command`);
  assert.ok(help.size >= 15);
});

await test("the components reference lists every primitive, with every prop", () => {
  const text = doc("components.md");
  for (const def of PRIMITIVES) {
    const line = row(text, `\`${def.id}@${def.version}\``);
    assert.ok(line, `components.md has a row for ${def.id}@${def.version}`);
    for (const prop of Object.keys((def.props as unknown as { shape: Record<string, unknown> }).shape)) {
      assert.ok(line.includes(`\`${prop}\``), `${def.id}: prop ${prop} is documented`);
    }
    for (const slot of def.slots ?? []) assert.ok(line.includes(`\`${slot}\``), `${def.id}: slot ${slot} is documented`);
  }
  const rows = [...text.matchAll(/^\| `([a-z]+)@(\d+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), PRIMITIVES.map((d) => d.id).sort(), "and no primitive that does not exist");
});

await test("the MCP reference lists exactly the operator tools", () => {
  const stub = {} as never;
  const names = operatorTools({
    projectId: "p",
    env: "production",
    versions: stub,
    freeze: stub,
    changeSets: stub,
    graph: stub,
    registry: stub,
  }).map((t) => t.name);
  const documented = [...doc("mcp.md").matchAll(/^\| `(enid\.[a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual([...documented].sort(), [...names].sort());
});

await test("the operator API reference covers every route the site handles", () => {
  const site = readFileSync(fileURLToPath(new URL("../src/site.tsx", import.meta.url)), "utf8");
  const api = doc("operator-api.md");
  const gets = [...site.matchAll(/route === "(api\/[a-z/-]+)"/g)].map((m) => m[1] as string);
  const posts = [...site.matchAll(/first === "([a-z-]+)"/g)].map((m) => m[1] as string);
  assert.ok(gets.length >= 7 && posts.length >= 5, "found the routes in site.tsx");
  for (const g of gets) assert.ok(api.includes(`/_enid/${g}`), `operator-api.md documents GET /_enid/${g}`);
  for (const p of posts) assert.ok(api.includes(`/_enid/api/${p}`), `operator-api.md documents POST /_enid/api/${p}`);
  for (const verb of ["approve", "reject", "preview", "publish"]) assert.ok(api.includes(`/_enid/api/change-sets/<id>/${verb}`));
});

await test("the capability list and the role table match the code", () => {
  const listed = [...(/^`graph\.read`.*$/m.exec(doc("security.md"))?.[0] ?? "").matchAll(/`([a-z.]+)`/g)].map((m) => m[1]);
  assert.deepEqual([...listed].sort(), [...CAPABILITIES].sort());
  const concepts = doc("permissions.md");
  for (const role of ["editor", "viewer"] as const) {
    const cells = row(concepts, role).split("|")[2] ?? "";
    assert.deepEqual(
      cells
        .split(",")
        .map((s) => s.trim())
        .sort(),
      [...ROLE_CAPABILITIES[role]].sort(),
      `permissions.md: the ${role} row`,
    );
  }
  assert.match(
    row(concepts, "owner, admin"),
    /all capabilities but a visitor's own records \(`records\.own\.\*`\), an agent's memory \(`memory\.write`\), and a connector's operations \(`backend\.\*`, granted per operation\)/,
  );
  // Every capability but a visitor's own records, an agent's memory, and a connector's operations, which no staff role holds.
  for (const role of ["owner", "admin"] as const)
    assert.deepEqual(
      [...ROLE_CAPABILITIES[role]],
      CAPABILITIES.filter((c) => !c.startsWith("records.own.") && c !== "memory.write" && !c.startsWith("backend.")),
    );
});

await test("every figure a doc shows is an SVG in the docs folder, with a title for screen readers", () => {
  let figures = 0;
  for (const f of mdFiles) {
    for (const m of doc(f).matchAll(/^!\[([^\]]+)\]\(([^)]+)\)$/gm)) {
      figures++;
      const svg = m[2] as string;
      assert.match(svg, /^[a-z0-9-]+\.svg$/, `${f}: figure ${svg} is a plain .svg name`);
      assert.ok(existsSync(join(docsDir, svg)), `${f}: ${svg} exists in docs/`);
      const text = doc(svg);
      assert.match(text, /^<svg [^>]*role="img"[^>]*><title>[^<]{10,}<\/title>/, `${svg} has role="img" and a <title>`);
      assert.doesNotMatch(text, /<script|on[a-z]+=|href=|<foreignObject|<image/i, `${svg} is drawing only`);
    }
  }
  assert.ok(figures >= 7);
});

await test("the node-type table in permissions.md is what classify() computes", () => {
  const text = doc("permissions.md");
  const rows = [...text.matchAll(/^\| `([a-z]+)` \| (\d) \| ([a-z]+) \|$/gm)];
  assert.ok(rows.length >= 15, "found the node-type table");
  for (const [, type, rung, risk] of rows) {
    // A field edit on an existing node of this type: the type's own rung and risk.
    const c = classify([{ op: "setField", nodeId: "n", path: ["x"], value: "y" } as Operation], () => type as NodeType);
    assert.equal(String(c.rung), rung, `${type}: rung`);
    assert.equal(c.riskClass, risk, `${type}: risk class`);
  }
});

await test("the decide() examples in permissions.md are what classify() and decide() answer", () => {
  const text = doc("permissions.md");
  const typeOf = (id: string): NodeType | undefined => ({ home: "page", "route:/": "route" })[id] as NodeType | undefined;
  const changes: Record<string, Operation[]> = {
    "Set a headline's text": [{ op: "setProp", nodeId: "home", instanceId: "headline", prop: "text", value: "Hi" } as Operation],
    "Add a route": [{ op: "createNode", nodeId: "route:/about", type: "route", data: {} } as Operation],
    "Delete a page": [{ op: "deleteNode", nodeId: "home" } as Operation],
  };
  for (const [label, ops] of Object.entries(changes)) {
    const cells = row(text, label)
      .split("|")
      .map((s) => s.trim());
    assert.ok(cells.length >= 6, `permissions.md has a row for ${label}`);
    const c = classify(ops, typeOf);
    const said = [`rung ${c.rung}`, c.riskClass, ...(c.routing ? ["routing"] : []), ...(c.destructive ? ["destructive"] : [])];
    assert.equal(cells[2], said.join(", "), `${label}: classified as`);
    (["owner", "editor", "viewer"] as const).forEach((role, i) => {
      const d = decide({
        actor: { type: "user", id: `u-${role}`, role },
        granted: ROLE_CAPABILITIES[role],
        capability: "publish",
        classification: c,
      });
      assert.equal(cells[3 + i], `${d.decision} (\`${d.reason}\`)`, `${label}: ${role}`);
    });
  }
});

await test("the JavaScript API page names real exports, and lists every Enid import the docs use", async () => {
  const api = doc("api.md");
  const packages: Record<string, () => Promise<Record<string, unknown>>> = {
    "@enidjs/core": async () => core,
    "@enidjs/server": async () => server,
    "@enidjs/next": () => import("../src/index"),
    "@enidjs/next/config": () => import("../src/config.js"),
    "@enidjs/next/errors": () => import("../src/errors"),
    "@enidjs/postgres": () => import("../../postgres/src/index"),
  };
  // Types are not there at run time: these are checked against the source instead.
  const types: Record<string, RegExp> = { PageTemplate: /export type \{ PageTemplate \} from/ };
  const nextIndex = readFileSync(fileURLToPath(new URL("../src/index.ts", import.meta.url)), "utf8");
  const listed = new Map<string, string>();
  for (const section of api.split(/^## /m).slice(1)) {
    const pkg = /^`(@enidjs\/[a-z/]+)`/.exec(section)?.[1];
    assert.ok(pkg && packages[pkg], `api.md: "${section.split("\n")[0]}" is a package this test knows`);
    const mod = await packages[pkg]();
    for (const [, name] of section.matchAll(/^\| `([A-Za-z_]+)` \|/gm)) {
      listed.set(name as string, pkg);
      if (types[name as string]) assert.match(nextIndex, types[name as string] as RegExp, `${pkg} exports type ${name}`);
      else assert.ok((name as string) in mod, `${pkg} exports ${name} (listed in api.md)`);
    }
  }
  assert.ok(listed.size >= 20);
  for (const f of mdFiles) {
    for (const m of doc(f).matchAll(/(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"(@enidjs\/[a-z/-]+)"/g)) {
      for (const part of (m[1] as string).split(",")) {
        const name = part
          .trim()
          .replace(/^type\s+/, "")
          .split(/\s+as\s+/)[0] as string;
        if (!name) continue;
        assert.equal(listed.get(name), m[2], `${f} imports ${name} from ${m[2]}: api.md lists it under that package`);
      }
    }
  }
});

console.log(`\n${passed} tests passed`);

/**
 * The bundled docs match the code they describe (BUILD_PLAN M2-7). Each check reads the real
 * definition, so a change to the code without the docs (or the reverse) fails here.
 * Run: tsx test/docs.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAPABILITIES } from "@enidjs/core";
import { PRIMITIVES } from "@enidjs/react";
import { operatorTools, ROLE_CAPABILITIES } from "@enidjs/server";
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
  const names = operatorTools({ projectId: "p", env: "production", versions: stub, freeze: stub, changeSets: stub }).map((t) => t.name);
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
  const concepts = doc("concepts.md");
  for (const role of ["editor", "viewer"] as const) {
    const cells = row(concepts, role).split("|")[2] ?? "";
    assert.deepEqual(
      cells
        .split(",")
        .map((s) => s.trim())
        .sort(),
      [...ROLE_CAPABILITIES[role]].sort(),
      `concepts.md: the ${role} row`,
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

console.log(`\n${passed} tests passed`);

/**
 * The managed AGENTS.md section (BUILD_PLAN M2-7): Enid's own text only, version-matched.
 * Run: tsx test/agents-md.test.ts
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BEGIN, END, SKILL_MARK, SKILL_PATH, updateAgentsMd } from "../src/agents-md";
import { main } from "../src/main";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const here = fileURLToPath(new URL(".", import.meta.url));
const root = await mkdtemp(join(here, "tmp-app-agents-"));
const installVersion = async (version: string) => {
  await mkdir(join(root, "node_modules/@enidjs/next"), { recursive: true });
  await writeFile(join(root, "node_modules/@enidjs/next/package.json"), JSON.stringify({ name: "@enidjs/next", version }));
};
const read = () => readFile(join(root, "AGENTS.md"), "utf8");
const io = (out: string[] = []) => ({ env: {}, cwd: root, out: (l: string) => out.push(l), err: () => undefined });

try {
  await test("without an AGENTS.md, it creates one with the section, naming the installed version", async () => {
    await installVersion("0.3.1");
    const r = await updateAgentsMd(root);
    assert.deepEqual([r.existed, r.upToDate], [false, false]);
    const text = await read();
    assert.match(text, /^# AGENTS\.md\n/);
    assert.ok(text.includes(BEGIN) && text.includes(END));
    assert.match(text, /This app uses Enid 0\.3\.1/);
    assert.match(text, /node_modules\/@enidjs\/next\/docs\/`, starting with `llms\.txt`/);
    assert.equal((await updateAgentsMd(root)).upToDate, true, "running it again changes nothing");
  });

  await test("only the section changes: the app's own instructions, before and after it, are kept", async () => {
    const mine = `# Our rules\n\nUse tabs.\n\n${BEGIN}\nold text someone edited\n${END}\n\n## More of ours\n\nShip on Fridays.\n`;
    await writeFile(join(root, "AGENTS.md"), mine);
    await updateAgentsMd(root);
    const text = await read();
    assert.ok(text.startsWith("# Our rules\n\nUse tabs.\n\n"));
    assert.ok(text.endsWith("\n## More of ours\n\nShip on Fridays.\n"));
    assert.doesNotMatch(text, /old text someone edited/);
    assert.equal(text.split(BEGIN).length, 2, "one section, never two");
  });

  await test("an AGENTS.md without the section gets it appended", async () => {
    await writeFile(join(root, "AGENTS.md"), "# Ours\n\nBe kind.");
    await updateAgentsMd(root);
    const text = await read();
    assert.ok(text.startsWith("# Ours\n\nBe kind.\n\n"));
    assert.ok(text.trimEnd().endsWith(END));
  });

  await test("after an upgrade, --check fails until enid agents-md refreshes the version", async () => {
    assert.equal(await main(["agents-md", "--check"], io()), 0);
    await installVersion("0.4.0");
    assert.equal(await main(["agents-md", "--check"], io()), 1);
    assert.match(await read(), /Enid 0\.3\.1/, "check does not write");
    assert.equal(await main(["agents-md"], io()), 0);
    assert.match(await read(), /Enid 0\.4\.0/);
    assert.equal(await main(["agents-md", "--check"], io()), 0);
  });

  await test("the skill is written and refreshed with the section, until the app makes it its own", async () => {
    const skill = () => readFile(join(root, SKILL_PATH), "utf8");
    assert.match(await skill(), /^---\nname: change-an-enid-site\ndescription: .+\n---\n/);
    assert.match(await skill(), /installed version \(0\.4\.0\)/);
    await writeFile(join(root, SKILL_PATH), `${await skill()}\nold words`);
    assert.equal(await main(["agents-md", "--check"], io()), 1, "stale");
    assert.equal(await main(["agents-md"], io()), 0);
    assert.doesNotMatch(await skill(), /old words/);
    await rm(join(root, SKILL_PATH));
    assert.equal(await main(["agents-md", "--check"], io()), 1, "missing");
    assert.equal(await main(["agents-md"], io()), 0);
    const mine = (await skill()).replace(SKILL_MARK, "Our own steps.");
    await writeFile(join(root, SKILL_PATH), mine);
    assert.equal(await main(["agents-md"], io()), 0);
    assert.equal(await skill(), mine);
    assert.equal(await main(["agents-md", "--check"], io()), 0);
  });

  await test("enid docs prints where this version's docs are", async () => {
    const out: string[] = [];
    assert.equal(await main(["docs"], io(out)), 0);
    assert.match(out.join("\n"), /node_modules\/@enidjs\/next\/docs\nStart with .*llms\.txt \(Enid 0\.4\.0\)/);
  });
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);

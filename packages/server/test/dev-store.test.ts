/**
 * The dev store: development only, and a restart keeps the graph (BUILD_PLAN M2-2).
 * Run: tsx test/dev-store.test.ts
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { createRegistry, defineComponent } from "@enidjs/core";
import { changeSetService, devStore, freezeService, tokenScoped, tokenService } from "../src/index";
import { Directory } from "./memory";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const P = "site";
const registry = createRegistry([defineComponent({ id: "core.box", version: 1, props: z.object({}), render: () => null })]);
const settle = () => new Promise((r) => setTimeout(r, 10));

await test("the dev store refuses to run in production", async () => {
  await assert.rejects(devStore({ nodeEnv: "production" }), /development only.*PostgreSQL/s);
  assert.ok(await devStore({ nodeEnv: "development" }));
});

await test("with persistence, every change is saved and a new store restores all of it", async () => {
  let saved: string | null = null;
  let saves = 0;
  const persistence = {
    load: () => saved,
    save: (text: string) => {
      saved = text;
      saves++;
    },
  };
  const dir = new Directory();
  const owner = dir.add(
    { type: "user", id: "owner" },
    { role: "owner", granted: ["graph.read", "pages.write", "publish", "policy.manage"], stepUp: true },
  );

  const first = await devStore({ persistence, nodeEnv: "development" });
  first.bootstrap(P);
  const changes = changeSetService({ storage: first, changeSets: first, control: first, policy: dir, registry });
  const r = await changes.propose(
    { projectId: P, intent: "Add home", ops: [{ op: "createNode", nodeId: "home", type: "page", data: { title: "Hi" } }] },
    owner,
  );
  const published = await changes.publish(P, r.id, "production");
  assert.equal(published.status, "published");
  const tokens = tokenService({
    tokens: first,
    policy: tokenScoped(dir, first),
    control: first,
    audience: "http://localhost:3000",
    audit: (e) => first.appendAudit(e),
  });
  const minted = await tokens.mint(P, owner, { scopes: ["graph.read"] });
  await freezeService({ control: first, policy: dir, audit: (e) => first.appendAudit(e) }).set(P, true, owner);
  await settle();
  assert.ok(saves > 0 && saved);

  const second = await devStore({ persistence, nodeEnv: "development" });
  assert.equal(await second.getPublishedVersion(P, "production"), published.status === "published" ? published.version : "");
  assert.deepEqual(second.live(P).get("home"), { type: "page", data: { title: "Hi" } });
  assert.equal((await second.getChangeSet(P, r.id))?.status, "published");
  assert.equal(await second.isFrozen(P), true);
  const again = tokenService({
    tokens: second,
    policy: tokenScoped(dir, second),
    control: second,
    audience: "http://localhost:3000",
    audit: async () => undefined,
  });
  assert.ok((await again.verify(P, minted.token)).ok, "a token survives the restart");
  assert.equal((await second.listVersions(P, 10))[0]?.intent, "Add home");
  assert.ok(second.audit.some((e) => e.action === "project.freeze"));
});

await test("a snapshot in an unknown format is refused with a fix", async () => {
  await assert.rejects(
    devStore({ persistence: { load: () => JSON.stringify({ format: 9 }), save: () => undefined }, nodeEnv: "development" }),
    /format 9.*Delete it/,
  );
});

console.log(`\n${passed} tests passed`);

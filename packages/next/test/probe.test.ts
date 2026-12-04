/**
 * The API Monitor's page probe (BUILD_PLAN M3-11) with a client component in the tree. The probe
 * calls each component as a plain function; the video player (embed@1's click-to-load button) is a
 * client component that uses hooks, which only run inside React's renderer. Calling it made every
 * page with a video fail the probe ("Cannot read properties of null (reading 'useState')"), and
 * React print "Invalid hook call". The probe must pass such a page, quietly, and still fail a page
 * whose component throws.
 * Run: tsx test/probe.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createRegistry, defineComponent, type JsonObject, type NodeType } from "@enidjs/core";
import { CLIENT_COMPONENTS, PRIMITIVES, type SitePolicy } from "@enidjs/react";
import { pageProbe } from "../src/probe";

let passed = 0;
const test = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

const boom = defineComponent({
  id: "boom",
  version: 1,
  props: z.object({}),
  render: () => {
    throw new Error("boom failed on purpose");
  },
});
const policy: SitePolicy = { imageHosts: [], embeds: ["youtube"] };
const probe = pageProbe(createRegistry([...PRIMITIVES, boom]), policy);
const page = (id: string, main: JsonObject[]) => ({ id, type: "page" as NodeType, data: { slots: { main } } as JsonObject });
const video = { id: "v", component: "embed@1", props: { provider: "youtube", id: "aqz-KE-bpKQ", title: "An example video" } };

// React reports a hook called outside its renderer with console.error; catch every one.
const errors: string[] = [];
const error = console.error;
console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));

try {
  await test("a page with a video passes the probe, and React reports no invalid hook call", async () => {
    const [result] = await probe("v1", [page("home", [video])]);
    assert.deepEqual(result?.problems, [], "the video player must not fail the page");
    assert.equal(result?.ok, true);
    assert.deepEqual(
      errors.filter((e) => e.includes("Invalid hook call")),
      [],
      "the probe called a client component as a plain function",
    );
  });

  await test("a page whose component throws still fails the probe, naming the page", async () => {
    const [result] = await probe("v1", [page("broken", [video, { id: "b", component: "boom@1", props: {} }])]);
    assert.equal(result?.ok, false);
    assert.match(result?.problems[0] ?? "", /Page "broken" does not render: boom failed on purpose/);
  });
} finally {
  console.error = error;
}

await test("every client component in @enidjs/react is in CLIENT_COMPONENTS, so the probe never calls one", async () => {
  const dir = new URL("../../react/src/", import.meta.url);
  const clientFiles = readdirSync(dir).filter(
    (f) => /\.tsx?$/.test(f) && /^\s*["']use client["']/.test(readFileSync(new URL(f, dir), "utf8")),
  );
  assert.ok(clientFiles.length > 0, "found no client components in packages/react/src; update this test if they moved");
  for (const f of clientFiles) {
    const mod = (await import(fileURLToPath(new URL(f, dir)))) as Record<string, unknown>;
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value !== "function") continue;
      assert.ok(
        CLIENT_COMPONENTS.has(value),
        `${f} exports the client component ${name}. Add it to CLIENT_COMPONENTS in packages/react/src/embed.tsx, so the page probe does not call it.`,
      );
    }
  }
});

console.log(`\n${passed} checks passed`);

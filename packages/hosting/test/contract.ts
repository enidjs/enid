/**
 * The contract every ComputeDriver keeps, run against the fake (pnpm test), the server driver on a
 * simulated server (pnpm test), and the server driver on a real Docker server (pnpm test:docker).
 */
import assert from "node:assert/strict";
import type { ComputeDriver } from "../src/index";
import { ok, refuses } from "./helpers";

export interface ContractSetup {
  driver: ComputeDriver;
  platformDomain: string;
  image: string;
  /** Secret references the broker holds, by environment name. */
  secrets: Record<string, string>;
  /** What the ask endpoint approves now, however the driver keeps it. */
  approved(): Promise<string[]>;
  label: string;
  /** False for a driver with no server of its own, so a site has no Linux user or port there. */
  server?: boolean;
}

export async function computeContract(s: ContractSetup, ids: [string, string]): Promise<void> {
  const [a, b] = ids;
  const d = s.driver;
  const spec = (id: string) => ({
    id,
    image: s.image,
    settings: { ENID_RESOURCE: `https://${id}.${s.platformDomain}` },
    secrets: s.secrets,
  });

  const ha = await d.createSite(spec(a));
  const hb = await d.createSite(spec(b));
  assert.equal(ha.hostname, `${a}.${s.platformDomain}`);
  if (s.server !== false) {
    assert.ok(ha.uid && hb.uid && ha.uid !== hb.uid, "each site has its own user");
    assert.ok(ha.port && hb.port && ha.port !== hb.port, "each site has its own port");
  }
  assert.deepEqual(await d.createSite(spec(a)), ha, "creating again with the same spec changes nothing");
  await refuses(d.createSite({ ...spec(a), settings: { ENID_RESOURCE: "https://other.example" } }), "conflict", /updateSite/);
  ok(`${s.label}: two sites, each with its own user, port, and platform hostname; create is idempotent`);

  const status = await d.status(a);
  assert.equal(status.state, "running");
  assert.deepEqual(status.hostnames, [ha.hostname]);
  ok(`${s.label}: status reports a running site and its hostnames`);

  const custom = `www.${a}-owner.example`;
  const added = await d.addDomain(a, custom);
  assert.equal(added.approved, true);
  assert.deepEqual(await d.addDomain(a, custom), added, "adding a hostname again changes nothing");
  await refuses(d.addDomain(b, custom), "conflict", /held by another site/);
  await refuses(d.addDomain(b, `${a}.${s.platformDomain}`), "invalid_input", /platform domain/);
  await refuses(d.addDomain(b, `x.${s.platformDomain}`), "invalid_input", /platform domain/);
  await refuses(d.addDomain(b, "Bad.Example.com"), "invalid_input");
  await refuses(d.domainStatus(b, custom), "not_found", /does not hold/);
  assert.deepEqual((await s.approved()).filter((h) => h.includes(a) || h.includes(b)).sort(), [ha.hostname, hb.hostname, custom].sort());
  ok(`${s.label}: a custom domain is approved for one site only; the platform domain and another site's hostname are refused`);

  // Removing a custom hostname frees it: it leaves routing and the ask list, and another site may add it.
  const moved = `shop.${a}-owner.example`;
  await d.addDomain(a, moved);
  await d.removeDomain(a, moved);
  assert.deepEqual((await d.status(a)).hostnames.sort(), [ha.hostname, custom].sort(), "the removed hostname is gone from the site");
  assert.ok(!(await s.approved()).includes(moved), "a removed hostname is no longer approved for a certificate");
  await refuses(d.domainStatus(a, moved), "not_found", /does not hold/);
  await d.removeDomain(a, moved);
  await d.removeDomain("nosuchsite", moved);
  await refuses(d.removeDomain(a, ha.hostname), "invalid_input", /platform hostname/);
  await refuses(d.removeDomain(a, "Bad.Example.com"), "invalid_input");
  assert.equal((await d.addDomain(b, moved)).site, b, "another site can add it now");
  assert.ok((await s.approved()).includes(moved));
  await d.removeDomain(b, moved);
  assert.ok((await s.approved()).includes(custom), "removing one hostname leaves the others");
  ok(`${s.label}: removeDomain frees a custom hostname for another site, is idempotent, and keeps the platform hostname`);

  await d.suspendSite(a);
  assert.equal((await d.status(a)).state, "suspended");
  assert.ok((await s.approved()).includes(custom), "a suspended site keeps its hostnames (they answer paused)");
  await d.resumeSite(a);
  assert.equal((await d.status(a)).state, "running");
  ok(`${s.label}: suspend and resume`);

  // Agents stopped by the platform stay stopped through a resume and an update, until started.
  await d.stopAgents(a);
  const stopped = await d.status(a);
  assert.equal(stopped.agentsStopped, true);
  assert.notEqual(stopped.tick.state, "running", "the tick does not run");
  assert.equal(stopped.state, "running", "a site with its agents stopped is not failing");
  await d.suspendSite(a);
  await d.resumeSite(a);
  assert.notEqual((await d.status(a)).tick.state, "running", "a resume does not start the tick");
  await d.updateSite(a, { settings: { ENID_RESOURCE: `https://${a}.${s.platformDomain}`, ENID_X: "1" } });
  assert.notEqual((await d.status(a)).tick.state, "running", "an update does not start it either");
  await d.startAgents(a);
  const started = await d.status(a);
  assert.equal(started.agentsStopped, false);
  if ("ENID_TICK_SECRET" in s.secrets) assert.equal(started.tick.state, "running", "startAgents starts the tick again");
  ok(`${s.label}: stopAgents keeps the tick stopped through resume and update, until startAgents`);

  await d.updateSite(a, { settings: { ENID_RESOURCE: `https://${custom}` } });
  assert.equal((await d.status(a)).state, "running");
  await refuses(d.updateSite(a, {}), "invalid_input", /at least one/);
  await refuses(d.updateSite("nosuchsite", { settings: {} }), "not_found");
  ok(`${s.label}: update applies new settings and keeps the site running`);

  await d.deleteSite(a);
  await refuses(d.status(a), "not_found");
  const approved = await s.approved();
  assert.ok(!approved.includes(custom) && !approved.includes(ha.hostname), "a deleted site's hostnames are no longer approved");
  await d.deleteSite(a);
  assert.equal((await d.status(b)).state, "running", "the other site is untouched");
  await d.deleteSite(b);
  ok(`${s.label}: delete removes the site and its approvals, is idempotent, and leaves the other site alone`);
}

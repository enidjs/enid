/**
 * Redirect nodes (BUILD_PLAN M3-6; threat T-32): the open-redirect corpus, conflicts, loops, chains.
 * Run: tsx src/redirects.test.ts
 */
import assert from "node:assert/strict";
import { isSitePath, redirectFindings, redirectTarget } from "./redirects";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const HOSTS = ["shop.example.com"];

test("same-site paths and allowed https hosts are targets", () => {
  assert.deepEqual(redirectTarget("/pricing", HOSTS), { ok: true, location: "/pricing", path: "/pricing" });
  assert.deepEqual(redirectTarget("/pricing/", HOSTS), { ok: true, location: "/pricing", path: "/pricing" });
  assert.deepEqual(redirectTarget("/", HOSTS), { ok: true, location: "/", path: "/" });
  assert.deepEqual(redirectTarget("/a?b=1#c", HOSTS), { ok: true, location: "/a?b=1#c", path: "/a" });
  assert.deepEqual(redirectTarget("https://shop.example.com/cart", HOSTS), {
    ok: true,
    location: "https://shop.example.com/cart",
    path: null,
  });
  assert.equal(redirectTarget("https://SHOP.example.com", HOSTS).ok, true, "hostnames ignore case");
});

test("T-32: every open-redirect form is refused", () => {
  const corpus = [
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/\n//evil.example",
    " /x",
    "/x ",
    "\t/x",
    "/x\u0000",
    "/x ",
    "/x﻿",
    "https://evil.example",
    "https://evil.example/https://shop.example.com",
    "https://shop.example.com.evil.example/",
    "https://evil.example?shop.example.com",
    "https://evil.example#shop.example.com",
    "https://shop.example.com@evil.example/",
    "https://user:pass@shop.example.com/",
    "https://shop.example.com:8443/",
    "http://shop.example.com/",
    "HTTP://shop.example.com/",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:x",
    "mailto:a@example.com",
    "tel:+15550100",
    "#top",
    "evil.example",
    "relative/path",
    "",
    '/"onmouseover=x',
    "/<script>",
    "/`x`",
    "x".repeat(2100),
  ];
  for (const to of corpus) assert.equal(redirectTarget(to, HOSTS).ok, false, JSON.stringify(to));
  assert.equal(redirectTarget("https://shop.example.com/", []).ok, false, "with no hosts allowed, no address is a target");
  assert.match(
    (redirectTarget("https://evil.example", HOSTS) as { error: string }).error,
    /evil\.example is not an allowed host.*shop\.example\.com/,
  );
  assert.match((redirectTarget("https://x.example", []) as { error: string }).error, /SitePolicy\.redirectHosts in code/);
});

test("redirect ids are paths, as route ids are", () => {
  for (const p of ["/", "/a", "/a/b-c", "/a.b_c~d"]) assert.ok(isSitePath(p), p);
  for (const p of ["", "a", "/a/", "//a", "/a//b", "/../a", "/a/./b", "/a b", "/a?b", "/%2e%2e"]) assert.ok(!isSitePath(p), p);
});

const node = (id: string, type: "redirect" | "route", data: unknown) => ({ id, type, data });
const codes = (nodes: ReturnType<typeof node>[], check: string[]) => redirectFindings(nodes, check, HOSTS).map((f) => [f.nodeId, f.code]);

test("a redirect needs a valid id, data, and target; a path is a page or a redirect, never both", () => {
  const ok = node("redirect:/old", "redirect", { to: "/new" });
  assert.deepEqual(codes([ok], [ok.id]), []);
  assert.deepEqual(codes([node("redirect:old", "redirect", { to: "/new" })], ["redirect:old"]), [["redirect:old", "redirect.id"]]);
  assert.deepEqual(codes([node("redirect:/a", "redirect", { to: "/b", status: 301 })], ["redirect:/a"]), [
    ["redirect:/a", "redirect.invalid"],
  ]);
  assert.deepEqual(codes([node("redirect:/a", "redirect", { to: "https://evil.example" })], ["redirect:/a"]), [
    ["redirect:/a", "redirect.target"],
  ]);
  const page = node("route:/old", "route", { page: "p" });
  assert.deepEqual(codes([ok, page], [ok.id]), [["redirect:/old", "redirect.conflict"]]);
  assert.deepEqual(codes([ok, page], [page.id]), [["route:/old", "redirect.conflict"]], "a new route over a redirect too");
});

test("no loops and no chains: one hop, to the final destination", () => {
  assert.deepEqual(codes([node("redirect:/a", "redirect", { to: "/a" })], ["redirect:/a"]), [["redirect:/a", "redirect.loop"]]);
  assert.deepEqual(
    codes([node("redirect:/a", "redirect", { to: "/a/" })], ["redirect:/a"]),
    [["redirect:/a", "redirect.loop"]],
    "a trailing slash is the same path",
  );
  const a = node("redirect:/a", "redirect", { to: "/b" });
  const b = node("redirect:/b", "redirect", { to: "/c" });
  assert.deepEqual(codes([a, b], [a.id]), [["redirect:/a", "redirect.chain"]], "pointing at a redirect");
  assert.deepEqual(codes([a, b], [b.id]), [["redirect:/b", "redirect.chain"]], "becoming the target of one");
  const back = node("redirect:/b", "redirect", { to: "/a" });
  assert.ok(
    codes([a, back], [a.id, back.id]).every((x) => x[1] === "redirect.chain") && codes([a, back], [a.id, back.id]).length >= 2,
    "a two-node loop is refused from both ends",
  );
});

console.log(`\n${passed} tests passed`);

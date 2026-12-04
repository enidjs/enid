/**
 * The CBOR reader (plan Task 3.1; threat T-36). RFC 8949 Appendix A's examples that are in
 * WebAuthn's subset decode as the RFC says; everything outside it is refused with the module's own
 * error; random bytes never escape that error. Security-critical.
 * Run: tsx test/cbor.test.ts
 */
import assert from "node:assert/strict";
import { decodeCbor, type CborValue } from "../src/webauthn/cbor";
import { WebAuthnError } from "../src/webauthn/bytes";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const h = (s: string) => Uint8Array.from((s.match(/../g) ?? []).map((x) => parseInt(x, 16)));
const dec = (s: string) => decodeCbor(h(s)).value;
const refused = (s: string, why: RegExp) =>
  assert.throws(
    () => decodeCbor(h(s)),
    (e: Error) => e instanceof WebAuthnError && e.reason === "cbor" && why.test(e.message),
    s,
  );
const plain = (v: CborValue): unknown =>
  v instanceof Map
    ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)]))
    : Array.isArray(v)
      ? v.map(plain)
      : v instanceof Uint8Array
        ? [...v]
        : v;

test("RFC 8949 Appendix A, the subset WebAuthn uses", () => {
  const cases: [string, unknown][] = [
    ["00", 0],
    ["01", 1],
    ["0a", 10],
    ["17", 23],
    ["1818", 24],
    ["1819", 25],
    ["1864", 100],
    ["1903e8", 1000],
    ["1a000f4240", 1000000],
    ["1b000000e8d4a51000", 1000000000000],
    ["20", -1],
    ["29", -10],
    ["3863", -100],
    ["3903e7", -1000],
    ["f4", false],
    ["f5", true],
    ["f6", null],
    ["40", []],
    ["4401020304", [1, 2, 3, 4]],
    ["60", ""],
    ["6161", "a"],
    ["6449455446", "IETF"],
    ["62225c", '"\\'],
    ["62c3bc", "ü"],
    ["63e6b0b4", "水"],
    ["64f0908591", "𐅑"],
    ["80", []],
    ["83010203", [1, 2, 3]],
    ["8301820203820405", [1, [2, 3], [4, 5]]],
    ["a0", {}],
    ["a201020304", { 1: 2, 3: 4 }],
    ["a26161016162820203", { a: 1, b: [2, 3] }],
    ["826161a161626163", ["a", { b: "c" }]],
  ];
  for (const [hex, want] of cases) assert.deepEqual(plain(dec(hex)), want, hex);
});

test("outside the subset: big integers, floats, tags, undefined, simple values, indefinite lengths", () => {
  refused("1bffffffffffffffff", /2\^53/);
  refused("3bffffffffffffffff", /2\^53/);
  refused("c074323031332d30332d32315432303a30343a30305a", /a tag/);
  refused("f93c00", /floating-point/);
  refused("fa47c35000", /floating-point/);
  refused("fb3ff199999999999a", /floating-point/);
  refused("f7", /simple value 23/);
  refused("f0", /simple value 16/);
  refused("f820", /simple value 24/);
  refused("5f42010243030405ff", /indefinite/);
  refused("7f657374726561646d696e67ff", /indefinite/);
  refused("9fff", /indefinite/);
  refused("bfff", /indefinite/);
  refused("1c", /reserved/);
});

test("one encoding per value: lengths and integers in their shortest form only", () => {
  refused("1817", /shortest/);
  refused("190017", /shortest/);
  refused("1a000000ff", /shortest/);
  refused("1b00000000ffffffff", /shortest/);
  refused("580100", /shortest/);
  refused("780161", /shortest/);
  refused("980100", /shortest/);
  refused("b8010102", /shortest/);
});

test("maps: integer or text keys only, never twice", () => {
  refused("a201020103", /duplicate/);
  refused("a2616101616102", /duplicate/);
  refused("a1400101", /map key/);
  refused("a1f401", /map key/);
  refused("a180", /map key|bytes needed/);
});

test("lengths are checked against the input before anything is allocated", () => {
  refused("5affffffff", /bytes needed/);
  refused("7a7fffffff", /bytes needed/);
  refused("9a7fffffff", /more than 256 entries/);
  refused("ba7fffffff", /more than 256 entries/);
  refused("9864", /bytes needed/);
  refused("b864", /bytes needed/);
  refused("6261", /bytes needed/);
  refused("", /bytes needed/);
});

test("nesting deeper than 8, more than 256 entries, or 2048 items in all are refused", () => {
  assert.deepEqual(plain(dec("81".repeat(7) + "80")), [[[[[[[[]]]]]]]]);
  refused("81".repeat(8) + "80", /deeper than 8/);
  const big = `990101${"00".repeat(257)}`;
  refused(big, /more than 256 entries/);
  refused(`89${`98ff${"00".repeat(255)}`.repeat(9)}`, /more than 2048 items/);
});

test("text must be UTF-8; nothing may follow the value unless the caller asks", () => {
  refused("62c328", /UTF-8/);
  refused("61ff", /UTF-8/);
  refused("0000", /1 bytes after the value/);
  assert.deepEqual(decodeCbor(h("0102"), { whole: false }), { value: 1, length: 1 });
});

test("random bytes: only the module's own error, never a crash, a hang, or another error", () => {
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) & 0xff;
  for (let i = 0; i < 5000; i++) {
    const bytes = Uint8Array.from({ length: 1 + (rnd() % 64) }, rnd);
    try {
      decodeCbor(bytes);
    } catch (e) {
      assert.ok(e instanceof WebAuthnError, `${Buffer.from(bytes).toString("hex")}: ${String(e)}`);
    }
  }
});

console.log(`\n${passed} tests passed`);

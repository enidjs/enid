/**
 * The expression language (BUILD_PLAN M3-4; threat T-12): semantics, errors that say what to
 * write, the known-payload corpus, the limits, and seeded fuzzing.
 * Run: tsx src/expr.test.ts
 */
import assert from "node:assert/strict";
import { checkExpr, evaluate, EXPR_FUNCTIONS, EXPR_LIMITS, exprNames, parseExpr, runExpr, type Expr, type Value } from "./expr";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
const value = (src: string, vals: Record<string, Value> = {}) => {
  const r = runExpr(src, vals);
  assert.ok(r.ok, `${src}: ${r.ok ? "" : r.error}`);
  return r.value;
};
const error = (src: string, vals: Record<string, Value> = {}) => {
  const r = runExpr(src, vals);
  assert.ok(!r.ok, `${src} should fail, gave ${r.ok ? JSON.stringify(r.value) : ""}`);
  return r;
};

test("arithmetic, precedence, and associativity", () => {
  assert.equal(value("1 + 2 * 3"), 7);
  assert.equal(value("(1 + 2) * 3"), 9);
  assert.equal(value("10 - 4 - 3"), 3, "left to right");
  assert.equal(value("2 ^ 3 ^ 2"), 512, "powers right to left");
  assert.equal(value("-2 ^ 2"), -4, "the power binds tighter than the sign");
  assert.equal(value("2 ^ -1"), 0.5);
  assert.equal(value("7 % 3"), 1);
  assert.equal(value("--3"), 3);
  assert.equal(value("1.5e3 + 2E-1"), 1500.2);
  assert.equal(value("100 * (1 + rate / 100) ^ years", { rate: 5, years: 2 }), 110.25);
  assert.ok(Object.is(value("-0 * 5"), 0), "never negative zero");
});

test("comparison, logic, and if, with short-circuits", () => {
  assert.equal(value("1 < 2 and 2 <= 2 and 3 > 2 and (3 >= 4) == false"), true);
  assert.equal(value('plan == "pro"', { plan: "pro" }), true);
  assert.equal(value('plan != "pro"', { plan: "basic" }), true);
  assert.equal(value("not true or false"), false);
  assert.equal(value("not (1 > 2)"), true);
  assert.equal(value('if(seats > 10, "team", "solo")', { seats: 11 }), "team");
  assert.equal(value("if(n == 0, 0, 100 / n)", { n: 0 }), 0, "only the branch taken runs");
  assert.equal(value("n == 0 or 100 / n > 1", { n: 0 }), true, "or stops at true");
  assert.equal(value("n != 0 and 100 / n > 1", { n: 0 }), false, "and stops at false");
});

test("functions, and rounding that matches what is written", () => {
  assert.deepEqual(
    EXPR_FUNCTIONS.map((f) => f.name),
    ["if", "abs", "min", "max", "clamp", "round", "floor", "ceil", "sqrt", "ln", "exp"],
  );
  assert.equal(value("abs(-3)"), 3);
  assert.equal(value("min(3, 1, 2)"), 1);
  assert.equal(value("max(3, 1, 2)"), 3);
  assert.equal(value("clamp(15, 0, 10)"), 10);
  assert.equal(value("round(1.005, 2)"), 1.01);
  assert.equal(value("round(2.675, 2)"), 2.68);
  assert.equal(value("round(1.45, 1)"), 1.5);
  assert.equal(value("round(-1.5)"), -2, "half away from zero");
  assert.equal(value("round(0.5)"), 1);
  assert.equal(value("round(1234.5678, 2)"), 1234.57);
  assert.equal(value("floor(1.1, 2)"), 1.1, "1.1 is not floored to 1.09");
  assert.equal(value("ceil(1.1, 2)"), 1.1, "or ceiled to 1.11");
  assert.equal(value("floor(-1.25, 1)"), -1.3);
  assert.equal(value("ceil(2.01)"), 3);
  assert.equal(value("sqrt(16)"), 4);
  assert.equal(value("round(ln(exp(2)), 10)"), 2);
  // A monthly loan payment.
  assert.equal(value("round(p * r / (1 - (1 + r) ^ -n), 2)", { p: 200_000, r: 0.065 / 12, n: 360 }), 1264.14);
});

test("errors say what to write instead, and where", () => {
  const cases: [string, RegExp, number?][] = [
    ["", /empty/],
    ["1 +", /found the end of the formula/],
    ["(1 + 2", /close the "\(" at character 1/],
    ["1 2", /Expected an operator/],
    ["a && b", /Use `and`/, 2],
    ["a || b", /Use `or`/],
    ["!a", /Use `not`/],
    ["a = 1", /Use `==` to compare/],
    ["2 ** 3", /Use `\^`/],
    ["a ? 1 : 2", /Use if\(/],
    ["'x'", /double quotes/],
    [".5", /0\.5/],
    ["1 < 2 < 3", /do not chain/],
    ["2x", /not a number/],
    ['"open', /no closing double quote/],
    ['"a\\n"', /backslash/],
    ["x", /Unknown name "x"/],
    ["round", /is a function: call it/],
    ["nope(1)", /There is no function "nope"\. The functions are if, abs/],
    ["round(1, 2, 3)", /round takes 1 to 2 arguments/],
    ["round(1.234, n)", /whole number from 0 to 10, written as a number/],
    ["round(1, 11)", /whole number from 0 to 10/],
    ['1 + "a"', /needs numbers, not number and string/],
    ['1 == "1"', /one type/],
    ["if(1, 2, 3)", /condition of if must be true\/false/],
    ['if(true, 1, "a")', /Both branches/],
    ["if(true, 1)", /if takes 3 arguments/],
    ["not 1", /"not" needs a true\/false value/],
    ['-"a"', /needs a number/],
    ["1 / 0", /Division by zero/, 2],
    ["5 % 0", /division by zero/],
    ["sqrt(-1)", /at least 0/],
    ["ln(0)", /above 0/],
    ["(-8) ^ (1 / 3)", /not a real number/],
    ["10 ^ 400", /too large/],
    ["1e400", /too large/],
    ["clamp(1, 5, 0)", /low at most high/],
    ["a and", /found the end/],
    ["and a", /needs a value before it/],
  ];
  for (const [src, pattern, at] of cases) {
    const r = error(src, { a: true, b: false, n: 2 });
    assert.match(r.error, pattern, src);
    if (at !== undefined) assert.equal(r.at, at, `${src}: position`);
  }
});

test("T-12: known payloads are refused as text and never reach JavaScript", () => {
  const payloads = [
    "constructor",
    "__proto__",
    "prototype",
    "this",
    "globalThis",
    "window",
    "process",
    "require",
    "eval",
    "Function",
    "toString",
    "valueOf",
    "hasOwnProperty",
    "constructor(1)",
    "eval(1)",
    "Function(1)",
    "require(1)",
    "toString(1)",
    'eval("1 + 1")',
    'Function("return process")()',
    "a.constructor",
    "a.constructor.constructor",
    'a["constructor"]',
    "a[0]",
    "process.exit(1)",
    "globalThis.process",
    "import(1)",
    'import("fs")',
    "this.x",
    "new Function",
    "x => x",
    "() => 1",
    "function() {}",
    "{}",
    "[]",
    "`${1}`",
    "'1'",
    "1; 2",
    "a = 1",
    "a += 1",
    "/* c */ 1",
    "// c",
    "1 // c",
    "#1",
    "@x",
    "$x",
    "\\u0061",
    "а",
    "a​b",
    "1 + 1",
    "\0",
    "<script>",
    "</x>",
    "1 | 2",
    "1 & 2",
    "1 << 2",
    "~1",
    "typeof a",
    "a instanceof b",
    "delete a",
    "void 0",
    "a in b",
    "a ?? b",
    "a?.b",
    "...a",
    "if.constructor",
    "round.call",
    "min.apply(1)",
    'max("__proto__")',
    '"__proto__" == "__proto__" and constructor',
  ];
  // The scope holds only the names a calculator declares; prototype names find nothing.
  const scope = new Map([["a", "number" as const]]);
  for (const src of payloads) {
    const parsed = parseExpr(src);
    if (!parsed.ok) continue; // refused by the grammar
    assert.ok(!checkExpr(parsed.expr, scope).ok, `${JSON.stringify(src)} must not type-check`);
  }
  // Evaluated unchecked, a name that is not in the Map has no value: nothing from Object.prototype.
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
    const parsed = parseExpr(name);
    assert.ok(parsed.ok);
    assert.deepEqual(evaluate(parsed.expr, new Map()), { ok: false, error: `"${name}" has no value.`, at: 0 });
    const call = parseExpr(`${name}(1)`);
    assert.ok(call.ok);
    const r = evaluate(call.expr, new Map());
    assert.ok(!r.ok && /There is no function/.test(r.error), name);
  }
  // String values are data: comparing them never interprets them.
  assert.equal(value('s == "constructor"', { s: "constructor" }), true);
  assert.equal(value('if(s == "x", 1, 2)', { s: "1 + process.exit()" }), 2);
});

test("limits: size, tokens, nesting, literals, arguments, and steps", () => {
  assert.match(error("1+".repeat(1001) + "1").error, /more than 2000 characters/);
  assert.match(error("1+".repeat(300) + "1").error, /more than 500 parts/);
  assert.match(error("(".repeat(60) + "1" + ")".repeat(60)).error, /nests more than 40 levels/);
  assert.match(error("-".repeat(60) + "1").error, /nests more than 40 levels/);
  assert.match(error("not ".repeat(60) + "true").error, /nests more than 40 levels/);
  assert.match(error("2^".repeat(60) + "2").error, /nests more than 40 levels/);
  assert.equal(value("(".repeat(5) + "1" + ")".repeat(5)), 1, "ordinary nesting is fine");
  assert.match(error(`"${"x".repeat(201)}"`).error, /more than 200 characters/);
  assert.match(error("1".repeat(33)).error, /more than 32 characters/);
  assert.match(error(`${"a".repeat(65)} + 1`).error, /more than 64 characters/);
  assert.match(error(`max(${Array(21).fill(1).join(",")})`).error, /at most 20 arguments/);
  assert.equal(value(`max(${Array(20).fill(1).join(",")})`), 1);
  // Steps: a budget shared across evaluations runs out.
  const big = parseExpr(Array(100).fill("1").join(" + "));
  assert.ok(big.ok);
  const budget = { steps: EXPR_LIMITS.steps };
  let last: ReturnType<typeof evaluate> = { ok: true, value: 0 };
  for (let i = 0; i < 60 && last.ok; i++) last = evaluate(big.expr, new Map(), budget);
  assert.ok(!last.ok && /more than 10000 steps/.test(last.error), "a shared budget runs out");
  // A wide formula still finishes at once.
  const wide = `max(${Array(20).fill("2^2^2^2").join(",")})`;
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) runExpr(wide);
  assert.ok(performance.now() - t0 < 2000, "a thousand evaluations of a wide formula take under 2 s");
});

test("names: what a formula reads, for dependency checks", () => {
  const p = parseExpr('if(a > b, c, max(d, 1)) + (e == "x" and f)');
  assert.ok(p.ok);
  assert.deepEqual([...exprNames(p.expr)].sort(), ["a", "b", "c", "d", "e", "f"]);
});

/* ---------- fuzzing (seeded, so a failure reproduces) ---------- */

function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("fuzz: 20000 random texts never throw or hang, and every result is an ok/error object", () => {
  const rand = prng(12_345);
  const pieces = [
    ..."0123456789.eE+-*/%^()<>=!&|,\"'\\ \t\n[]{}`;:?#@$~",
    "and",
    "or",
    "not",
    "if",
    "true",
    "false",
    "round",
    "min",
    "max",
    "sqrt",
    "constructor",
    "__proto__",
    "a",
    "b",
    "s",
    "1e308",
    "1e-308",
    "\u0000",
    " ",
    "\ud800",
    "😀",
  ];
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)] as T;
  /** A random formula, typed loosely: right types most of the time, wrong ones sometimes. */
  const formula = (d: number): string => {
    const leaf = () => pick(["a", "b", "s", "1", "0", "2.5", "1e3", "true", "false", '"x"', '"constructor"', "0"]);
    if (d <= 0 || rand() < 0.2) return leaf();
    const x = () => formula(d - 1);
    switch (Math.floor(rand() * 9)) {
      case 0:
        return `(${x()})`;
      case 1:
        return `-${x()}`;
      case 2:
        return `not ${x()}`;
      case 3:
        return `${x()} ${pick(["+", "-", "*", "/", "%", "^"])} ${x()}`;
      case 4:
        return `${x()} ${pick(["==", "!=", "<", "<=", ">", ">="])} ${x()}`;
      case 5:
        return `${x()} ${pick(["and", "or"])} ${x()}`;
      case 6:
        return `if(${x()}, ${x()}, ${x()})`;
      case 7:
        return `${pick(["min", "max", "abs", "sqrt", "ln", "exp", "clamp", "nope"])}(${Array.from({ length: 1 + Math.floor(rand() * 3) }, x).join(", ")})`;
      default:
        return `${pick(["round", "floor", "ceil"])}(${x()}, ${pick(["0", "2", "11", "a"])})`;
    }
  };
  const scope = new Map([
    ["a", "number" as const],
    ["b", "boolean" as const],
    ["s", "string" as const],
  ]);
  const vals = new Map<string, Value>([
    ["a", 3],
    ["b", true],
    ["s", "x"],
  ]);
  const t0 = performance.now();
  let parsedOk = 0;
  let evaluatedOk = 0;
  for (let n = 0; n < 20_000; n++) {
    // A third pure junk (the tokenizer), the rest formulas from the grammar with random types,
    // a third of those with one character changed, inserted, or removed.
    let src = "";
    if (n % 3 === 0) {
      const len = Math.floor(rand() * 40);
      for (let i = 0; i < len; i++) src += pieces[Math.floor(rand() * pieces.length)];
    } else {
      src = formula(4);
      if (n % 3 === 2) {
        const i = Math.floor(rand() * (src.length + 1));
        const junk = pieces[Math.floor(rand() * pieces.length)] as string;
        const how = rand();
        src =
          how < 0.33
            ? src.slice(0, i) + junk + src.slice(i + 1)
            : how < 0.66
              ? src.slice(0, i) + junk + src.slice(i)
              : src.slice(0, i) + src.slice(i + 1);
      }
    }
    const p = parseExpr(src);
    assert.equal(typeof p.ok, "boolean");
    if (!p.ok) {
      assert.equal(typeof p.error, "string");
      assert.ok(p.at >= 0 && p.at <= src.length, `position in range for ${JSON.stringify(src)}`);
      continue;
    }
    parsedOk++;
    const c = checkExpr(p.expr, scope);
    const r = evaluate(p.expr, vals); // also unchecked: the interpreter must be safe on its own
    assert.equal(typeof r.ok, "boolean");
    if (r.ok) {
      evaluatedOk++;
      assert.ok(typeof r.value !== "number" || Number.isFinite(r.value), `finite for ${JSON.stringify(src)}`);
      if (c.ok) assert.equal(typeof r.value, c.type, `the checked type holds for ${JSON.stringify(src)}`);
    } else if (c.ok) {
      // A checked formula fails only for numeric reasons, never for a type.
      assert.doesNotMatch(
        r.error,
        /needs a number\.$|needs a true\/false value\.$|one type\.$|has no value\.$|There is no function/,
        `${JSON.stringify(src)}: ${r.error}`,
      );
    }
  }
  assert.ok(parsedOk > 6000 && evaluatedOk > 1500, `the fuzzer reaches evaluation (${parsedOk} parsed, ${evaluatedOk} evaluated)`);
  assert.ok(performance.now() - t0 < 10_000, "in under 10 s");
});

test("fuzz: 5000 random expressions round-trip through text and match an independent evaluator", () => {
  const rand = prng(777);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)] as T;
  type Node =
    | { n: number }
    | { v: string }
    | { neg: Node }
    | { op: "+" | "-" | "*" | "/" | "^"; l: Node; r: Node }
    | { fn: "min" | "max" | "abs"; args: Node[] };
  const gen = (d: number): Node => {
    const r = rand();
    if (d <= 0 || r < 0.25) return rand() < 0.6 ? { n: Math.floor(rand() * 20) / (rand() < 0.5 ? 1 : 4) } : { v: pick(["x", "y", "z"]) };
    if (r < 0.35) return { neg: gen(d - 1) };
    if (r < 0.45)
      return { fn: pick(["min", "max", "abs"] as const), args: Array.from({ length: 1 + Math.floor(rand() * 3) }, () => gen(d - 1)) };
    return { op: pick(["+", "-", "*", "/", "^"] as const), l: gen(d - 1), r: gen(d - 1) };
  };
  const env: Record<string, number> = { x: 2, y: -3, z: 0.5 };
  /** The reference: plain JavaScript arithmetic on the tree. null when a step leaves the finite numbers. */
  const ref = (t: Node): number | null => {
    const ok = (v: number) => (Number.isFinite(v) ? v : null);
    if ("n" in t) return t.n;
    if ("v" in t) return env[t.v] as number;
    if ("neg" in t) {
      const x = ref(t.neg);
      return x === null ? null : -x;
    }
    if ("fn" in t) {
      const a = (t.fn === "abs" ? t.args.slice(0, 1) : t.args).map(ref);
      if (a.some((v) => v === null)) return null;
      const n = a as number[];
      return t.fn === "abs" ? Math.abs(n[0] as number) : t.fn === "min" ? Math.min(...n) : Math.max(...n);
    }
    const l = ref(t.l);
    const r = ref(t.r);
    if (l === null || r === null) return null;
    if (t.op === "/" && r === 0) return null;
    return ok(t.op === "+" ? l + r : t.op === "-" ? l - r : t.op === "*" ? l * r : t.op === "/" ? l / r : l ** r);
  };
  const print = (t: Node): string => {
    if ("n" in t) return String(t.n);
    if ("v" in t) return t.v;
    if ("neg" in t) return `(-${print(t.neg)})`;
    if ("fn" in t) return `${t.fn}(${(t.fn === "abs" ? t.args.slice(0, 1) : t.args).map(print).join(", ")})`;
    return `(${print(t.l)} ${t.op} ${print(t.r)})`;
  };
  let compared = 0;
  for (let i = 0; i < 5000; i++) {
    const tree = gen(5);
    const src = print(tree);
    if (src.length > EXPR_LIMITS.source) continue;
    const expected = ref(tree);
    const r = runExpr(src, env);
    if (expected === null) {
      assert.ok(!r.ok, `${src}: a step leaves the finite numbers, so it is an error`);
      assert.match(r.ok ? "" : r.error, /Division by zero|too large|not a real number|nests more/, src);
      continue;
    }
    if (!r.ok && /nests more/.test(r.error)) continue; // deep printed parentheses hit the depth limit
    assert.ok(r.ok, `${src}: ${r.ok ? "" : r.error}`);
    assert.ok(Object.is(r.value, expected === 0 ? 0 : expected), `${src}: ${String(r.value)} vs ${expected}`);
    compared++;
  }
  assert.ok(compared > 2500, `compared ${compared}`);
});

test("evaluate is safe on hand-built ASTs that a check would refuse", () => {
  const n = (v: number): Expr => ({ k: "num", v, at: 0 });
  const bad: Expr[] = [
    { k: "bin", op: "+", l: { k: "str", v: "a", at: 0 }, r: n(1), at: 1 },
    { k: "not", x: n(1), at: 0 },
    { k: "call", fn: "if", args: [n(1)], at: 0 },
    { k: "call", fn: "constructor", args: [], at: 0 },
    { k: "call", fn: "round", args: [n(1), n(0.5)], at: 0 },
    { k: "bin", op: "==", l: { k: "str", v: "1", at: 0 }, r: n(1), at: 0 },
  ];
  for (const e of bad) assert.ok(!evaluate(e, new Map()).ok, JSON.stringify(e));
});

console.log(`\n${passed} tests passed`);

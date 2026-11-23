/**
 * The expression language (SPEC §8; BUILD_PLAN M3-4; threat T-12).
 *
 * One small language for calculators, and later for rules and declarative actions: arithmetic,
 * comparison, boolean logic, conditionals, and a fixed list of functions. Formulas are text,
 * like a spreadsheet's:
 *
 *   round(principal * r / (1 - (1 + r) ^ -months), 2)
 *   if(plan == "pro", seats * 12, 0)
 *
 * Security (T-12). This is a closed interpreter, not a gateway to JavaScript:
 * - Text is tokenized and parsed by a fixed grammar into an AST. Nothing is ever passed to eval,
 *   Function, import(), or a template, and there is no property access, indexing, assignment,
 *   or loop in the grammar: a name can only be a value from the caller's scope or a function
 *   from the fixed table below. Both are looked up in Maps, never on an object, so names like
 *   "constructor" or "__proto__" mean nothing.
 * - Limits: source length, token count, string and number literal sizes, nesting depth (open
 *   parentheses, calls, signs, and powers, which bounds the parser's recursion), call arguments,
 *   and evaluation steps. Exceeding one is an error that
 *   says what to change.
 * - Types are checked before evaluation (number, boolean, string), so a formula that adds a
 *   string to a number is refused when it is saved, not when a visitor uses it.
 * - Numbers are 64-bit floats. A result that is not a finite number (division by zero, overflow,
 *   the square root of a negative) is an error, never NaN or Infinity.
 *
 * Every exported function returns a result object; none throws, whatever the input.
 */

export type ExprType = "number" | "boolean" | "string";
export type Value = number | boolean | string;

export type BinOp = "+" | "-" | "*" | "/" | "%" | "^" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "and" | "or";

/** A parsed expression. `at` is the character offset in the source (0-based). */
export type Expr =
  | { k: "num"; v: number; at: number }
  | { k: "str"; v: string; at: number }
  | { k: "bool"; v: boolean; at: number }
  | { k: "var"; name: string; at: number }
  | { k: "neg"; x: Expr; at: number }
  | { k: "not"; x: Expr; at: number }
  | { k: "bin"; op: BinOp; l: Expr; r: Expr; at: number }
  | { k: "call"; fn: string; args: Expr[]; at: number };

export const EXPR_LIMITS = {
  /** Characters in one formula. */
  source: 2000,
  /** Tokens in one formula. */
  tokens: 500,
  /** Nesting: parentheses, operators, and calls inside one another. */
  depth: 40,
  /** Characters in a string literal. */
  string: 200,
  /** Characters in a number literal. */
  number: 32,
  /** Characters in a name. */
  name: 64,
  /** Arguments to one call. */
  args: 20,
  /** Evaluation steps; a calculator shares one budget across its outputs. */
  steps: 10_000,
} as const;

export type ParseResult = { ok: true; expr: Expr } | { ok: false; error: string; at: number };
export type CheckResult = { ok: true; type: ExprType } | { ok: false; error: string; at: number };
export type EvalResult = { ok: true; value: Value } | { ok: false; error: string; at: number };

/** Words of the language: they cannot name an input or an output. */
export const RESERVED: ReadonlySet<string> = new Set(["and", "or", "not", "true", "false", "if"]);

/* ------------------------------------------------------------------------------------------ */
/* Tokens                                                                                     */
/* ------------------------------------------------------------------------------------------ */

type Token =
  | { t: "num"; v: number; at: number }
  | { t: "str"; v: string; at: number }
  | { t: "id"; v: string; at: number }
  | { t: "op"; v: string; at: number }
  | { t: "end"; at: number };

const OPS = ["==", "!=", "<=", ">=", "+", "-", "*", "/", "%", "^", "<", ">", "(", ")", ","] as const;
const COMPARE = new Set(["==", "!=", "<", "<=", ">", ">="]);

/** What people type from other languages, and what to write instead. */
const INSTEAD: ReadonlyMap<string, string> = new Map([
  ["&&", "Use `and` instead of `&&`."],
  ["||", "Use `or` instead of `||`."],
  ["**", "Use `^` for powers."],
  ["!", "Use `not` instead of `!`."],
  ["=", "Use `==` to compare. Formulas cannot assign."],
  [".", "There is no property access: use an input's name on its own."],
  ["[", "There is no indexing in formulas."],
  ["]", "There is no indexing in formulas."],
  ["{", "There are no objects in formulas."],
  ["}", "There are no objects in formulas."],
  ["'", 'Write strings in double quotes: "like this".'],
  ["`", 'Write strings in double quotes: "like this".'],
  [";", "A formula is one expression, with no `;`."],
  ["?", "Use if(condition, then, otherwise) instead of `? :`."],
]);

const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
const isIdStart = (c: string | undefined) => c !== undefined && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_");
const isIdPart = (c: string | undefined) => isIdStart(c) || isDigit(c);

type Lexed = { ok: true; tokens: Token[] } | { ok: false; error: string; at: number };

function tokenize(src: string): Lexed {
  const tokens: Token[] = [];
  let i = 0;
  const fail = (error: string, at = i): Lexed => ({ ok: false, error, at });
  while (i < src.length) {
    if (tokens.length >= EXPR_LIMITS.tokens)
      return fail(`The formula has more than ${EXPR_LIMITS.tokens} parts. Split it into several outputs.`);
    const c = src[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    const start = i;
    if (isDigit(c)) {
      while (isDigit(src[i])) i++;
      if (src[i] === "." && isDigit(src[i + 1])) {
        i++;
        while (isDigit(src[i])) i++;
      }
      if (
        (src[i] === "e" || src[i] === "E") &&
        (isDigit(src[i + 1]) || ((src[i + 1] === "+" || src[i + 1] === "-") && isDigit(src[i + 2])))
      ) {
        i += 2;
        while (isDigit(src[i])) i++;
      }
      const text = src.slice(start, i);
      if (text.length > EXPR_LIMITS.number) return fail(`A number has more than ${EXPR_LIMITS.number} characters.`, start);
      if (isIdStart(src[i]) || src[i] === ".")
        return fail(`"${src.slice(start, i + 1)}" is not a number. Put an operator between a number and a name.`, start);
      const v = Number(text);
      if (!Number.isFinite(v)) return fail(`The number ${text} is too large.`, start);
      tokens.push({ t: "num", v, at: start });
      continue;
    }
    if (isIdStart(c)) {
      while (isIdPart(src[i])) i++;
      const v = src.slice(start, i);
      if (v.length > EXPR_LIMITS.name) return fail(`A name has more than ${EXPR_LIMITS.name} characters.`, start);
      tokens.push({ t: "id", v, at: start });
      continue;
    }
    if (c === '"') {
      i++;
      let v = "";
      for (;;) {
        const ch = src[i];
        if (ch === undefined || ch === "\n" || ch === "\r") return fail("This string has no closing double quote.", start);
        if (ch === '"') {
          i++;
          break;
        }
        if (ch === "\\") {
          const next = src[i + 1];
          if (next !== '"' && next !== "\\") return fail('In a string, a backslash can only come before " or \\.', i);
          v += next;
          i += 2;
        } else {
          v += ch;
          i++;
        }
        if (v.length > EXPR_LIMITS.string) return fail(`A string has more than ${EXPR_LIMITS.string} characters.`, start);
      }
      tokens.push({ t: "str", v, at: start });
      continue;
    }
    const two = src.slice(i, i + 2);
    const twoInstead = INSTEAD.get(two);
    if (twoInstead && two !== "==" && two !== "!=") return fail(twoInstead, i);
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) {
      i += op.length;
      tokens.push({ t: "op", v: op, at: start });
      continue;
    }
    if (c === "." && isDigit(src[i + 1])) return fail(`Write 0${src.slice(i, i + 2)}..., with a digit before the point.`, i);
    const instead = INSTEAD.get(c as string);
    if (instead) return fail(instead, i);
    const code = (c as string).codePointAt(0) ?? 0;
    return fail(`Unexpected character ${code < 33 || code > 126 ? `U+${code.toString(16).toUpperCase().padStart(4, "0")}` : `"${c}"`}.`, i);
  }
  tokens.push({ t: "end", at: src.length });
  return { ok: true, tokens };
}

/* ------------------------------------------------------------------------------------------ */
/* Parser                                                                                     */
/* ------------------------------------------------------------------------------------------ */

class Stop {
  constructor(
    readonly error: string,
    readonly at: number,
  ) {}
}

/**
 * Parses a formula into an AST. The grammar, loosest first:
 *   or      = and ("or" and)*
 *   and     = not ("and" not)*
 *   not     = "not" not | compare
 *   compare = sum (("==" | "!=" | "<" | "<=" | ">" | ">=") sum)?      one comparison; no chains
 *   sum     = product (("+" | "-") product)*
 *   product = unary (("*" | "/" | "%") unary)*
 *   unary   = "-" unary | power
 *   power   = atom ("^" unary)?                                       right to left; -2^2 is -4
 *   atom    = number | string | "true" | "false" | name | name "(" args ")" | "(" or ")"
 */
export function parseExpr(source: string): ParseResult {
  if (typeof source !== "string") return { ok: false, error: "A formula is text.", at: 0 };
  if (source.length > EXPR_LIMITS.source)
    return { ok: false, error: `The formula has more than ${EXPR_LIMITS.source} characters. Split it into several outputs.`, at: 0 };
  const lexed = tokenize(source);
  if (!lexed.ok) return lexed;
  const tokens = lexed.tokens;
  let pos = 0;
  let depth = 0;
  const peek = (): Token => tokens[pos] ?? { t: "end", at: source.length };
  const isOp = (v: string) => {
    const t = peek();
    return t.t === "op" && t.v === v;
  };
  const isWord = (v: string) => {
    const t = peek();
    return t.t === "id" && t.v === v;
  };
  const describe = (t: Token) => (t.t === "end" ? "the end of the formula" : t.t === "str" ? "a string" : `"${String(t.v)}"`);
  /**
   * Nesting goes through here: a parenthesis, a call's arguments, a sign, "not", and the right
   * side of "^". At most EXPR_LIMITS.depth of them may be open at once, so the parser's recursion
   * stays shallow (about nine frames a level). Chains such as a + b + c are loops, not recursion;
   * with the token limit, every AST is small enough to walk recursively.
   */
  const nested = <T>(rule: () => T): T => {
    if (++depth > EXPR_LIMITS.depth)
      throw new Stop(`The formula nests more than ${EXPR_LIMITS.depth} levels deep. Split it into several outputs.`, peek().at);
    const out = rule();
    depth--;
    return out;
  };

  function or(): Expr {
    let l = and();
    while (isWord("or")) {
      const at = peek().at;
      pos++;
      l = { k: "bin", op: "or", l, r: and(), at };
    }
    return l;
  }
  function and(): Expr {
    let l = not();
    while (isWord("and")) {
      const at = peek().at;
      pos++;
      l = { k: "bin", op: "and", l, r: not(), at };
    }
    return l;
  }
  function not(): Expr {
    if (!isWord("not")) return compare();
    const at = peek().at;
    pos++;
    return nested(() => ({ k: "not", x: not(), at }));
  }
  function compare(): Expr {
    const l = sum();
    const t = peek();
    if (t.t !== "op" || !COMPARE.has(t.v)) return l;
    pos++;
    const e: Expr = { k: "bin", op: t.v as BinOp, l, r: sum(), at: t.at };
    const n = peek();
    if (n.t === "op" && COMPARE.has(n.v)) throw new Stop("Comparisons do not chain. Write a < b and b < c.", n.at);
    return e;
  }
  function sum(): Expr {
    let l = product();
    for (let t = peek(); t.t === "op" && (t.v === "+" || t.v === "-"); t = peek()) {
      pos++;
      l = { k: "bin", op: t.v, l, r: product(), at: t.at };
    }
    return l;
  }
  function product(): Expr {
    let l = unary();
    for (let t = peek(); t.t === "op" && (t.v === "*" || t.v === "/" || t.v === "%"); t = peek()) {
      pos++;
      l = { k: "bin", op: t.v, l, r: unary(), at: t.at };
    }
    return l;
  }
  function unary(): Expr {
    if (!isOp("-")) return power();
    const at = peek().at;
    pos++;
    return nested(() => ({ k: "neg", x: unary(), at }));
  }
  function power(): Expr {
    const base = atom();
    if (!isOp("^")) return base;
    const at = peek().at;
    pos++;
    return nested(() => ({ k: "bin", op: "^", l: base, r: unary(), at }));
  }
  function atom(): Expr {
    const t = peek();
    if (t.t === "num" || t.t === "str") {
      pos++;
      return t.t === "num" ? { k: "num", v: t.v, at: t.at } : { k: "str", v: t.v, at: t.at };
    }
    if (t.t === "id") {
      pos++;
      if (t.v === "true" || t.v === "false") return { k: "bool", v: t.v === "true", at: t.at };
      if (t.v === "and" || t.v === "or") throw new Stop(`"${t.v}" needs a value before it.`, t.at);
      if (t.v === "not") throw new Stop('"not" needs a value after it.', t.at);
      if (!isOp("(")) return { k: "var", name: t.v, at: t.at };
      pos++;
      return nested((): Expr => {
        const args: Expr[] = [];
        if (!isOp(")")) {
          for (;;) {
            if (args.length >= EXPR_LIMITS.args) throw new Stop(`A call takes at most ${EXPR_LIMITS.args} arguments.`, peek().at);
            args.push(or());
            if (!isOp(",")) break;
            pos++;
          }
        }
        if (!isOp(")")) throw new Stop(`Expected "," or ")" in the call to ${t.v}, found ${describe(peek())}.`, peek().at);
        pos++;
        return { k: "call", fn: t.v, args, at: t.at };
      });
    }
    if (t.t === "op" && t.v === "(") {
      pos++;
      return nested(() => {
        const e = or();
        if (!isOp(")")) throw new Stop(`Expected ")" to close the "(" at character ${t.at + 1}, found ${describe(peek())}.`, peek().at);
        pos++;
        return e;
      });
    }
    throw new Stop(`Expected a number, a name, or "(", found ${describe(t)}.`, t.at);
  }

  try {
    if (peek().t === "end") return { ok: false, error: "The formula is empty.", at: 0 };
    const expr = or();
    const rest = peek();
    if (rest.t !== "end")
      return { ok: false, error: `Expected an operator or the end of the formula, found ${describe(rest)}.`, at: rest.at };
    return { ok: true, expr };
  } catch (e) {
    if (e instanceof Stop) return { ok: false, error: e.error, at: e.at };
    return { ok: false, error: "The formula could not be read.", at: 0 };
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Functions                                                                                  */
/* ------------------------------------------------------------------------------------------ */

interface Fn {
  /** Argument count, inclusive. */
  min: number;
  max: number;
  /** For the docs and errors. */
  doc: string;
  /** The second argument is decimal places: a whole-number literal from 0 to 10. */
  places?: true;
  /** A number, or a string saying why there is none. */
  apply(args: readonly number[]): number | string;
}

/** A relative nudge, so a value like 1.005 (stored as 1.00499999...) rounds as it is written. */
const NUDGE = 1 + Number.EPSILON * 8;
const scaled = (x: number, places: number, mode: (y: number) => number) => {
  const f = 10 ** places;
  return mode(x * f * (mode === Math.ceil ? 2 - NUDGE : NUDGE) ** Math.sign(x)) / f;
};
const at = (a: readonly number[], i: number) => a[i] as number;

/** The functions. `if` is part of the language, since it takes any type and evaluates one branch. */
const FUNCTIONS: ReadonlyMap<string, Fn> = new Map<string, Fn>([
  ["abs", { min: 1, max: 1, doc: "abs(x): x without its sign", apply: (a) => Math.abs(at(a, 0)) }],
  ["min", { min: 1, max: EXPR_LIMITS.args, doc: "min(a, b, ...): the smallest", apply: (a) => Math.min(...a) }],
  ["max", { min: 1, max: EXPR_LIMITS.args, doc: "max(a, b, ...): the largest", apply: (a) => Math.max(...a) }],
  [
    "clamp",
    {
      min: 3,
      max: 3,
      doc: "clamp(x, low, high): x kept between low and high",
      apply: (a) => (at(a, 1) > at(a, 2) ? "clamp needs low at most high." : Math.min(Math.max(at(a, 0), at(a, 1)), at(a, 2))),
    },
  ],
  [
    "round",
    {
      min: 1,
      max: 2,
      places: true,
      doc: "round(x, places): x rounded half away from zero to 0–10 decimal places (default 0)",
      apply: (a) => Math.sign(at(a, 0)) * scaled(Math.abs(at(a, 0)), a[1] ?? 0, Math.round),
    },
  ],
  [
    "floor",
    {
      min: 1,
      max: 2,
      places: true,
      doc: "floor(x, places): x rounded down (default 0 places)",
      apply: (a) => scaled(at(a, 0), a[1] ?? 0, Math.floor),
    },
  ],
  [
    "ceil",
    {
      min: 1,
      max: 2,
      places: true,
      doc: "ceil(x, places): x rounded up (default 0 places)",
      apply: (a) => scaled(at(a, 0), a[1] ?? 0, Math.ceil),
    },
  ],
  [
    "sqrt",
    {
      min: 1,
      max: 1,
      doc: "sqrt(x): the square root of x, for x at least 0",
      apply: (a) => (at(a, 0) < 0 ? "sqrt needs a number at least 0." : Math.sqrt(at(a, 0))),
    },
  ],
  [
    "ln",
    {
      min: 1,
      max: 1,
      doc: "ln(x): the natural logarithm of x, for x above 0",
      apply: (a) => (at(a, 0) <= 0 ? "ln needs a number above 0." : Math.log(at(a, 0))),
    },
  ],
  ["exp", { min: 1, max: 1, doc: "exp(x): e to the power x", apply: (a) => Math.exp(at(a, 0)) }],
]);

/** The function list, for the docs. */
export const EXPR_FUNCTIONS: readonly { name: string; doc: string }[] = [
  { name: "if", doc: "if(condition, then, otherwise): `then` when the condition is true, else `otherwise`; both of one type" },
  ...[...FUNCTIONS].map(([name, f]) => ({ name, doc: f.doc })),
];

/* ------------------------------------------------------------------------------------------ */
/* Type check                                                                                 */
/* ------------------------------------------------------------------------------------------ */

/**
 * The type of an expression, given the type of every name in scope, or an error pointing at what
 * is wrong. Run when a formula is saved, so a checked formula meets no type error when it runs.
 */
export function checkExpr(expr: Expr, scope: ReadonlyMap<string, ExprType>): CheckResult {
  const fail = (error: string, where: number): CheckResult => ({ ok: false, error, at: where });
  function go(e: Expr): CheckResult {
    switch (e.k) {
      case "num":
        return { ok: true, type: "number" };
      case "str":
        return { ok: true, type: "string" };
      case "bool":
        return { ok: true, type: "boolean" };
      case "var": {
        const t = scope.get(e.name);
        if (t) return { ok: true, type: t };
        if (FUNCTIONS.has(e.name) || e.name === "if") return fail(`${e.name} is a function: call it, as ${e.name}(...).`, e.at);
        return fail(`Unknown name "${e.name}". Use an input, or an output defined above this one.`, e.at);
      }
      case "neg": {
        const x = go(e.x);
        if (!x.ok) return x;
        return x.type === "number" ? x : fail(`"-" needs a number, not a ${x.type}.`, e.at);
      }
      case "not": {
        const x = go(e.x);
        if (!x.ok) return x;
        return x.type === "boolean" ? x : fail(`"not" needs a true/false value, not a ${x.type}.`, e.at);
      }
      case "bin": {
        const l = go(e.l);
        if (!l.ok) return l;
        const r = go(e.r);
        if (!r.ok) return r;
        if (e.op === "and" || e.op === "or")
          return l.type === "boolean" && r.type === "boolean"
            ? { ok: true, type: "boolean" }
            : fail(`"${e.op}" joins true/false values, not ${l.type} and ${r.type}.`, e.at);
        if (e.op === "==" || e.op === "!=")
          return l.type === r.type
            ? { ok: true, type: "boolean" }
            : fail(`"${e.op}" compares values of one type, not ${l.type} and ${r.type}.`, e.at);
        if (l.type !== "number" || r.type !== "number") return fail(`"${e.op}" needs numbers, not ${l.type} and ${r.type}.`, e.at);
        return { ok: true, type: COMPARE.has(e.op) ? "boolean" : "number" };
      }
      case "call": {
        if (e.fn === "if") {
          if (e.args.length !== 3) return fail("if takes 3 arguments: if(condition, then, otherwise).", e.at);
          const c = go(e.args[0] as Expr);
          if (!c.ok) return c;
          if (c.type !== "boolean") return fail(`The condition of if must be true/false, not a ${c.type}.`, (e.args[0] as Expr).at);
          const a = go(e.args[1] as Expr);
          if (!a.ok) return a;
          const b = go(e.args[2] as Expr);
          if (!b.ok) return b;
          return a.type === b.type ? a : fail(`Both branches of if must have one type, not ${a.type} and ${b.type}.`, e.at);
        }
        const fn = FUNCTIONS.get(e.fn);
        if (!fn) return fail(`There is no function "${e.fn}". The functions are ${EXPR_FUNCTIONS.map((f) => f.name).join(", ")}.`, e.at);
        if (e.args.length < fn.min || e.args.length > fn.max)
          return fail(
            `${e.fn} takes ${fn.min === fn.max ? fn.min : `${fn.min} to ${fn.max}`} argument${fn.max === 1 ? "" : "s"}: ${fn.doc}.`,
            e.at,
          );
        for (const [i, a] of e.args.entries()) {
          const t = go(a);
          if (!t.ok) return t;
          if (t.type !== "number") return fail(`${e.fn} needs numbers, not a ${t.type}.`, a.at);
          if (fn.places && i === 1 && !(a.k === "num" && Number.isInteger(a.v) && a.v >= 0 && a.v <= 10))
            return fail(`The decimal places of ${e.fn} must be a whole number from 0 to 10, written as a number.`, a.at);
        }
        return { ok: true, type: "number" };
      }
    }
  }
  return go(expr);
}

/** Every name an expression reads. */
export function exprNames(expr: Expr): Set<string> {
  const out = new Set<string>();
  const walk = (e: Expr): void => {
    if (e.k === "var") out.add(e.name);
    else if (e.k === "neg" || e.k === "not") walk(e.x);
    else if (e.k === "bin") {
      walk(e.l);
      walk(e.r);
    } else if (e.k === "call") e.args.forEach(walk);
  };
  walk(expr);
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Evaluation                                                                                 */
/* ------------------------------------------------------------------------------------------ */

/**
 * Evaluates an expression with values from a Map, by name. Meant for checked expressions, but
 * safe on any: a type mismatch is an error result too. `budget.steps` is decremented, so the
 * outputs of one calculator can share a budget.
 */
export function evaluate(
  expr: Expr,
  values: ReadonlyMap<string, Value>,
  budget: { steps: number } = { steps: EXPR_LIMITS.steps },
): EvalResult {
  const num = (v: Value, where: number, what: string): number => {
    if (typeof v !== "number") throw new Stop(`${what} needs a number.`, where);
    return v;
  };
  const bool = (v: Value, where: number, what: string): boolean => {
    if (typeof v !== "boolean") throw new Stop(`${what} needs a true/false value.`, where);
    return v;
  };
  const finite = (v: number, where: number, what: string): number => {
    if (!Number.isFinite(v)) throw new Stop(Number.isNaN(v) ? `${what} is not a real number.` : `${what} is too large.`, where);
    return v === 0 ? 0 : v; // never -0
  };
  function go(e: Expr): Value {
    if (--budget.steps < 0) throw new Stop(`The calculation takes more than ${EXPR_LIMITS.steps} steps.`, e.at);
    switch (e.k) {
      case "num":
      case "str":
      case "bool":
        return e.v;
      case "var": {
        const v = values.get(e.name);
        if (v === undefined) throw new Stop(`"${e.name}" has no value.`, e.at);
        return v;
      }
      case "neg":
        return finite(-num(go(e.x), e.at, '"-"'), e.at, "The result");
      case "not":
        return !bool(go(e.x), e.at, '"not"');
      case "bin": {
        if (e.op === "and" || e.op === "or") {
          const l = bool(go(e.l), e.at, `"${e.op}"`);
          if (e.op === "and" ? !l : l) return l; // short-circuit: the right side is not evaluated
          return bool(go(e.r), e.at, `"${e.op}"`);
        }
        const l = go(e.l);
        const r = go(e.r);
        if (e.op === "==" || e.op === "!=") {
          if (typeof l !== typeof r) throw new Stop(`"${e.op}" compares values of one type.`, e.at);
          return e.op === "==" ? l === r : l !== r;
        }
        const a = num(l, e.at, `"${e.op}"`);
        const b = num(r, e.at, `"${e.op}"`);
        switch (e.op) {
          case "<":
            return a < b;
          case "<=":
            return a <= b;
          case ">":
            return a > b;
          case ">=":
            return a >= b;
          case "+":
            return finite(a + b, e.at, "The sum");
          case "-":
            return finite(a - b, e.at, "The difference");
          case "*":
            return finite(a * b, e.at, "The product");
          case "/":
            if (b === 0) throw new Stop("Division by zero.", e.at);
            return finite(a / b, e.at, "The quotient");
          case "%":
            if (b === 0) throw new Stop("The remainder of a division by zero.", e.at);
            return finite(a % b, e.at, "The remainder");
          case "^":
            return finite(a ** b, e.at, "The power");
        }
        throw new Stop(`Unknown operator "${String(e.op)}".`, e.at);
      }
      case "call": {
        if (e.fn === "if") {
          if (e.args.length !== 3) throw new Stop("if takes 3 arguments.", e.at);
          const c = bool(go(e.args[0] as Expr), e.at, "The condition of if");
          return go((c ? e.args[1] : e.args[2]) as Expr); // only the branch taken is evaluated
        }
        const fn = FUNCTIONS.get(e.fn);
        if (!fn || e.args.length < fn.min || e.args.length > fn.max)
          throw new Stop(`There is no function "${e.fn}" with these arguments.`, e.at);
        const args = e.args.map((a) => num(go(a), a.at, e.fn));
        if (fn.places && args.length > 1 && !(Number.isInteger(args[1]) && (args[1] as number) >= 0 && (args[1] as number) <= 10))
          throw new Stop(`The decimal places of ${e.fn} must be a whole number from 0 to 10.`, e.at);
        const out = fn.apply(args);
        if (typeof out === "string") throw new Stop(out, e.at);
        return finite(out, e.at, `The result of ${e.fn}`);
      }
    }
  }
  try {
    return { ok: true, value: go(expr) };
  } catch (e) {
    if (e instanceof Stop) return { ok: false, error: e.error, at: e.at };
    return { ok: false, error: "The calculation failed.", at: expr.at };
  }
}

/** Parses, checks, and evaluates one formula against named values: for tests and one-off use. */
export function runExpr(source: string, values: Readonly<Record<string, Value>> = {}): EvalResult {
  const parsed = parseExpr(source);
  if (!parsed.ok) return parsed;
  const scope = new Map<string, ExprType>();
  const vals = new Map<string, Value>();
  for (const [k, v] of Object.entries(values)) {
    scope.set(k, typeof v as ExprType);
    vals.set(k, v);
  }
  const checked = checkExpr(parsed.expr, scope);
  if (!checked.ok) return checked;
  return evaluate(parsed.expr, vals);
}

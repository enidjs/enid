/**
 * Calculators (BUILD_PLAN M3-4): the tool schema, formulas checked against inputs and earlier
 * outputs, test vectors, visitor input, formatting, the view from a query string, and pages.
 * Run: tsx src/tools.test.ts
 */
import assert from "node:assert/strict";
import {
  buildTools,
  calculatorParam,
  calculatorRefs,
  calculatorView,
  compileTool,
  formatOutput,
  missingTools,
  parseToolInput,
  runTool,
  type CompiledTool,
} from "./tools";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const loan = {
  title: "Loan payment",
  inputs: {
    amount: { type: "number", label: "Amount", min: 1000, max: 2_000_000, default: 250_000, prefix: "$" },
    rate: { type: "number", label: "Rate", min: 0.1, max: 20, step: 0.01, default: 6.5, suffix: "%" },
    years: {
      type: "enum",
      label: "Term",
      options: [
        { value: "15", label: "15 years" },
        { value: "30", label: "30 years" },
      ],
      default: "30",
    },
    insured: { type: "boolean", label: "Add insurance" },
  },
  outputs: [
    { name: "months", label: "Payments", formula: 'if(years == "15", 180, 360)', hidden: true },
    { name: "r", label: "Monthly rate", formula: "rate / 100 / 12", hidden: true },
    {
      name: "payment",
      label: "Monthly payment",
      formula: "round(amount * r / (1 - (1 + r) ^ -months), 2) + if(insured, 25, 0)",
      format: { style: "currency", currency: "USD" },
    },
    { name: "total", label: "Total paid", formula: "payment * months", format: { style: "currency", currency: "USD", places: 0 } },
    { name: "big", label: "Large loan", formula: "amount > 500000" },
  ],
  tests: [
    { name: "30 years", inputs: { amount: 200_000, rate: 6.5, years: "30" }, expect: { payment: 1264.14, total: 455_090, big: false } },
    { name: "15 years insured", inputs: { amount: 200_000, rate: 6.5, years: "15", insured: true }, expect: { payment: 1767.21 } },
  ],
};
const compiled = () => {
  const c = compileTool("tool:loan", loan);
  assert.deepEqual(c.findings, []);
  return c.tool as CompiledTool;
};
const codes = (data: unknown) => compileTool("tool:x", data).findings.map((f) => f.code);
const messages = (data: unknown) => compileTool("tool:x", data).findings.map((f) => f.message);
const withOutputs = (outputs: unknown[], tests: unknown[] = [{ inputs: { a: 1 }, expect: { y: 1 } }]) => ({
  inputs: { a: { type: "number", label: "A" } },
  outputs,
  tests,
});

test("a calculator compiles, runs, and passes its test vectors", () => {
  const tool = compiled();
  const run = runTool(
    tool,
    new Map<string, string | number | boolean>([
      ["amount", 300_000],
      ["rate", 7],
      ["years", "30"],
      ["insured", false],
    ]),
  );
  assert.ok(run.ok);
  const out = Object.fromEntries(run.outputs.map((o) => [o.name, [o.display, o.hidden]]));
  assert.deepEqual(out, {
    months: ["360", true],
    r: ["0.01", true],
    payment: ["$1,995.91", false],
    total: ["$718,528", false],
    big: ["No", false],
  });
});

test("formulas are checked against the inputs and the outputs above them, with the place of the error", () => {
  assert.match(
    messages(withOutputs([{ name: "y", label: "Y", formula: "a +" }]))[0] ?? "",
    /output "y", at character 4 of its formula: Expected a number/,
  );
  assert.match(messages(withOutputs([{ name: "y", label: "Y", formula: "a + later" }]))[0] ?? "", /Unknown name "later"/);
  assert.match(
    messages(
      withOutputs([
        { name: "y", label: "Y", formula: "z" },
        { name: "z", label: "Z", formula: "1" },
      ]),
    )[0] ?? "",
    /Unknown name "z"\. Use an input, or an output defined above this one/,
    "outputs only see the ones above: no cycles",
  );
  assert.deepEqual(codes(withOutputs([{ name: "y", label: "Y", formula: 'a + "1"' }])), ["tool.formula"]);
  assert.match(
    messages(withOutputs([{ name: "a", label: "Y", formula: "1" }]))[0] ?? "",
    /an input or an output above already has this name/,
  );
  assert.match(
    messages(withOutputs([{ name: "y", label: "Y", formula: "a > 1", format: { style: "currency" } }]))[0] ?? "",
    /is true\/false, so it takes no number format/,
  );
  assert.match(messages(withOutputs([{ name: "y", label: "Y", formula: "a", hidden: true }]))[0] ?? "", /shows no output/);
});

test("schema: names, limits, defaults, options, and no unknown keys", () => {
  assert.deepEqual(codes({ ...loan, html: "<b>" }), ["tool.invalid"]);
  assert.deepEqual(codes({ ...loan, tests: [] }), ["tool.invalid"], "at least one test vector");
  assert.deepEqual(codes({ ...loan, inputs: {} }), ["tool.invalid"]);
  assert.match(
    messages({ ...loan, inputs: { ...loan.inputs, round: { type: "number", label: "R" } } })[0] ?? "",
    /word of the formula language/,
  );
  assert.match(messages({ ...loan, inputs: { ...loan.inputs, If: { type: "number", label: "R" } } })[0] ?? "", /lowercase/);
  assert.match(
    messages({ ...loan, inputs: { ...loan.inputs, amount: { type: "number", label: "A", min: 5, max: 1 } } })[0] ?? "",
    /min is above max/,
  );
  assert.match(
    messages({ ...loan, inputs: { ...loan.inputs, amount: { type: "number", label: "A", max: 10, default: 50 } } })[0] ?? "",
    /default 50 is not allowed: Enter 10 or less/,
  );
  assert.match(
    messages({
      ...loan,
      inputs: { ...loan.inputs, years: { type: "enum", label: "T", options: [{ value: "15", label: "15" }], default: "30" } },
    })[0] ?? "",
    /default "30" is not one of the options/,
  );
  assert.deepEqual(codes({ ...loan, outputs: [{ ...loan.outputs[0], formula: "x".repeat(2001) }] }), ["tool.invalid"]);
});

test("test vectors: a wrong result, a failing step, an unknown input or output, and an input out of range are findings", () => {
  const vector = (t: unknown) => messages({ ...loan, tests: [t] });
  assert.match(
    vector({ name: "off", inputs: { amount: 200_000, rate: 6.5 }, expect: { payment: 1264.15 } })[0] ?? "",
    /test "off": "payment" is 1264\.14, expected 1264\.15\. Fix the formula, or the test/,
  );
  assert.deepEqual(vector({ inputs: { amount: 200_000 }, expect: { payment: 1264.141 } }), [], "compared at the output's places (2)");
  assert.match(vector({ inputs: {}, expect: { nope: 1 } })[0] ?? "", /expects "nope", which is not an output/);
  assert.match(vector({ inputs: { amonut: 1 }, expect: { payment: 1 } })[0] ?? "", /there is no input "amonut"/);
  assert.match(vector({ inputs: { amount: 5 }, expect: { payment: 1 } })[0] ?? "", /input "amount": Enter 1,000 or more/);
  assert.match(vector({ inputs: { years: "20" }, expect: { payment: 1 } })[0] ?? "", /input "years": Choose one of the options/);
  assert.match(
    messages(withOutputs([{ name: "y", label: "Y", formula: "1 / (a - 1)" }], [{ inputs: { a: 1 }, expect: { y: 1 } }]))[0] ?? "",
    /test 1: output "y" fails: Division by zero/,
  );
  assert.deepEqual(vector({ inputs: { amount: 600_000 }, expect: { big: true } }), []);
  assert.match(vector({ inputs: { amount: 600_000 }, expect: { big: "yes" } })[0] ?? "", /"big" is true, expected "yes"/);
});

test("visitor input: numbers with separators, ranges, whole numbers, options, boxes, and defaults", () => {
  const num = { type: "number" as const, label: "N", min: 0, max: 1_000_000 };
  assert.deepEqual(parseToolInput(num, "1,250.50"), { ok: true, value: 1250.5 });
  assert.deepEqual(parseToolInput(num, "$1,250"), { ok: true, value: 1250 });
  assert.deepEqual(parseToolInput(num, " 42 "), { ok: true, value: 42 });
  for (const bad of ["1,25", "12a", "1e5", "0x10", "Infinity", "NaN", "--1", "1.2.3", "１２"])
    assert.equal(parseToolInput(num, bad).ok, false, bad);
  assert.deepEqual(parseToolInput(num, "-1"), { ok: false, error: "Enter 0 or more." });
  assert.deepEqual(parseToolInput(num, "2000000"), { ok: false, error: "Enter 1,000,000 or less." });
  assert.deepEqual(parseToolInput({ ...num, integer: true }, "1.5"), { ok: false, error: "Enter a whole number." });
  assert.deepEqual(parseToolInput(num, ""), { ok: false, error: "Enter a number." });
  assert.deepEqual(parseToolInput({ ...num, default: 7 }, ""), { ok: true, value: 7 });
  const choice = { type: "enum" as const, label: "C", options: [{ value: "a", label: "A" }] };
  assert.deepEqual(parseToolInput(choice, "a"), { ok: true, value: "a" });
  assert.equal(parseToolInput(choice, "constructor").ok, false);
  const box = { type: "boolean" as const, label: "B" };
  assert.deepEqual(
    [parseToolInput(box, "on"), parseToolInput(box, undefined)],
    [
      { ok: true, value: true },
      { ok: true, value: false },
    ],
  );
});

test("formatting is fixed to en-US: currency, percent, numbers, yes/no, and text", () => {
  assert.equal(formatOutput(1234.5, { style: "currency", currency: "USD" }), "$1,234.50");
  assert.equal(formatOutput(1234.5, { style: "currency", currency: "EUR", places: 0 }), "€1,235");
  assert.equal(formatOutput(0.0525, { style: "percent" }), "5.25%");
  assert.equal(formatOutput(0.05, { style: "percent" }), "5%");
  assert.equal(formatOutput(1234.5678), "1,234.57");
  assert.equal(formatOutput(true), "Yes");
  assert.equal(formatOutput("Pro"), "Pro");
});

test("the view from a query string: defaults compute at once; errors appear once the visitor submits", () => {
  const tool = compiled();
  const p = (name: string) => calculatorParam("tool:loan", name);
  const fresh = calculatorView(tool, () => undefined);
  assert.deepEqual(
    fresh.inputs.map((i) => [i.param, i.value, i.error]),
    [
      ["tool:loan.amount", "250000", undefined],
      ["tool:loan.rate", "6.5", undefined],
      ["tool:loan.years", "30", undefined],
      ["tool:loan.insured", "", undefined],
    ],
  );
  assert.deepEqual(
    fresh.results?.map((r) => [r.name, r.display]),
    [
      ["payment", "$1,580.17"],
      ["total", "$568,861"],
      ["big", "No"],
    ],
    "hidden steps are not shown",
  );
  const q = new Map([
    [p("amount"), "200,000"],
    [p("rate"), "6.5"],
    [p("years"), "15"],
    [p("insured"), "on"],
  ]);
  assert.equal(calculatorView(tool, (k) => q.get(k)).results?.[0]?.display, "$1,767.21");
  q.delete(p("insured"));
  assert.equal(calculatorView(tool, (k) => q.get(k)).results?.[0]?.display, "$1,742.21", "an unticked box is absent, so false");
  q.set(p("amount"), "lots");
  const bad = calculatorView(tool, (k) => q.get(k));
  assert.equal(bad.results, null);
  assert.equal(bad.inputs[0]?.error, "Enter a number, like 1250 or 1,250.50.");
  assert.equal(bad.inputs[0]?.value, "lots", "what the visitor typed is kept");
  assert.equal(
    calculatorView(tool, (k) => (k === p("amount") ? "x".repeat(5000) : undefined)).inputs[0]?.value.length,
    64,
    "long input is cut",
  );
});

test("a version's calculators are built together; pages that place a missing one are findings", () => {
  const set = buildTools([
    { id: "tool:loan", type: "tool", data: loan },
    { id: "tool:bad", type: "tool", data: { ...loan, tests: [{ inputs: {}, expect: { payment: 1 } }] } },
    { id: "home", type: "page", data: {} },
  ]);
  assert.deepEqual([...set.tools.keys()], ["tool:loan"]);
  assert.deepEqual(
    set.findings.map((f) => [f.nodeId, f.code]),
    [["tool:bad", "tool.test"]],
  );
  const slots = {
    main: [
      {
        id: "box",
        component: "box@1",
        props: {},
        slots: { children: [{ id: "c1", component: "calculator@1", props: { tool: "tool:nope" } }] },
      },
    ],
  };
  assert.deepEqual(calculatorRefs(slots), [{ instanceId: "c1", toolId: "tool:nope" }]);
  assert.deepEqual(
    missingTools("home", slots, set.tools).map((f) => [f.code, f.instanceId]),
    [["tool.unknown", "c1"]],
  );
  assert.deepEqual(missingTools("home", { main: [{ id: "c2", component: "calculator@1", props: { tool: "tool:loan" } }] }, set.tools), []);
});

console.log(`\n${passed} tests passed`);

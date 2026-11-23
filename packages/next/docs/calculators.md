# Calculators

A calculator is a `tool` node: typed inputs, outputs computed by formulas, and test vectors. It runs on the server from a plain HTML form, so it works without JavaScript, and its results have a URL you can share.

## A calculator

```json
{
  "title": "Loan payment",
  "inputs": {
    "amount": { "type": "number", "label": "Amount", "min": 1000, "max": 2000000, "default": 250000, "prefix": "$" },
    "rate": { "type": "number", "label": "Rate", "min": 0.1, "max": 20, "step": 0.01, "default": 6.5, "suffix": "%" },
    "years": {
      "type": "enum",
      "label": "Term",
      "options": [{ "value": "15", "label": "15 years" }, { "value": "30", "label": "30 years" }],
      "default": "30"
    }
  },
  "outputs": [
    { "name": "months", "label": "Payments", "formula": "if(years == \"15\", 180, 360)", "hidden": true },
    { "name": "r", "label": "Monthly rate", "formula": "rate / 100 / 12", "hidden": true },
    {
      "name": "payment",
      "label": "Monthly payment",
      "formula": "round(amount * r / (1 - (1 + r) ^ -months), 2)",
      "format": { "style": "currency", "currency": "USD" }
    }
  ],
  "tests": [{ "name": "30 years", "inputs": { "amount": 200000, "rate": 6.5, "years": "30" }, "expect": { "payment": 1264.14 } }]
}
```

- **Inputs** (1 to 16), by name. `number` takes `min`, `max`, `step`, `integer`, `default`, and a `prefix` or `suffix` shown beside the box. `enum` takes `options` and a `default` value. `boolean` is a checkbox. Every input has a `label` and may have `help`.
- **Outputs** (1 to 16), in order. Each has a `name`, a `label`, and a `formula` that may use the inputs and the outputs above it. `hidden: true` makes it a step of the calculation: computed and tested, not shown.
- **Format**, for a number output: `style` is `number`, `currency` (with an ISO `currency` code), or `percent` (0.05 shows as 5%). `places` sets the decimal places shown (default 2). Results are formatted in US English.
- **Names** are lowercase letters, digits, and `_`, and cannot be a word of the formula language (`and`, `or`, `not`, `true`, `false`, `if`, or a function name).
- `title`, `description`, and `submitLabel` (default "Calculate") are optional.

Placing a calculator on a page is `calculator@1` with the node's id: `{ "component": "calculator@1", "props": { "tool": "tool:loan" } }`.

## Formulas

Formulas are written like a spreadsheet's:

| Kind | Syntax |
|---|---|
| Numbers | `12`, `0.5`, `1.5e3` |
| Text | `"pro"` (double quotes; `\"` and `\\` inside) |
| True and false | `true`, `false` |
| Arithmetic | `+`, `-`, `*`, `/`, `%` (remainder), `^` (power, right to left: `-2 ^ 2` is -4) |
| Comparison | `==`, `!=`, `<`, `<=`, `>`, `>=` (one at a time: write `a < b and b < c`) |
| Logic | `and`, `or`, `not` |
| Choice | `if(condition, then, otherwise)`; only the branch taken is computed |

Functions:

| Function | Gives |
|---|---|
| `abs(x)` | x without its sign |
| `min(a, b, ...)`, `max(a, b, ...)` | the smallest, the largest |
| `clamp(x, low, high)` | x kept between low and high |
| `round(x, places)` | x rounded half away from zero, to 0–10 places (default 0); `round(1.005, 2)` is 1.01 |
| `floor(x, places)`, `ceil(x, places)` | x rounded down, or up |
| `sqrt(x)` | the square root, for x at least 0 |
| `ln(x)`, `exp(x)` | the natural logarithm, for x above 0; e to the power x |

- Each value is a number, text, or true/false, and types are checked when the calculator is saved: `amount + "1"` is refused then, not when a visitor uses it. An `enum` input is text; compare it with `==`.
- Numbers are 64-bit floating point, as in JavaScript: `0.1 + 0.2 == 0.3` is false. Round money with `round(x, 2)` where you show it.
- Division by zero, a result too large, or the square root of a negative is an error. A visitor sees "These values cannot be calculated" rather than a wrong number.
- There is nothing else: no property access, indexing, assignment, loops, or calls to JavaScript. A formula has at most 2000 characters and 500 parts, nests at most 40 levels, and runs at most 10,000 steps.

Errors say where and what to write instead. For `round(amout * r, 2)`: `output "payment", at character 7 of its formula: Unknown name "amout". Use an input, or an output defined above this one.`

## Test vectors

Every calculator has at least one test: inputs and the outputs it expects. Inputs are checked like a visitor's (within `min` and `max`, an option of the enum), and missing ones take their default. Number outputs are compared at their decimal places.

A calculator whose formula does not check, or whose test does not give what it expects, is refused when it is proposed, with the actual value. So is a change that breaks a test, or deleting a calculator that a page places. The same check runs before a version is rolled back to or previewed. A calculator is rung 3: a change to it always needs an owner's or admin's approval.

## What visitors see

The form submits to the page it is on, with each input as a query parameter named `<tool id>.<input>`, for example `/loan?tool:loan.amount=200000&tool:loan.rate=6.5&tool:loan.years=15`. When every input has a value (entered or its default), the results are shown, so a calculator with defaults shows a result at once. A wrong input shows what to enter beside it, and no result. Numbers may be typed with thousands separators (`200,000`).

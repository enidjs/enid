# Budgets and costs

Everything a run uses is recorded in the cost ledger, and anything that costs money is charged to a budget first. Budgets are hard: when one is spent, the run stops.

## Runs and scopes

A **run** is one scheduled task run, one delivery attempt, or one agent run. Each has a meter. Its time and the bytes it sends and receives through the [egress guard](configuration.md#outbound-requests) are recorded in the ledger. The fees it pays to outside services are charged before it pays them:

```ts
deliveries: {
  "lead.sms": {
    collections: ["leads"],
    deliver: async ({ record, meter, fetch, signal }) => {
      await meter.charge(0.0079); // the SMS provider's fee, before sending
      await fetch({ url: "https://api.sms.example/messages", method: "POST", body: JSON.stringify({ to: record?.fields.phone }), signal });
    },
  },
},
```

A run's spending is charged to two **scopes**: `project`, and the run's own (`task:<name>`, `delivery:<kind>`, or `agent:<id>`).

- Nothing that costs money runs until `project` has a day or month limit (deny by default).
- A run's own scope is capped only if it has a limit of its own.
- A charge of zero needs no budget, so routine work with no prices set never does. Its quantities are still recorded.

## Limits

An owner sets limits per scope and period:

| Period | What it limits |
|---|---|
| `hour` | Spending per UTC hour. A hard cap, for an agent that runs often (events). |
| `day` | Spending per UTC day. A hard cap. |
| `month` | Spending per UTC month. A hard cap. Each charge goes to the day and the month together, or to neither. |
| `run` | The most one run in the scope may spend. A run estimated above it waits for approval (below). |

```bash
npx enid budget set project month 20
npx enid budget set project day 2
npx enid budget set delivery:lead.sms day 1
npx enid budget set task:report.weekly run 0.5
npx enid budget
```

- **Who may set a limit:** an owner or admin who signed in recently (step-up). It is `policy.manage` on a security-class decision. Editors, viewers, agents, and outside callers are refused; a budget comes from the owner, never from an agent.
- **Every change is audited:** who set which limit, recorded in the same transaction. With PostgreSQL, the database writes that audit entry.
- **A new limit applies at once,** to today's and this month's periods. A lower limit never goes below what is already spent, so it stops spending now.
- **The app cannot set or raise a limit by itself.** It can open a period only with the owner's limit, and it can record spending only up to that limit.
- **Limits are not deleted.** To lift a cap, set a higher one.

## When a budget is spent

- `meter.charge(usd)` refuses and throws `BudgetStoppedError`. Nothing is charged.
- Time and bytes that were already used are still recorded in the ledger, because they happened. If a budget refuses them, the run is stopped. The overshoot is at most that one entry.
- A stopped run stays stopped: its `signal` is aborted, every later `charge` throws, and every outbound request is refused with `EgressError` code `budget_stopped`.
- Every refusal says which budget is spent, and the command that raises it.

| Run | Recorded as |
|---|---|
| A scheduled task run | `budget_stopped` |
| A delivery attempt | A failed attempt, retried later with the usual backoff, so the lead is not lost |
| An agent run | It waits, and tries again after an hour and early the next day (UTC). Then `status: "budget_stopped"`. A run that reaches its own `run` limit ends at once |

## Estimates and approval

A scheduled task may say what a run will cost:

```ts
schedules: {
  "report.weekly": { cron: "0 9 * * 1", estimateUsd: 3, run: async ({ meter, fetch }) => { /* … */ } },
},
```

When the estimate is above the task's run limit (the lower of the `project` and `task:<name>` run limits), the slot does not run. It waits as `waiting_approval`, with its estimate:

```bash
npx enid runs --status waiting_approval
npx enid runs approve <run id>
npx enid runs cancel <run id>
```

- **Approved:** the run starts on the next tick. The approved estimate is its limit: if it would spend more, it is stopped.
- **Cancelled:** the run never runs.
- **Who decides:** the same people who may set a limit (owner or admin, with step-up). Each decision is audited.
- Each slot waits on its own: a later slot of the same task also waits.

## Prices

Quantities are always recorded. Their cost is 0 unless the app prices them:

```ts
createEnidApp({ prices: { computeMsUsd: 0.0000002, egressGbUsd: 0.09, storageGbUsd: 0.023 } });
```

| Price | Per |
|---|---|
| `computeMsUsd` | Millisecond of a run's time. |
| `egressGbUsd` | Gigabyte sent or received through the egress guard. |
| `storageGbUsd` | Gigabyte uploaded. It is charged when the file is stored. An upload a budget refuses is not stored (402). |

Model tokens are charged the same way, through the ModelGateway, when it arrives.

## Reading it

- `GET /_enid/api/budgets` lists the limits and today's and this month's periods, with what each has spent.
- `GET /_enid/api/runs` lists scheduled runs, with their estimates, their costs, and who decided them.
- Both need `analytics.read`, which every role has. See the [operator API](operator-api.md).

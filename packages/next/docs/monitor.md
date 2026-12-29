# Monitoring

The API Monitor and the SEO scanner check the published site on a schedule, with no model and no tokens. Each run is recorded with what failed and what to fix.

## The API Monitor

Every 15 minutes (`enid.monitor`) the API Monitor checks the published version:

| Check | What fails it |
|---|---|
| Pages | A component tree that no longer compiles against this deployment, a component version the deployment lacks, props that no longer validate, a route to a missing page, a redirect that leads nowhere on the site, a page that throws while rendering (each page is rendered in process). |
| Calculators | A formula that no longer compiles, or a test vector whose result is not the expected one. |
| Forms | A dry run of each form, on the path its answers take: a missing collection, a step that refuses every valid answer, a loop or a branch to nowhere, personal fields with no records key, no record storage, a frozen project. A dry run stores no record, queues no delivery, and keeps no draft. |
| Actions | Contract tests from the input schema (below); a call with the action's `monitor.input`, when it declares one; its objectives against the last 24 hours of calls. |

## The SEO scanner

Every day at 06:00 UTC (`enid.seo`) the SEO scanner checks each page that is not `noindex`:

- a title of 10 to 60 characters, and a description (`seo.description`) of 50 to 160;
- no title or description shared with another page;
- valid `seo` data, with a canonical that is a page of the site;
- internal links (`href` values starting with `/`) that lead to a page or a redirect;
- images with alt text.

## Action contracts

An action exposed beyond `private` must declare an output schema and service objectives. `enid generate` and the app refuse one that does not, with what to add. One exposed to `anonymous` also [says what data it handles](actions.md#open-an-action-to-anyone):

```ts
export const hours = defineAction({
  id: "site.hours",
  description: "Opening hours",
  input: z.object({ day: z.enum(["mon", "tue", "wed", "thu", "fri"]) }).strict(),
  output: z.object({ open: z.string() }).strict(),
  requires: "graph.read",
  expose: "anonymous",
  dataClasses: ["public"],
  objectives: { p95Ms: 200, errorRate: 0.01 }, // 95% of calls within 200 ms; at most 1% fail
  monitor: { input: { day: "mon" } },           // the API Monitor calls it with this
  run: ({ input }) => ({ open: "9-5" }),
});
```

- The output is checked against its schema on every call.
- `monitor.input` must pass the input schema. Give it only to actions that are safe to call every 15 minutes. The monitor calls the action directly, as the system.
- **Contract tests** are generated from the input schema, and the monitor runs them on every run. A value that is not an object, an unknown key, each required field missing, and each field given a value of the wrong type must all be refused; the monitor input must be accepted. A schema that accepts any of the others fails, which usually means it is not `.strict()`, or a field coerces.
- **Telemetry:** every call that runs is counted per action per hour: calls, failures, latency, and cost. A failure is a call that throws, breaks its output schema, or ends in a 5xx error. A call refused before it ran (bad input, no permission) is not a failure. An objective is judged once an action has 20 calls in the last 24 hours.

## Reading it

```bash
npx enid monitor                 # recent runs, with every failure and what to fix
npx enid monitor run             # run both now (exits 1 if anything failed)
npx enid metrics --hours 168     # per-action calls, errors, p95, and cost
```

- **Over HTTP:** `GET /_enid/api/checks` lists runs, `POST /_enid/api/checks/run` runs both now, and `GET /_enid/api/actions/metrics` gives the per-action numbers. `GET /_enid/api/checks/forms` dry-runs every published form and records nothing (no record, delivery, draft, email, or run), for a host's check after it updates a site. See the [operator API](operator-api.md).
- **Who may:** reading needs `analytics.read`. Running the checks now needs `data.write`, because it calls monitored actions, and it is audited.
- Each week's checks are summed up in the [weekly report](report.md).
- **Names reserved:** `enid.monitor`, `enid.seo`, and `enid.report` are the framework's own schedules. An app's schedules may not use the `enid.` prefix.

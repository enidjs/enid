# Weekly report

Every Monday at 07:00 UTC (`enid.report`) the app builds a report on the week that just ended, Monday to Monday UTC, and keeps it. A stored week does not change later. It is deterministic: no model, no tokens.

```bash
npx enid report                      # the latest stored week, as Markdown
npx enid report --week 2026-11-16    # a stored week (named by its Monday)
npx enid report --preview            # last week, built now from the live data (not stored)
npx enid report --json               # the data instead of Markdown
```

## What it says

| Section | From |
|---|---|
| Checks | The [API Monitor's and SEO scanner's](monitor.md) runs: how many, the problems found during the week, those fixed by its end, and those still open. |
| Changes | Each publish to production and each rollback: what it was (its intent, rung, and risk class), who published it, whether it was later rolled back, and what followed it. |
| Leads | Form submissions per collection. Counts only, never their contents. |
| Agent visitors | Visits to the [front door](front-door.md) by surface, how many questions were answered, and the questions the site did not answer. Questions are stored redacted. |
| Spend | What the week cost, by scope, with model tokens in and out, and the open budget periods against their limits. See [Budgets](budgets.md). |
| Actions | Each action's calls, error rate, and p95 latency over the week, against its objectives. |

**What followed a change.** The report shows:
- the monitor failures that first appeared after it, and those that cleared;
- the error rate and p95 latency of all actions in the 24 hours before and after.

That is correlation, not proof. The evidence and measured outcome of each change come later.

Text from the site (an intent, a check's message) goes into the Markdown as data: characters that would start Markdown or HTML are escaped.

## Over HTTP

- `GET /_enid/api/reports` lists the stored weeks.
- `GET /_enid/api/reports/<week>` returns a stored week; add `?format=md` for Markdown.
- `GET /_enid/api/reports/preview?week=<week>` builds any week now, from the live data, without storing it.
- All of them need `analytics.read`. See the [operator API](operator-api.md).

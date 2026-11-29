# A runaway agent

Use this when an agent spends more than expected, runs in a loop, proposes changes it should not, or acts on text it read from outside (a lead, an imported page). Agents are bounded by design: every model call reserves its worst case from the run's budgets first, and stops when one is spent. A run that read untrusted content may not call out or use a secret. This runbook is for when you want them stopped now.

## 1. Stop every agent of the site

Sign in with `--scope policy.manage` ([README.md](README.md#conventions)), then:

```bash
enid stop-agents
```

Every agent run of the project stops at its next turn or tool call, with the status `stopped`, and no new one starts. Nothing else changes: the site serves, and people can still publish. If an agent's change sets are the problem, freeze as well (`enid freeze`; see [compromised-site.md](compromised-site.md#2-roll-back-what-the-intruder-published) for what to roll back first).

## 2. See what ran, and what it cost

```bash
enid runs --limit 20
enid budget
enid metrics --hours 24
```

`enid runs` lists scheduled runs newest first, with their estimates and costs. `enid budget` shows each limit, and what today's and this month's periods have spent. A run waiting for approval can be refused:

```bash
enid runs cancel <run id>
```

Change sets an agent proposed wait for approval unless the policy allows them. Refuse the ones you do not want with `enid reject <change set> --reason "..."`.

## 3. Budgets

Lowering a limit needs step-up (`enid budget set project month 5`), which no token has. On a token-only beta site, `enid budget set` is refused, so `enid stop-agents` is the switch. The spend is bounded by the limits already set, and the gateway refuses a call it cannot reserve.

For a hard stop on the site's model spend, remove its model key: take `ENID_ANTHROPIC_API_KEY` out of the site's secrets (on a starter site, out of `.env`) and recreate its containers ([secret-rotation.md](secret-rotation.md#recreating-a-sites-containers)). Every model call is then refused at the gateway.

## 4. Resume

`enid resume-agents` needs step-up, like unfreezing, so a token-only site cannot resume from the CLI ([compromised-site.md](compromised-site.md#known-gap-lifting-a-freeze)). Before agents run again, find why the agent ran away (its run in `enid runs`, and the audit log's entries with that `run_id`), and fix that: the agent's policy, its budget, or the source of the text it acted on.

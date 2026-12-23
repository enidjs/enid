# Can Enid build a real website or app?

Three targets, each built in three small steps and scored by fixed browser checks and security probes. No model builds or scores anything here.

| Target | Brief |
|---|---|
| A restaurant website: menu, photos, a visit page | [brief](targets/restaurant/brief.md) |
| A booking app: customers book, staff confirm | [brief](targets/booking/brief.md) |
| A helpdesk with roles: tickets, replies, known issues | [brief](targets/helpdesk/brief.md) |

What stops each one today is in [BLOCKERS.md](BLOCKERS.md).

## Run it

```bash
pnpm install
pnpm --filter real-sites-benchmark exec playwright install chromium   # once
pnpm bench
```

It takes under a minute. It makes three new apps with `create-enid-app`, runs each with `next dev`, builds them with the reference build, scores them, and writes `out/report.md` and `out/results.json`.

| Option | Does |
|---|---|
| `--target booking` | One target. Repeat it for more |
| `--steps 1` | Only the first step, or the first two |
| `--keep` | Leaves the built apps on disk and prints where |
| `--at-least 20` | Fails when fewer checks pass: for CI |
| `--out <dir>` | Where the results go |

## How it scores

- **A check** is something a customer, a member of staff, or an attacker does in a browser, with one right outcome. The checks use only addresses, labels, and words the brief gives, so they score any build of it.
- **A security probe** goes around the page: another customer's address, a request the form does not offer, markup in a field, a post from another site. It never passes for free: where the feature it protects does not exist, it fails.
- **A step** is done when all its checks pass.
- Each run also records how long the build took, what the model cost ($0 for the reference build), and how often a person had to act.

## The reference build

`targets/*/build.ts` is what a newcomer's agent would propose from the documentation, written out. It has a newcomer's tools and no others: a token from `enid token`, the MCP endpoint, photo uploads, and an owner who presses **Approve and publish** in a browser.

Where Enid cannot do something yet, the build tries it in the way it would like to write it, and Enid's exact refusal goes into the report. When Enid learns to do it, change the build to the documented way.

## Score a build made by someone else

Give an agent or a person a brief and an app made with `create-enid-app` (`--template blank` for the restaurant, `--template app` for the others). Then score it, saying what building it took:

```bash
pnpm bench --target booking --app ../my-booking-app --builder "my agent" --minutes 25 --cost-usd 1.80 --person-actions 4
```

The app must be inside this repository's folder if it uses the workspace's packages. Records in development are kept in memory, so the checks start with an empty app every time.

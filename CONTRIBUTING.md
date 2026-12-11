# Contributing to Enid

Enid is pre-release. Read these before changing anything:

- [`SPEC.md`](SPEC.md): what the framework does.
- [`SECURITY-MODEL.md`](SECURITY-MODEL.md): the threats and the rules that answer them.
- [`BUILD_PLAN.md`](BUILD_PLAN.md): the milestones. Work on the current one only.
- [`AGENTS.md`](AGENTS.md): the rules that must not be broken. They apply to people and coding
  agents alike.

Report security problems privately, as [`SECURITY.md`](SECURITY.md) describes, not in an issue.

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Finding something to work on

- Issues labelled `good first issue` are well scoped and touch no security-critical code;
  `help wanted` ones are larger. The first batch is drafted in
  [`docs/contributing/starter-issues.md`](docs/contributing/starter-issues.md), each with its
  files and its acceptance test.
- Open an issue with one of the forms (bug, feature, documentation) before a large change, so
  it can be agreed first. Work that belongs to a later milestone in `BUILD_PLAN.md` may be
  accepted and still wait.
- Labels are defined in [`.github/labels.yml`](.github/labels.yml): a kind (`bug`,
  `enhancement`, `documentation`), a package (`pkg: core`, `app: docs`, ...), and
  `security-critical` for anything on the list in `AGENTS.md`.

## Setup

You need Node.js 24 and pnpm 11 (`corepack enable` installs the version in `package.json`).

```bash
pnpm install
```

Install scripts are off by default. A dependency that needs one is reviewed and listed under
`allowBuilds` in `pnpm-workspace.yaml` (threat T-26).

## Checks

```bash
pnpm typecheck   # strict type check, all packages
```

```bash
pnpm lint        # includes the core import rule and the database-driver rule
```

```bash
pnpm test        # unit tests, schema invariants on embedded PostgreSQL, lint-rule tests
```

```bash
pnpm format:check   # Prettier; pnpm format fixes it
```

```bash
pnpm test:pg     # the database tests on real PostgreSQL 14+
```

```bash
pnpm test:security   # authorization matrix, cross-tenant, XSS, SSRF, injection corpora
```

`pnpm test:pg` starts a private PostgreSQL server in a temp folder (no TCP port) and deletes it
afterwards. Set `DATABASE_URL` to use an existing server instead, or `PG_BIN` if `initdb` is not
on your `PATH`. CI runs it against PostgreSQL 14 and 17.

Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm format:check` before you open a pull
request; CI runs the same and more.

## Pull requests

Fork the repository, push a branch to your fork, and open a pull request against `main`. The
pull-request template asks for the checks below.

**What CI does with your pull request.** Pull requests run every test in `ci.yml` on the
`pull_request` event: with no secrets and a read-only token, whether the branch is in a fork or
not. Nothing that calls a paid API, deploys, or publishes runs on a pull request: the agents
smoke test, the docs eval, the docs deploy, and the release run only on `main`, on a schedule,
or by a maintainer. `tools/workflows.test.mjs` (part of `pnpm test`) fails if a workflow breaks
these rules, so a change to `.github/workflows/` that would expose a secret to a pull request
cannot pass. A maintainer may need to approve the first CI run of a new contributor. Nothing is
merged automatically: every pull request gets a maintainer's review.

A change is done when it meets the definition of done in `BUILD_PLAN.md` §1:

1. Types strict, lint clean, tests written and passing.
2. Every new route is in the authorization matrix test.
3. Every new table has `org_id`, row-level security, and is in the cross-tenant test.
4. Every new input is parsed with a strict schema at the boundary.
5. Every new action writes an audit entry and takes an idempotency key.
6. Every new component prop is in the XSS corpus run.
7. Errors are written as fix instructions: what was expected, and what to change.
8. Docs updated in the same pull request.

Some paths need a code owner's review (see [`.github/CODEOWNERS`](.github/CODEOWNERS)). A change to
a security-critical file listed in `AGENTS.md` must add or update a test in the same pull
request. Never weaken or delete a security test to make a change pass.

**Migrations.** Add a new file, `packages/postgres/migrations/NNNN_name.sql`, with the next
number. Never edit one that has been merged: the runner refuses an applied migration whose
checksum changed.

From 0024, a migration only adds: no dropped, renamed or retyped table, column or function, no new
NOT NULL without a default, no dropped default, and no revoked grant. Redefining a view, function,
index, policy or constraint (dropped and made again in the same migration) is fine, and
`packages/postgres/test/additive.test.ts` checks the rest. A host migrates a site's database before
it moves the site to the new image, and can roll the image back, so the image before runs on the
new schema. To remove something, stop using it in one release and remove it in a later one, with
`-- contract: <what>, unused since <version>` on the line before the statement.

**Dependencies.** Do not add one to `core`. Elsewhere, prefer the standard library, and explain
any new dependency in the pull request.

**Dependency updates** come from [Renovate](https://docs.renovatebot.com), configured in
[`renovate.json`](renovate.json):

- Once a week (Monday, before 06:00 UTC), in grouped pull requests: one for every npm minor and
  patch update, one for the GitHub Actions, one for the container images, and one per major
  npm update, so each breaking change is reviewed on its own. Lock-file maintenance runs on the
  same schedule; a security advisory's fix comes at once.
- A release must be 14 days old first, the same rule as for pinning an action by hand.
- GitHub Actions stay pinned to a full commit SHA with the release tag in a comment, and
  container images stay pinned by digest (threat T-26).
- `packages/core` gets no updates: it must not gain dependencies (`AGENTS.md`), and its one
  dependency is updated by hand, with the owner's review.
- PostgreSQL and Node.js majors are never proposed: they are chosen, not updated.
- Every update goes through CI and a maintainer's review. None is merged automatically.

## Secret scanning

CI scans every commit for secrets with gitleaks (`.github/workflows/ci.yml`, job `secret scan`).
Before the repository is published, and whenever in doubt, a maintainer scans the whole
history, every commit on every branch and tag:

```bash
pnpm scan:history
```

It also fails if a file in [`tools/never-publish.txt`](tools/never-publish.txt) was ever
committed or is staged, or if any commit added a `.env` file. `pnpm test:secrets` proves the
scanners catch each of these in throwaway repositories. Reviewed false positives go in
`.gitleaksignore`, one exact finding per line, with the reason.

## Releases

Maintainers publish from GitHub Actions with provenance; [`RELEASING.md`](RELEASING.md) has the
procedure. `pnpm test` includes the release check, and `pnpm test:pack` installs the packages
from their tarballs into a fresh app, as npm users will get them.

## License

Enid is licensed under the [Apache License 2.0](LICENSE), pending legal review (SPEC D14). By
submitting a contribution you agree that it is licensed under the same terms, as section 5 of
the license describes.

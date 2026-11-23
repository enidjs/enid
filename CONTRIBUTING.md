# Contributing to Enid

Enid is pre-release. Read these before changing anything:

- [`SPEC.md`](SPEC.md): what the framework does.
- [`SECURITY-MODEL.md`](SECURITY-MODEL.md): the threats and the rules that answer them.
- [`BUILD_PLAN.md`](BUILD_PLAN.md): the milestones. Work on the current one only.
- [`AGENTS.md`](AGENTS.md): the rules that must not be broken. They apply to people and coding
  agents alike.

Report security problems privately, as [`SECURITY.md`](SECURITY.md) describes, not in an issue.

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
pnpm test:pg     # the database tests on real PostgreSQL 14+
```

`pnpm test:pg` starts a private PostgreSQL server in a temp folder (no TCP port) and deletes it
afterwards. Set `DATABASE_URL` to use an existing server instead, or `PG_BIN` if `initdb` is not
on your `PATH`. CI runs it against PostgreSQL 14 and 17.

## Pull requests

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

**Dependencies.** Do not add one to `core`. Elsewhere, prefer the standard library, and explain
any new dependency in the pull request.

## Releases

Maintainers publish from GitHub Actions with provenance; [`RELEASING.md`](RELEASING.md) has the
procedure. `pnpm test` includes the release check, and `pnpm test:pack` installs the packages
from their tarballs into a fresh app, as npm users will get them.

## License

Enid is licensed under the [Apache License 2.0](LICENSE), pending legal review (SPEC D14). By
submitting a contribution you agree that it is licensed under the same terms, as section 5 of
the license describes.

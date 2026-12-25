# Releasing

How the packages reach npm (BUILD_PLAN M2-9): with provenance, from GitHub Actions, through npm
trusted publishing, by maintainers whose accounts use two-factor authentication. The tools are
`tools/release-prepare.mjs`, `tools/release-check.mjs`, `tools/publish.mjs`,
`tools/pack-install.test.mjs`, and `.github/workflows/release.yml`; `tools/release.test.mjs` tests
the tools themselves.

Every directory in `packages/` is published, dependencies first: fifteen packages for 0.3.0, fourteen
under `@enidjs` and the unscoped `create-enid-app`.

Steps 1 and 2 happen once. Steps marked **(you)** need an account, a purchase, or a legal
decision, and are not automated.

## 1. Close open item O1: the name (you)

**Closed on 2026-12-04 by the owner.** The framework is Enid: the npm organization `enidjs`,
the GitHub organization `enidjs` with the repository `enidjs/enid` (public), and the docs at
`enidjs.org`. The hosted platform is Nidlo (`nidlo.io`). The ENID filings in class 42 by DLB
Designs remain a known risk, accepted by the owner pending counsel (O6). The record below is
kept for reference.

Checked on 2026-11-23, without accounts:

| What | Finding |
|---|---|
| npm scope | `@enidjs`: the npm organization `enidjs` was created on 2026-11-23. (`@enid` belongs to another account.) |
| npm `create-enid-app`, `enid` | Unclaimed. The first release claims `create-enid-app`. |
| GitHub | To create: the organization `enidjs` (free on 2026-11-23), with the repository `enidjs/enid`. `enid` is someone's personal account. |
| Domains | `enid.dev`, `enid.sh`, `enid.io`, `enid.ai` registered; `enid.app` parked on a marketplace; `enidjs.com`, `getenid.com`, `useenid.com` had no registration. |
| Trademark | Not cleared. Search the USPTO (and other markets you will sell in) in classes 9 and 42, ideally with counsel (open item O6). |

Then:

1. Done: the npm organization `enidjs`. Names live in `packages/core/src/constants.ts`; if
   one changes again, change it there and run `pnpm test`, which names every file that
   still disagrees.
2. Create the GitHub organization `enidjs` and the repository `enidjs/enid`, register the
   domain, and do the trademark search.
3. Consider claiming the unscoped npm name `enid` too, so `npx enid` can never fetch a
   stranger's package (the docs use `npx @enidjs/cli init` for this reason).
4. Change "O1: pending" to "O1: closed" at the top of `packages/core/src/constants.ts` (the
   publish check refuses until then) and update the O1 row in SPEC.md §18.

## 2. Accounts and settings (you)

- **npm:** every maintainer turns on two-factor authentication for authorization and writes.
  Add the maintainers to the npm organization.
- **GitHub:** require two-factor authentication in the organization. Protect `main` (CI must
  pass). Turn on private vulnerability reporting (Settings, Security). Create the environment
  `npm` with a required reviewer, and allow only tags `v*` to deploy to it. Create the
  environment `site-image` the same way, allowing tags `v*` and the branch `main` (the site
  image's workflow, [ops/site-image](ops/site-image/README.md)). In the organization's package
  settings, let members' workflows create packages.
- **Disclosure and conduct addresses:** SECURITY.md names `security@enidjs.org` and
  CODE_OF_CONDUCT.md names `conduct@enidjs.org`. Before the tag, set up the mailboxes (the owner
  uses an iCloud+ custom email domain) and send a test message to each.

## 3. Prepare the release

```bash
node tools/release-prepare.mjs --version 0.3.0 --repo enidjs/enid --homepage https://enidjs.org
```

This sets the version on every package, makes them publishable, and names the repository
exactly (npm provenance requires the match). Add the version's entry to [CHANGELOG.md](CHANGELOG.md)
(what changed, and what an existing app must do to upgrade). Check it:

```bash
GITHUB_REPOSITORY=enidjs/enid RELEASE_TAG=v0.3.0 node tools/release-check.mjs --publish
```

```bash
pnpm test:pack
```

Open a pull request, and merge it when CI passes. To rehearse on GitHub, run the `release`
workflow by hand, from any branch: it runs every check, then `npm publish --dry-run` for every
package in its `rehearse` job, which has no environment, no token, and no `id-token`. Only a pushed
`v*` tag reaches the `publish` job and the `npm` environment.

## 4. Publish

**Before any tag: make the repository public.** The workflow publishes with provenance, and npm
refuses provenance from a private repository (`E422 Unsupported GitHub Actions source repository
visibility: "private"`). `release-check --publish` stops a tag push from a private repository
before anything is packed; a run by hand still rehearses.

**The first release only.** npm cannot attach a trusted publisher to a package that does not
exist yet, so the first release goes out with a short-lived token. That is 0.2.0. 0.1.0 was prepared but never tagged. The v0.1.1 tag was pushed, but its
site image build failed (its package list missed auth and identity) and npm had no token, so nothing
was published under 0.1.1. The v0.1.2 tag built and published the site image, but npm still had no
token, so no package was published under 0.1.2 either. The same holds for v0.1.3: its site image was
built and published, and its npm job failed for want of a token. So did v0.1.4's. The v0.1.5 tag was pushed with no token either, and its release run never started a job, so 0.1.5 is not on npm. 0.1.6 was prepared and merged but never tagged, so the first release on npm is 0.2.0.

1. On npmjs.com, create a granular access token with the shortest expiry that can create and
   publish all fifteen packages: the `@enidjs` scope and also the unscoped `create-enid-app`,
   which a token limited to the scope does not cover (if npm will not let you select a package
   that does not exist yet, give it read and write on all packages). Turn on "Bypass two-factor
   authentication": the workflow cannot answer a 2FA prompt. Add it as the secret `NPM_TOKEN` of
   the `npm` environment (not as a repository secret).
2. Tag and push, then approve the `npm` environment when the workflow asks:

   ```bash
   git tag -a v0.2.0 -m "Enid 0.2.0"
   ```

   ```bash
   git push origin v0.2.0
   ```

3. For each of the fifteen packages on npmjs.com: add a trusted publisher (GitHub Actions, your
   organization and repository, workflow `release.yml`, environment `npm`), then set
   publishing access to "Require two-factor authentication and disallow tokens".
4. Revoke the token on npmjs.com and delete the `NPM_TOKEN` secret.

**Every later release:** prepare (step 3), merge, tag, push the tag, approve. No token exists.

## 5. Check what was published

- Each package's npm page shows provenance from the repository's `release.yml`.
- The tag also ran `site-image.yml`. Approve its `site-image` environment, and copy the
  `ENID_CLOUD_IMAGE=ghcr.io/enidjs/site@sha256:…` line from the run's summary. After the first
  push only: open the `site` package's settings on GitHub, set its visibility to public (hosts
  pull it without a credential), and check that it is linked to this repository.
  `gh attestation verify oci://ghcr.io/enidjs/site@sha256:<digest> --owner enidjs` checks it.
- In a fresh app, `npm audit signatures` verifies the signatures and attestations.
- `npx create-enid-app my-site` and the quickstart work from the registry.

If a publish fails part-way, fix the cause and re-run the workflow: versions already on the
registry are skipped. A published version is never changed; release a new one.

Before uploading anything, `tools/publish.mjs` asks npm whether this workflow may publish each
package through trusted publishing. If npm refuses any, nothing is published and the log lists
each refused package with npm's reason (for example "No matching trusted publisher found") and
the exact settings to enter on npmjs.com. Fix those packages' trusted publishers, then re-run the
failed job.

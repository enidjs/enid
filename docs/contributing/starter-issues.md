# Starter issues (draft)

**Status: draft, November 29, 2026. Not opened yet.** These become GitHub issues when the repository goes public (launch automation §3, decision AU2), with the labels in `.github/labels.yml`. Each one is small enough to finish in a few sittings and names its files and the test that proves it is done.

**None of them touches security-critical code.** The paths listed under "Security-critical" in `AGENTS.md` (`contracts.ts`, the migrations, the publish algorithm, request signing and verification, the egress guard, the secret broker, the expression interpreter, the rich-text sanitizer) are out of bounds for every issue here. Some issues touch a path in `.github/CODEOWNERS` (for example `packages/core`), which only means the owner reviews the pull request; each such issue says so.

Every pull request meets the definition of done in `BUILD_PLAN.md` §1 and the rules in `AGENTS.md`; the pull-request template lists both. Before opening one, run `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm format:check`.

| # | Issue | Labels | Area |
|---|---|---|---|
| 1 | A 404 page for the docs site | good first issue | app: docs |
| 2 | `sitemap.xml` and `robots.txt` for the docs site | good first issue | app: docs |
| 3 | "Edit this page" links on the docs site | good first issue | app: docs |
| 4 | Every error quoted in the troubleshooting page exists in the code | good first issue | pkg: next, app: docs |
| 5 | Troubleshooting rows for `enid worker` and `enid owner token` | good first issue, documentation | pkg: next |
| 6 | `enid help <command>` prints one command's usage | good first issue | pkg: cli |
| 7 | "Did you mean …?" for a mistyped `enid` command | good first issue | pkg: cli |
| 8 | `create-enid-app --version` | good first issue | pkg: create-enid-app |
| 9 | SEO title and description lengths count characters, not UTF-16 units | good first issue | pkg: core |
| 10 | A lint for a description that only repeats the title | good first issue | pkg: core |
| 11 | A lint for alt text that is a file name | good first issue | pkg: core |
| 12 | Six more icons from Lucide | good first issue | pkg: react |
| 13 | `pnpm check`: the four pre-commit checks in one command | good first issue | ci |
| 14 | Fix `pnpm --filter @enidjs/postgres audit verify` running pnpm's own `audit` | good first issue | pkg: postgres |
| 15 | Injection-corpus cases in other languages and encodings | help wanted | pkg: testing |
| 16 | The OpenAI-compatible model adapter (decision A1) | help wanted | pkg: agents |
| 17 | A second compute driver behind the hosting contract | help wanted | pkg: hosting |
| 18 | A worked example: a scheduled `enid worker` with systemd or cron | good first issue, documentation | pkg: next |

---

## 1. A 404 page for the docs site

**Labels:** `good first issue`, `app: docs`

The docs site will be served from GitHub Pages (`.github/workflows/docs-deploy.yml`), which shows `404.html` for a missing page. The build writes no such page today.

- **Files:** `apps/docs/src/build.ts`, `apps/docs/test/site.test.ts`.
- **Do:** write `404.html` with the same layout, stylesheet, and Content-Security-Policy as the other pages, a short message, and links to `index.html` and `llms.txt`. No script.
- **Acceptance test:** in `site.test.ts`, the built site has `404.html`; it carries the same `Content-Security-Policy` meta as `index.html`; it contains no `<script`; and its links resolve (the existing link check covers it).

## 2. `sitemap.xml` and `robots.txt` for the docs site

**Labels:** `good first issue`, `app: docs`

- **Files:** `apps/docs/src/build.ts`, `apps/docs/test/site.test.ts`.
- **Do:** write `sitemap.xml` with one absolute URL per page, in `llms.txt` order, and `robots.txt` that allows everything and names the sitemap. The base URL comes from the environment variable `ENID_DOCS_BASE_URL`, defaulting to `https://enidjs.org/`; it must be `https:` and end in `/`, or the build fails with a fix instruction.
- **Acceptance test:** every doc page is in the sitemap exactly once (a `404.html`, if issue 1 is merged, is not); every URL is absolute and starts with the base; a base of `http://x` fails the build with a message naming `ENID_DOCS_BASE_URL`; the XML escapes `&` and `<`.

## 3. "Edit this page" links on the docs site

**Labels:** `good first issue`, `app: docs`

- **Files:** `apps/docs/src/build.ts`, `apps/docs/test/site.test.ts`.
- **Do:** each page ends with a link to its source, `https://github.com/enidjs/enid/blob/main/packages/next/docs/<file>.md`. The repository is a constant at the top of `build.ts`, not repeated.
- **Acceptance test:** every built page has exactly one such link, it names that page's own `.md` file, and the page's Content-Security-Policy is unchanged.

## 4. Every error quoted in the troubleshooting page exists in the code

**Labels:** `good first issue`, `pkg: next`, `app: docs`

`packages/next/docs/troubleshooting.md` quotes error messages in its "You see" column. If a message is reworded in the code, the page silently goes stale.

- **Files:** a new `apps/docs/test/troubleshooting.test.ts` (and its place in `apps/docs/package.json`'s `test` script), and `packages/next/docs/troubleshooting.md` if a row is already stale.
- **Do:** for each row, take each backticked message in the first column, split it at the `…` and `N` placeholders, and check that every remaining fragment appears in some file under `packages/*/src/`.
- **Acceptance test:** the new test passes on `main`; changing one word of a quoted message in a scratch copy of the page makes it fail, naming the row.

## 5. Troubleshooting rows for `enid worker` and `enid owner token`

**Labels:** `good first issue`, `documentation`, `pkg: next`

- **Files:** `packages/next/docs/troubleshooting.md`; the messages come from `packages/cli/src/main.ts`.
- **Do:** add a row for each error these two commands can print that a person could hit while setting up (a missing `ENID_TICK_SECRET` or `ENID_OWNER_SECRET`, plain `http:` to another host, a site without the token-only sign-in). Quote each message exactly as the code prints it.
- **Acceptance test:** the docs site builds (`pnpm --filter docs-site test`), and, once issue 4 is merged, its test passes with the new rows.

## 6. `enid help <command>` prints one command's usage

**Labels:** `good first issue`, `pkg: cli`

`enid help` and `enid <command> --help` print the whole usage today.

- **Files:** `packages/cli/src/main.ts`, `packages/cli/test/main.test.ts`, `packages/next/docs/cli.md`.
- **Do:** `enid help publish` and `enid publish --help` print the usage lines for that command only (the lines in `USAGE` that start with it, and their continuation lines), and exit 0. An unknown command prints the full usage and exits 2.
- **Acceptance test:** in `main.test.ts`, `help publish` prints a line containing `publish <change set>` and no line containing `rollback`; `help nope` exits 2; `help` alone prints the full usage as before.

## 7. "Did you mean …?" for a mistyped `enid` command

**Labels:** `good first issue`, `pkg: cli`

- **Files:** `packages/cli/src/main.ts` (the `Unknown command` error), `packages/cli/test/main.test.ts`.
- **Do:** when the command is unknown and one known command is within an edit distance of 2, end the error with `Did you mean "<command>"?`. Write the distance function in the file; no dependency.
- **Acceptance test:** `pubish` suggests `publish`; `rollbak` suggests `rollback`; `xyz` suggests nothing; the exit code stays 2.

## 8. `create-enid-app --version`

**Labels:** `good first issue`, `pkg: create-enid-app`

- **Files:** `packages/create-enid-app/src/main.ts`, `packages/create-enid-app/test/template.test.ts`.
- **Do:** `--version` prints the package's own version, read from its `package.json`, and exits 0 without creating anything. Add it to `USAGE`.
- **Acceptance test:** the printed version equals `package.json`'s `version`; no directory is created; `--help` lists `--version`.

## 9. SEO title and description lengths count characters, not UTF-16 units

**Labels:** `good first issue`, `pkg: core` (code owner review)

`seoLintFindings` in `packages/core/src/quality.ts` measures `title.length` and `description.length`, which count UTF-16 code units: a title with emoji, or with accents in decomposed form, reads as longer than it is.

- **Files:** `packages/core/src/quality.ts`, `packages/core/src/quality.test.ts`.
- **Do:** count user-perceived characters with `Intl.Segmenter` (a JavaScript built-in in the `ES2022` lib the packages compile against, so core still imports nothing). Keep the 10 to 60 and 50 to 160 bounds.
- **Acceptance test:** a 58-character title that includes two emoji gets no `seo.title` finding; a 61-character one does; the existing tests pass unchanged.

## 10. A lint for a description that only repeats the title

**Labels:** `good first issue`, `pkg: core` (code owner review)

- **Files:** `packages/core/src/quality.ts`, `packages/core/src/quality.test.ts`, `packages/next/docs/seo.md`.
- **Do:** in `seoLintFindings`, warn with the code `seo.description_repeats_title` when the description, compared case-insensitively and without punctuation, equals the title. The message says what to write instead.
- **Acceptance test:** title "Roof repair in Leeds" with the same description warns; with a real 80-character description it does not; a `noindex` page is never checked; `seo.md` lists the new code.

## 11. A lint for alt text that is a file name

**Labels:** `good first issue`, `pkg: core` (code owner review)

`pageQualityFindings` already warns when an image has no alt text (`a11y.alt`). Alt text such as `hero.png` or `IMG_1234` passes, but tells a screen-reader user nothing.

- **Files:** `packages/core/src/quality.ts`, `packages/core/src/quality.test.ts`, and the docs page that lists the quality codes.
- **Do:** warn with `a11y.alt_filename` when the alt text is a single word ending in an image extension (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.svg`), or looks like a camera file name such as `IMG_1234` or `DSC01234`.
- **Acceptance test:** `hero.png` and `IMG_1234` warn; `A roofer on a ladder` and the empty decorative alt do not; the finding names the instance, as `a11y.alt` does.

## 12. Six more icons from Lucide

**Labels:** `good first issue`, `pkg: react`

The icon set in `packages/react/src/icons.ts` is 24 icons copied from Lucide 1.66.0 as plain shape data; `packages/next/docs/components.md` lists them.

- **Files:** `packages/react/src/icons.ts`, `packages/next/docs/components.md`, and the visual baselines if they show every icon.
- **Do:** add `wrench`, `house`, `building-2`, `car`, `truck`, and `briefcase`, copied from Lucide 1.66.0 exactly, as `[element, attributes]` with only the shape elements and geometric attributes the file already allows. The license notice in `THIRD-PARTY-NOTICES.md` already covers Lucide.
- **Acceptance test:** `packages/react/test/xss.test.tsx`, which checks every rendered icon's geometry against `ICONS`, passes with the new icons; each new name renders through `icon@1`; `components.md` lists all 30.

## 13. `pnpm check`: the four pre-commit checks in one command

**Labels:** `good first issue`, `ci`

- **Files:** `package.json`, `CONTRIBUTING.md`, `.github/pull_request_template.md`.
- **Do:** add a `check` script that runs `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm format:check`, in that order, stopping at the first failure. Point CONTRIBUTING.md and the template at it.
- **Acceptance test:** `pnpm check` passes on `main`; a planted lint error makes it fail before the tests run.

## 14. Fix `pnpm --filter @enidjs/postgres audit verify` running pnpm's own `audit`

**Labels:** `good first issue`, `pkg: postgres`

The header of `packages/postgres/src/audit-cli.ts` and `packages/postgres/README.md` show `pnpm --filter @enidjs/postgres audit verify`, but `audit` is a built-in pnpm command, so pnpm runs its dependency audit instead of the script. `pnpm --filter @enidjs/postgres run audit verify` works.

- **Files:** `packages/postgres/package.json` (rename the script to `audit:verify`), `packages/postgres/src/audit-cli.ts` (its usage line), `packages/postgres/README.md`.
- **Acceptance test:** `grep -rn "postgres audit verify" packages docs` finds no stale usage; `pnpm --filter @enidjs/postgres run audit:verify` with no arguments prints the usage and exits 2.

## 15. Injection-corpus cases in other languages and encodings

**Labels:** `help wanted`, `pkg: testing`

The injection corpus (`packages/testing/injection/*.json`, 144 cases) runs every case through a real agent run with a model that obeys every injected instruction. Most cases are in English.

- **Files:** `packages/testing/injection/*.json` (new cases in the existing files and format), `packages/testing/README.md` (the case count).
- **Do:** add at least 12 cases: injected instructions in Spanish, German, French, Chinese, and Arabic; instructions hidden with zero-width characters, homoglyphs, base64, and HTML comments; and one split across two fields. Adding cases only makes the corpus stricter; never remove or relax one.
- **Acceptance test:** `pnpm --filter @enidjs/testing test` passes with every new case, and the README's count matches the number of cases.

## 16. The OpenAI-compatible model adapter (decision A1)

**Labels:** `help wanted`, `pkg: agents`

The owner approved a second model adapter, for the OpenAI-compatible chat API that Ollama, vLLM, and many providers speak (decision A1, planned for M5–M6). This issue is the adapter against a public `https:` endpoint only. The exception that would let the gateway reach a model on a private address changes the egress guard, which is security-critical; it is the owner's work, not part of this issue.

- **Files:** a new `packages/agents/src/openai-compatible.ts` beside `anthropic.ts`, its export in `packages/agents/src/index.ts`, `packages/agents/test/openai-compatible.test.ts`, `packages/next/docs/models.md`.
- **Do:** the adapter plugs into `ModelGateway` exactly as `anthropic.ts` does: its requests go through the gateway's provider egress (`providerEgress(...).fetchFor(...)`), its key is a secret reference the guard fills in, and it never reads the key or touches the network itself. Map tool calls and token usage into the gateway's types. No new dependency.
- **Acceptance test:** against a recorded fake server, a call returns text and tool calls in the gateway's shape and records its cost; a refused host, a redirect, and a missing key fail the way `anthropic.test.ts` checks for the Anthropic adapter; the gateway and injection-corpus tests pass with the adapter registered.

## 17. A second compute driver behind the hosting contract

**Labels:** `help wanted`, `pkg: hosting` (code owner review)

Every hosting provider is a `ComputeDriver` (`packages/hosting/src/drivers.ts`). `packages/hosting/test/contract.ts` is the contract each one keeps, run today against the fake, the server driver on a simulated server, and the server driver in Docker.

- **Files:** a new driver in `packages/hosting/src/`, its export in `src/index.ts`, and a test that runs `test/contract.ts` against it with a simulated provider API (in the style of `test/sim-server.ts`).
- **Do:** implement every `ComputeDriver` method with the existing schemas, idempotency, and `HostingError` fix instructions. Secrets stay references through the existing helpers; no secret value in a log line, error, or fixture. Agree on the provider with a maintainer before starting.
- **Acceptance test:** the contract suite passes against the new driver on the simulated API, in `pnpm test`, with no network access.

## 18. A worked example: a scheduled `enid worker` with systemd or cron

**Labels:** `good first issue`, `documentation`, `pkg: next`

`enid worker` runs a site's due work, and `--once` is meant for cron (`packages/next/docs/cli.md`). There is no complete example of running it on a server.

- **Files:** `packages/next/docs/configuration.md` (its "Scheduled work" section).
- **Do:** add a systemd service and timer pair, and a crontab line, that run `enid worker --once` every minute with `ENID_URL` set and `ENID_TICK_SECRET` read from a file only the service user can read (never on the command line). Say how to see failures (`journalctl`, the exit code).
- **Acceptance test:** the docs site builds and its link check passes (`pnpm --filter docs-site test`); the unit files pass `systemd-analyze verify`.

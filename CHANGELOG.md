# Changelog

Every package in `packages/` is released together, at one version.

## 0.1.2

The first published release. It is 0.1.1 plus one fix: the site image packs every package in
`packages/`. 0.1.1's image build listed the packages by hand, missed `@enidjs/auth` and
`@enidjs/identity`, and failed before anything was published.

## 0.1.1 (tagged, never published)

It includes the fixes from the production audit and the re-audit.

### Security

- **Owner secret.** Each address may try ten times a minute. That limit is counted first, and wrong secrets and right secrets then have separate allowances across all addresses. So no flood of wrong or refused attempts, from any number of addresses, locks the owner out. This holds for `enid owner token` (`POST /_enid/api/owner/token`) and for Enid Auth's `enid owner invite`.
- **Audit rows from a flood are bounded.** Refused owner-secret attempts are unauthenticated, and `audit_log` is append-only. Every success is still audited, and so are the first ten wrong secrets a minute. A rate-limited attempt gets no row. A minute that refused more writes one `refusals_not_audited <count> since <time>` row, so a flood writes at most 11 refusal rows a minute per process.
- **Rate limits key on the real visitor address.** The address comes from trusted proxy hops (`ENID_TRUSTED_PROXIES`) or from `clientAddress(request)`, never from the first `X-Forwarded-For` entry, which a client can write. Production refuses to start without one of them.
- **Step-up from the site editor reaches the publish check.** The editor's session travels with the person, and publishing re-checks it only when that person is the stored principal.
- **Preview access goes through `decide()`.** A session may preview when it holds `pages.write` under the site's policy (`previewPolicy`, which `createEnidApp` passes). Viewers and narrowed editors may not preview.
- **HSTS.** Custom domains get `max-age=31536000`, without `includeSubDomains`. `enidProxy` sends HSTS in production when the site's resource is https. The new `hsts` option configures it: `false`, `true`, or `{ maxAge, includeSubDomains, preload }`.

### Changed

- **Development mode is explicit.** devAuth and the dev store are the defaults only with `ENID_DEV=1`, which `enid dev` sets. Without it, an app with no storage or sign-in refuses to start and says what to set. `enid init` turns a plain `next dev` script into `enid dev`.
- **Production needs `ENID_RESOURCE`.** The app refuses to start without it. `next build` is exempt.
- **Email sign-in on serverless hosts.** The work behind an email request runs through Next's `after()`, so it is not lost when the response ends.
- **Migrations have timeouts.** Each migration sets `lock_timeout` (5s) and `statement_timeout` (15 minutes). Override them with options or with `ENID_MIGRATE_LOCK_TIMEOUT` and `ENID_MIGRATE_STATEMENT_TIMEOUT`.

### Upgrading

- In development, run `enid dev`, or set `ENID_DEV=1`.
- In production, set `ENID_RESOURCE` and `ENID_TRUSTED_PROXIES`. Use 1 behind a single proxy such as Caddy or nginx. Or pass `clientAddress`. The marketing starter's `.env.example` and its compose file include both.
- If you call `createEnidSite` yourself with an auth that is not a policy provider, pass `previewPolicy`. Without it, sessions cannot preview.

## 0.1.0

Prepared, but never tagged or published.

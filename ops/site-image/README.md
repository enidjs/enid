# The Enid site image

The one container image every hosted site runs. Each site's content lives in its own database as the graph, so all sites share one image. A host pins the image by digest, so every site runs exactly the release that was tested.

It is the marketing starter's app (`create-enid-app --template marketing`), installed from the release's packages, with an entrypoint for hosting and the starters for a kind of business. It holds only the open framework: no site's content, settings, or secrets.

## How it is built

[`.github/workflows/site-image.yml`](../../.github/workflows/site-image.yml) runs on each `v*` tag, and by hand:

1. [`build-context.mjs`](build-context.mjs) packs this checkout's packages and creates the marketing starter's app from them, with the first content of the other starters beside it ([`first-content.ts`](first-content.ts)). It pins the app to the tarballs, and locks every other dependency at a version published at least 14 days ago. Then it swaps in [`entrypoint.sh`](entrypoint.sh), [`tick.mjs`](tick.mjs), and the [`Dockerfile`](Dockerfile).
2. It builds the image for `linux/amd64` and runs [`smoke.mjs`](smoke.mjs) on it, with no write permission.
3. On a `v*` tag, or a run by hand from `main` with "push" ticked, the `publish` job waits for approval in the `site-image` environment. Then it:
   - builds the same context and pushes it to `ghcr.io/enidjs/site` by digest, with BuildKit's provenance and SBOM attached;
   - smoke-tests the pushed digest;
   - attests its build provenance (SLSA) and its SBOM (SPDX), both signed with Sigstore through GitHub's attestations;
   - tags it with the release (`v0.1.0`), or `sha-<commit>` for a run by hand. There is never a `latest` tag.
4. The run prints `ENID_CLOUD_IMAGE=ghcr.io/enidjs/site@sha256:…`, in its log and its summary. Hosts use that digest, never the tag.

The workflow's only credential is `GITHUB_TOKEN`, and only the `publish` job can write packages.

Check an image before using it:

```bash
gh attestation verify oci://ghcr.io/enidjs/site@sha256:<digest> --owner enidjs
gh attestation verify oci://ghcr.io/enidjs/site@sha256:<digest> --owner enidjs --predicate-type https://spdx.dev/Document/v2.3
```

## What it runs

The hosting driver ([`packages/hosting/src/server-driver.ts`](../../packages/hosting/src/server-driver.ts)) starts each site's containers from this image with:
- the site's own user id;
- a read-only root filesystem, where only `/tmp` and `/app/.next/cache` are writable (noexec tmpfs);
- every capability dropped, and no new privileges;
- memory, CPU, and process limits.

| Job | Does | Reads |
|---|---|---|
| `start` | `next start` on port 3000. Refuses to start, naming what is missing, unless every value it needs is set. | `ENID_DATABASE_URL`, `ENID_ORG_ID`, `ENID_PROJECT_ID`, `ENID_RESOURCE`, `ENID_OWNER_SECRET`, `ENID_RECORDS_KEY`. Optional: `ENID_TICK_SECRET`, `ENID_PREVIEW_SECRET`, `ENID_ANTHROPIC_API_KEY`, `ENID_STARTER`, `ENID_SITE_NAME`, `ENID_HOST_SIGN_IN_NAME` with `ENID_HOST_SIGN_IN_URL`. Set by the image: `ENID_TRUSTED_PROXIES=1` |
| `tick` | Posts the site's `/_enid/tick` now and every 60 seconds, from one process. It logs `tick: accepted` once, after the first tick that works. A refused or failed tick is logged, and the loop goes on. The secret is never logged. | `ENID_TICK_SECRET`, `ENID_TICK_URL` |

Some of these behave in ways worth knowing:
- **No `ENID_ANTHROPIC_API_KEY`:** the site runs with AI off and says so when it starts. Its agents don't run, and owners still edit through the CLI and approvals.
- **No `ENID_PREVIEW_SECRET`:** previews still work, but each process seals preview cookies with its own random key, so every open preview ends when the site restarts or is updated. Give each site its own random value of 32 characters or more (`openssl rand -base64 32`); never share one between sites.
- **`ENID_STARTER`:** picks a new site's first content, and applies it only while nothing has been published:
  - `marketing` (the default): a local service business, with the Site Manager installed;
  - `restaurant`, `salon`, or `trades`: [a kind of business](../../packages/next/docs/starter.md#starters-for-a-kind-of-business), with Enid's built-in agents installed;
  - `blank`: the welcome page, with no agent.

  Keep it set afterwards: with those three it also says what a connected site may ask for (`links`), read at every start. Nothing is shared until the owner approves a connection.
- **`ENID_SITE_NAME`:** the site's name, up to 60 characters. Page titles end with it, and a new site's first pages use it in place of the starter's sample name. Changing it later changes the titles only: the pages are the owner's by then. Without it, a site has its starter's sample name, and `blank` has none.
- **`ENID_HOST_SIGN_IN_NAME` and `ENID_HOST_SIGN_IN_URL`:** the owner signs in where the site is hosted, and arrives signed in ([Sign-in](../../packages/next/docs/auth.md#a-service-that-hosts-sites)). Set both or neither. The address is for this one site, `https`, with no query. It needs migration 0034.
- **`ENID_TRUSTED_PROXIES=1`:** the image is built to run behind the server's Caddy, which replaces `X-Forwarded-For` with the address it was reached from, so the rate limits read the last entry. Run it behind exactly one such proxy, or set the variable to the number of proxies in front.
- **The database:** must already be set up, by the hosting driver's provisioning (`enid-postgres setup`). The image runs no migrations itself.

## Try it

```bash
pnpm install
node ops/site-image/build-context.mjs /tmp/enid-site
docker build -t enid-site:local /tmp/enid-site
node ops/site-image/smoke.mjs enid-site:local
```

## Before the first release

The repository settings are in [RELEASING.md](../../RELEASING.md#2-accounts-and-settings-you): the `site-image` environment, and the package's visibility after its first push.

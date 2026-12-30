# Sign-in (Enid Auth)

Every Enid app has sign-in built in: Enid Auth. People sign in with **passkeys**; email links and
one-time **recovery codes** are the fallbacks. Sessions and accounts live in the app's own
PostgreSQL, under the same row-level security as everything else. No outside service is needed.

An app that already has sign-in keeps it: pass your own `auth` to `createEnidApp` (see
[Configuration](configuration.md)), and Enid Auth's routes and pages are off.

## When it is on

In production, `createEnidApp` uses Enid Auth when you pass no `auth` of your own and
`ENID_OWNER_SECRET` is set (at least 32 characters). The storage must be the PostgreSQL adapter
(`postgresAdapter`), migrated to migration 0022 or later.

## The owner's first passkey

```bash
ENID_URL=https://your-site.example ENID_OWNER_SECRET=... npx enid owner invite
```

prints a one-time link that works for an hour. Open it yourself, in the browser you will sign in
with, and create a passkey. You get ten recovery codes, shown once: save them in your password
manager. The link carries its token after `#`, so the server never sees it in a URL.

The owner secret keeps minting owner tokens for the CLI and MCP (`enid owner token`). Whoever holds
the secret can make another owner, so keep it like a password, in the server's environment only.

## Pages and routes

| Path | What |
|---|---|
| `/_enid/sign-in` | Sign in with a passkey, an email link, or a recovery code. `?step-up=1&next=/path` asks for a recent passkey sign-in |
| `/_enid/sign-in/email` | Where an email link lands; it signs in and goes on |
| `/_enid/sign-in/host` | Where the owner arrives from [the service that hosts the site](#a-service-that-hosts-sites), if one is set |
| `/_enid/sign-in/enroll` | Where an invite lands; it makes the new person's passkey |
| `/_enid/account` | Passkeys, recovery codes, and where you are signed in |
| `POST /_enid/auth/*` | The routes the pages call (JSON). Each needs this site's Origin and the per-session token in `X-Enid-CSRF` |
| `GET /_enid/auth/me` | The signed-in account, its passkeys and sessions, and how many recovery codes are left |

## Sessions and step-up

- A sign-in sets the `__Host-enid-session` cookie (Secure, HttpOnly, SameSite=Lax). Staff sessions end after 12 hours idle or 7 days; visitors' after 7 days idle or 30 days. Each sign-in starts a new session.
- **Step-up**: changes that need a recent sign-in (unfreezing, security changes, rung 3 and above) need a passkey sign-in within the last 10 minutes. An email link or a recovery code never counts, nor does a hosting service's word without a passkey. A refusal says where to go: `{ "reason": "step_up_required", "stepUp": "/_enid/sign-in?step-up=1&next=..." }`.
- Signing out, or "sign out everywhere", ends sessions at once: the next request or decision is refused. "Sign out everywhere" and a recovery also disconnect every [agent you connected](mcp.md#connecting), and end any approval an agent has not used yet. If the agents could not be disconnected, the answer is an error (`503`, `"reason": "agents_not_ended"`) that says how to try again.

## Recovery

- **Recovery codes** work once each and sign you in; you may then add a new passkey within 10 minutes, and every other session is signed out. Make new codes from `/_enid/account`.
- **By email** (staff): choose "I lost my passkey". The link works only after 24 hours, and signing in with a passkey or a recovery code meanwhile cancels it.

## Staff and visitors

- **Staff** have a role (owner, admin, editor, viewer). An owner or admin, with a recent passkey sign-in, invites staff by email (`POST /_enid/auth/invite {"email", "role"}`), never above their own role.
- **Visitors** are the app's own customers. With `visitors: { signUp: true }` and a `mailer`, they sign up and sign in by email link, and may add a passkey. A visitor is never staff: it is refused every operator route and every change to the app.
- **In development** (`enid dev`), setting `visitors` turns Enid Auth on for visitors beside development sign-in, which the people who run the site keep: with no `mailer`, each link is printed in the terminal instead of sent. Visitors' accounts and sessions are kept in a file beside the dev store's (`.enid/dev-store.identity.<project>.json`, holding only hashes of session, link, and recovery secrets), shared by every process of `next dev` and kept across restarts. The printed link carries its one-time token, so anyone who can read the terminal can use it: that mailer runs only in development. Only visitors sign in this way: there is no owner enrollment in development, and Enid Auth's staff routes refuse. See [Build an app](build-an-app.md).

## A service that hosts sites

A service that hosts sites for their owners can sign the owner in on its own pages, so they need no
second sign-in on each site. Give the site two settings (or `hostSignIn: { name, url }` in
`createEnidApp`), beside `ENID_OWNER_SECRET`, which the service holds:

| Variable | What |
|---|---|
| `ENID_HOST_SIGN_IN_NAME` | What the owner knows the service as, e.g. `Example Hosting` |
| `ENID_HOST_SIGN_IN_URL` | The service's address for this site, e.g. `https://hosting.example/open/my-site`: `https`, with no query or fragment |

Both or neither: with neither, nothing below exists and nobody signs in this way.

1. The owner, signed in at the service, asks it to open their site.
2. The service's server posts `{"passkey": false, "next": "/_enid/edit"}` to the site's `/_enid/auth/owner/sign-in`, as JSON, with the owner secret in `X-Enid-Owner-Secret`. The answer is `{ "url", "expiresAt" }`. The link works once, for one minute.
3. The service sends the owner's browser to that `url`, and they arrive at `next`, signed in.

The other way round, the site's sign-in page offers **Continue with Example Hosting**, a link to the
service's address with `?next=/path`. The service signs the owner in and does the same three steps.

**`"passkey": true` says one thing: the service checked this person's passkey just now, for this
request.** Only then does the session count as a recent sign-in, for 10 minutes. Without it the owner
can edit, publish ordinary changes and connect agents, but cannot do what needs step-up, add a passkey,
or make recovery codes. When a change needs step-up, the site sends the owner to the service's address
with `&confirm=1`: ask for the passkey there, then post `"passkey": true`. Never send it for a sign-in
by email or an older session.

The session is the owner account that the owner secret made, or a new one on the first visit. It ends
after 12 hours, or when the owner signs out on the site; signing out at the service does not end it.
Passkeys and recovery codes the owner already has on the site keep working.

It needs migration 0034. Whoever can sign in as the owner at the service can edit and publish on the
site, so the service's own sign-in must be as good as you want the site's to be.

## Email

Pass `mailer: { send({ to, subject, text }) }` to `createEnidApp` to turn on email links, sign-up,
email recovery, and invites. Your code sends each message (through `ctx.fetch` or your own mail
client). Without a mailer, people use passkeys and recovery codes.

Answers never say whether an address has an account: every email request gets the same reply.
So the reply goes first, and the lookup and the mail run after it, through Next.js's `after()`.
On a serverless host (Vercel, for one) that keeps the function running until the mail is sent,
within the route's `maxDuration`; a mailer slower than that loses the message, so keep `send`
quick. On `next start` the process stays up, and `after()` changes nothing.

## Your own sign-in page

To put sign-in inside your site's design, use `@enidjs/identity-react` (`PasskeySignIn`,
`EmailSignIn`, `SignOut`, `useEnidSession()`), or call the routes with `authClient()` from
`@enidjs/auth/browser`. Both send the per-session token for you.

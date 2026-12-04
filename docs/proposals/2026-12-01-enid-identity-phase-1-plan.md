# Enid Identity, Phase 1: implementation plan (Enid Auth)

> **For agentic workers:** one commit per part (or a few), a fresh independent review after each part, and fixes from the review in their own commit. The owner approves each push. Steps use checkbox syntax.

**Goal:** §1 of the design: Enid Auth, sign-in for people built into every app. Passkeys first, email links and recovery codes as fallbacks, sessions under the M2-5 rules, uniform responses and rate limits, the default `AuthAdapter`, visitors' accounts as actors that `decide()` evaluates, and the starter's owner signing in with a passkey instead of the owner secret.

**Design:** `docs/proposals/2026-12-01-enid-identity.md`, approved by the owner on December 1, 2026, with I1–I6 as written. Read it with this plan. Where they disagree, the design wins: stop and ask.

**Branch:** `claude/identity-phase-1-4afa0e`, apart from the beta (which runs on main with the owner-token sign-in from December 4). Rebased onto `origin/main` before any push. Migrations are renumbered at rebase if main has added more.

**Tech:** TypeScript strict, Node 24, zod 4 (outside `@enidjs/identity`), PostgreSQL 14 and 17 (PGlite in tests), Web Crypto and the Fetch API's `Request` and `Response` only, so `@enidjs/auth` runs wherever `@enidjs/server` runs. **No new third-party dependency.**

## Not in Phase 1

The authorization server, DPoP, agent registration (Phase 2); grants, levels, floors, and the Permission Center (Phase 3); agent-driven sign-up (Phase 4); the Enid Identity provider and "Continue with Enid", Google, or Apple (Phase 5); passwords (the design makes them opt-in; nobody has asked). The I2 amendment to T-22 is written into SECURITY-MODEL.md now, as the design says, but nothing issues an "agent for person" token until Phase 2.

## Decisions this plan makes (within the design)

| # | Decision | Why |
|---|---|---|
| P1 | **WebAuthn is verified in-house**, in `@enidjs/auth/webauthn`, on Web Crypto, and tested against the WebAuthn Level 3 test vectors (§16), a software authenticator, and a corpus of malformed and hostile ceremonies. No library. | The work is small once attestation is out of scope (P2): a bounded CBOR reader, three COSE key types, and the §7.1/§7.2 checks. The mature library (SimpleWebAuthn) pulls in an ASN.1 and CBOR tree for attestation formats we would never verify. AGENTS.md prefers the standard library and asks for any dependency to be explained; a smaller, fully tested surface in the most attacked part of the system is the better trade. The verification is security-critical and reviewed as such. |
| P2 | **Attestation is not used.** Registration asks for `attestation: "none"` and ignores any statement an authenticator sends anyway; only the credential's public key and flags are kept. | Synced passkeys carry no meaningful attestation, and trusting one would need a metadata service. Nothing in Phase 1 depends on which authenticator a person uses. |
| P3 | **Algorithms:** ES256 (-7), EdDSA (-8, Ed25519), RS256 (-257, at least 2048 bits). Anything else is refused at registration. | What platform authenticators and security keys produce; Web Crypto verifies all three. |
| P4 | **User verification is required** (`userVerification: "required"`, and the UV flag is checked) for every ceremony. | A passkey then stands for possession and a PIN or biometric, which is what lets a passkey sign-in count as step-up. |
| P5 | **Visitors are their own actor type, `visitor`,** never a `user` without a role. `decide()` allows them `records.create` (a form) when granted, and refuses every other capability whatever they are granted: each is a change to the app or a staff read (the graph, leads, records, analytics). What a visitor may read of their own comes with per-collection grants in Phase 3. The database's `change_sets.actor_type` check already refuses them, so a visitor can never propose. | No code path that trusts `user` (tokens, approvals, preview, the owner API) can be reached by a customer's account by mistake. Deny by default (R-DENY). |
| P6 | **Step-up is read from the live session on every decision.** A session's id travels in the `ActorRef` (as a token's does); Enid Auth's policy provider looks the session up each time, refuses a revoked or expired one, and counts step-up only within 10 minutes of a passkey ceremony. | Today `Session.authenticatedAt` is not used by any decision; a host's provider supplies a static `stepUp`. Rule 3 says not to cache a decision between proposal, publish, and tool call, and a revoked session must stop at once. |
| P7 | **Only a passkey ceremony is step-up.** An email link or a recovery code signs a person in but never counts as a recent sign-in. | Email is the weakest factor, and a recovery code is a one-time fallback. |
| P8 | **Email recovery of a staff account waits 24 hours, with a notice.** The link mailed for it works only after the delay and until 72 hours; any passkey sign-in to the account cancels it. A new staff member's first passkey comes from their invite, not from recovery. Recovery codes are not delayed: they are the strong fallback. | The design's answer to account takeover through recovery (§8). |
| P9 | **Tokens never reach a URL a server sees.** The email link carries its token in the fragment (`/_enid/sign-in/email#t=…`); the page reads it, removes it from the address bar, and posts it. | Keeps it out of server logs, proxies, and `Referer`, and a mail scanner that fetches the link cannot use it up. |
| P10 | **Challenges are single-use rows** (5 minutes), bound to the browser by an HttpOnly `__Host-` cookie that names the challenge. | A challenge cannot be replayed, swapped into another browser, or used for a different ceremony or account. |
| P11 | **The owner's first passkey comes from an enrollment link** minted with `ENID_OWNER_SECRET` (`POST /_enid/auth/owner/invite`, `enid owner invite`): single use, one hour, the same rate limits and audit as the owner token. The secret keeps minting owner tokens for the CLI and the control plane, as today. | The secret is the only proof of ownership a new hosted site has. The control plane's claim page can redirect to this link later (an enid-cloud change, not in this repository). |
| P12 | **Rate limits are in memory, per process,** as for the owner sign-in: per address, per identity (email, account, or challenge), and overall. | The pattern already reviewed for T-07. Residual risk (several processes each keep their own count) is stated in SECURITY-MODEL.md. |
| P13 | **Email delivery is the host's.** Enid Auth takes a `mailer` (`send({ to, subject, text })`); without one, email sign-in and email recovery are off and say so. The message holds the link and nothing else from the request. | Self-hosted apps choose their own mail; hosted sites get one from the platform later. No outbound request leaves without the host's own code (rule 14 applies inside it). |
| P14 | **Tables are named `auth_*`** and follow 0003: hashed secrets only, `org_id` with forced RLS, no delete grant, and updates limited to the columns that change, each one-way (revoked, consumed, used) by trigger. | Rules 7 and 8; I1. |

## Global constraints

- **AGENTS.md rules 1–14 hold.** Notably:
  - `@enidjs/identity` imports nothing (not `zod`, not `@enidjs/core`); CI's import rule covers it as it covers `core`;
  - every authorization goes through `decide()`: Enid Auth decides who a request is, never what they may do; role capabilities still come from the provider and are judged by `decide()`;
  - deny by default: a new account has no grants beyond its role's; a visitor has none unless the app grants them;
  - strict schemas at every boundary (request bodies, WebAuthn JSON, CBOR, stored rows);
  - every table has `org_id` and RLS, queried only inside `withTenant`;
  - secrets are references: session tokens, email tokens, and recovery codes are stored as SHA-256 hashes (challenges as values, since they are public once sent, but single-use); none is logged, audited, or returned twice;
  - no raw HTML: the sign-in pages are built with the approvals page's escaping `html` template; the page script is a fixed file served from the package, under a CSP of `script-src 'self'`.
- **Security-critical (all of Phase 1):** each change carries a test in the same commit and "Needs review" in its message. In particular:
  - `decide()` and `ActorType` in `contracts.ts` (the visitor branch);
  - migration 0022;
  - WebAuthn verification, CBOR and COSE parsing;
  - session issue, lookup, rotation, revocation, and cookies;
  - the session-scoped policy provider (step-up);
  - email tokens, recovery codes, enrollment, rate limits, and uniform responses;
  - the sign-in pages and their script.
- **Tests:** no network. A security test is never weakened or deleted: if one stands in the way, stop and report.
- **Every suite passes before each commit:** `pnpm typecheck`, `lint`, `format:check`, `test`, `test:security`, `test:pg`; and, from Part 5, the Next e2e, `test:pack`, and the starter e2e.

## Review focus

1. **Ceremonies:** can a registration or assertion pass with the wrong origin, RP ID, challenge, type, flags, algorithm, key, or a replayed challenge? Can malformed CBOR crash, loop, or allocate without bound?
2. **Sessions:** cookie attributes; fixation (a new id at every sign-in); revocation and expiry checked on every request and every decision; step-up only from a passkey within the window.
3. **Enumeration and brute force:** do known and unknown emails, codes, and credentials get the same status, body, and headers? Are the limits applied before any lookup?
4. **Recovery:** can an email link add a passkey to an account that has one before the delay? Does a passkey sign-in cancel pending recovery? Are recovery codes single-use?
5. **Visitors:** can a visitor reach a staff surface (tokens, approvals, preview, owner API, operator MCP) or get any write through `decide()`?
6. **Bootstrap:** can the enrollment link be reused, used after an hour, or minted without the secret? Does the secret still work for the CLI and the control plane?
7. **Pages:** no token in a server-visible URL; no script from data; CSRF on every post.

---

## Part 1: types, rules, and the visitor actor (one commit)

### Task 1.1: `@enidjs/identity` (security-critical)

**Files:**

- Create: `packages/identity/` (`package.json` with no dependencies, `tsconfig*.json`, `src/index.ts`, `src/types.ts`, `src/rules.ts`, `src/store.ts`, `src/rules.test.ts`).
- Modify: `eslint.config.js` (the import rule covers `packages/identity`), `tools/supply-chain.test.mjs` if it lists dependency-free packages.

- [ ] **Types:** `AccountKind` (`staff`, `visitor`), `Account`, `Passkey`, `SessionRecord` (with `method`: `passkey`, `email`, `email_recovery`, `recovery_code`), `EmailToken` (purpose `sign_in`, `sign_up`, `recovery`, `enroll`), `RecoveryCode`, `Challenge`.
- [ ] **`IdentityStore`:** the storage interface for one project (accounts, passkeys, sessions, email tokens, recovery codes, challenges), with one-way changes only (revoke, consume, use) and a database clock (`now()`).
- [ ] **Rules (pure):**
  - session lifetimes: staff 12 hours idle and 7 days absolute; visitors 7 days idle and 30 days absolute; `sessionState(session, now)`;
  - `isSteppedUp(session, now)`: a passkey session authenticated within 10 minutes, never in the future;
  - `mayAddPasskey(account, session, now)`: P8's rules;
  - email: `normalizeEmail` (trim, lowercase the domain, at most 254 characters, one `@`, no control characters or spaces) and `emailKey` (lowercased whole, for lookup and limits);
  - secret formats: session token `enid_s_` + 43 base64url, email token `enid_e_` + 43, recovery code 4×4 Crockford base32 (80 bits) with `normalizeRecoveryCode`;
  - lifetimes: challenge 5 minutes, email link 15 minutes, enrollment 1 hour, recovery delay 24 hours and expiry 72 hours;
  - the uniform messages, so every handler says the same thing for known and unknown identities.
- [ ] **Tests:** every rule at its edges (one millisecond each side), malformed inputs refused, and the package's `package.json` has no dependencies.

### Task 1.2: the visitor actor and the session in `ActorRef` (security-critical)

**Files:**

- Modify: `packages/core/src/contracts.ts` (`ActorType` gains `visitor`; `decide()`'s visitor branch), `packages/core/src/changeset-store.ts` (`ActorRef.session`), `packages/core/src/auth.ts` (`Session.sessionId`; D9's comment), `packages/server/src/*` where a switch over actor types needs the new case.
- Test: `packages/core/src/contracts.test.ts`, `packages/server/test/matrix.test.ts`.

- [ ] `decide()` for a visitor: frozen and taint rules first, as for everyone; then not granted → deny; `records.create` → allow (a form); every other capability → deny `visitor`, even when granted.
- [ ] `ActorRef.session` carries the session id from the `AuthAdapter` into the policy context; stored principals (`principalKey`) drop it, so a later decision never inherits an old step-up.
- [ ] **Tests:** the visitor against every capability, granted and not, frozen and tainted; the authorization matrix gains a visitor column over every route (refused everywhere a staff role is needed; a form submission still works).

### Task 1.3: the decisions in SPEC.md and SECURITY-MODEL.md

- [ ] SPEC §18: D9 replaced as I1 says (the old text kept, struck through with its date); §12's AuthAdapter paragraph.
- [ ] SECURITY-MODEL: T-22 revised as I2 says; the visitor in §3's actor table.

### Part 1 done

- [ ] Every suite passes. Commit: "Identity 1.1: @enidjs/identity, the visitor actor, and D9 and T-22 as amended". Needs review: `decide()`, `ActorType`.
- [ ] A fresh review; fixes in their own commit.

---

## Part 2: the tables (one commit)

### Task 2.1: migration 0022 (security-critical; the owner reviews it before merge)

**Files:**

- Create: `packages/postgres/migrations/0022_identity.sql`.
- Modify: `packages/postgres/test/schema.test.mjs` (the new invariants), `packages/postgres/test/constants-match.test.mjs` (names shared with `@enidjs/identity`).

- [ ] **`auth_accounts`:** id, org and project (keyed together, as 0013), kind, role (staff only; `owner`, `admin`, `editor`, `viewer`), email (normalized, unique per project when set), display name, created, disabled. Updates: `email`, `display_name`, `disabled_at` (set once).
- [ ] **`auth_passkeys`:** id, account, credential id (unique per project, at most 1023 bytes), COSE public key, algorithm (-7, -8, -257), sign count, transports, backup flags, label, created, last used, revoked (set once). The sign count never goes down.
- [ ] **`auth_sessions`:** id, account, token hash (unique), method, created, authenticated, last seen, idle and absolute expiry, revoked (set once), user agent summary. Absolute expiry at most 30 days after creation.
- [ ] **`auth_email_tokens`:** id, purpose, email key, account (null for a sign-up), token hash, not before, expires (at most 72 hours), consumed or revoked (each set once).
- [ ] **`auth_recovery_codes`:** id, account, code hash (unique), batch, created, used or revoked (each set once).
- [ ] **`auth_challenges`:** id, purpose, account (registration), challenge, created, expires (at most 5 minutes), consumed (set once).
- [ ] Every table: `org_id`, forced RLS, `select, insert` and column-limited `update` for `enid_app`, no delete, and a guard trigger that refuses any other change.
- [ ] **Tests (`schema.test.mjs`):** each one-way column cannot be unset or reset; the sign count cannot fall; lifetimes are capped; a delete is refused; the cross-tenant check covers the six tables (it introspects every table, so a new one without RLS fails it).

### Task 2.2: `postgresIdentityStore` (security-critical)

**Files:**

- Create: `packages/postgres/src/identity.ts`; Test: `packages/postgres/test/identity.test.ts` (PGlite and PostgreSQL).
- Modify: `packages/postgres/src/index.ts`, `package.json` scripts.

- [ ] Implements `IdentityStore` for one organization, every method in its own `withTenant` transaction; consumption is a single conditional `update … returning`, so two concurrent uses of one token or code yield one winner.
- [ ] **Tests:** each method; a consumed token, used code, or revoked session cannot be used again; two concurrent consumers get one success; another organization's rows are invisible.

### Part 2 done

- [ ] Every suite passes, including `test:pg`. Commit: "Identity 1.2: the tables for accounts, passkeys, sessions, email tokens, recovery codes, and challenges". Needs review: migration 0022.
- [ ] A fresh review; fixes in their own commit.

---

## Part 3: WebAuthn verification (one commit)

### Task 3.1: CBOR and COSE (security-critical)

**Files:**

- Create: `packages/auth/` (`package.json`: `@enidjs/core`, `@enidjs/identity`, `@enidjs/server`, `zod`), `src/webauthn/cbor.ts`, `src/webauthn/cose.ts`, `src/webauthn/bytes.ts`.
- Test: `packages/auth/test/cbor.test.ts`, `packages/auth/test/cose.test.ts`.

- [ ] **CBOR:** the subset WebAuthn uses (unsigned and negative integers, byte and text strings, arrays, maps, `true`, `false`, `null`), definite lengths only, canonical shortest lengths, depth at most 8, at most 1 KiB of items per container, lengths checked against the input before any allocation, duplicate map keys refused, trailing bytes refused when the caller says the value must end the input.
- [ ] **COSE:** EC2 P-256 (`kty` 2, `alg` -7, `crv` 1, 32-byte `x` and `y`), OKP Ed25519 (`kty` 1, `alg` -8, `crv` 6, 32-byte `x`), RSA (`kty` 3, `alg` -257, `n` of 2048 to 4096 bits, `e`); anything else refused; the key imported with Web Crypto for verification only.
- [ ] **Tests:** RFC 8949's examples that are in the subset; every refusal above; random bytes never throw anything but the module's own error.

### Task 3.2: the ceremonies (security-critical)

**Files:**

- Create: `src/webauthn/verify.ts`, `src/webauthn/options.ts`.
- Test: `packages/auth/test/webauthn.test.ts`, `packages/auth/test/vectors/webauthn-l3.json` (from the WebAuthn Level 3 recommendation, §16, with its source), `packages/auth/test/authenticator.ts` (a software authenticator for tests).

- [ ] **Registration (§7.1):** `type` is `webauthn.create`; the challenge matches the stored one byte for byte; the origin is one of the RP's origins; `crossOrigin` is not true and `topOrigin` is absent; the RP ID hash matches; UP and UV are set; `BE`/`BS` are consistent; attested credential data is present; the credential id is at most 1023 bytes and not already registered; the algorithm is one we asked for. Any attestation statement is ignored (P2).
- [ ] **Authentication (§7.2):** `type` is `webauthn.get`; challenge, origin, cross-origin, RP ID hash, UP, and UV as above; the credential belongs to the account the user handle names and is not revoked; the signature verifies over `authenticatorData ‖ SHA-256(clientDataJSON)`; a sign count that is non-zero and not greater than the stored one is refused as a possible clone (and the passkey is not used).
- [ ] **Options:** creation and request options as JSON, with `residentKey: "required"`, `userVerification: "required"`, `attestation: "none"`, the three algorithms, and `excludeCredentials` for the account's passkeys. Sign-in options never list credentials (no enumeration).
- [ ] **Tests:**
  - the spec's ES256, EdDSA, and RS256 vectors verify, and its `crossOrigin` and `topOrigin` vectors are refused;
  - the software authenticator's ceremonies verify, for each algorithm;
  - the negative corpus (`test:security`): each check above broken alone, a replayed challenge, a signature over another challenge, a key swapped for another account's, a truncated or padded authenticator data, a counter that goes back, and oversized or deeply nested CBOR.

### Part 3 done

- [ ] Every suite passes. Commit: "Identity 1.3: passkey verification (WebAuthn Level 3), tested against the spec's vectors". Needs review: all of `src/webauthn`.
- [ ] A fresh review; fixes in their own commit.

---

## Part 4: sign-in, sessions, and the AuthAdapter (one or two commits)

### Task 4.1: sessions (security-critical)

**Files:** `packages/auth/src/sessions.ts`; Test: `packages/auth/test/sessions.test.ts`.

- [ ] A session cookie `__Host-enid-session`: `Secure`, `HttpOnly`, `Path=/`, `SameSite=Lax`, no `Domain`, a lifetime no longer than the session's. Plain `http` only on a development server, where the cookie loses `__Host-` and `Secure` and says so in its name (`enid-session-dev`).
- [ ] Every sign-in issues a new session and revokes the one the browser held (no fixation). Sign-out revokes it and clears the cookie. "Sign out everywhere" revokes all of the account's sessions.
- [ ] Each request: the token's shape, then its hash looked up; revoked, idle-expired, absolute-expired, a disabled account, or a mismatched kind → no session. `last_seen_at` moves at most once a minute.
- [ ] **Tests:** each state; fixation; the cookie's attributes; a token from another project is unknown.

### Task 4.2: the AuthAdapter and the policy provider (security-critical)

**Files:** `packages/auth/src/adapter.ts`; Test: `packages/auth/test/adapter.test.ts`, `packages/server/test/matrix.test.ts`.

- [ ] `authenticate()` returns the session's actor (`user` with the account's role, or `visitor`), `authenticatedAt` (passkey ceremonies only), and `sessionId`.
- [ ] `policyContext()`: staff get their role's capabilities; visitors get what the app's `visitorGrants` gives (default none); `stepUp` is computed from the session named in the `ActorRef` (P6), re-read on every call; an unknown, revoked, or expired session, or one belonging to someone else, is `null` (refused).
- [ ] `stepUpUrl()` points to `/_enid/sign-in?step-up=1&next=<same-site path>`.
- [ ] **Tests:** step-up inside and outside the window, from a passkey, an email link, and a recovery code; revocation between proposal and publish stops the publish; a token caller never gets step-up (as today); the matrix runs its rows with an Enid Auth session.

### Task 4.3: passkey sign-in and registration handlers (security-critical)

**Files:** `packages/auth/src/handlers.ts`, `src/limits.ts`; Test: `packages/auth/test/handlers.test.ts`.

- [ ] Routes under `/_enid/auth/`: `passkey/register/options`, `passkey/register/verify`, `passkey/sign-in/options`, `passkey/sign-in/verify`, `sign-out`, `sessions` (list, revoke, everywhere), `passkeys` (list, rename, remove), `me`.
- [ ] Every `POST` passes `checkCrossSite` (Origin, Sec-Fetch-Site, the per-session token) before anything else; bodies are parsed strictly; responses are `no-store`.
- [ ] Adding or removing a passkey and regenerating recovery codes are security settings: they need step-up (a passkey within 10 minutes), except, within 10 minutes of signing in, an account's first passkey, a passkey after a recovery, and a visitor's passkey after an email sign-in (`mayAddPasskey`). Removing a staff account's last passkey is refused unless recovery codes remain.
- [ ] Every sign-in, failure, and security change is audited (`auth.*`), never with a secret, an email address, or a credential id in full.
- [ ] **Tests:** each route's happy path with the software authenticator; CSRF on every post; each refusal; the audit entries.

### Task 4.4: email links, recovery codes, and enrollment (security-critical)

**Files:** `packages/auth/src/email.ts`, `src/recovery.ts`, `src/enroll.ts`; Test: `packages/auth/test/email.test.ts`, `recovery.test.ts`, `enroll.test.ts`, `enumeration.test.ts`.

- [ ] `email/start {email, intent}` always answers 202 with the same body, whether or not the email is known; it mails a sign-in link to a known account, a sign-up link to an unknown address when visitor sign-up is on, a recovery link (P8) for `intent: "recover"`, and nothing otherwise. Limits: 5 an hour per email key, 20 an hour per address, 200 an hour overall, checked before any lookup.
- [ ] `email/verify {token}`: single use; signs in, or creates the visitor account for a sign-up (the address is proven by the link); refused before `not_before` (recovery) with the time to wait.
- [ ] Recovery codes: 10 per batch, shown once, each single use; `recovery/verify {code}` signs in with method `recovery`; 10 attempts a minute per address and 30 overall; regenerating revokes the old batch.
- [ ] `owner/invite` (`X-Enid-Owner-Secret`): mints a one-hour, single-use enrollment link for a new owner account; the owner sign-in's limits and audit (T-07) apply. Staff invites by an owner (`invite {email, role}`, `policy.manage` with step-up through `decide()`) mail the same kind of link.
- [ ] **Tests:** each path; uniformity: for every enumeration-sensitive route, a known and an unknown identity get byte-identical responses (status, headers, body); limits; a scanner `GET` of the link changes nothing; a link's token is never in a `Location` header or a server-rendered URL.

### Part 4 done

- [ ] Every suite passes. Commits: "Identity 1.4: sessions and the AuthAdapter", "Identity 1.5: email links, recovery codes, and enrollment". Needs review: all of it.
- [ ] A fresh review; fixes in their own commit.

---

## Part 5: pages, components, and the starter (one or two commits)

### Task 5.1: the sign-in pages (security-critical)

**Files:** `packages/auth/src/pages.ts`, `src/client.ts` (the browser script, served at `/_enid/auth/client.js`); Test: `packages/auth/test/pages.test.ts`.

- [ ] `/_enid/sign-in` (passkey, then email, then recovery code), `/_enid/sign-in/email` (P9), `/_enid/sign-in/enroll` (create a passkey from an enrollment or sign-up link; then the recovery codes, once), `/_enid/account` (passkeys, sessions, recovery codes, sign out).
- [ ] Server-rendered with the escaping template; CSP `default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`; `Referrer-Policy: no-referrer`; `no-store`.
- [ ] `next` is a same-site path or `/` (no open redirect, T-32).
- [ ] **Tests:** the XSS corpus through every value a page shows (display names, labels, user agents); CSP and headers; `next` refusals.

### Task 5.2: `@enidjs/identity-react`

**Files:** `packages/identity-react/` (`SignIn`, `PasskeyButton`, `EmailSignIn`, `useSession`), built on the same browser client; Test: `packages/identity-react/test/*.test.tsx`.

- [ ] Components only call the `/_enid/auth/*` routes; no secret is kept in React state longer than one request; the CSRF header is sent from the `__Host-enid-csrf` cookie.

### Task 5.3: the default AuthAdapter and the starter (security-critical)

**Files:** `packages/next/src/app.ts`, `src/site.tsx`, `packages/cli/src/main.ts` (`enid owner invite`), `packages/create-enid-app/src/marketing.ts` (README and env notes), `packages/next/docs/auth.md` (new), `configuration.md`, `security.md`.

- [ ] In production with no `auth` of the host's and `ENID_OWNER_SECRET` set, `createEnidApp` uses Enid Auth with `postgresIdentityStore` (I1). The owner-token route stays for the CLI and the control plane. A host that passes `auth` keeps it, and Enid Auth's routes are off.
- [ ] `site.tsx` routes `/_enid/auth/*`, `/_enid/sign-in*`, and `/_enid/account` to Enid Auth when it is on, and passes the session id in every `ActorRef` (P6).
- [ ] `enid owner invite --url …` reads the secret from the environment, as `enid owner token` does, and prints the one-time link.
- [ ] **Tests:** the Next e2e signs the owner in with the software authenticator (enroll, sign out, sign in, approve a change set from the approvals page, step-up for unfreeze); `test:pack`; the starter e2e enrolls the owner on PostgreSQL 17.

### Part 5 done

- [ ] Every suite passes, including the e2e runs. Commits: "Identity 1.6: sign-in pages and @enidjs/identity-react", "Identity 1.7: Enid Auth is the starter's sign-in". Needs review.
- [ ] A fresh review; fixes in their own commit.

---

## Part 6: the model and the corpora (one commit)

- [ ] **SPEC.md:** §3.1 (the three packages), §3.4 (the routes), §9 (visitors), §12, §14 (the six tables), §18 (D9 as I1).
- [ ] **SECURITY-MODEL.md:** §3 (visitors and Enid Auth's owner), §4 (the visitor step), and new threats with their tests and milestone (M5): T-36 a forged or replayed passkey ceremony; T-37 session theft or fixation; T-38 account takeover through recovery; T-39 account enumeration and brute force; T-40 an email link intercepted, scanned, or leaked; T-41 a visitor account reaching staff surfaces. §9 and §10 list them in the M5 gate.
- [ ] `pnpm test:security` runs the WebAuthn corpus, the enumeration tests, the session tests, the CSRF tests on every `/_enid/auth` post, the matrix's visitor column, and the schema invariants for 0022.
- [ ] Commit: "Identity 1.8: the security model for sign-in". A final fresh review of the whole phase.

## Progress (December 1, 2026)

Parts 1 to 5 are built on this branch, each part reviewed independently with its findings fixed in its own commit; Part 6 (the security model and the corpora) is in its final commit. Changes from the plan, each for a review finding or a test:

- Visitors get `records.create` and nothing else (P5): granted `data.read` reached the records service's reads of every collection.
- Without step-up, a passkey is added only within 10 minutes of signing in, whatever the path.
- Email recovery of staff is always delayed 24 hours, with or without a passkey (P8), and a recovery code cancels it as a passkey sign-in does.
- Rate limits are per caller first, and a refused request is not counted overall; settings are limited per account after sign-in.
- Step-up refusals carry `stepUp` (the key the operator API already uses); for an API call, the page that made it.
- An invite's role limit is `decide()`'s (`grantsRole`), not a check beside it (rule 3).
- A production app whose storage keeps no Enid Auth records (not `postgresAdapter`) keeps the owner-token sign-in alone.
- `@enidjs/auth/browser` is the typed client `@enidjs/identity-react` uses; the built-in pages use a fixed script of their own.
- The starter end-to-end test enrolls the owner with a software passkey (`tools/passkey.mjs`) on PostgreSQL 17.

## Follow-ups (not this branch)

- enid-cloud: the claim page redirects the owner to the site's enrollment link instead of showing the secret.
- A shared rate-limit store when a site runs more than one process.
- Passwords (opt-in, with breach checks), and "Continue with" providers (Phase 5).

# @enidjs/auth

Enid Auth: the sign-in built into every Enid app (SPEC §12, D9 as amended). Passkeys first
(WebAuthn), with email links and recovery codes as fallbacks, and sessions kept in the app's own
PostgreSQL. It is the default `AuthAdapter`; an app with its own sign-in passes its own adapter
instead. The rules it follows are in `@enidjs/identity`.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

## WebAuthn

`@enidjs/auth/webauthn` verifies the two ceremonies as WebAuthn Level 3 §7.1 and §7.2 say, with
Web Crypto and no other dependency: user verification is required, attestation is not used, and
the accepted algorithms are ES256, EdDSA (Ed25519), and RS256 (2048 to 4096 bits). Two things are
stricter than the specification asks: a sign-in that carries a new credential (the AT flag) is
refused, and an attestation object must hold exactly fmt, attStmt, and authData. It is tested against the
specification's own test vectors (§16), a software authenticator, and a corpus that breaks each
check alone.

The documentation ships with `@enidjs/next`, in `node_modules/@enidjs/next/docs/`. License:
Apache-2.0.

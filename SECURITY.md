# Security Policy

**Pre-1.0.** Enid is in early development and has not had an independent security review. Any
0.x release may make breaking changes. Do not run it in production or with data you cannot
afford to lose.

## Reporting a vulnerability

Do not open a public issue, discussion, or pull request for a security problem.

Report it privately, either way:

- by email to [security@enidjs.org](mailto:security@enidjs.org), or
- through GitHub's private vulnerability reporting ("Report a vulnerability" on the
  repository's **Security** tab).

Include what you found, how to reproduce it, the version or commit, and what an attacker could
do with it. You will get an acknowledgement, then updates as the report is confirmed and fixed.
Please give us a reasonable time to release a fix before you disclose it; we will credit you in
the release notes unless you ask us not to.

## Supported versions

Only the latest 0.x minor release gets security fixes. Upgrade to it to get them.

| Version | Supported |
|---|---|
| 0.2.x | Yes |
| 0.1.x (never published to npm), anything older, and unreleased commits | No |

## Scope

The threat model is in [`SECURITY-MODEL.md`](SECURITY-MODEL.md). Reports are especially
welcome for anything that breaks one of its invariants: one tenant reaching another's data,
a write that is not a change set, an authorization decision made outside `decide()`, untrusted
content reaching an instruction position, a secret reaching a log or a model, or graph data
rendering as HTML or script.

The development store and development sign-in refuse to run in production by design; a report
that they are insecure when forced into production is out of scope. So are vulnerabilities in
your own application code or hosting.

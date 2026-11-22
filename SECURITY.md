# Security Policy

> **Stub.** Enid is pre-release and has not been independently reviewed. This file is completed
> before the first public `0.x` release (BUILD_PLAN M2-9), when the disclosure address is
> published. Do not run Enid in production yet.

## Reporting a vulnerability

Do not open a public issue, discussion, or pull request for a security problem.

Report it privately through GitHub's private vulnerability reporting ("Report a vulnerability"
on the repository's **Security** tab). Include what you found, how to reproduce it, and what an
attacker could do with it.

A dedicated disclosure address will be listed here before the public release.

## Supported versions

None yet. There are no releases.

## Scope

The threat model is in [`SECURITY-MODEL.md`](SECURITY-MODEL.md). Reports are especially
welcome for anything that breaks one of its invariants: one tenant reaching another's data,
a write that is not a change set, an authorization decision made outside `decide()`, or
untrusted content reaching an instruction position.

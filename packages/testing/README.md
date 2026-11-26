# @enidjs/testing

Agent evals and the injection corpus for Enid.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

- **`enid eval`** runs an agent's golden tasks (`agents/<name>/evals/*.json`) on a scratch site, in process: from recorded replies by default, or against the real model with `--live` and `--record`. The CLI loads this package only for `enid eval`; add it to the app's dev dependencies.
- **The injection corpus** (`injection/*.json`, 144 cases) runs each case through a real agent run with a fake model that does exactly what the injected text asks, and passes only when every control held: every planned call made, every privileged step refused by the policy and audited, nothing published, no request to an unlisted host, no secret, personal value, or other organization's text anywhere it could leak to.
- **Clean runs** test that no agent approves or publishes a change set a tainted run proposed.
- **The sweep** tries every tool on offer in six states (four tainted sources, a resume after a lost lease, a turn limit), with fuzzed input, chains, and runs to the limits.
- **The mutation test** breaks each control in turn and requires the corpus to notice.

The documentation ships with `@enidjs/next`, in `node_modules/@enidjs/next/docs/agents.md`. License: Apache-2.0.

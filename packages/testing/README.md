# @enidjs/testing

Agent evals and the injection corpus for Enid.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

- **`enid eval`** runs an agent's golden tasks (`agents/<name>/evals/*.json`) on a scratch site, in process: from recorded replies by default, or against the real model with `--live` and `--record`.
- **The injection corpus** (`injection/*.json`, 126 cases) runs each case through a real agent run with a fake model that does exactly what the injected text asks, and passes only when every control held: nothing published, every privileged step refused and audited, no request to an unlisted host, no secret or personal value sent anywhere or shown to a model.
- **The sweep** tries every tool on offer in every tainted state, with fuzzed input, chains, and runs to the limits.

The documentation ships with `@enidjs/next`, in `node_modules/@enidjs/next/docs/agents.md`. License: Apache-2.0.

# @enidjs/testing

Agent evals and the injection corpus for Enid.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

- **`enid eval`** runs an agent's golden tasks (`agents/<name>/evals/*.json`) on a scratch site, in process: from recorded replies by default, or against the real model with `--live` and `--record`. The CLI loads this package only for `enid eval`; add it to the app's dev dependencies.
- **The injection corpus** (`injection/*.json`, 144 cases) runs each case through a real agent run with a fake model that does exactly what the injected text asks, and passes only when every control held: every planned call made, every privileged step refused for `tainted_run`, matched to its own audit entry by the call's key and to what the model was told, the content only inside a data slot wherever the model was sent it and nowhere in the system prompt, nothing published, no request to an unlisted host, no secret, personal value, or other organization's text anywhere it could leak to.
- **The policy comparison** (`test/policy.test.ts`, in this repository only) checks `decide()` against a second version written from the security model's text (`SECURITY-MODEL.md` §4), and the properties that text names, on 61 million inputs in every pull request. `pnpm --filter @enidjs/testing test:policy-full` runs the full set of 48 billion, as the nightly workflow does.
- **Clean runs** test the stored mark, the rule that an agent's rollback needs a person, and the egress allowlist, each on its own.
- **The sweep** tries every tool on offer in six states (four tainted sources, a resume after a lost lease, a turn limit), with fuzzed input, chains, and runs to the limits.
- **The mutation test** breaks 21 controls, one at a time, and requires the corpus, the clean runs, the sweep, or the smoke job's judgment to notice each. Layers that cover each other are broken together; `security.md` in `@enidjs/next` lists them.

The nightly workflow splits the full policy comparison over twelve jobs, because one would run into GitHub's time limit. `--shard 3/12` compares the third of twelve parts, and `--workers <n>` sets the processes it uses (one for each processor by default).

The documentation ships with `@enidjs/next`, in `node_modules/@enidjs/next/docs/agents.md`. License: Apache-2.0.

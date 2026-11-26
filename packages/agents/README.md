# @enidjs/agents

The ModelGateway, the only path from an Enid app to a model, and its Anthropic adapter.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

- Every call reserves its worst-case cost from the run's budgets before it is made, and settles to the actual cost after, so a budget is never overspent.
- Untrusted text goes in a delimited data slot, never in the system prompt, and a call that carries any taints its run.
- Personal data (an email address, a phone number) is refused, never sent.
- The provider's key and host are the gateway's own, not the app's.

`createEnidApp` builds it when `ENID_ANTHROPIC_API_KEY` is set. The documentation ships with `@enidjs/next`, in `node_modules/@enidjs/next/docs/models.md`. License: Apache-2.0.

# Agents

An agent is declared in code and installed by an owner. Declaring says what the agent is and what it asks for; installing grants it a subset of that, in a signed-in, stepped-up session.

```ts
// agents/seo/agent.ts
import { defineAgent } from "@enidjs/core";

export default defineAgent({
  id: "seo",
  version: "1.0.0",
  description: "Finds and fixes SEO problems.",
  triggers: [{ type: "manual" }, { type: "schedule", cron: "0 6 * * 1" }],
  capabilities: ["graph.read", "pages.write"],
  autonomy: { start: "L1", max: "L2" },
  limits: { maxTurns: 20, maxToolCalls: 50, maxSeconds: 300, maxConcurrency: 1 },
  egress: [],
});
```

- One agent per folder: `agents/<name>/agent.ts`, and the manifest's `id` must equal `<name>`.
- `version` is semantic (`1.0.0`). The deployment provides exactly the versions in its code.
- `triggers`: `manual`, `schedule` (`cron`), `event` (`name`), or `threshold` (`metric`, `op`: gt or lt, `value`).
- `capabilities`: what it asks for. The owner grants a subset at install.
- `autonomy`: the level it starts at and the most it may earn (L0 to L3).
- `limits`: turns, tool calls, seconds, and concurrent runs per run.
- `egress`: hosts it may call. Empty means no outbound network.
- The manifest is checked when the app builds; unknown keys are refused.

An agent's tools are actions: exactly the ones its granted capabilities allow, each authorized on every call.

## What the deployment provides

`enid check` (and `GET /_enid/api/check`) reports the deployment's components, actions, and agents (as `id@version`). An installed agent that names an agent this deployment does not provide fails validation, so code and graph cannot drift apart silently. Running and installing agents arrives with the agent runtime; for now, agents are declared.

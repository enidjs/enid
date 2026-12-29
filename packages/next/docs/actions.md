# Actions

An action is a typed, permissioned function. One definition serves every surface: HTTP, the CLI, MCP tools, and (later) forms and agents, with the same validation, authorization, idempotency, and audit entry.

```ts
// actions/leads.ts
import { z } from "zod";
import { defineAction } from "@enidjs/core";

export const refer = defineAction({
  id: "leads.refer",
  description: "Refer a lead to the team",
  input: z.object({ name: z.string().min(1).max(100), email: z.string().email() }),
  requires: "data.write",
  expose: "private",
  run: async ({ input, ctx }) => {
    // ctx.actor: who is calling; ctx.principal: pass this to services; ctx.projectId
    return { received: input.name };
  },
});
```

- `id`: lowercase letters, digits, dots, and dashes, unique in the app.
- `input` must be `z.object({...})`; unknown fields are rejected.
- `requires`: the capability the caller must hold (see [Security](security.md)). An action that requires `publish` is refused to everyone, since a publish has to name its change: require a write capability and propose a change set instead (see [below](#changing-the-site-from-an-action)).
- `expose`: who may call it. `private` (the default) means signed-in callers only. `anonymous` lets anyone call it, and lists it on the public MCP endpoint and the agent card ([more](#open-an-action-to-anyone)). `linked` offers it to other sites, and only one you are [connected with](connected-sites.md) can call it; such an action must also say its `dataClasses` (with `personal` when it requires `leads.read`), and is refused when it `requires` a write or `records.create`, since a connected site only reads for now. New actions should stay `private` unless they are meant for others.
- `output`, `objectives`, `monitor`: the action's contract. An exposed action must declare an output schema and objectives (`{ p95Ms, errorRate }`); `monitor.input` lets the API Monitor call it. See [Monitoring](monitor.md#action-contracts).
- `maintenance`: what [the API Maintenance agent](agents.md#the-api-maintenance-agent) does when this action regresses. `{ agent: "none" }` has it only record the regression. `{ agent: "propose" }` (the default) and `{ agent: "data" }` behave the same today: an action that fails is its code, so the agent writes a failing test (and a fix, with a code-change port) for a person to approve as a pull request. They will differ once the agent proposes data fixes for actions. Declare `monitor.input` as well: without it there is no fixture to write the test from, and the regression goes to a person.

## Calling an action

Over HTTP, with a session or an operator token:

```http
POST /_enid/api/actions/leads.refer
Content-Type: application/json
Idempotency-Key: 6a1d0c2e-5b6f-4f0e-9d3a-1c2b3a4d5e6f
Authorization: Bearer <operator token>

{"input": {"name": "Ada", "email": "ada@example.com"}}
```

The response is `{"output": ...}`. The `Idempotency-Key` (16 to 128 of `A-Z a-z 0-9 _ . : -`) is required: repeating a request with the same key returns the first result (with `Idempotent-Replayed: true`) instead of running it twice.

On the operator MCP endpoint every action is a tool named `action.<id>`, e.g. `action.leads.refer`, whose arguments are the input.

## Open an action to anyone

`expose: "anonymous"` opens an action to callers who have not signed in, over HTTP and the [public MCP endpoint](mcp.md#public-tools). So such an action:

- `requires` `graph.read` or `data.read`, and nothing else. To take in someone's details, use a [form](forms.md).
- says its `dataClasses`: `["public"]`, `["business"]`, or both, and never `personal`. You are the one who says so: Enid does not read what `run` returns, so check that it holds nothing about a person.

`enid generate` and the app refuse one that does not, and say what to change. This holds with any sign-in, your own included: your `policyContext` is not asked about such a call, and cannot give it more or refuse it. To close an action, make it `private`.

`ctx.actor` is then `{ type: "external-agent", id: "anonymous" }` and `ctx.tainted` is `true`, since a stranger wrote the input. `ctx.sites` is absent. Enid's own services still decide for that caller, so with the default sign-in they refuse `ctx.principal`: return what the action reads itself. A customer signed in to your app calls it as anyone does. One address may make 60 calls a minute, HTTP and public MCP together; over that the answer is `429` with `Retry-After`.

## Changing the site from an action

An action changes the site by proposing a change set with `ctx.propose`. It never writes the graph, and it never publishes:

```ts
run: async ({ input, ctx }) => {
  const proposed = await ctx.propose!({
    intent: "Show the new hours",
    ops: [{ op: "setProp", nodeId: "contact", instanceId: "hours", prop: "text", value: input.hours }],
  });
  return { changeSet: proposed.id, status: proposed.status }; // then: enid publish <id>
};
```

- The change set is proposed as the action's caller (`ctx.principal`), through the same service as `POST /_enid/api/change-sets`. It is validated, classified, and authorized for that caller, with their grants, their token's scopes, and their taint, then audited under their name. Calling the action needs the action's `requires`; the change needs the write capability of what it touches, as if the caller had proposed it.
- A caller who may not make the change gets `403` from the action. A change that is not valid gets `400` with what to fix. Otherwise `propose` returns `{id, status, findings}`: `approved`, `awaiting_approval`, or `invalid`, as for any proposal.
- Publishing is a separate decision: `enid publish <id>`, the publish route, or MCP. A run that read untrusted content is tainted, so its caller cannot publish what it proposed.
- `ctx.propose` is there when the host gives the action runner its change-set service. `createEnidApp` always does. It works only while `run` runs.
- A run that fails after it proposed keeps its `Idempotency-Key`: a retry with that key answers `500` with the change set's id instead of proposing again. The key is remembered by the server process that ran the call; a retry that reaches another process runs again, so check for the change set first when you run several.

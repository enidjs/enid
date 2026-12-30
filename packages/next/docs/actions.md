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
- `expose`: who may call it. `private` (the default) means signed-in callers only. `anonymous` lets anyone call it, and lists it on the public MCP endpoint. `linked` offers it to other sites, and only one you are [connected with](connected-sites.md) can call it; such an action must also say its `dataClasses` (with `personal` when it requires `leads.read`), and is refused when it `requires` a write or `records.create`, since a connected site only reads for now. New actions should stay `private` unless they are meant for others.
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

A key is remembered for 24 hours after its call completed, by the server process that ran it, and until that process restarts. After that, the same key runs the action again. While a call runs, a second one with its key gets `409`.

The results kept take at most about 16 MB of memory. A very busy site can reach that before the 24 hours are up, and then forgets some results early:

- Results of actions whose `requires` is a read (`graph.read`, `data.read`, `leads.read`, `records.own.read`, `analytics.read`, `backend.read`) go first, so an action that changes something must require a capability that is not a read.
- Then the oldest results of the caller that holds the most, so a caller that sends many calls loses its own results before anyone else's. Everyone who is not signed in counts as one caller.
- If one result alone is larger than that, a repeat of a read runs again, and a repeat of any other call gets `409`, which says that it already ran.

On the operator MCP endpoint every action is a tool named `action.<id>`, e.g. `action.leads.refer`, whose arguments are the input.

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
- A run that fails after it proposed keeps its `Idempotency-Key`: a retry with that key answers `500` with the change set's id instead of proposing again. The key is remembered [for a day, by the server process that ran the call](#calling-an-action); a retry after that, or one that reaches another process, runs again, so check for the change set first when you run several.

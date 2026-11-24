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
- `requires`: the capability the caller must hold (see [Security](security.md)).
- `expose`: who may call it. `private` (the default) means signed-in callers only. `anonymous` lets anyone call it, and lists it on the public MCP endpoint. New actions should stay `private` unless they are meant for the public.
- `output`, `objectives`, `monitor`: the action's contract. An exposed action must declare an output schema and objectives (`{ p95Ms, errorRate }`); `monitor.input` lets the API Monitor call it. See [Monitoring](monitor.md#action-contracts).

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

## Changing the site from an action

Inside `run`, use `ctx.principal` (not `ctx.actor`) when calling the change-set services, so an operator token's scopes still apply to what the action does.

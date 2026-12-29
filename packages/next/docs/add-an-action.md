# Give agents an action

An action is a typed function that people, the CLI, the operator API, and agents can call. It gives an agent a precise job, "set the opening hours", with a schema for what it may send. In this tutorial you write one that proposes new opening hours, then call it over HTTP and as an agent's MCP tool.

It continues from [Write a component](write-a-component.md): the home page has a text instance with id `hours` inside the callout. Have the app running, with `ENID_URL` and `ENID_TOKEN` set.

## Write it

Create `actions/hours.ts`:

```ts
// actions/hours.ts
import { z } from "zod";
import { defineAction } from "@enidjs/core";

export const setHours = defineAction({
  id: "site.set-hours",
  description: "Propose new opening hours for the home page",
  input: z.object({ hours: z.string().min(1).max(80) }),
  requires: "pages.write",
  expose: "private",
  run: async ({ input, ctx }) => {
    const proposed = await ctx.propose!({
      intent: "Show the new opening hours",
      ops: [{ op: "setProp", nodeId: "home", instanceId: "hours", prop: "text", value: input.hours }],
    });
    return { changeSet: proposed.id, status: proposed.status };
  },
});
```

- `input` is a strict schema. A call with a missing or extra field is refused before `run` starts.
- `requires` is the capability the caller must hold. `decide()` checks it on every call, with the caller's current grants: see [Permissions](permissions.md).
- `expose: "private"` means only signed-in callers and operator tokens can call it. Leave it private unless the action is meant for the public: one [open to anyone](actions.md#open-an-action-to-anyone) may only read.
- `ctx.propose` proposes a change set as the caller, with the caller's permissions. An action never writes the graph and never publishes; publishing stays a separate decision.

`npm run dev` picks the file up and adds it to `enid.gen.ts`.

## Call it over HTTP

```bash
curl -s -X POST http://localhost:3000/_enid/api/actions/site.set-hours \
  -H "Authorization: Bearer $ENID_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: hours-2026-12-16-a" \
  -d '{"input":{"hours":"Monday to Saturday, 9 to 6"}}'
```

```json
{"output":{"changeSet":"60a19b14-be16-4ffe-95a0-2e71b8603e1f","status":"approved"}}
```

The `Idempotency-Key` is required. Sending the same request again with the same key returns the first result instead of proposing twice, so a retry after a network error is safe.

## Call it as an agent

On the operator MCP endpoint, every action is a tool named `action.<id>`. An agent connected as in [step 6 of the quickstart](quickstart.md#6-let-an-agent-change-it) sees `action.site.set-hours` in its tool list and can call it with `{"hours": "..."}`. The same call with curl:

```bash
curl -s http://localhost:3000/_enid/mcp \
  -H "Authorization: Bearer $ENID_TOKEN" \
  -H "Content-Type: application/json" \
  -H "MCP-Protocol-Version: 2025-06-18" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"action.site.set-hours","arguments":{"hours":"Every day, 8 to 8"}}}'
```

```json
"structuredContent": { "output": { "changeSet": "41db7e78-bba0-450a-9fe1-0c7e59b4b9d5", "status": "approved" } }
```

Publish the change set it returns:

```bash
npx enid publish <change set id>
```

Reload http://localhost:3000: the callout says "Every day, 8 to 8".

## What an action is for

An action turns a job into one typed function. Its input schema limits what a caller can send, its name and description tell an agent what it is for, `decide()` checks the caller on every call, and what it proposes is still a change set that a person can review, preview, and roll back.

An action does not replace permissions. A token that can call this one holds `pages.write`, so it could also propose other page changes with `enid.propose`. To limit what an agent can change, limit its token's scopes, or its grants when you install it as an agent (see [Agents and trust](agents-and-trust.md)), and keep `publish` from it so that a person decides what goes live.

## What you learned

- An action is `defineAction` in `actions/`: an id, a strict input schema, the capability it requires, and who may call it.
- One definition serves HTTP (`POST /_enid/api/actions/<id>`) and MCP (`action.<id>`), with the same checks.
- An action proposes through `ctx.propose`, as its caller; it never publishes.

[Actions](actions.md) has the rest: output schemas, objectives, and monitoring. Next: [Review changes from others](review-changes.md).

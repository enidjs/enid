# Troubleshooting

Every Enid error says what to change. Find yours below if the message alone is not enough.

| You see | Do this |
|---|---|
| `Set ENID_TOKEN to an operator token` | `export ENID_TOKEN=$(npx enid token --dev-user owner)` on a dev site, or mint one at `POST /_enid/api/tokens` while signed in. |
| `The token has expired` / `was revoked` | Mint a new token. An agent that signed in renews its own; if it was disconnected, connect it again. |
| `This assistant cannot be connected` | The page says what is wrong with the agent's request. Start again from the agent. If it stays, the agent does not support what [MCP](mcp.md#what-a-client-needs-to-support) lists: mint it a token instead. |
| An agent asks you to sign in again and again | Its connection ended: after 90 days, after 30 without use, because someone disconnected it at `/_enid/connect`, or because a used refresh token came back. Connect it again. If it happens every few minutes, two copies of the agent share one sign-in: connect each on its own. |
| `The token is for another project` / `another deployment` | Mint one on the site you are calling; tokens are bound to one project and one address (`ENID_RESOURCE`). |
| `Refusing to send a token to http://…` | Use `https:`; plain `http:` is allowed only for this machine. |
| `Not allowed (capability_not_granted)` | Your role or token lacks the capability. Mint a token with the scope, or ask an owner. |
| `Not allowed (step_up_required)` | Sign in again (the response's `stepUp` says where). Tokens never have step-up, so do it in the browser: for a change set, at `/_enid/approvals/<id>`. |
| `awaiting_approval (step_up_to_publish)` | Not an error: the change is stored. An owner or admin who signed in recently previews and approves it at `/_enid/approvals`; a token cannot. |
| `Not allowed (project_frozen)` | The project is frozen. An owner unfreezes it after the incident. |
| `approval_needs_sign_in` | A token tried to approve a change. Only a signed-in person does: open the link in the refusal, or `/_enid/approvals/<id>`. |
| A change set is `awaiting_approval` | Someone who may publish it opens `/_enid/approvals/<id>`, signed in, and presses **Approve and publish**. |
| A change on `/_enid/approvals` has no button to approve it | Read to its last page: the buttons are there. If a value is hidden because it looks like a secret, reject the change and propose it again without that value. |
| A change set is `approved`, and the site has not changed | Approving does not publish. Press **Publish** under "Approved, not live yet" on `/_enid/approvals`, or run `enid publish <id>`. |
| A change set is `invalid` | Read its findings; each names the node, instance, and fix. Propose again. |
| `conflict` on publish | Something else changed the same part first. Pull again, redo the edit, push again. |
| `… is marked published, but there is no record that it was ever live` | An earlier release stopped while publishing it, or is still publishing it during an upgrade. Wait a minute, then check the site. Propose the same operations again only if the change is not there. |
| `… which is not registered` | The page uses a component this deployment does not have. Add it in `components/`, or use one it lists. |
| `does not validate against this deployment` | The version uses components or agents the code no longer provides (drift). Deploy code that provides them, or roll back to a version that passes `enid check`. |
| `enid.gen.ts is out of date` | Run `npx enid generate`, then commit. |
| `The app's definitions have N problems` | Each line names the file and the fix (no export, duplicate id, agent folder mismatch). |
| `Send the value of the __Host-enid-csrf cookie in the x-enid-csrf header` | A browser request from your page must echo the token. Calls from scripts and agents should use a bearer token instead of cookies. |
| `This request came from another site` | Mutations are accepted from the site's own pages; add other origins of yours to `allowedOrigins`. |
| `The dev store is for development only` | Production needs `storage` (PostgreSQL) and `auth` in `createEnidApp`; see [Configuration](configuration.md). |
| `createEnidApp has no storage` / `has no auth`, `this is not development mode` | Locally, run `npm run dev` (`enid dev`, which sets `ENID_DEV=1`) instead of `next dev`. Anywhere else, set `NODE_ENV=production` and pass `storage` and `auth`; see [Configuration](configuration.md#development). |
| `Development sign-in answers only on this machine` | Open the site at http://localhost:3000. To sign in at another address (a phone, a tunnel), start it with `ENID_DEV_HOSTS` set to that host name; see [Who can reach a development site](configuration.md#who-can-reach-a-development-site). |
| The development site does not answer at this computer's network address | `enid dev` listens on this machine only. Name a host to listen elsewhere: `npx enid dev -- -H 0.0.0.0`. |
| `Port … is in use by another program` | Stop the program that uses the port, or choose another one: `npx enid dev -- -p 4001`. |
| `This change was not saved to … its lock was taken over` | The process was stopped for 10 seconds or more (the computer slept, or a debugger held it) while others went on. Do the change again. |
| `The dev store … has been locked for 20 s by another process` | The process it names is stuck, often stopped in a debugger. Let it go on, or stop it. |
| `createEnidApp needs this site's public address in production` | Set `ENID_RESOURCE` to the address visitors use, e.g. `https://www.example.com`. |
| `There is no app/ or src/app/` (enid init) | Enid needs the App Router. |
| `eval() is not supported in this environment`, or Next's dev badge drawn without styles, in development | Update to Enid 0.2.1 or later: its proxy relaxes the policy for Next's dev tools in development only. If you call `contentSecurityPolicy` yourself, pass `development: process.env.NODE_ENV === "development"`. |

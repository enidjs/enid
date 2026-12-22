# Troubleshooting

Every Enid error says what to change. Find yours below if the message alone is not enough.

| You see | Do this |
|---|---|
| `Set ENID_TOKEN to an operator token` | `export ENID_TOKEN=$(npx enid token --dev-user owner)` on a dev site, or mint one at `POST /_enid/api/tokens` while signed in. |
| `The token has expired` / `was revoked` | Mint a new token. |
| `The token is for another project` / `another deployment` | Mint one on the site you are calling; tokens are bound to one project and one address (`ENID_RESOURCE`). |
| `Refusing to send a token to http://…` | Use `https:`; plain `http:` is allowed only for this machine. |
| `Not allowed (capability_not_granted)` | Your role or token lacks the capability. Mint a token with the scope, or ask an owner. |
| `Not allowed (step_up_required)` | Sign in again (the response's `stepUp` says where). Tokens never have step-up, so do it in the browser: for a change set, at `/_enid/approvals/<id>`. |
| `Not allowed (project_frozen)` | The project is frozen. An owner unfreezes it after the incident. |
| A change set is `awaiting_approval` | Someone who may publish it opens `/_enid/approvals/<id>`, or runs `enid approve <id>` and `enid publish <id>`. |
| A change on `/_enid/approvals` has no button to approve it | Read to its last page: the buttons are there. If a value is hidden because it looks like a secret, reject the change and propose it again without that value. |
| A change set is `approved`, and the site has not changed | Approving does not publish. Press **Publish** under "Approved, not live yet" on `/_enid/approvals`, or run `enid publish <id>`. |
| A change set is `invalid` | Read its findings; each names the node, instance, and fix. Propose again. |
| `conflict` on publish | Something else changed the same part first. Pull again, redo the edit, push again. |
| `… which is not registered` | The page uses a component this deployment does not have. Add it in `components/`, or use one it lists. |
| `does not validate against this deployment` | The version uses components or agents the code no longer provides (drift). Deploy code that provides them, or roll back to a version that passes `enid check`. |
| `enid.gen.ts is out of date` | Run `npx enid generate`, then commit. |
| `The app's definitions have N problems` | Each line names the file and the fix (no export, duplicate id, agent folder mismatch). |
| `Send the value of the __Host-enid-csrf cookie in the x-enid-csrf header` | A browser request from your page must echo the token. Calls from scripts and agents should use a bearer token instead of cookies. |
| `This request came from another site` | Mutations are accepted from the site's own pages; add other origins of yours to `allowedOrigins`. |
| `The dev store is for development only` | Production needs `storage` (PostgreSQL) and `auth` in `createEnidApp`; see [Configuration](configuration.md). |
| `createEnidApp has no storage` / `has no auth`, `this is not development mode` | Locally, run `npm run dev` (`enid dev`, which sets `ENID_DEV=1`) instead of `next dev`. Anywhere else, set `NODE_ENV=production` and pass `storage` and `auth`; see [Configuration](configuration.md#development). |
| `createEnidApp needs this site's public address in production` | Set `ENID_RESOURCE` to the address visitors use, e.g. `https://www.example.com`. |
| `There is no app/ or src/app/` (enid init) | Enid needs the App Router. |
| `eval() is not supported in this environment`, or Next's dev badge drawn without styles, in development | Update to Enid 0.2.1 or later: its proxy relaxes the policy for Next's dev tools in development only. If you call `contentSecurityPolicy` yourself, pass `development: process.env.NODE_ENV === "development"`. |

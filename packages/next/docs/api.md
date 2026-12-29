# JavaScript API

The functions and values an app imports from Enid's packages. Each row links to the page that explains it. A test reads this page and checks that every name here is exported by its package, and that every Enid import in the docs' examples is listed here, so the two cannot drift apart.

All packages need Node.js 24 or later and are ES modules.

## `@enidjs/core`

The graph, change sets, classification, and authorization. It has no host dependencies, so it runs anywhere.

| Export | What it is | See |
|---|---|---|
| `defineComponent` | Declares a component: id, version, strict prop schema, slots, and render function. Put it in `components/`. | [Write a component](write-a-component.md) |
| `defineAction` | Declares an action: id, strict input schema, required capability, exposure, and `run`. Put it in `actions/`. | [Actions](actions.md) |
| `defineAgent` | Declares an agent's manifest: triggers, capabilities it asks for, autonomy, limits, and egress. Put it in `agents/<name>/agent.ts`. | [Agents](agents.md) |
| `PlainText` | `PlainText(max)`: a prop schema for text of at most `max` characters, rendered as text. | [Components](components.md#your-own-components) |
| `SafeUrl` | A prop schema for a link: `https:`, `mailto:`, `tel:`, a same-site path, or an anchor. | [Components](components.md#urls) |
| `ImageUrl` | A prop schema for an image: `https:` on an allowed host, or a same-site path. | [Components](components.md#urls) |
| `classify` | `classify(ops, typeOf)`: a change's rung, risk class, and whether it is destructive or changes routing. | [Permissions](permissions.md#what-a-change-touches) |
| `decide` | `decide(input)`: `allow`, `require_approval`, or `deny`, with a reason. The only place permissions are decided. | [Permissions](permissions.md#what-decide-answers) |
| `CAPABILITIES` | Every capability, in order. | [Security](security.md#capabilities) |
| `TAINT_REVOKED` | The capabilities a tainted run loses. | [Agents and trust](agents-and-trust.md#taint) |

## `@enidjs/next`

The Next.js adapter.

| Export | What it is | See |
|---|---|---|
| `createEnidApp` | Creates the app's Enid instance in `enid/site.ts`: storage, sign-in, SEO, deliveries, models, and policy. | [Configuration](configuration.md#createenidapp-options) |
| `enidProxy` | The proxy for `proxy.ts`: a nonce Content-Security-Policy and HTTPS rules on every response. | [Security](security.md#content-security-policy) |
| `defineModels` | Declares the models agents may use, in `enid/models.ts`. | [Models](models.md#choosing-a-model) |
| `defineHandoff` | Declares a hand-off from a tainted run to a clean one, with a strict schema. | [Agents](agents.md#handing-off-to-a-clean-run) |
| `nodeRef` | A hand-off field that holds the id of a node of the given types. | [Agents](agents.md#handing-off-to-a-clean-run) |
| `webhook` | A delivery that posts a form's records or Enid's notices to a URL. | [Configuration](configuration.md#outbound-requests) |
| `referTo` | A delivery that passes a customer on to a connected site, when they agreed to it. | [Connect with another site](connected-sites.md#pass-on-a-customer) |
| `secretHeader` | A request header whose value comes from the secret broker, never from code. | [Configuration](configuration.md#outbound-requests) |
| `PageTemplate` | A type: a page template offered in the site editor. | [Site editor](site-editor.md#page-templates) |

## `@enidjs/next/config`

| Export | What it is | See |
|---|---|---|
| `withEnid` | Wraps `next.config`'s export. `enid init` adds it. | [Configuration](configuration.md#next-config) |

## `@enidjs/next/errors`

| Export | What it is | See |
|---|---|---|
| `EnidError` | The default export of `app/error.tsx`: the error screen in the site's design, and a developer panel in development. | [Errors and not-found pages](errors.md) |
| `EnidGlobalError` | The default export of `app/global-error.tsx`. | [Errors and not-found pages](errors.md) |

## `@enidjs/postgres`

Storage on PostgreSQL 14 or later, with row-level security for each tenant.

| Export | What it is | See |
|---|---|---|
| `connectAsApp` | Connects as the application role, never as a superuser or the table owner. | [Configuration](configuration.md#production) |
| `postgresAdapter` | The storage adapter `createEnidApp` takes as `storage`. | [Configuration](configuration.md#production) |

## `@enidjs/server`

Web-standard handlers behind the operator API and MCP. Apps rarely import it; these are useful in tests and tools.

| Export | What it is | See |
|---|---|---|
| `ROLE_CAPABILITIES` | The capabilities each role holds. | [Permissions](permissions.md#roles) |

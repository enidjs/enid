# Errors and not-found pages

When a page breaks, an Enid site shows its own screen, in the site's theme, instead of Next.js's default. A visitor sees a short apology. The developer sees the error itself and can hand it to a coding agent.

## The three files

`create-enid-app` and `enid init` add them, unless the app has its own:

| File | Contents | Shows |
|---|---|---|
| `app/error.tsx` | `"use client"; export { EnidError as default } from "@enidjs/next/errors";` | A page that throws while rendering. |
| `app/global-error.tsx` | `"use client"; export { EnidGlobalError as default } from "@enidjs/next/errors";` | An error in the root layout itself. It brings its own `<html>` and `<body>`. |
| `app/not-found.tsx` | `import { enid } from "../enid/site"; export default enid.NotFound;` | An address no page matches, and `notFound()`. |

Each links the site's `/_enid/theme.css`, so it uses the site's colours, fonts and corners. None uses an inline `style` attribute, which the Content-Security-Policy would block.

## What a visitor sees

In production, a visitor sees "Something went wrong on this page", with **Try again** and **Go home** buttons. Below them is a reference code: Next's error digest, which also appears in the server's log next to the full error. The message and stack never reach the browser, because a server error's text can hold file paths, ids or data. A missing page says "This page isn't here", with a link home.

## What the developer sees

When `NODE_ENV` is `development` (`enid dev`), the error screen becomes the **developer panel**:

- the error's name and message, the route, and the top of the stack;
- **Copy prompt for Claude Code**: a ready prompt with the error and the route. It tells the agent to follow Enid's fix instruction, to use the dev server's MCP endpoint to confirm the fix, and to finish with `enid check`. Any coding agent can use it;
- **Try again**.

The not-found page also lists the site's published pages in development, so a mistyped address is easy to spot. Every value renders as text; an error's message cannot add markup to the page. Nothing on these screens calls a model.

Next.js's own error overlay still opens over the page for an error in development. Close it to see Enid's panel beneath, or leave both: they show the same error.

## Agents read errors directly

Next.js 16 serves an MCP endpoint at `/_next/mcp` while `next dev` runs. `get_errors` returns the current errors, source-mapped; `get_routes` lists the routes; `compile_route` checks that a route builds. `enid init` writes a `.mcp.json` that connects coding agents to it through Vercel's `next-devtools-mcp`, pinned to an exact version, beside the site's own tools:

```json
{
  "mcpServers": {
    "enid": { "type": "http", "url": "http://localhost:3000/_enid/mcp" },
    "next-devtools": { "command": "npx", "args": ["-y", "next-devtools-mcp@0.4.2"] }
  }
}
```

The loop an agent follows (also in the app's `AGENTS.md`): read the error with `get_errors`; if it is one of Enid's, do what it says (Enid writes errors as fix instructions); fix the code; confirm with `compile_route`; then run `npx enid check --json`. To change the site's pages rather than its code, the agent uses the `enid` tools, which ask you to sign in once ([MCP](mcp.md#connecting)).

## What development relaxes in the policy

Two things in the Content-Security-Policy differ in development (`NODE_ENV=development`), and only there. Both follow the development policy in Next.js's own guide:

- `script-src` adds `'unsafe-eval'`. React uses `eval` in development to rebuild a server error's stack in the browser. Without it, every page showed a false error: "eval() is not supported in this environment".
- `style-src` allows `'unsafe-inline'` instead of the nonce. Next's dev tools (the badge and the error overlay) add `<style>` elements without a nonce, and were otherwise drawn unstyled. A nonce in the same directive would cancel `'unsafe-inline'`, so development leaves it out.

Scripts still need the nonce in development. Production, tests, and an unset `NODE_ENV` keep the strict policy described in [Security](security.md#content-security-policy).

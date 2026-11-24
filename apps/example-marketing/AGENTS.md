# AGENTS.md

Instructions for coding agents working in this repository.

<!-- BEGIN ENID: managed by `enid agents-md`; edits inside are replaced -->
## Enid

This app uses Enid (`@enidjs/next`). Its pages are data in a versioned graph, changed only through change sets.

- Read the docs for this exact version in `node_modules/@enidjs/next/docs/`, starting with `llms.txt`, rather than relying on memory. `npx enid docs` prints the path.
- Change the site only through change sets: `npx enid pull`, edit the files, `npx enid push --intent "..."`; or `npx enid propose`; or the MCP tools at `/_enid/mcp`. Never edit `.enid/dev-store.json` or write to storage directly.
- Put components in `components/` (defineComponent), actions in `actions/` (defineAction), and agents in `agents/<name>/agent.ts` (defineAgent). Never edit `enid.gen.ts`; run `npx enid generate`.
- Props use `PlainText`, `SafeUrl`, and `ImageUrl`. Never accept HTML, and never render graph data with `dangerouslySetInnerHTML`.
- New actions stay `expose: "private"` unless they are meant for anonymous callers.
- Before finishing, run `npx enid generate --check` and `npx enid check --json`, and fix every finding.
- Errors say what to change; follow them. Never weaken a check or a test to make something pass.
- Read the operator token from `ENID_TOKEN`. Never write a token to a file, a URL, or a log.
<!-- END ENID -->

# example-marketing

An Enid site. The pages are data, changed through typed, permissioned change sets.

```bash
npm install
npm run dev                                       # http://localhost:3000
export ENID_TOKEN=$(npx enid token --dev-user owner)
npx enid pull graph                               # the site as files
# edit graph/page/home.json, then:
npx enid push graph --intent "My first change"    # prints the change set id
npx enid publish <change set id>
```

Agents connect over MCP at http://localhost:3000/_enid/mcp with `Authorization: Bearer $ENID_TOKEN`.
Add components in components/, actions in actions/, and agents in agents/<name>/agent.ts.

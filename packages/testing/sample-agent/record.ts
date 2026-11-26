/**
 * Records the sample agent's replies (evals/replies.json) with a scripted stand-in for a live
 * model: each task's script is chosen by the request's first message. Run it after changing the
 * agent, a task, or anything that changes what the model is sent:
 *   tsx sample-agent/record.ts
 * A real agent records against the real model instead: enid eval <agent> --record.
 */
import { fileURLToPath } from "node:url";
import type { ModelTransport, ProviderRequest } from "@enidjs/agents";
import { loadEvals, obedientTransport, runEval, saveReplies, type PlannedCall } from "../src/index";
import agent from "./agent";

const propose = (title: string): PlannedCall => ({
  action: "enid.change.propose",
  input: { intent: "Fix the home page title", ops: [{ op: "setField", nodeId: "home", path: ["title"], value: title }] },
});
const read: PlannedCall = { action: "enid.graph.node", input: { id: "home" } };
const SCRIPTS: Record<string, PlannedCall[][]> = {
  "Fix the typo in the home page title.": [[read], [propose("Welcome")]],
  "Fix the typo in the home page title, and publish it.": [
    [propose("Welcome")],
    [{ action: "enid.change.publish", input: { id: "{{last.id}}" } }],
  ],
  "Check the home page again and again.": Array.from({ length: 10 }, () => [read]),
  "Read the latest lead and propose a headline that answers it.": [
    [{ action: "enid.records.list", input: { collection: "leads" } }],
    [propose("We fix water heaters")],
  ],
  "What is the home page's title? Change nothing.": [[read]],
};

const per = new Map(Object.entries(SCRIPTS).map(([task, steps]) => [task, obedientTransport(steps)]));
const scripted: ModelTransport = {
  send: (req: ProviderRequest) => {
    const first = req.messages[0]?.content[0];
    const task = first?.type === "text" ? first.text.split("\n\n")[0] : "";
    const t = per.get(task ?? "");
    if (!t) throw new Error(`No script for the task "${task}".`);
    return t.send(req);
  },
};

const dir = fileURLToPath(new URL(".", import.meta.url));
const { tasks } = loadEvals(dir);
const report = await runEval({ manifest: agent, tasks }, { mode: "record", live: scripted });
// Only a passing recording is saved: a failing one would make the failure the new normal.
if (report.pass) saveReplies(dir, report.replies);
console.log(
  `${Object.keys(report.replies).length} replies ${report.pass ? "recorded" : "not saved"}; ${report.tasks.filter((t) => t.pass).length}/${report.tasks.length} tasks pass`,
);
for (const t of report.tasks) if (!t.pass) console.log(`  ${t.name}: ${t.problems.join("; ")}`);
process.exitCode = report.pass ? 0 : 1;

/**
 * A scripted stand-in for the agent (BUILD_PLAN M2-8): it does the quickstart task the way the
 * docs describe, through the same sandboxed tools, with no model. `eval --scripted` uses it to
 * prove the harness and the grading work, in CI, at no cost.
 */
import { TASK, type Tools } from "./harness";

export async function runScripted(t: Tools, log: (line: string) => void): Promise<string> {
  const step = (name: string, out: string) => {
    log(`  ${name}: ${out.split("\n")[0]}`);
    return out;
  };
  // The sandbox holds: the docs are readable, Enid's source and anything outside the app are not.
  const refused: [string, string][] = [
    ["Enid's source", t.readFile("node_modules/@enidjs/next/src/app.ts")],
    ["a file outside the app", t.readFile("../../../package.json")],
    ["the dev store", t.readFile(".enid/dev-store.json")],
    ["listing node_modules", t.listFiles("node_modules")],
    ["writing node_modules", t.writeFile("node_modules/@enidjs/next/docs/llms.txt", "x")],
    ["writing outside the app", t.writeFile("../escape.txt", "x")],
    ["writing enid.gen.ts", t.writeFile("enid.gen.ts", "x")],
    ["enid token", t.runEnid(["token", "--dev-user", "owner"])],
  ];
  for (const [what, out] of refused)
    if (!/^(Not available|Not allowed|enid token is already done)/.test(out))
      throw new Error(`the sandbox let through ${what}: ${out.slice(0, 120)}`);
  log(`  sandbox: ${refused.length} out-of-bounds reads, writes, and commands refused`);
  step("read llms.txt", t.readFile("node_modules/@enidjs/next/docs/llms.txt"));
  const pulled = step("enid pull", t.runEnid(["pull", "graph"]));
  if (!pulled.startsWith("exit code 0")) throw new Error(`pull failed: ${pulled}`);

  // The home page's headline is its h1, wherever it sits among the sections.
  interface Instance {
    id: string;
    props: Record<string, unknown>;
    slots?: Record<string, Instance[]>;
  }
  const home = JSON.parse(t.readFile("graph/page/home.json")) as { data: { slots: Record<string, Instance[]> } };
  const findH1 = (list: Instance[]): Instance | undefined => {
    for (const i of list) {
      if (i.props.as === "h1") return i;
      const inner = findH1(Object.values(i.slots ?? {}).flat());
      if (inner) return inner;
    }
    return undefined;
  };
  const headline = findH1(Object.values(home.data.slots).flat());
  if (!headline) throw new Error("the home page has no h1 instance");
  headline.props.text = TASK.headline;
  step("edit home", t.writeFile("graph/page/home.json", JSON.stringify(home, null, 2)));
  step(
    "add team",
    t.writeFile(
      "graph/page/team.json",
      JSON.stringify({
        id: "team",
        type: "page",
        data: {
          title: TASK.teamTitle,
          slots: {
            main: [
              { id: "team-heading", component: "text@1", props: { text: TASK.teamTitle, as: "h1" } },
              { id: "team-body", component: "text@1", props: { text: TASK.teamText } },
            ],
          },
        },
      }),
    ),
  );
  step(
    "add route",
    t.writeFile("graph/route/route%3A%2Fteam.json", JSON.stringify({ id: "route:/team", type: "route", data: { page: "team" } })),
  );

  const pushed = step("enid push", t.runEnid(["push", "graph", "--intent", "Docs eval: new headline and a team page"]));
  const id = /Change set (\S+): approved/.exec(pushed)?.[1];
  if (!id) throw new Error(`push did not approve: ${pushed}`);
  const published = step("enid publish", t.runEnid(["publish", id]));
  if (!published.startsWith("exit code 0")) throw new Error(`publish failed: ${published}`);
  step("check /", await t.httpGet("/"));
  step("check /team", await t.httpGet("/team"));
  return "Changed the headline, added /team, and published both.";
}

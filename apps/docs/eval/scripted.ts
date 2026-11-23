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

  const home = JSON.parse(t.readFile("graph/page/home.json")) as {
    data: { slots: { main: { slots?: { children?: { id: string; props: Record<string, unknown> }[] } }[] } };
  };
  const headline = home.data.slots.main[0]?.slots?.children?.find((i) => i.id === "headline");
  if (!headline) throw new Error("the welcome page has no headline instance");
  headline.props.text = TASK.headline;
  step("edit home", t.writeFile("graph/page/home.json", JSON.stringify(home, null, 2)));
  step(
    "add about",
    t.writeFile(
      "graph/page/about.json",
      JSON.stringify({
        id: "about",
        type: "page",
        data: {
          title: TASK.aboutTitle,
          slots: {
            main: [
              { id: "heading", component: "text@1", props: { text: TASK.aboutTitle, as: "h1" } },
              { id: "body", component: "text@1", props: { text: TASK.aboutText } },
            ],
          },
        },
      }),
    ),
  );
  step(
    "add route",
    t.writeFile("graph/route/route%3A%2Fabout.json", JSON.stringify({ id: "route:/about", type: "route", data: { page: "about" } })),
  );

  const pushed = step("enid push", t.runEnid(["push", "graph", "--intent", "Docs eval: new headline and an about page"]));
  const id = /Change set (\S+): approved/.exec(pushed)?.[1];
  if (!id) throw new Error(`push did not approve: ${pushed}`);
  const published = step("enid publish", t.runEnid(["publish", id]));
  if (!published.startsWith("exit code 0")) throw new Error(`publish failed: ${published}`);
  step("check /", await t.httpGet("/"));
  step("check /about", await t.httpGet("/about"));
  return "Changed the headline, added /about, and published both.";
}

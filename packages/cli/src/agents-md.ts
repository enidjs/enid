/**
 * The managed section of an app's AGENTS.md (BUILD_PLAN M2-7; SPEC §13), for coding agents.
 *
 * enid init writes it and `enid agents-md` refreshes it after an upgrade, so the version it names
 * and the docs it points to always match the installed @enidjs/next. Only the text between the
 * BEGIN and END markers is Enid's; everything else in AGENTS.md is the app's and is never touched.
 * `enid agents-md --check` fails CI when the section is missing or stale.
 */
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const BEGIN = "<!-- BEGIN ENID: managed by `enid agents-md`; edits inside are replaced -->";
export const END = "<!-- END ENID -->";
export const DOCS_PATH = "node_modules/@enidjs/next/docs/";

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

/** The installed @enidjs/next: its version and docs folder, looked up from root upwards. */
export async function installedEnid(root: string): Promise<{ version: string; docs: string } | null> {
  let dir = root;
  for (;;) {
    const pkg = join(dir, "node_modules", "@enidjs", "next", "package.json");
    if (await exists(pkg)) {
      const version = (JSON.parse(await readFile(pkg, "utf8")) as { version?: string }).version ?? "unknown";
      return { version, docs: join(dirname(pkg), "docs") };
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export function managedSection(version: string | null): string {
  return `${BEGIN}
## Enid

This app uses Enid${version ? ` ${version}` : ""} (\`@enidjs/next\`). Its pages are data in a versioned graph, changed only through change sets.

- Read the docs for this exact version in \`${DOCS_PATH}\`, starting with \`llms.txt\`, rather than relying on memory. \`npx enid docs\` prints the path.
- Change the site only through change sets: \`npx enid pull\`, edit the files, \`npx enid push --intent "..."\`; or \`npx enid propose\`; or the MCP tools at \`/_enid/mcp\`. Never edit \`.enid/dev-store.json\` or write to storage directly.
- Put components in \`components/\` (defineComponent), actions in \`actions/\` (defineAction), and agents in \`agents/<name>/agent.ts\` (defineAgent). Never edit \`enid.gen.ts\`; run \`npx enid generate\`.
- Props use \`PlainText\`, \`SafeUrl\`, and \`ImageUrl\`. Never accept HTML, and never render graph data with \`dangerouslySetInnerHTML\`.
- New actions stay \`expose: "private"\` unless they are meant for anonymous callers.
- Before finishing, run \`npx enid generate --check\` and \`npx enid check --json\`, and fix every finding.
- Errors say what to change; follow them. Never weaken a check or a test to make something pass.
- When the app errors in development: read it with the Next.js dev server's MCP (\`.mcp.json\`, \`get_errors\`), do what Enid's message says, confirm with \`compile_route\`, then run \`npx enid check --json\`. The error page's "Copy prompt" button gives the same context.
- Read the operator token from \`ENID_TOKEN\`. Never write a token to a file, a URL, or a log.
${END}
`;
}

/** Writes or refreshes the section; with check: true, only reports. */
export async function updateAgentsMd(
  root: string,
  options: { check?: boolean } = {},
): Promise<{ path: string; existed: boolean; upToDate: boolean }> {
  const path = join(root, "AGENTS.md");
  const current = await readFile(path, "utf8").catch(() => null);
  const section = managedSection((await installedEnid(root))?.version ?? null);
  let next: string;
  if (current === null) {
    next = `# AGENTS.md\n\nInstructions for coding agents working in this repository.\n\n${section}`;
  } else {
    const start = current.indexOf(BEGIN);
    const end = current.indexOf(END);
    if (start >= 0 && end > start) {
      const after = current.slice(end + END.length).replace(/^\n/, "");
      next = `${current.slice(0, start)}${section}${after}`;
    } else {
      next = `${current}${current.endsWith("\n") ? "" : "\n"}\n${section}`;
    }
  }
  const upToDate = current === next;
  if (!upToDate && !options.check) await writeFile(path, next);
  return { path, existed: current !== null, upToDate };
}

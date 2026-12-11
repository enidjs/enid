/**
 * The app template (Track A3): create-enid-app my-app --template app.
 *
 * A small todo app, written as graph data and nothing else: a todos collection that visitors keep
 * their own records in, a page that lists them with a form to add one, and a page per todo (a param
 * route) with its details, a form to edit it, and an archive button. Visitors sign up and sign in
 * with Enid Auth (an emailed link, then a passkey); each sees only their own todos.
 *
 * The graph is written to enid/app.json, so the app the person runs is the data they can read.
 * enid/seed.ts publishes it once, on the first start, in place of the welcome page; after that the
 * app changes only through change sets, like any site. The production setup is the one the
 * marketing and blank templates share (productionFiles in marketing.ts).
 */
import { productionFiles } from "./marketing";

type Instance = { id: string; component: string; props: Record<string, unknown>; slots?: Record<string, Instance[]> };
type SeedNode = { type: string; data: Record<string, unknown> };

const node = (id: string, component: string, props: Record<string, unknown>, children?: Instance[]): Instance => ({
  id,
  component,
  props,
  ...(children ? { slots: { children } } : {}),
});
/** A page's one section: a narrow box with its parts stacked. */
const section = (id: string, children: Instance[]): Instance[] => [
  node(id, "box@1", { as: "section", padding: "xl", width: "narrow" }, [node(`${id}-stack`, "stack@1", { gap: "lg" }, children)]),
];

/** The words a visitor reads first. Plain text, changed with a change set like any other prop. */
export const APP_HOME = {
  title: "Todos",
  description: "Keep a list of things to do. Sign in to see yours.",
  heading: "Your todos, kept for you",
  text: "Sign in with your email, add a passkey, and keep a list only you can see.",
} as const;

/** The todo app as seed graph data: a new copy each time, so a caller may change it freely. */
export function appGraph(): Record<string, SeedNode> {
  const { title, description, heading, text } = APP_HOME;
  return {
    "collection:todos": {
      type: "collection",
      data: {
        name: "todos",
        fields: {
          title: { type: "text", label: "Title", personal: false },
          notes: { type: "longtext", label: "Notes", personal: false },
          done: { type: "boolean", label: "Done", personal: false },
        },
        // Each visitor creates, reads, changes, and archives only their own todos. Nobody else's.
        access: { visitor: { create: "own", read: "own", update: "own", archive: "own" } },
      },
    },
    "form:todo-new": {
      type: "form",
      data: {
        title: "Add a todo",
        collection: "todos",
        steps: [{ id: "todo", fields: [{ field: "title", required: true }, { field: "notes" }] }],
        submitLabel: "Add",
      },
    },
    "form:todo": {
      type: "form",
      data: {
        title: "Edit this todo",
        collection: "todos",
        steps: [{ id: "todo", fields: [{ field: "title", required: true }, { field: "notes" }, { field: "done" }] }],
        submitLabel: "Save",
      },
    },
    home: {
      type: "page",
      data: {
        title,
        description,
        seo: { title, description },
        slots: {
          main: section("intro", [
            node("heading", "text@1", { text: heading, as: "h1", size: "2xl", weight: "bold" }),
            node("text", "text@1", { text }),
            node("open", "button@1", { label: "Open my todos", href: "/todos" }),
            node("sign-in", "link@1", { href: "/_enid/sign-in?next=/todos", text: "Sign in or sign up" }),
          ]),
        },
      },
    },
    todos: {
      type: "page",
      data: {
        title: "My todos",
        // One visitor's own data: never indexed.
        noindex: true,
        slots: {
          main: section("todos", [
            node("todo-list", "list@1", {
              collection: "todos",
              mine: true,
              primary: { $field: "title" },
              secondary: [{ $field: "done" }],
              link: "/todos/:id",
              title: "My todos",
              empty: "No todos yet. Add your first one below.",
            }),
            node("todo-add", "form@1", { form: "form:todo-new", owner: "visitor" }),
            node("account", "link@1", { href: "/_enid/account", text: "Your account" }),
          ]),
        },
      },
    },
    todo: {
      type: "page",
      data: {
        title: "A todo",
        noindex: true,
        slots: {
          main: section("todo", [
            node("todo-one", "record@1", {
              collection: "todos",
              id: { $param: "id" },
              title: { $field: "title" },
              fields: [{ field: "notes" }, { field: "done" }],
              missing: "This todo is not here. It may be archived, or it is not yours.",
            }),
            node("todo-edit", "form@1", { form: "form:todo", record: { $param: "id" } }),
            node("todo-archive", "button@1", {
              label: "Archive",
              action: "archive",
              collection: "todos",
              record: { $param: "id" },
              then: "/todos",
              variant: "secondary",
            }),
            node("back", "link@1", { href: "/todos", text: "All my todos" }),
          ]),
        },
      },
    },
    "route:/": { type: "route", data: { page: "home" } },
    "route:/todos": { type: "route", data: { page: "todos" } },
    "route:/todos/:id": { type: "route", data: { page: "todo" } },
  };
}

export function appFiles(name: string): Record<string, string> {
  return {
    "enid/app.json": `${JSON.stringify(appGraph(), null, 2)}\n`,
    "enid/seed.ts": `/**
 * The app's first content (create-enid-app --template app): the todo app in app.json, published
 * once, on the first start, in place of the welcome page. After that the app changes only through
 * change sets (enid push, MCP, the operator API), and editing app.json changes nothing on an app
 * that has content: pull the live graph with enid pull graph instead.
 */
import type { EnidAppOptions } from "@enidjs/next";
import app from "./app.json";

type InitialGraph = NonNullable<EnidAppOptions["initialGraph"]>;

export const initialGraph: InitialGraph = () => structuredClone(app) as unknown as ReturnType<InitialGraph>;
`,
    "enid/mailer.ts": `/**
 * Visitors sign up with a link sent by email, then add a passkey. In development (npm run dev)
 * with no mailer here, the link is printed in the terminal instead.
 *
 * In production, send the message with your mail provider, for example:
 *
 *   export const mailer: Mailer = {
 *     send: async ({ to, subject, text }) => { await yourProvider.send({ to, subject, text }); },
 *   };
 *
 * Without one, nobody can sign up in production.
 */
import type { Mailer } from "@enidjs/next";

export const mailer: Mailer | undefined = undefined;
`,
    "enid/site.ts": `/**
 * Enid for this app (create-enid-app --template app).
 *
 * In development (npm run dev) it uses the dev store; you run the app with development sign-in
 * (enid token --dev-user owner), and visitors sign up with Enid Auth: an emailed link (printed in
 * the terminal) and then a passkey. Their accounts are kept in .enid/ and last across restarts;
 * their todos, like every record in development, stay in the memory of the process that made them.
 *
 * In production (docker compose up) it uses PostgreSQL, set up first by enid-postgres setup, and
 * Enid Auth for everyone. docker/entrypoint.sh checks the values before it starts:
 *   ENID_DATABASE_URL   the app's own login (a member of enid_app)
 *   ENID_ORG_ID         the organization's id, ENID_PROJECT_ID the project's (UUIDs chosen once)
 *   ENID_OWNER_SECRET   for the owner's sign-in; ENID_RECORDS_KEY for personal fields
 * and visitors need a mailer (enid/mailer.ts) to sign up.
 */
import { createEnidApp } from "@enidjs/next";
import { connectAsApp, postgresAdapter } from "@enidjs/postgres";
import { conventions } from "../enid.gen";
import { mailer } from "./mailer";
import { initialGraph } from "./seed";

// next dev reads .env too: the database and the public address are used in production only.
const production = process.env.NODE_ENV === "production";
const database = production ? process.env.ENID_DATABASE_URL : undefined;
const orgId = process.env.ENID_ORG_ID;
const projectId = process.env.ENID_PROJECT_ID;
if (database && (!orgId || !projectId))
  throw new Error("ENID_DATABASE_URL is set, so ENID_ORG_ID and ENID_PROJECT_ID must be too: the ids enid-postgres setup was given.");

export const enid = createEnidApp({
  conventions,
  ...(database && orgId && projectId ? { projectId, storage: async () => postgresAdapter(await connectAsApp(database), orgId) } : {}),
  ...(production ? {} : { resource: \`http://localhost:\${process.env.PORT ?? "3000"}\` }),
  initialGraph,
  // The app's own customers sign up by email, then add a passkey.
  visitors: { signUp: true },
  ...(mailer ? { mailer } : {}),
  // Your app's name.
  seo: { siteName: ${JSON.stringify(name)}, titleTemplate: ${JSON.stringify(`%s | ${name}`)} },
});
`,
    ...productionFiles(name, "app"),
  };
}

/** The app template's README section, after the development steps. */
export const APP_README = `
## The todo app

The app is graph data: \`enid/app.json\` holds its collection, forms, pages, and routes, published on the first start.

1. Open http://localhost:3000 and choose **Sign in or sign up**. Enter an email address: in development the sign-up link is printed in this terminal. Open it, and add a passkey on your account page if you like.
2. Open **My todos**: add one, open it, edit it, and archive it. Another visitor sees none of yours.
3. Change the app with a change set, as you would a page. For example, a page of the todos that are done:

\`\`\`bash
npx enid pull graph
# add graph/page/done.json, a page with list@1 and "where": { "done": true },
# and graph/route/route%3A%2Ftodos%2Fdone.json: { "id": "route:/todos/done", "type": "route", "data": { "page": "done" } }
npx enid push graph --intent "A page of the todos that are done"
npx enid publish <change set id>
\`\`\`

A new field changes the collection (its schema), which needs the owner signed in, never a token alone. The docs' "Build an app" page walks through both.

## In production

\`\`\`bash
cp .env.example .env    # then fill in every value; each line says how to make it
docker compose up       # PostgreSQL, the database setup, the app on http://localhost:3000, and the tick
\`\`\`

Visitors sign up with an emailed link: give the app a mailer in \`enid/mailer.ts\` first. Sign in as the owner with \`npx enid owner token --url http://localhost:3000\` (it reads \`ENID_OWNER_SECRET\` from the environment).
`;

/**
 * Site migrations only add (from 0024): a migration must leave every table, column, function and
 * grant the site image before it uses as it was.
 *
 * Why: a host upgrades a site's database before it moves the site to a newer image. Nidlo applies a
 * release's migrations to every existing site first, then rolls the new image out one site at a
 * time, and can roll a site back to the image before. Throughout, sites run the older image on the
 * newer schema. A migration that drops, renames or retypes what that image reads or writes breaks
 * them until their turn comes, and breaks every rollback.
 *
 * To remove something, do it in two releases: first stop using it (and add its replacement beside
 * it), then, in a later release, remove it with the line `-- contract: <what>, unused since <version>`
 * right before the statement. The marker is reviewed like the rest of the migration.
 *
 * A view, function, index, policy or constraint dropped and made again in the same migration is a
 * redefinition, and allowed. Function and DO bodies are checked as SQL too, with the text they
 * EXECUTE.
 *
 * This check is lexical: it catches the common ways to break the image before (below), not every
 * one. A stricter new check constraint, a narrower policy, a function redefined with other
 * arguments, or one that now behaves differently still needs the reviewer's eye.
 *
 * Run: tsx test/additive.test.ts   (no database)
 */
import assert from "node:assert/strict";
import { loadMigrations, type Migration } from "../src/migrate";

/** Migrations before this were written before the rule; 0021 drops a table. */
const ADDITIVE_SINCE = 24;

/** One statement of a migration: its text with comments (for the marker) and without (to check). */
interface Statement {
  readonly text: string;
  readonly code: string;
  /** Its dollar-quoted bodies (a function's, a DO block's), whole. */
  readonly bodies: readonly string[];
}

const DOLLAR = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/;

/**
 * Splits SQL at top-level semicolons, past quotes ('', E'' with backslashes, ""), dollar-quoted
 * bodies, and comments (nested /* too). `code` is the statement without its comments and with its
 * string literals and bodies blanked; the bodies are kept apart, to be checked as SQL of their own.
 */
function statements(sql: string): Statement[] {
  const out: Statement[] = [];
  let text = "";
  let code = "";
  let bodies: string[] = [];
  let i = 0;
  const flush = () => {
    if (code.trim()) out.push({ text, code, bodies });
    text = "";
    code = "";
    bodies = [];
  };
  while (i < sql.length) {
    const rest = sql.slice(i);
    let stop = -1;
    let blank: string | null = null;
    if (rest.startsWith("--")) {
      const end = sql.indexOf("\n", i);
      stop = end === -1 ? sql.length : end;
      blank = " ";
    } else if (rest.startsWith("/*")) {
      let depth = 0;
      let j = i;
      while (j < sql.length) {
        if (sql.startsWith("/*", j)) {
          depth++;
          j += 2;
        } else if (sql.startsWith("*/", j)) {
          j += 2;
          if (--depth === 0) break;
        } else j++;
      }
      stop = j;
      blank = " ";
    } else if (DOLLAR.test(rest)) {
      const tag = DOLLAR.exec(rest)?.[0] ?? "$$";
      const end = sql.indexOf(tag, i + tag.length);
      stop = end === -1 ? sql.length : end + tag.length;
      bodies.push(sql.slice(i + tag.length, end === -1 ? sql.length : end));
      blank = "$$";
    } else if (sql[i] === "'" || sql[i] === '"') {
      const q = sql[i];
      const escapes = q === "'" && /[eE]$/.test(sql.slice(0, i)) && !/[A-Za-z0-9_][eE]$/.test(sql.slice(0, i));
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === "\\") j += 2;
        else if (sql[j] === q && sql[j + 1] === q) j += 2;
        else if (sql[j] === q) break;
        else j++;
      }
      stop = Math.min(j + 1, sql.length);
      // An identifier is code; a literal is data, blanked.
      blank = q === '"' ? sql.slice(i, stop) : "''";
    }
    if (stop !== -1 && blank !== null) {
      text += sql.slice(i, stop);
      code += blank;
      i = stop;
      continue;
    }
    if (sql[i] === ";") flush();
    else {
      text += sql[i];
      code += sql[i];
    }
    i++;
  }
  flush();
  return out;
}

/** The SQL a body runs: its own statements, and the text of literals it EXECUTEs or FORMATs. */
function bodyStatements(body: string): Statement[] {
  const dynamic = [...body.matchAll(/\b(?:execute|format\s*\()\s*(?:[eE])?'((?:[^']|'')*)'/gi)].map((m) => (m[1] ?? "").replace(/''/g, "'"));
  return [...statements(body), ...dynamic.flatMap(statements)];
}

/** Splits text at top-level commas (not inside parentheses). Literals are already blanked. */
function actions(code: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of code) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth === 0 && ch === ",") {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

/** Text with everything inside parentheses removed: what a clause says at its own level. */
const outer = (text: string): string => {
  let depth = 0;
  let out = "";
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) out += ch;
  }
  return out;
};

/** A name as SQL writes it, compared without quotes, case, schema, or arguments. */
const bare = (name: string): string => name.replace(/"/g, "").toLowerCase().replace(/\(.*$/, "").split(".").at(-1) ?? "";

/** A name, or a format() placeholder for one (%I) in dynamic SQL. */
const NAME = String.raw`("[^"]+"|[\w$.%]+)`;
/** Things a migration may drop when it makes them again (a redefinition), keyed "kind name". */
const REMADE = new RegExp(String.raw`\bcreate (?:or replace )?(?:unique )?(view|materialized view|function|procedure|index|policy)(?: concurrently)?(?: if not exists)? ${NAME}`, "g");
const READDED = new RegExp(String.raw`\badd constraint ${NAME}`, "g");

/** What the migration makes: views, functions, indexes, policies, constraints. */
function made(all: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const code of all) {
    const s = code.replace(/\s+/g, " ").toLowerCase();
    for (const m of s.matchAll(REMADE)) names.add(`${m[1] === "materialized view" ? "view" : m[1]} ${bare(m[2] ?? "")}`);
    for (const m of s.matchAll(READDED)) names.add(`constraint ${bare(m[1] ?? "")}`);
  }
  return names;
}

/** What in one statement takes away from the schema the image before uses, or null. */
function removes(code: string, remade: ReadonlySet<string>): string | null {
  const s = code.replace(/\s+/g, " ").trim().toLowerCase();
  const again = (kind: string, name: string) => remade.has(`${kind} ${bare(name)}`);
  const redefinable = new RegExp(String.raw`\bdrop (view|materialized view|function|procedure|index|policy)(?: concurrently)?(?: if exists)? ${NAME}`).exec(s);
  if (redefinable) {
    const kind = redefinable[1] === "materialized view" ? "view" : (redefinable[1] ?? "");
    if (!again(kind, redefinable[2] ?? "")) return `it drops a ${redefinable[1]} it does not make again`;
  }
  const object = /\bdrop (table|function|procedure|routine|aggregate|type|domain|schema|sequence|extension|role|rule|cast|operator)\b/.exec(s);
  if (object && !redefinable) return `it drops ${/^[aeiou]/.test(object[1] ?? "") ? "an" : "a"} ${object[1]}`;
  if (/\brename\b/.test(s)) return "it renames something";
  if (/\btruncate\b/.test(s)) return "it empties a table";
  if (/\balter column \S+ (set data )?type\b/.test(s)) return "it changes a column's type";
  if (/\bset not null\b/.test(s)) return "it makes a column NOT NULL";
  const revoke = /\brevoke\b.*\bfrom (?!public\b)([^\s,;]+)/.exec(s);
  if (revoke) return `it revokes a grant from ${revoke[1]}`;
  // Anywhere in the statement: in a body it can follow control flow (begin, if ... then).
  const table = /\balter table (?:only )?(?:if exists )?\S+ (.*)$/.exec(s);
  if (table) {
    for (const action of actions(table[1] ?? "")) {
      const a = action.trim();
      const constraint = new RegExp(String.raw`^drop constraint(?: if exists)? ${NAME}`).exec(a);
      if (constraint) {
        // A check widened is dropped and added again; a key dropped for good breaks the image's ON CONFLICT.
        if (!again("constraint", constraint[1] ?? "")) return "it drops a constraint it does not add again";
        continue;
      }
      if (/^alter column \S+ drop (default|identity|expression)\b/.test(a)) return "it drops a column's default, identity or generated value, which the image before may leave to it";
      if (/^drop\b/.test(a)) return "it drops a column";
      if (
        /^add\b/.test(a) &&
        !/^add (constraint|primary key|unique|foreign key|check|exclude)\b/.test(a) &&
        /\bnot null\b/.test(outer(a)) &&
        !/\bdefault\b/.test(outer(a)) &&
        !/\bgenerated\b/.test(outer(a))
      )
        return "it adds a NOT NULL column without a default, which the image before does not write";
    }
  }
  return null;
}

const MARKER = /^\s*--\s*contract:\s*\S/m;

/** The problems in one migration: each statement that removes, unless it carries the marker. */
function problems(m: Pick<Migration, "file" | "sql">): string[] {
  const top = statements(m.sql);
  const all = top.flatMap((st) => [st.code, ...st.bodies.flatMap(bodyStatements).map((b) => b.code)]);
  const remade = made(all);
  return top
    .filter((st) => !MARKER.test(st.text))
    .flatMap((st) => {
      // A function's or DO block's body runs SQL too; a dollar-quoted string elsewhere is data.
      const runs = /^\s*(do\b|create (or replace )?(function|procedure)\b)/i.test(st.code);
      const why = [st, ...(runs ? st.bodies.flatMap(bodyStatements) : [])].map((x) => removes(x.code, remade)).find((w) => w !== null);
      if (!why) return [];
      const shown = st.code.replace(/\s+/g, " ").trim().slice(0, 120);
      return [
        `${m.file}: "${shown}": ${why}. Sites run the image before this migration on it until their rollout reaches them, and again after a rollback. ` +
          "Make it additive: add the new table or column beside the old one, and remove the old one in a later release, once no released image uses it, " +
          "with a line `-- contract: <what>, unused since <version>` right before that statement.",
      ];
    });
}

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`ok  ${name}`);
};
const probe = (sql: string) => problems({ file: "0099_probe.sql", sql });

/* ---------- every shipped migration from ADDITIVE_SINCE only adds ---------- */
{
  const shipped = loadMigrations();
  const ruled = shipped.filter((m) => m.version >= ADDITIVE_SINCE);
  const found = ruled.flatMap(problems);
  assert.deepEqual(found, [], found.join("\n\n"));
  ok(`migrations from ${String(ADDITIVE_SINCE).padStart(4, "0")} only add (${ruled.length} checked)`);

  // The check finds what came before the rule: 0021 drops autonomy_levels.
  const before = shipped.find((m) => m.version === 21);
  assert.ok(before);
  assert.match(problems(before).join("\n"), /0021_autonomy_history\.sql: "drop table autonomy_levels": it drops a table/);
  ok("it finds the drop in 0021, written before the rule");
}

/* ---------- what it refuses ---------- */
{
  const refused: Array<[string, RegExp]> = [
    ["drop table sessions;", /drops a table/],
    ["DROP VIEW IF EXISTS v;", /drops a view it does not make again/],
    ["drop function enid.f(uuid);", /drops a function it does not make again/],
    ["drop type thing;", /drops a type/],
    ["drop extension pgcrypto;", /drops an extension/],
    ["drop index pages_slug_key;", /drops a index it does not make again/],
    ["drop policy pages_read on pages;", /drops a policy it does not make again/],
    ["alter table pages drop column title;", /drops a column/],
    ["alter table pages drop title;", /drops a column/],
    ["alter table pages add column x int, drop column y;", /drops a column/],
    ["alter table pages drop constraint pages_pkey;", /drops a constraint it does not add again/],
    ["alter table pages alter column status drop default;", /drops a column's default/],
    ["alter table pages alter column id drop identity;", /drops a column's default, identity/],
    ["alter table pages rename column title to heading;", /renames/],
    ["alter table pages rename to documents;", /renames/],
    ["alter table pages alter column title type varchar(80);", /changes a column's type/],
    ["alter table pages alter column title set data type varchar(80);", /changes a column's type/],
    ["alter table pages alter column title set not null;", /NOT NULL/],
    ["alter table pages add column owner uuid not null;", /NOT NULL column without a default/],
    ["alter table pages add owner uuid not null references orgs(id);", /NOT NULL column without a default/],
    ["revoke select on pages from enid_app;", /revokes a grant from enid_app/],
    ["truncate pages;", /empties a table/],
    ["do $$ begin execute 'drop table pages'; end $$;", /drops a table/],
    ["do $$ begin if exists (select 1) then alter table pages drop column title; end if; end $$;", /drops a column/],
    ["do $$ begin alter table pages add column x int not null; end $$;", /NOT NULL column without a default/],
    ["do $b1$ begin execute format('alter table %I drop column title', 'pages'); end $b1$;", /drops a column/],
    ["create function enid.f() returns void language plpgsql as $body$ begin drop table x; end $body$;", /drops a table/],
  ];
  for (const [sql, why] of refused) {
    const found = probe(sql);
    assert.equal(found.length, 1, `${sql} is refused`);
    assert.match(found[0] ?? "", why, sql);
    assert.match(found[0] ?? "", /-- contract: <what>, unused since <version>/, "and says how to remove it");
  }
  ok(`it refuses ${refused.length} ways to take away from the schema, in DO blocks and function bodies too, and says what to do`);
}

/* ---------- what it allows ---------- */
{
  const allowed = [
    "create table notes (id uuid primary key, body text not null);",
    "alter table pages add column subtitle text;",
    "alter table pages add column status text not null default 'draft';",
    "alter table pages add column n int not null generated always as (1) stored;",
    "alter table pages add column x text check (x is not null);",
    "alter table pages add constraint pages_title_len check (length(title) < 300) not valid;",
    "alter table pages drop constraint pages_kind_check, add constraint pages_kind_check check (kind in ('a', 'b', 'c'));",
    "alter table pages drop constraint if exists pages_kind_check;\nalter table pages add constraint pages_kind_check check (kind in ('a', 'b'));",
    "alter table pages alter column owner drop not null;",
    "drop policy if exists pages_read on pages; create policy pages_read on pages using (true);",
    "drop view if exists enid.v; create view enid.v as select 1;",
    "drop function if exists enid.f(int); create function enid.f(int) returns int language sql as $$ select 1 $$;",
    "drop index if exists pages_title; create index pages_title on pages (title, kind);",
    "drop trigger if exists t on pages;",
    "revoke all on function enid.f() from public;",
    "create function enid.g() returns void language plpgsql as $$ begin -- rename later\n raise exception 'cannot drop table x'; end $$;",
    "comment on table pages is $$we rename things, and drop table x$$;",
    "-- drop table pages; was the plan\ncomment on table pages is 'It may drop table x: rename it later.';",
    "select E'it\\'s; drop table x'; select 1;",
    'create table "odd;name" (id int); comment on column "odd;name".id is \'--\';',
    "/* outer /* inner; drop table x */ still a comment; */ select 1;",
    "-- contract: autonomy_levels, unused since 0.1.4\ndrop table autonomy_levels;",
  ];
  for (const sql of allowed) assert.deepEqual(probe(sql), [], sql);
  ok(`it allows ${allowed.length} additive statements: redefinitions, words in comments, quotes and data, and a marked removal`);

  assert.equal(probe("-- contract: x, unused since 0.1.4\ndrop table x;\ndrop table y;").length, 1);
  ok("the contract marker covers the statement right after it, and no other");
}

/* ---------- the splitter ---------- */
{
  const parts = statements("select 'a;b'; -- c; d\nselect $x$ ; $x$; /* ; */ select E'\\';'; select 1");
  assert.deepEqual(
    parts.map((p) => p.code.replace(/\s+/g, " ").trim()),
    ["select ''", "select $$", "select E''", "select 1"],
  );
  assert.deepEqual(parts[1]?.bodies, [" ; "]);
  ok("semicolons in quotes, E'' escapes, dollar-quoted bodies and comments do not end a statement; literals are blanked, bodies kept apart");
}

console.log(`\n${passed} checks passed`);

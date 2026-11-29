/**
 * A YAML reader for the subset GitHub workflows, issue forms, and labels.yml use, so the repository
 * checks need no dependency (tools/workflows.test.mjs, tools/repo-files.test.mjs).
 */
import assert from "node:assert/strict";

/**
 * Parses block mappings, block sequences, flow sequences and empty flow mappings, block scalars
 * (| and >, with chomping), quoted and plain scalars, and comments. Every scalar stays a string:
 * `on` is the key "on", not true. Anchors, aliases, tags, and multi-document files are refused,
 * so a workflow that needs them fails here loudly rather than being misread.
 */
export function parseYaml(text) {
  const lines = [];
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    lines.push({ indent: raw.length - raw.trimStart().length, text: raw.trimStart(), raw });
  }
  let i = 0;
  const significant = (l) => l.text !== "" && !l.text.startsWith("#");
  const skip = () => {
    while (i < lines.length && !significant(lines[i])) i++;
  };

  const stripComment = (s) => {
    let quote = null;
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "#" && (k === 0 || /\s/.test(s[k - 1]))) return s.slice(0, k).trimEnd();
    }
    return s.trimEnd();
  };

  const scalar = (s) => {
    s = stripComment(s).trim();
    if (/^[&*!]/.test(s)) throw new Error(`YAML anchors, aliases, and tags are not supported: "${s}"`);
    if (s.startsWith("[")) {
      assert.ok(s.endsWith("]"), `unterminated flow sequence: ${s}`);
      const inner = s.slice(1, -1).trim();
      return inner === "" ? [] : inner.split(",").map((p) => scalar(p));
    }
    if (s === "{}") return {};
    if (s.startsWith("{")) throw new Error(`flow mappings are not supported: "${s}"`);
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
    return s;
  };

  const blockScalar = (header, parentIndent) => {
    const out = [];
    let indent = null;
    while (i < lines.length) {
      const l = lines[i];
      if (l.text === "") {
        out.push("");
        i++;
        continue;
      }
      if (l.indent <= parentIndent) break;
      indent ??= l.indent;
      out.push(l.raw.slice(indent));
      i++;
    }
    while (out.length && out[out.length - 1] === "") out.pop();
    const folded = header.startsWith(">");
    const body = folded ? out.join(" ").replace(/ {2,}/g, " ") : out.join("\n");
    return header.endsWith("-") ? body : `${body}\n`;
  };

  /** The value after "key:" (or after "- "), whose line has the given indent. */
  const valueAfter = (rest, indent) => {
    rest = stripComment(rest).trim();
    if (/^[|>][-+]?$/.test(rest)) {
      i++;
      return blockScalar(rest, indent);
    }
    if (rest !== "") {
      i++;
      return scalar(rest);
    }
    i++;
    skip();
    if (i >= lines.length) return null;
    const next = lines[i];
    if (next.indent > indent) return block(next.indent);
    if (next.indent === indent && next.text.startsWith("- ")) return block(indent); // a sequence under a key, unindented
    return null;
  };

  const block = (indent) => {
    skip();
    const first = lines[i];
    if (first.text === "-" || first.text.startsWith("- ")) {
      const seq = [];
      while (i < lines.length) {
        skip();
        const l = lines[i];
        if (!l || l.indent !== indent || !(l.text === "-" || l.text.startsWith("- "))) break;
        const rest = l.text.slice(1).trimStart();
        const itemIndent = indent + (l.text.length - rest.length);
        if (/^("[^"]*"|'[^']*'|[^\s#'"][^:#]*?):(\s|$)/.test(rest)) {
          // "- key: value" starts a mapping whose later keys sit at itemIndent.
          lines[i] = { indent: itemIndent, text: rest, raw: " ".repeat(itemIndent) + rest };
          seq.push(block(itemIndent));
        } else seq.push(valueAfter(rest, indent));
      }
      return seq;
    }
    const map = {};
    while (i < lines.length) {
      skip();
      const l = lines[i];
      if (!l || l.indent !== indent) break;
      if (l.text.startsWith("- ")) break;
      if (l.text === "---" || l.text === "...") throw new Error("multi-document YAML is not supported");
      const m = l.text.match(/^("[^"]*"|'[^']*'|[^\s#'"][^:#]*?):(?:\s+(.*)|$)/);
      assert.ok(m, `cannot read this YAML line: "${l.raw}"`);
      const key = scalar(m[1]);
      assert.ok(!(key in map), `duplicate key "${key}"`);
      map[key] = valueAfter(m[2] ?? "", indent);
    }
    return map;
  };

  skip();
  if (i >= lines.length) return {};
  assert.equal(lines[i].indent, 0, "the document must start at column 0");
  const doc = block(0);
  skip();
  assert.ok(i >= lines.length, `unexpected YAML at line ${i + 1}: "${lines[i]?.raw}"`);
  return doc;
}

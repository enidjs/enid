/**
 * HTML for the pages Enid renders itself (the approvals page, the site editor, development
 * sign-in): built only from html`` templates, whose interpolations are escaped unless they are
 * already Html. There is no other way in (AGENTS.md rule 12).
 */

/** HTML that is already safe: only html`` and esc() make one. */
export class Html {
  constructor(readonly value: string) {}
  toString() {
    return this.value;
  }
}

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** A value as text: every character that could start markup or end an attribute is escaped. */
export const esc = (value: unknown): Html => new Html(String(value).replace(/[&<>"']/g, (c) => ESCAPES[c] as string));

/** A template whose interpolations are escaped, unless they are Html (or a list of Html). */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0] ?? "";
  values.forEach((v, i) => {
    const part = Array.isArray(v)
      ? v.map((x) => (x instanceof Html ? x.value : esc(x).value)).join("")
      : v instanceof Html
        ? v.value
        : esc(v).value;
    out += part + (strings[i + 1] ?? "");
  });
  return new Html(out);
}

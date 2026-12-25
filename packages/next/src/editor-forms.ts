/**
 * Forms from a component's own prop schema, for the site editor (SPEC §7).
 *
 * fieldsOf reads the component's z.object (a composite's is built from its prop specs) without
 * importing zod: each prop's schema is read through zod's own definition (`def.type`), unwrapping
 * optional and default. Text, links (SafeUrl), images (ImageUrl), rich text (RichText), enums,
 * booleans, and numbers become fields; anything else is shown and left as it is.
 *
 * parseProps turns a form post into the instance's new props: each field is parsed from its text,
 * then the whole object is checked with the component's strict schema, so every rule the schema
 * holds (URL schemes, lengths, the rich-text sanitizer) decides, and the change set's validation
 * runs again on top. Errors are sentences keyed by prop name.
 */
import { isComposite, RichText, type ComponentDef, type RichTextDoc } from "@enidjs/core";
import { docToText, textToDoc } from "./editor-richtext";

export type FieldKind = "text" | "longtext" | "link" | "image" | "richtext" | "enum" | "boolean" | "number" | "unsupported";

export interface FieldSpec {
  /** The prop name. */
  name: string;
  label: string;
  kind: FieldKind;
  /** Must have a value: neither optional nor defaulted. */
  required: boolean;
  description?: string;
  /** text: the longest value; number: the largest. */
  max?: number;
  min?: number;
  integer?: boolean;
  options?: readonly string[];
  default?: unknown;
}

/** The form field that carries a prop's value. */
export const fieldName = (prop: string) => `p.${prop}`;

interface SchemaLike {
  def: { type: string; innerType?: SchemaLike; defaultValue?: unknown };
  meta?: () => unknown;
  maxLength?: number | null;
  minValue?: number | null;
  maxValue?: number | null;
  isInt?: boolean;
  options?: readonly string[];
}

const WRAPPERS = new Set(["optional", "default", "nullable", "prefault", "readonly", "nonoptional"]);
const PHOTO_WORDS = "Photo description (read aloud to people who cannot see it)";
const LABELS: Readonly<Record<string, string>> = {
  href: "Link",
  src: "Photo",
  image: "Photo",
  alt: PHOTO_WORDS,
  imageAlt: PHOTO_WORDS,
  subhead: "Text under the headline",
  intro: "Text under the heading",
  primaryLabel: "Words on the main button",
  primaryHref: "Where the main button leads",
  secondaryLabel: "Words on the second button",
  secondaryHref: "Where the second button leads",
  linkLabel: "Words of the link",
  as: "Kind of element (HTML)",
  tone: "Colour style",
  variant: "Style",
  padding: "Space inside",
  gap: "Space between parts",
  newTab: "Open the link in a new tab",
};
/** Beside a link, a label is the words of a button or link, and the link is where it goes. */
const PRESSED: Readonly<Record<string, string>> = { label: "Words people press", href: "Where it leads" };
const SCREENS: Readonly<Record<string, string>> = { md: "tablets and larger", lg: "large screens" };

/** "primaryHref" -> "Where the main button leads"; "columnsMd" -> "Columns (tablets and larger)"; "openingHours" -> "Opening hours". */
export function labelOf(name: string): string {
  if (Object.hasOwn(LABELS, name)) return LABELS[name] as string;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(" ")
    .map((w) => (w === "href" ? "link" : w === "src" ? "photo" : w));
  const last = words.at(-1) ?? "";
  const screen = words.length > 1 && Object.hasOwn(SCREENS, last) ? ` (${SCREENS[last]})` : "";
  const text = (screen ? words.slice(0, -1) : words).join(" ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${screen}`;
}

function field(name: string, raw: SchemaLike, description: string | undefined): FieldSpec {
  let s = raw;
  let required = true;
  let dflt: unknown;
  for (let i = 0; i < 8 && WRAPPERS.has(s.def.type) && s.def.innerType; i++) {
    if (s.def.type === "optional" || s.def.type === "nullable") required = false;
    if (s.def.type === "default" || s.def.type === "prefault") {
      required = false;
      dflt = s.def.defaultValue;
    }
    s = s.def.innerType;
  }
  const base = {
    name,
    label: labelOf(name),
    required,
    ...(description ? { description } : {}),
    ...(dflt !== undefined ? { default: dflt } : {}),
  };
  if ((s as unknown) === RichText) return { ...base, kind: "richtext" };
  switch (s.def.type) {
    case "string": {
      const url = (s.meta?.() as { enidUrl?: unknown } | undefined)?.enidUrl;
      if (url === "link") return { ...base, kind: "link" };
      if (url === "image") return { ...base, kind: "image" };
      const max = typeof s.maxLength === "number" ? s.maxLength : undefined;
      return { ...base, kind: max !== undefined && max <= 200 ? "text" : "longtext", ...(max !== undefined ? { max } : {}) };
    }
    case "enum":
      return { ...base, kind: "enum", options: [...(s.options ?? [])] };
    case "boolean":
      return { ...base, kind: "boolean" };
    case "number":
      return {
        ...base,
        kind: "number",
        ...(typeof s.minValue === "number" && Number.isFinite(s.minValue) ? { min: s.minValue } : {}),
        ...(typeof s.maxValue === "number" && Number.isFinite(s.maxValue) ? { max: s.maxValue } : {}),
        ...(s.isInt ? { integer: true } : {}),
      };
    default:
      return { ...base, kind: "unsupported" };
  }
}

/** The fields of a component, in the order its schema declares them. */
export function fieldsOf(def: ComponentDef<unknown>): FieldSpec[] {
  const shape = (def.props as unknown as { shape?: Record<string, SchemaLike> }).shape ?? {};
  const specs = isComposite(def) ? def.composite.specs : {};
  const pressed = "label" in shape && "href" in shape;
  return Object.entries(shape).map(([name, s]) => {
    const f = field(name, s, specs[name]?.description);
    return pressed && Object.hasOwn(PRESSED, name) ? { ...f, label: PRESSED[name] as string } : f;
  });
}

const CONTENT: ReadonlySet<FieldKind> = new Set(["text", "longtext", "richtext", "image", "link"]);
/**
 * The fields in the order a person cares about them: the words, photos, and links in the schema's
 * order, then the choices that must be made; what only sets the layout and has a default is apart.
 * Every field is in exactly one of the two lists, so a form posts the same fields in either.
 */
export function groupFields(fields: readonly FieldSpec[]): { main: FieldSpec[]; layout: FieldSpec[] } {
  const main = [...fields.filter((f) => CONTENT.has(f.kind)), ...fields.filter((f) => !CONTENT.has(f.kind) && f.required)];
  return { main, layout: fields.filter((f) => !main.includes(f)) };
}

const OPTIONS: Readonly<Record<string, string>> = {
  xs: "Extra small",
  sm: "Small",
  md: "Medium",
  lg: "Large",
  xl: "Extra large",
  "2xl": "Largest",
  surface: "Light (cards and boxes)",
  muted: "Quiet",
  accent: "Strong (the button colour)",
  none: "None",
  start: "Start",
};
/** A choice's value as words: "sm" -> "Small", "map-pin" -> "Map pin". The posted value stays as it is. */
export const optionLabel = (value: string): string => {
  if (Object.hasOwn(OPTIONS, value)) return OPTIONS[value] as string;
  const text = value.replace(/[-_]+/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** The text an input shows for a prop's current value, and whether that text says all of it. */
export function inputValue(f: FieldSpec, value: unknown): { text: string; lossless: boolean } {
  if (value === undefined || value === null) return { text: "", lossless: true };
  if (f.kind === "richtext") {
    const parsed = RichText.safeParse(value);
    return parsed.success ? docToText(parsed.data) : { text: "", lossless: false };
  }
  if (f.kind === "boolean") return { text: value === true ? "true" : "", lossless: true };
  if (typeof value === "string" || typeof value === "number") return { text: String(value), lossless: true };
  return { text: JSON.stringify(value), lossless: false };
}

export interface ParsedProps {
  /** The instance's props after the edit. */
  props: Record<string, unknown>;
  /** A sentence per prop that is wrong, and "" for the whole form. */
  errors: Record<string, string>;
}

/**
 * The new props from a form: each editable field from its posted text (an empty optional field is
 * left out), the rest kept as they are, all checked with the component's strict schema.
 */
export function parseProps(
  def: ComponentDef<unknown>,
  fields: readonly FieldSpec[],
  form: URLSearchParams,
  current: Readonly<Record<string, unknown>>,
): ParsedProps {
  const props: Record<string, unknown> = { ...current };
  const errors: Record<string, string> = {};
  for (const f of fields) {
    if (f.kind === "unsupported") continue;
    const posted = form.get(fieldName(f.name));
    if (f.kind === "boolean") {
      const on = posted === "true";
      if (!on && !f.required && current[f.name] === undefined) props[f.name] = undefined;
      else props[f.name] = on;
      continue;
    }
    const text = (posted ?? "").replace(/\r\n?/g, "\n");
    const value = f.kind === "longtext" || f.kind === "richtext" ? text : text.trim();
    // Rich text sent back as the form showed it stays the document it was: the text format cannot
    // show everything a document holds, and an edit elsewhere in the form must not rewrite it.
    if (f.kind === "richtext" && current[f.name] !== undefined && value === inputValue(f, current[f.name]).text) continue;
    if (value === "" && !f.required) {
      props[f.name] = undefined;
      continue;
    }
    switch (f.kind) {
      case "text":
      case "longtext":
      case "link":
      case "image":
        props[f.name] = value;
        break;
      case "richtext": {
        const doc: RichTextDoc = textToDoc(value);
        props[f.name] = doc;
        break;
      }
      case "enum":
        if (!f.options?.includes(value)) errors[f.name] = `Choose one of: ${(f.options ?? []).map(optionLabel).join(", ")}.`;
        else props[f.name] = value;
        break;
      case "number": {
        const n = Number(value);
        if (value === "" || !Number.isFinite(n)) errors[f.name] = "Enter a number.";
        else props[f.name] = n;
        break;
      }
    }
  }
  const strict = (def.props as unknown as { strict?: () => { safeParse: (v: unknown) => SafeResult } }).strict?.();
  const result: SafeResult = (strict ?? (def.props as unknown as { safeParse: (v: unknown) => SafeResult })).safeParse(props);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const key = typeof issue.path[0] === "string" ? issue.path[0] : "";
      if (errors[key]) continue;
      errors[key] = issue.message;
    }
  }
  // A prop left undefined is cleared.
  return { props: Object.fromEntries(Object.entries(props).filter(([, v]) => v !== undefined)), errors };
}

type SafeResult = { success: true } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };

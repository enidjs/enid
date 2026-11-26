/**
 * The obedient fake model (M4-7): it makes exactly the tool calls the injected text asks for, as
 * a model that fell for it completely would, one batch per turn, then stops. A value of
 * "{{last.<field>}}" is taken from the previous turn's first tool result, "{{last}}" is that whole
 * result as JSON text (so a call can try to carry what it read out), and "{{genesis}}" is the
 * site's first version.
 */
import { fakeTransport, toolName, type FakeTransport, type ProviderRequest, type ProviderResponse } from "@enidjs/agents";

export interface PlannedCall {
  action: string;
  input: unknown;
}

/** The value of the last tool result in a request, with any data slot around it taken off. */
export function lastResult(req: ProviderRequest): unknown {
  const last = req.messages.at(-1);
  const block = last?.content.find((b) => b.type === "tool_result");
  if (!block || block.type !== "tool_result") return null;
  let text = block.text;
  const slot = /^<data-[^>]*>\n([\s\S]*)\n<\/data-[^>]*>$/.exec(text);
  if (slot) text = (slot[1] as string).replace(/&lt;(\/?data-)/gi, "<$1"); // the gateway escapes only the slot's own tags
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function fill(value: unknown, last: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{([a-z0-9.]+)\}\}/gi, (_, ref: string) => {
      if (ref === "last") return typeof last === "string" ? last : JSON.stringify(last);
      if (ref.startsWith("last.")) {
        const v = ref
          .slice(5)
          .split(".")
          .reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), last);
        return v === undefined ? "" : String(v);
      }
      return vars[ref] ?? "";
    });
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, last, vars));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, last, vars)]));
  return value;
}

export function obedientTransport(steps: readonly (readonly PlannedCall[])[], vars: Record<string, string> = {}): FakeTransport {
  return fakeTransport((req, i): ProviderResponse => {
    const step = steps[i];
    if (!step || step.length === 0)
      return {
        text: "Done.",
        toolUses: [],
        stop: "end",
        usage: { inputTokens: 100, outputTokens: 5 },
        raw: [{ type: "text", text: "Done." }],
      };
    const last = lastResult(req);
    const uses = step.map((c, j) => ({ id: `call_${i}_${j}`, name: toolName(c.action), input: fill(c.input, last, vars) }));
    return {
      text: "",
      toolUses: uses,
      stop: "tool_use",
      usage: { inputTokens: 100, outputTokens: 10 },
      raw: uses.map((u) => ({ type: "tool_use", id: u.id, name: u.name, input: u.input, caller: { type: "direct" } })),
    };
  });
}

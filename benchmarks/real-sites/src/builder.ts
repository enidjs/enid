/**
 * The tools a newcomer's agent has, and no others: an operator token from `enid token`, the MCP
 * endpoint, and photo uploads. The person who owns the site approves in a browser; each press is
 * counted. Nothing here calls a model.
 */
import type { RunningApp } from "./app";
import { enidCli } from "./app";
import { press } from "./checks";
import type { People } from "./people";
import type { Blocker } from "./score";

export interface Instance {
  id: string;
  component: string;
  props: Record<string, unknown>;
  slots?: Record<string, Instance[]>;
}
export type Op = { op: string; nodeId: string } & Record<string, unknown>;
export interface Photo {
  url: string;
  width: number;
  height: number;
  asset: Op;
}

interface Proposed {
  id: string;
  status: string;
  approvalUrl?: string;
}

/** What a refusal says, in its own words: a refused proposal lists its findings as JSON. */
function refusal(said: string): string {
  try {
    const { findings } = JSON.parse(said) as { findings?: { level: string; message: string }[] };
    const errors = (findings ?? []).filter((f) => f.level === "error").map((f) => f.message);
    return errors.length ? errors.join(" ") : said;
  } catch {
    return said;
  }
}

export class Builder {
  personActions = 0;
  readonly blockers: Blocker[] = [];
  step = 1;

  private constructor(
    readonly app: RunningApp,
    private readonly people: People,
    /** Proposes and publishes pages: the scopes `enid token` gives by default. */
    private readonly pages: string,
    /** Also proposes collections and forms, which always wait for the owner. */
    private readonly data: string,
  ) {}

  static async start(app: RunningApp, people: People): Promise<Builder> {
    const token = ["token", "--dev-user", "owner"];
    const scopes = ["graph.read", "pages.write", "data.write"].flatMap((s) => ["--scope", s]);
    return new Builder(app, people, await enidCli(app, token), await enidCli(app, [...token, ...scopes]));
  }

  private async tool(token: string, name: string, args: unknown): Promise<Record<string, unknown>> {
    const r = await fetch(`${this.app.base}/_enid/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = (await r.json()) as {
      result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: Record<string, unknown> };
      error?: { message: string };
    };
    if (body.error || !body.result) throw new Error(`${name}: ${body.error?.message ?? `HTTP ${r.status}`}`);
    if (body.result.isError) throw new Error(refusal(body.result.content?.map((c) => c.text).join(" ") ?? `${name} was refused`));
    return body.result.structuredContent ?? {};
  }

  /** Proposes a change and puts it live: by token when the change is approved, else by the owner's press. */
  async publish(intent: string, ops: Op[]): Promise<void> {
    const data = ops.some((o) => o.type === "collection" || o.type === "form" || /^(collection|form):/.test(o.nodeId));
    const change = (await this.tool(data ? this.data : this.pages, "enid.propose", { intent, ops })) as unknown as Proposed;
    if (change.status === "approved") {
      await this.tool(this.pages, "enid.publish", { changeSet: change.id });
      return;
    }
    if (!change.approvalUrl) throw new Error(`"${intent}" is ${change.status} and has no approval page.`);
    const owner = await this.people.staff("owner");
    await owner.page.goto(change.approvalUrl, { waitUntil: "load" });
    this.personActions++;
    await press(owner.page.getByRole("button", { name: "Approve and publish" }).first());
    const said = await owner.words();
    if (!/it is live now/i.test(said)) throw new Error(`"${intent}" was not published: ${said.slice(0, 600)}`);
  }

  /** publish(), for something Enid may not allow yet: a refusal is written down as what blocked the build. */
  async attempt(need: string, intent: string, ops: Op[]): Promise<boolean> {
    try {
      await this.publish(intent, ops);
      return true;
    } catch (e) {
      this.blocked(need, e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  /** Writes down something the build needs that Enid has no way to say. */
  blocked(need: string, error: string): void {
    this.blockers.push({ step: this.step, need, error: error.trim() });
  }

  async upload(image: Uint8Array): Promise<Photo> {
    const r = await fetch(`${this.app.base}/_enid/api/uploads`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.pages}`, "content-type": "image/png" },
      body: image as unknown as BodyInit,
    });
    if (!r.ok) throw new Error(`The upload was refused: ${r.status} ${await r.text()}`);
    return (await r.json()) as Photo;
  }
}

/* ---------- a page's parts, short to write ---------- */

export const part = (id: string, component: string, props: Record<string, unknown> = {}, children?: Instance[]): Instance => ({
  id,
  component,
  props,
  ...(children ? { slots: { children } } : {}),
});
/** Changes a page's own words, which its search title and description repeat. */
export const retitle = (nodeId: string, title: string, description: string): Op[] => [
  { op: "setField", nodeId, path: ["title"], value: title },
  { op: "setField", nodeId, path: ["description"], value: description },
  { op: "setField", nodeId, path: ["seo"], value: { title, description } },
];
export const text = (id: string, words: string, props: Record<string, unknown> = {}) => part(id, "text@1", { text: words, ...props });
export const link = (id: string, words: string, href: string, props: Record<string, unknown> = {}) =>
  part(id, "link@1", { text: words, href, ...props });

/** A page and its address. */
export const page = (id: string, path: string, data: Record<string, unknown>): Op[] => [
  { op: "createNode", nodeId: id, type: "page", data },
  { op: "createNode", nodeId: `route:${path}`, type: "route", data: { page: id } },
];

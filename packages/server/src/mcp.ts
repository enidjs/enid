/**
 * MCP endpoints (BUILD_PLAN M2-4; SPEC §3 routes; threat T-07; acceptance A2.4).
 *
 * A small, tools-only MCP server over Streamable HTTP with JSON responses (no SSE), hand-rolled
 * so the protocol surface stays small and reviewable. It speaks two protocol eras on one endpoint:
 * - 2026-07-28 (stateless): every request carries its version and client capabilities in _meta,
 *   with MCP-Protocol-Version, Mcp-Method, and (for tools/call) Mcp-Name headers that must match
 *   the body; server/discover advertises versions and capabilities; results carry resultType,
 *   and list results carry ttlMs and cacheScope.
 * - 2025-11-25 and 2025-06-18 (initialization-based): initialize, notifications/initialized,
 *   ping, tools/list, tools/call. No session ids are minted; every request stands alone.
 * A request is modern when it carries the modern _meta version or a modern MCP-Protocol-Version;
 * initialize, or a legacy header with no modern _meta, selects legacy behaviour.
 *
 * Two endpoints, two separate tool lists built by separate functions, so a configuration mistake
 * cannot put an operator tool on the public endpoint:
 * - operator (/_enid/mcp): platform tools and every action, for a caller authenticated by an
 *   operator token; every call goes through the same services and decide() as the HTTP API. A
 *   connected agent (a token made for one) is not shown the tools it may never use: publishing,
 *   rolling back, and the kill switch. decide() refuses it those however it asks.
 * - public (/_enid/mcp/public): only actions exposed to anonymous callers. A stub until the front
 *   door (ask, trust tiers) arrives.
 * Authentication happens before handle() is called (see @enidjs/next site.tsx); this module only
 * speaks the protocol and checks Origin (DNS rebinding).
 */
import { z } from "zod";
import { Operation, type ActorRef, type Id, type Registry } from "@enidjs/core";
import type { ActionRunner } from "./actions";
import { ChangeSetError, PolicyDeniedError, type ChangeSetService, type Environment } from "./changesets";
import { originAllowed } from "./csrf";
import type { FreezeService } from "./freeze";
import type { GraphService } from "./graph-api";
import type { VersionService } from "./history";
import { inputJsonSchema, operatorReads } from "./operator-reads";

export const MCP_MODERN_VERSION = "2026-07-28";
export const MCP_LEGACY_VERSIONS = ["2025-11-25", "2025-06-18"] as const;
export const MCP_VERSIONS = [MCP_MODERN_VERSION, ...MCP_LEGACY_VERSIONS] as const;
const MAX_BODY = 256 * 1024;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const META = "io.modelcontextprotocol/";

/** JSON-RPC error codes used here (JSON-RPC 2.0 and MCP 2026-07-28). */
const E = {
  parse: -32700,
  invalidRequest: -32600,
  notFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  header: -32020,
  version: -32022,
};

export interface McpToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpTool {
  name: string;
  title?: string;
  description: string;
  /** JSON Schema (2020-12) for the arguments; always an object at the root. */
  inputSchema: Record<string, unknown> & { type: "object" };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  call(args: Record<string, unknown>, caller: ActorRef): Promise<McpToolResult>;
}

export interface McpServerOptions {
  name: string;
  version: string;
  instructions?: string;
  /** "private" when the tool list or results depend on who is calling. */
  cacheScope: "public" | "private";
  tools: readonly McpTool[];
  /** Other origins allowed to call from a browser; non-browser clients send no Origin. */
  allowedOrigins?: readonly string[];
}

type Json = Record<string, unknown>;
type RpcId = string | number;

const ok = (structured: Record<string, unknown>): McpToolResult => ({
  content: [{ type: "text", text: JSON.stringify(structured) }],
  structuredContent: structured,
});
const toolError = (text: string): McpToolResult => ({ content: [{ type: "text", text }], isError: true });

/** Decodes the =?base64?...?= sentinel form of an Mcp-Name header value. */
function headerValue(raw: string | null): string | null {
  if (raw === null) return null;
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(raw);
  if (!m) return raw;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(m[1] ?? ""), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export function mcpServer(options: McpServerOptions) {
  for (const t of options.tools) {
    if (!TOOL_NAME.test(t.name)) throw new Error(`MCP tool name "${t.name}" is invalid. Use 1-128 of A-Z a-z 0-9 _ . -.`);
  }
  const byName = new Map(options.tools.map((t) => [t.name, t]));
  if (byName.size !== options.tools.length) throw new Error("Two MCP tools share a name. Give each tool its own name.");
  const serverInfo = { name: options.name, version: options.version };
  const toolList = options.tools.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    ...(title ? { title } : {}),
    description,
    inputSchema,
    ...(annotations ? { annotations } : {}),
  }));

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
  const rpcError = (status: number, id: RpcId | null, code: number, message: string, data?: unknown) =>
    json(status, { jsonrpc: "2.0", ...(id === null ? {} : { id }), error: { code, message, ...(data === undefined ? {} : { data }) } });
  const rpcResult = (id: RpcId, result: unknown) => json(200, { jsonrpc: "2.0", id, result });

  async function callTool(id: RpcId, params: Json, caller: ActorRef, modern: boolean): Promise<Response> {
    const name = params.name;
    if (typeof name !== "string") return rpcError(200, id, E.invalidParams, "Invalid params for tools/call: 'name' must be a string.");
    const tool = byName.get(name);
    if (!tool) return rpcError(200, id, E.invalidParams, `Unknown tool: ${name.slice(0, 128)}`);
    const args = params.arguments ?? {};
    if (typeof args !== "object" || args === null || Array.isArray(args))
      return rpcError(200, id, E.invalidParams, "Invalid params for tools/call: 'arguments' must be an object.");
    let result: McpToolResult;
    try {
      result = await tool.call(args as Json, caller);
    } catch (e) {
      // Refusals and invalid input are results the model can read; anything else stays private.
      if (e instanceof PolicyDeniedError) result = toolError(`${e.message} (reason: ${e.reason})`);
      else if (e instanceof ChangeSetError) result = toolError(e.message);
      else return rpcError(200, id, E.internal, "Internal error. The server logged it; try again later.");
    }
    return rpcResult(id, modern ? { ...result, resultType: "complete", _meta: { [`${META}serverInfo`]: serverInfo } } : result);
  }

  /** Handles one POST to the endpoint for an already-authenticated caller. */
  async function handle(request: Request, caller: ActorRef): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } });
    const origin = request.headers.get("origin");
    if (origin !== null && !originAllowed(origin, request, options.allowedOrigins ?? []))
      return rpcError(403, null, E.invalidRequest, "This Origin may not call this MCP endpoint.");
    if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
      return rpcError(415, null, E.invalidRequest, "Send the JSON-RPC message with Content-Type: application/json.");
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY)
      return rpcError(413, null, E.invalidRequest, `The message is over ${MAX_BODY} bytes.`);
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return rpcError(400, null, E.parse, "Parse error: the body is not valid JSON.");
    }
    if (Array.isArray(msg)) return rpcError(400, null, E.invalidRequest, "Send one JSON-RPC message per POST; batches are not supported.");
    if (typeof msg !== "object" || msg === null || (msg as Json).jsonrpc !== "2.0")
      return rpcError(400, null, E.invalidRequest, 'Invalid request: send a JSON-RPC 2.0 object with "jsonrpc": "2.0".');
    const m = msg as Json;

    // Notifications and stray responses: accepted, no body.
    if (!("id" in m) || typeof m.method !== "string") {
      if (typeof m.method === "string" || "result" in m || "error" in m) return new Response(null, { status: 202 });
      return rpcError(400, null, E.invalidRequest, "Invalid request: a JSON-RPC request needs a method.");
    }
    const id = m.id;
    if (!((typeof id === "string" && id.length <= 256) || (typeof id === "number" && Number.isInteger(id))))
      return rpcError(400, null, E.invalidRequest, "Invalid request: the id must be a string or an integer.");
    const method = m.method;
    if (m.params !== undefined && (typeof m.params !== "object" || m.params === null || Array.isArray(m.params)))
      return rpcError(400, id, E.invalidParams, "Invalid params: params must be an object.");
    const params = (m.params ?? {}) as Json;
    const meta = (typeof params._meta === "object" && params._meta !== null ? params._meta : {}) as Json;
    const headerVersion = request.headers.get("mcp-protocol-version");
    const metaVersion = meta[`${META}protocolVersion`];
    const legacyHeader = headerVersion === null || (MCP_LEGACY_VERSIONS as readonly string[]).includes(headerVersion);

    /* ---------- the initialization-based era (2025-11-25, 2025-06-18) ---------- */
    if (method === "initialize" || (metaVersion === undefined && legacyHeader)) {
      if (headerVersion !== null && !(MCP_LEGACY_VERSIONS as readonly string[]).includes(headerVersion))
        return rpcError(
          400,
          id,
          E.invalidRequest,
          `Unsupported MCP-Protocol-Version ${headerVersion.slice(0, 40)}. Use one of ${MCP_VERSIONS.join(", ")}.`,
        );
      switch (method) {
        case "initialize": {
          const asked = params.protocolVersion;
          const version = (MCP_LEGACY_VERSIONS as readonly string[]).includes(String(asked)) ? String(asked) : MCP_LEGACY_VERSIONS[0];
          return rpcResult(id, {
            protocolVersion: version,
            capabilities: { tools: {} },
            serverInfo,
            ...(options.instructions ? { instructions: options.instructions } : {}),
          });
        }
        case "ping":
          return rpcResult(id, {});
        case "tools/list":
          return rpcResult(id, { tools: toolList });
        case "tools/call":
          return callTool(id, params, caller, false);
        default:
          return rpcError(200, id, E.notFound, `Method not found: ${method.slice(0, 64)}`);
      }
    }

    /* ---------- the stateless era (2026-07-28) ---------- */
    if (headerVersion === null) return rpcError(400, id, E.header, "Header mismatch: the MCP-Protocol-Version header is missing.");
    const methodHeader = request.headers.get("mcp-method");
    if (methodHeader === null) return rpcError(400, id, E.header, "Header mismatch: the Mcp-Method header is missing.");
    if (methodHeader !== method)
      return rpcError(
        400,
        id,
        E.header,
        `Header mismatch: Mcp-Method header value '${methodHeader.slice(0, 64)}' does not match body value '${method.slice(0, 64)}'`,
      );
    if (method === "tools/call") {
      const nameHeader = headerValue(request.headers.get("mcp-name"));
      if (nameHeader === null) return rpcError(400, id, E.header, "Header mismatch: the Mcp-Name header is missing or invalid.");
      if (nameHeader !== params.name)
        return rpcError(
          400,
          id,
          E.header,
          `Header mismatch: Mcp-Name header value '${nameHeader.slice(0, 128)}' does not match body value '${String(params.name).slice(0, 128)}'`,
        );
    }
    if (typeof metaVersion !== "string")
      return rpcError(400, id, E.invalidParams, `Invalid params: _meta["${META}protocolVersion"] is required.`);
    if (metaVersion !== headerVersion)
      return rpcError(
        400,
        id,
        E.header,
        `Header mismatch: MCP-Protocol-Version header value '${headerVersion.slice(0, 40)}' does not match body value '${metaVersion.slice(0, 40)}'`,
      );
    if (metaVersion !== MCP_MODERN_VERSION)
      return rpcError(400, id, E.version, "Unsupported protocol version", {
        supported: [...MCP_VERSIONS],
        requested: metaVersion.slice(0, 40),
      });
    const caps = meta[`${META}clientCapabilities`];
    if (typeof caps !== "object" || caps === null || Array.isArray(caps))
      return rpcError(
        400,
        id,
        E.invalidParams,
        `Invalid params: _meta["${META}clientCapabilities"] is required (an empty object is fine).`,
      );

    const resultMeta = { [`${META}serverInfo`]: serverInfo };
    const cache = { ttlMs: 60_000, cacheScope: options.cacheScope };
    switch (method) {
      case "server/discover":
        return rpcResult(id, {
          resultType: "complete",
          supportedVersions: [...MCP_VERSIONS],
          capabilities: { tools: {} },
          ...(options.instructions ? { instructions: options.instructions } : {}),
          ...cache,
          _meta: resultMeta,
        });
      case "tools/list":
        if (params.cursor !== undefined)
          return rpcError(200, id, E.invalidParams, "Invalid params: this server returns every tool on one page; send no cursor.");
        return rpcResult(id, { resultType: "complete", tools: toolList, ...cache, _meta: resultMeta });
      case "tools/call":
        return callTool(id, params, caller, true);
      default:
        return rpcError(404, id, E.notFound, `Method not found: ${method.slice(0, 64)}`);
    }
  }

  return { handle, tools: () => toolList.map((t) => t.name) };
}

export type McpServer = ReturnType<typeof mcpServer>;

/* ------------------------------------------------------------------------------------------ */
/* Tool lists                                                                                 */
/* ------------------------------------------------------------------------------------------ */

const noArgs = { type: "object" as const, additionalProperties: false };
/** What enid.propose takes, with every operation's shape, so a model need not guess it. */
const PROPOSE_SCHEMA = inputJsonSchema(
  z
    .object({
      intent: z.string().min(1).max(500).describe("One sentence for the person who approves it: what changes, and why."),
      ops: z.array(Operation).min(1).max(500).describe("Applied in order. Name nodes and instances by the ids enid.node shows."),
      base: z.string().min(1).max(64).optional().describe("The version you read (enid.node's version). Default: the published one."),
    })
    .strict(),
) as Record<string, unknown> & { type: "object" };
const randomKey = () => `mcp-${crypto.randomUUID()}`;

/** An action as an MCP tool, called through the shared runner (validation, decide(), audit). */
function actionTool(runner: ActionRunner, a: ReturnType<ActionRunner["describe"]>[number], as?: ActorRef): McpTool {
  const schema = z.toJSONSchema(a.input) as Record<string, unknown>;
  delete schema.$schema;
  return {
    name: `action.${a.id}`,
    description: a.description,
    inputSchema: { ...schema, type: "object" },
    async call(args, caller) {
      // Each tool call is its own attempt: MCP has no idempotency key to replay.
      const r = await runner.call(a.id, args, as ?? caller, randomKey());
      if (!r.ok) return toolError(`${r.error}${r.reason ? ` (reason: ${r.reason})` : ""}`);
      return ok({ output: r.output as unknown });
    },
  };
}

export interface OperatorToolsDeps {
  projectId: Id;
  env: Environment;
  versions?: VersionService;
  freeze?: FreezeService;
  runner?: ActionRunner;
  changeSets?: ChangeSetService;
  /** Reading the graph, for enid.pages, enid.node, and enid.nodes. */
  graph?: GraphService;
  /** This deployment's components, for enid.components. */
  registry?: Registry;
  /** For a connected agent: without the tools an outside caller may never use. */
  outsideAgent?: boolean;
  /** The absolute address of a preview, when the site's own is known. */
  previewUrl?: (version: string, path: string) => string | undefined;
  /** Where a signed-in person reads and decides a change set, as an absolute address, when the site's own is known. */
  approvalUrl?: (changeSetId: Id) => string | undefined;
}

/** What only a person does. Left out of a connected agent's list; decide() refuses it there too. */
const NOT_FOR_AGENTS: ReadonlySet<string> = new Set(["enid.publish", "enid.rollback", "enid.freeze"]);

/** The operator endpoint's tools: the platform's own operations and every action. */
export function operatorTools(deps: OperatorToolsDeps): McpTool[] {
  const P = deps.projectId;
  const { versions, freeze, runner } = deps;
  const tools: McpTool[] = operatorReads({
    projectId: P,
    env: deps.env,
    ...(deps.graph ? { graph: deps.graph } : {}),
    ...(deps.registry ? { registry: deps.registry } : {}),
    ...(deps.changeSets ? { changeSets: deps.changeSets } : {}),
    ...(deps.approvalUrl ? { approvalUrl: deps.approvalUrl } : {}),
  });
  const linkTo = (changeSetId: Id): { approvalUrl?: string } => {
    const approvalUrl = deps.approvalUrl?.(changeSetId);
    return approvalUrl ? { approvalUrl } : {};
  };
  if (versions) {
    tools.push(
      {
        name: "enid.history",
        title: "Version history",
        description: "List this project's versions, newest first, with the environments serving each.",
        inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200 } }, additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: false },
        async call(args, caller) {
          const limit = args.limit === undefined ? 50 : Number(args.limit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 200) return toolError("limit must be a whole number from 1 to 200.");
          return ok({ versions: await versions.history(P, caller, limit) });
        },
      },
      {
        name: "enid.check",
        title: "Check a version",
        description: "Check a version (default: the published one) against this deployment's components. ok is false on drift.",
        inputSchema: {
          type: "object",
          properties: { version: { type: "string", minLength: 1, maxLength: 64 } },
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        async call(args, caller) {
          if (args.version !== undefined && typeof args.version !== "string") return toolError("version must be a string.");
          const target = typeof args.version === "string" ? { version: args.version } : { env: deps.env };
          return ok({ ...(await versions.check(P, target, caller)) });
        },
      },
      {
        name: "enid.rollback",
        title: "Roll back",
        description: "Point an environment at an earlier version. Refused for a version that fails the check.",
        inputSchema: {
          type: "object",
          properties: { version: { type: "string", minLength: 1, maxLength: 64 }, env: { enum: ["production", "staging"] } },
          required: ["version"],
          additionalProperties: false,
        },
        annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
        async call(args, caller) {
          const env = args.env ?? "production";
          if (typeof args.version !== "string" || (env !== "production" && env !== "staging"))
            return toolError('Send {"version": "<version id>", "env": "production" | "staging"}.');
          return ok({ ...(await versions.rollback(P, env, args.version, caller)) });
        },
      },
    );
  }
  if (freeze) {
    tools.push(
      {
        name: "enid.freeze_status",
        title: "Is the project frozen?",
        description: "Whether the project's kill switch is on.",
        inputSchema: noArgs,
        annotations: { readOnlyHint: true, openWorldHint: false },
        call: async (_args, caller) => ok(await freeze.status(P, caller)),
      },
      {
        name: "enid.freeze",
        title: "Freeze or unfreeze",
        description:
          "Turn the kill switch on (frozen: true) or off (false). While frozen every write is refused. Unfreezing needs a recent sign-in, so a token cannot do it.",
        inputSchema: { type: "object", properties: { frozen: { type: "boolean" } }, required: ["frozen"], additionalProperties: false },
        annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
        async call(args, caller) {
          if (typeof args.frozen !== "boolean") return toolError('Send {"frozen": true} or {"frozen": false}.');
          return ok(await freeze.set(P, args.frozen, caller));
        },
      },
    );
  }
  const { changeSets } = deps;
  if (changeSets) {
    /** The preview of a proposed change, at the page it changes. None when it may not be previewed by this caller, or changes no page. */
    const previewOf = async (changeSetId: Id, ops: unknown, caller: ActorRef): Promise<string | undefined> => {
      if (!deps.previewUrl) return undefined;
      const changed = z.array(Operation).safeParse(ops);
      if (!changed.success) return undefined;
      try {
        const ids = new Set(changed.data.map((op) => op.nodeId));
        const routes = new Map<string, string>();
        for (const n of deps.graph ? (await deps.graph.nodes(P, caller, { env: deps.env, types: ["route"] })).nodes : [])
          if (typeof n.data.page === "string") routes.set(n.id, n.data.page);
        for (const op of changed.data) {
          if (op.op === "createNode" && op.type === "route" && typeof op.data.page === "string") routes.set(op.nodeId, op.data.page);
          if (op.op === "deleteNode") routes.delete(op.nodeId);
        }
        const route = [...routes].find(([route, page]) => ids.has(page) || ids.has(route))?.[0];
        const { version } = await changeSets.preview(P, changeSetId, caller);
        // A route with a parameter has no one page to show.
        const path = route?.slice("route:".length) ?? "/";
        return deps.previewUrl(version, path.startsWith("/") && !/[[:*]/.test(path) ? path : "/");
      } catch {
        // The proposal is stored either way; its approval page has a Preview button.
        return undefined;
      }
    };
    const id = { type: "string", minLength: 1, maxLength: 128 };
    tools.push(
      {
        name: "enid.propose",
        title: "Propose a change",
        description:
          "Propose a change set: an intent and the smallest list of operations that does it. Read what you change first (enid.node), and use only props enid.components lists. parentId null is the page itself (slot main, header, or footer); inside a component, parentId is its instance id and slot one of its own. index counts from 0, and the new instance goes before the one now there. It is checked and authorized; the result says whether it is approved, awaiting approval, or invalid with findings that say what to fix. approvalUrl, when present, is the page where a signed-in person reads every value it changes and publishes it: give it to them, with previewUrl, where they see the changed page.",
        inputSchema: PROPOSE_SCHEMA,
        annotations: { destructiveHint: false, openWorldHint: false },
        async call(args, caller) {
          const r = await changeSets.propose(
            { projectId: P, intent: args.intent, ops: args.ops, ...(args.base ? { base: args.base } : {}) },
            caller,
          );
          if (r.status === "invalid") return { ...ok({ ...r }), isError: true };
          // An agent hands its person both links at once; the CLI and people preview when they want to.
          const previewUrl = deps.outsideAgent ? await previewOf(r.id, args.ops, caller) : undefined;
          return ok({
            ...r,
            ...linkTo(r.id),
            ...(previewUrl ? { previewUrl } : {}),
            ...(deps.outsideAgent && r.status === "awaiting_approval"
              ? {
                  next: "Not live yet: every change by an outside agent waits for a signed-in person. Give them the link, and say what the change does.",
                }
              : {}),
          });
        },
      },
      {
        name: "enid.preview",
        title: "Preview a change set",
        description:
          "Make an open change set viewable without publishing it, and return where a signed-in person sees it (previewUrl). path is the page to open; default /.",
        inputSchema: {
          type: "object",
          properties: { changeSet: id, path: { type: "string", pattern: "^/", maxLength: 1024 } },
          required: ["changeSet"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        async call(args, caller) {
          const path = args.path ?? "/";
          if (typeof path !== "string" || !path.startsWith("/")) return toolError('path must be a page of this site, e.g. "/about".');
          const { version } = await changeSets.preview(P, String(args.changeSet), caller);
          const previewUrl = deps.previewUrl?.(version, path);
          return ok({
            version,
            path: `/_enid/preview?version=${encodeURIComponent(version)}&path=${encodeURIComponent(path)}`,
            ...(previewUrl ? { previewUrl } : {}),
          });
        },
      },
      {
        name: "enid.publish",
        title: "Publish a change set",
        description: "Publish an approved change set to an environment (default production). Refused while the project is frozen.",
        inputSchema: {
          type: "object",
          properties: { changeSet: id, env: { enum: ["production", "staging"] } },
          required: ["changeSet"],
          additionalProperties: false,
        },
        annotations: { destructiveHint: true, openWorldHint: false },
        async call(args, caller) {
          const env = args.env ?? deps.env;
          if (env !== "production" && env !== "staging") return toolError('env must be "production" or "staging".');
          const changeSet = String(args.changeSet);
          const { approvalUrl } = linkTo(changeSet);
          try {
            const r = await changeSets.publishAs(P, changeSet, env, caller);
            if (r.status === "published") return ok({ ...r });
            return { ...ok({ ...r, ...(r.status === "awaiting_approval" ? linkTo(changeSet) : {}) }), isError: true };
          } catch (e) {
            // A token never carries a recent sign-in: a person has to publish this one.
            if (e instanceof PolicyDeniedError && e.reason === "step_up_required" && approvalUrl)
              return toolError(`${e.message} (reason: ${e.reason}) A signed-in person can publish it at ${approvalUrl}`);
            throw e;
          }
        },
      },
    );
  }
  if (runner) for (const a of runner.describe()) tools.push(actionTool(runner, a));
  return deps.outsideAgent ? tools.filter((t) => !NOT_FOR_AGENTS.has(t.name)) : tools;
}

/** The public endpoint's tools: only actions exposed to anonymous callers, called as anonymous. */
export function publicTools(runner: ActionRunner | undefined, exposure: (actionId: string) => string | undefined): McpTool[] {
  if (!runner) return [];
  const anonymous: ActorRef = { type: "external-agent", id: "anonymous" };
  return runner
    .describe()
    .filter((a) => exposure(a.id) === "anonymous" && a.expose === "anonymous")
    .map((a) => actionTool(runner, a, anonymous));
}

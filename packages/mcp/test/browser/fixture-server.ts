/**
 * An MCP server over HTTP that answers the four tools the page uses, from a {@link World}.
 * It is only for the tests of the page: a host (basic-host) connects to it, calls
 * `kiro_show_sessions`, reads the page's resource, and then answers the page's own calls.
 *
 * It counts every call, with the time it arrived, so that a test can say what reached the
 * server while the card was out of sight.
 */

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createMcpHandler,
  McpServer,
  type McpServerFactory,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { buildSessionsPage } from "../../src/view/build.ts";
import { NotFound, Refused, World } from "./fixture-world.ts";
import { Reopenings } from "./reopening.ts";

export const PAGE_URI = "ui://kiro-remote/sessions.html";
export const APP_MIME = "text/html;profile=mcp-app";

export interface CallRecord {
  tool: string;
  args: Record<string, unknown>;
  at: number;
}

export interface FixtureServer {
  /** Where a host connects. */
  url: string;
  world: World;
  calls: CallRecord[];
  /**
   * The calls of a page that card-host loaded again because the host lost the opening call
   * (`reopening.ts`). They are not in `calls`, so that a test counts the calls of its own steps
   * whether or not the card was opened twice.
   */
  reopened: CallRecord[];
  /** The calls whose connection was cut, with the arguments they carried. */
  dropped: CallRecord[];
  /** Make the next `count` calls of `tool` fail the way a broken server does. */
  failNext(tool: string, count: number, sessionId?: string): void;
  /** The next call of `tool` that matches answers after `ms` milliseconds. */
  delayNext(tool: string, ms: number, when?: (args: Record<string, unknown>) => boolean): void;
  /** The next call of `tool` is carried out at once and answered after `ms` milliseconds, as a host that asks first. */
  holdNext(tool: string, ms: number): void;
  /**
   * The connection is cut during the next call of `tool`, so that no answer arrives: before the
   * server has carried it out (the default), or after.
   */
  dropNext(tool: string, afterCarryingOut?: boolean, times?: number, sessionId?: string): void;
  /** Answer calls of `tool` again: the cuts of `dropNext` that are left are forgotten. */
  stopDropping(tool: string, sessionId?: string): void;
  /**
   * The next call of `tool` is answered with a tool error that says `text`, and carries nothing out.
   * With a `sessionId` only a call for that session takes it, so that cards on other sessions can
   * be used at the same time.
   */
  refuseNext(tool: string, text: string, sessionId?: string): void;
  /** Forget the refusals of `refuseNext` that no call has taken. */
  forgetRefusals(): void;
  /** The page the server serves, built from the sources. */
  page: string;
  close(): Promise<void>;
}

const idSchema = {
  type: "object",
  properties: { sessionId: { type: "string" } },
  additionalProperties: false,
};

const prSchema = {
  type: "object",
  properties: {
    sessionId: { type: "string" },
    pr: { type: "string" },
    idempotencyKey: { type: "string" },
  },
  required: ["sessionId", "pr"],
};

const TOOLS = [
  {
    name: "kiro_show_sessions",
    description: "Open the view on a session.",
    inputSchema: idSchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: PAGE_URI }, "ui/resourceUri": PAGE_URI },
  },
  {
    name: "kiro_list_sessions",
    description: "List the caller's sessions.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
        cursor: { type: "string" },
        status: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "kiro_get_session",
    description: "Read a session's record.",
    inputSchema: { ...idSchema, required: ["sessionId"] },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "kiro_send_prompt",
    description: "Send a prompt to a session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        prompt: { type: "string" },
        whenBusy: { type: "string" },
        idempotencyKey: { type: "string" },
      },
      required: ["sessionId", "prompt"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "kiro_delete_session",
    description: "Permanently delete a session.",
    inputSchema: { ...idSchema, required: ["sessionId"] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "kiro_capabilities",
    description: "Report what the server does.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  ...(
    [
      ["kiro_link_pull_request", "Link a pull request to a session."],
      ["kiro_unlink_pull_request", "Remove a pull request link."],
      ["kiro_wait_for_pull_request", "Wake a session when a pull request merges or closes."],
      ["kiro_stop_waiting_for_pull_request", "Remove a wait."],
    ] as const
  ).map(([name, description]) => ({
    name,
    description,
    inputSchema: prSchema,
    annotations: { readOnlyHint: false },
  })),
  {
    name: "kiro_view_activity",
    description: "Read what happens in a session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        after: { type: "number" },
        turns: { type: "array", items: { type: "string" } },
      },
      required: ["sessionId"],
    },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
];

function toWebRequest(req: IncomingMessage, body: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && !/^(host|connection|content-length|origin|referer)$/i.test(name)) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json, text/event-stream");
  return new Request("http://fixture.invalid/mcp", { method: "POST", headers, body });
}

/** The stateless 2025-era leg answers over SSE, one message per event: unwrap it to JSON. */
function unwrapSse(body: string): string | undefined {
  const data: string[] = [];
  for (const event of body.trim().split(/\r?\n\r?\n/)) {
    const payload = event.split(/\r?\n/).filter((l) => l.startsWith("data:"));
    if (payload.length !== 1) {
      return undefined;
    }
    data.push((payload[0] ?? "").slice(5).trimStart());
  }
  return data.length === 0 ? undefined : data.length === 1 ? data[0] : `[${data.join(",")}]`;
}

function tryParse(
  text: string,
):
  | { method?: string; params?: { name?: unknown; arguments?: { sessionId?: unknown } } }
  | undefined {
  try {
    return JSON.parse(text) as ReturnType<typeof tryParse>;
  } catch {
    return undefined;
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers":
    "*, mcp-protocol-version, mcp-method, mcp-name, content-type, accept",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
};

export async function startFixtureServer(world = new World()): Promise<FixtureServer> {
  const calls: CallRecord[] = [];
  const reopened: CallRecord[] = [];
  const reopenings = new Reopenings();
  const dropped: CallRecord[] = [];
  const failures = new Map<string, number>();
  const delays: Array<{
    tool: string;
    ms: number;
    when: (args: Record<string, unknown>) => boolean;
  }> = [];
  const key = (tool: string, sessionId?: string) => `${tool}:${sessionId ?? ""}`;
  const holds = new Map<string, number[]>();
  const drops = new Map<string, { after: boolean; left: number }>();
  const refusals = new Map<string, string[]>();
  const page = buildSessionsPage();

  const asText = (value: unknown) => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  });

  function call(name: string, args: Record<string, unknown>) {
    const refusal =
      refusals.get(`${name}:${String(args.sessionId ?? "")}`)?.shift() ??
      refusals.get(name)?.shift();
    if (refusal !== undefined) {
      return { isError: true, content: [{ type: "text", text: refusal }] };
    }
    const k = key(name, String(args.sessionId ?? ""));
    const left = failures.get(k) ?? 0;
    if (left > 0) {
      failures.set(k, left - 1);
      throw new Error("The fixture server was told to fail");
    }
    const id = String(args.sessionId ?? "");
    try {
      switch (name) {
        case "kiro_show_sessions":
          // Without a session id the real tool answers with the first page of the list.
          return asText(
            args.sessionId === undefined
              ? world.list(20, undefined, world.showListing)
              : world.show(id),
          );
        case "kiro_list_sessions":
          return asText(
            world.list(
              typeof args.limit === "number" ? args.limit : 20,
              typeof args.cursor === "string" ? args.cursor : undefined,
            ),
          );
        case "kiro_get_session":
          return asText(world.record(id));
        case "kiro_view_activity": {
          const asked = Array.isArray(args.turns) ? args.turns.map(String) : [];
          const after = typeof args.after === "number" ? args.after : undefined;
          return asText(world.activity(id, after, asked));
        }
        case "kiro_send_prompt":
          return asText(world.send(id, String(args.prompt), String(args.idempotencyKey ?? "")));
        case "kiro_delete_session":
          return asText(world.delete(id, String(args.idempotencyKey ?? "")));
        case "kiro_capabilities":
          return asText(world.capabilities());
        case "kiro_link_pull_request":
          return asText(world.pull("link", id, String(args.pr), String(args.idempotencyKey ?? "")));
        case "kiro_unlink_pull_request":
          return asText(
            world.pull("unlink", id, String(args.pr), String(args.idempotencyKey ?? "")),
          );
        case "kiro_wait_for_pull_request":
          return asText(world.pull("wait", id, String(args.pr), String(args.idempotencyKey ?? "")));
        case "kiro_stop_waiting_for_pull_request":
          return asText(world.pull("stop", id, String(args.pr), String(args.idempotencyKey ?? "")));
        default:
          throw new ProtocolError(ProtocolErrorCode.MethodNotFound, `unknown tool: ${name}`);
      }
    } catch (err) {
      if (err instanceof NotFound || err instanceof Refused) {
        return { isError: true, content: [{ type: "text", text: err.message }] };
      }
      throw err;
    }
  }

  const factory: McpServerFactory = async () => {
    const mcp = new McpServer(
      { name: "kiro-remote-fixture", version: "0.0.0" },
      { capabilities: { tools: { listChanged: false }, resources: { listChanged: false } } },
    );
    mcp.server.registerCapabilities({
      extensions: { "io.modelcontextprotocol/ui": {} },
    } as never);
    mcp.server.setRequestHandler("tools/list", async () => ({ tools: TOOLS }) as never);
    mcp.server.setRequestHandler("tools/call", async (req) => {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      // A call counts when it arrives, not when the server gets to it.
      (reopenings.take(req.params.name, args) ? reopened : calls).push({
        tool: req.params.name,
        args,
        at: Date.now(),
      });
      const at = delays.findIndex((d) => d.tool === req.params.name && d.when(args));
      if (at >= 0) {
        const [delay] = delays.splice(at, 1);
        await new Promise((r) => setTimeout(r, delay?.ms ?? 0));
      }
      const answer = call(req.params.name, args) as never;
      const hold = holds.get(req.params.name)?.shift();
      if (hold !== undefined) {
        await new Promise((r) => setTimeout(r, hold));
      }
      return answer;
    });
    // The page is not in resources/list (SV-3): a host reads it by the address the tool names.
    mcp.server.setRequestHandler("resources/list", async () => ({ resources: [] }));
    mcp.server.setRequestHandler("resources/read", async (req) => {
      if (req.params.uri !== PAGE_URI) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Resource not found");
      }
      return {
        contents: [
          { uri: PAGE_URI, mimeType: APP_MIME, text: page, _meta: { ui: { prefersBorder: true } } },
        ],
      } as never;
    });
    return mcp;
  };

  const handler = createMcpHandler(factory, { legacy: "stateless" });

  const server: Server = createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { ...CORS, allow: "POST" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) {
      chunks.push(chunk);
    }
    try {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.includes('"x-card-host/reopening"')) {
        reopenings.expect(JSON.parse(text));
        res.writeHead(200, { ...CORS, "content-type": "application/json" }).end("{}");
        return;
      }
      // The tool and the session of a call, read from the message: a request of 2026-07-28 names
      // the client in its `_meta` before it names the tool, so a pattern on the text finds the wrong name.
      const sent = tryParse(text);
      const named =
        sent?.method === "tools/call" && typeof sent.params?.name === "string"
          ? sent.params.name
          : undefined;
      const sessionOf =
        typeof sent?.params?.arguments?.sessionId === "string"
          ? sent.params.arguments.sessionId
          : undefined;
      const dropKey =
        named !== undefined && sessionOf !== undefined && drops.has(`${named}:${sessionOf}`)
          ? `${named}:${sessionOf}`
          : named;
      const drop = dropKey === undefined ? undefined : drops.get(dropKey);
      const cut = drop === undefined ? undefined : drop.after;
      if (dropKey !== undefined && drop !== undefined) {
        drop.left -= 1;
        if (drop.left <= 0) {
          drops.delete(dropKey);
        }
      }
      if (named !== undefined && cut !== undefined) {
        try {
          const rpc = JSON.parse(text) as { params?: { arguments?: Record<string, unknown> } };
          dropped.push({ tool: named, args: rpc.params?.arguments ?? {}, at: Date.now() });
        } catch {
          // Not JSON: nothing to record.
        }
      }
      if (cut === false) {
        // Cut before anything was carried out.
        req.socket.destroy();
        return;
      }
      const response = await handler.fetch(toWebRequest(req, text));
      if (cut === true) {
        req.socket.destroy();
        return;
      }
      let body = await response.text();
      let type = response.headers.get("content-type") ?? "application/json";
      if (type.startsWith("text/event-stream")) {
        const json = unwrapSse(body);
        if (json !== undefined) {
          body = json;
          type = "application/json";
        }
      }
      res.writeHead(response.status, { ...CORS, "content-type": type }).end(body);
    } catch {
      res.writeHead(500, CORS).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    world,
    calls,
    reopened,
    dropped,
    page,
    failNext: (tool, count, sessionId) => failures.set(key(tool, sessionId), count),
    delayNext: (tool, ms, when = () => true) => {
      delays.push({ tool, ms, when });
    },
    holdNext: (tool, ms) => holds.set(tool, [...(holds.get(tool) ?? []), ms]),
    dropNext: (tool, afterCarryingOut = false, times = 1, sessionId) =>
      void drops.set(sessionId === undefined ? tool : `${tool}:${sessionId}`, {
        after: afterCarryingOut,
        left: times,
      }),
    stopDropping: (tool, sessionId) =>
      void drops.delete(sessionId === undefined ? tool : `${tool}:${sessionId}`),
    forgetRefusals: () => refusals.clear(),
    refuseNext: (tool, text, sessionId) => {
      const key = sessionId === undefined ? tool : `${tool}:${sessionId}`;
      refusals.set(key, [...(refusals.get(key) ?? []), text]);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

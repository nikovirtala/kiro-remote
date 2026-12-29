/**
 * The server a host connects to in the tests of the whole view: the real server of
 * `kiro-remote mcp` (`createStdioFactory`: the shared factory, the 21 tools, the page) over the
 * real core service on memory ({@link buildWorld}), for one signed-in caller who holds
 * `sessions:read`. Only the store is a fake.
 *
 * A host of the 2026-07-28 protocol (`era: "modern"`, the card host of card-host.ts) is served the
 * `/mcp` handler as the API serves it (`createHttpTransportHandler`), for that caller: each request
 * carries its own capabilities, so the handler sees that the host declared MCP Apps.
 *
 * basic-host connects over HTTP and speaks the 2025-11-25 protocol, whose capabilities travel in
 * `initialize` only. `/mcp` answers each request from a new server that never saw it, so it cannot
 * tell that such a host declared MCP Apps and lists it the 19 (row 3 of design section 5.2): the
 * view for a 2025-era host is the stdio server's. So this serves that server's factory behind a
 * small stateful Streamable HTTP front: one server per `initialize`, found again by its session
 * id, as stdio has one per connection. The `/mcp` handler with the view is run by the tests of the
 * bundle (packages/cdk) and by mcp-apps.test.ts, with 2026-07-28 clients.
 *
 * basic-host's client declares no capabilities, so `initialize` carries the declaration that a
 * host with MCP Apps sends, added here on the way in. Nothing else of a message is changed.
 * It counts the tool calls with the time they arrived.
 */

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createHttpTransportHandler } from "../../src/http-transport.ts";
import { createStdioFactory } from "../../src/stdio.ts";
import { buildWorld, keychainFor, login } from "../view-world.ts";
import { Reopenings } from "./reopening.ts";

const UI = "io.modelcontextprotocol/ui";
const PAGE_TYPE = "text/html;profile=mcp-app";

export interface Call {
  method: string;
  tool?: string;
  args?: Record<string, unknown>;
  at: number;
}

export interface RealServer {
  /** Where a host connects. */
  url: string;
  /** The service behind it: write a session's history here while a card follows it. */
  world: ReturnType<typeof buildWorld>;
  calls: Call[];
  /** The calls of a page that card-host loaded again (`reopening.ts`): kept out of `calls`. */
  reopened: Call[];
  /** The names of the tools that the host was last listed. */
  listed: string[];
  close(): Promise<void>;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers":
    "*, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, content-type, accept",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-expose-headers": "mcp-session-id",
};

type Rpc = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One host's connection: the server of that connection, and the answers it still owes. */
interface Connection {
  send(message: Rpc): void;
  answer(id: number | string): Promise<unknown>;
  close(): Promise<void>;
}

async function connection(
  world: ReturnType<typeof buildWorld>,
  scopes?: string[],
): Promise<Connection> {
  const [server, peer] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(
    await createStdioFactory({
      client: world.client,
      keychain: await keychainFor(login(scopes ? { scopes } : {})),
    }),
    { transport: server },
  );
  const waiting = new Map<number | string, (message: unknown) => void>();
  const early = new Map<number | string, unknown>();
  peer.onmessage = (message) => {
    const id = (message as { id?: number | string }).id;
    if (id === undefined) {
      return;
    }
    const resolve = waiting.get(id);
    if (resolve) {
      waiting.delete(id);
      resolve(message);
    } else {
      early.set(id, message);
    }
  };
  await peer.start();
  return {
    send: (message) => void peer.send(message as never),
    answer: (id) =>
      early.has(id)
        ? Promise.resolve(early.get(id))
        : new Promise((resolve) => waiting.set(id, resolve)),
    close: async () => {
      await peer.close();
      await handle.close();
    },
  };
}

/** The tools of a `tools/list` answer, in JSON or in the one event of a stream. */
function toolsOf(body: string): string[] | undefined {
  const json = body.trimStart().startsWith("{")
    ? body
    : body
        .split(/\r?\n/)
        .find((l) => l.startsWith("data:"))
        ?.slice(5);
  try {
    const answer = JSON.parse(json ?? "") as { result?: { tools?: Array<{ name: string }> } };
    return answer.result?.tools?.map((t) => t.name);
  } catch {
    return undefined;
  }
}

/** The `/mcp` handler on a port, for a host of the 2026-07-28 protocol. */
async function startModernFront(
  world: ReturnType<typeof buildWorld>,
  calls: Call[],
  reopened: Call[],
  reopenings: Reopenings,
  state: { listed: string[] },
  scopes?: string[],
): Promise<Server> {
  const handler = createHttpTransportHandler({ client: world.client });
  const who = login(scopes ? { scopes } : {});
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = Buffer.concat(chunks).toString("utf8");
        let rpc: Rpc | undefined;
        try {
          rpc = JSON.parse(body) as Rpc;
        } catch {
          rpc = undefined;
        }
        if (rpc !== undefined && reopenings.expect(rpc as never)) {
          res.writeHead(200, { ...CORS, "content-type": "application/json" }).end("{}");
          return;
        }
        if (rpc?.method === "tools/call" && rpc.params) {
          const args = isRecord(rpc.params.arguments) ? rpc.params.arguments : {};
          (reopenings.take(String(rpc.params.name), args) ? reopened : calls).push({
            method: rpc.method,
            tool: String(rpc.params.name),
            args,
            at: Date.now(),
          });
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") {
            headers[k.toLowerCase()] = v;
          }
        }
        const out = await handler.handle({
          principal: who,
          method: req.method ?? "GET",
          headers,
          ...(body ? { body } : {}),
        });
        if (rpc?.method === "tools/list") {
          state.listed = toolsOf(out.body ?? "") ?? state.listed;
        }
        res.writeHead(out.status, out.headers).end(out.body);
      } catch {
        res.writeHead(500).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

export async function startRealServer(
  opts: {
    scopes?: string[];
    github?: { autoClose: "off" | "after_turn" };
    /** The protocol of the host: the 2025 one of basic-host (the default) or 2026-07-28. */
    era?: "legacy" | "modern";
  } = {},
): Promise<RealServer> {
  const world = buildWorld(opts.github ? { github: opts.github } : {});
  const calls: Call[] = [];
  const reopened: Call[] = [];
  const reopenings = new Reopenings();
  const state = { listed: [] as string[] };
  if (opts.era === "modern") {
    const front = await startModernFront(world, calls, reopened, reopenings, state, opts.scopes);
    const { port } = front.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}/mcp`,
      world,
      calls,
      reopened,
      get listed() {
        return state.listed;
      },
      close: () =>
        new Promise<void>((resolve) => {
          front.closeAllConnections();
          front.close(() => resolve());
        }),
    };
  }
  const connections = new Map<string, Connection>();

  const server: Server = createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS).end();
      return;
    }
    if (req.method === "DELETE") {
      const id = String(req.headers["mcp-session-id"] ?? "");
      void connections
        .get(id)
        ?.close()
        .then(() => connections.delete(id));
      res.writeHead(200, CORS).end();
      return;
    }
    if (req.method !== "POST") {
      // The host asks for a stream the server may push on; this one has none to give.
      res.writeHead(405, { ...CORS, allow: "POST, DELETE" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      try {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Rpc;
        if (reopenings.expect(rpc as never)) {
          res.writeHead(200, { ...CORS, "content-type": "application/json" }).end("{}");
          return;
        }
        const sent = Date.now();
        if (rpc.method === "tools/call" && rpc.params) {
          const args = isRecord(rpc.params.arguments) ? rpc.params.arguments : {};
          (reopenings.take(String(rpc.params.name), args) ? reopened : calls).push({
            method: rpc.method,
            tool: String(rpc.params.name),
            args,
            at: sent,
          });
        }
        let sessionId = String(req.headers["mcp-session-id"] ?? "");
        let conn = connections.get(sessionId);
        if (rpc.method === "initialize") {
          conn = await connection(world, opts.scopes);
          sessionId = randomUUID();
          connections.set(sessionId, conn);
          const caps = isRecord(rpc.params?.capabilities) ? rpc.params.capabilities : {};
          const extensions = isRecord(caps.extensions) ? caps.extensions : {};
          rpc.params = {
            ...rpc.params,
            capabilities: {
              ...caps,
              extensions: { ...extensions, [UI]: { mimeTypes: [PAGE_TYPE] } },
            },
          };
        }
        if (!conn) {
          res.writeHead(404, CORS).end();
          return;
        }
        if (rpc.id === undefined) {
          conn.send(rpc);
          res.writeHead(202, CORS).end();
          return;
        }
        const answered = conn.answer(rpc.id);
        conn.send(rpc);
        const answer = (await answered) as { result?: { tools?: Array<{ name: string }> } };
        if (rpc.method === "tools/list") {
          state.listed = (answer.result?.tools ?? []).map((t) => t.name);
        }
        res
          .writeHead(200, {
            ...CORS,
            "content-type": "application/json",
            "mcp-session-id": sessionId,
          })
          .end(JSON.stringify(answer));
      } catch {
        res.writeHead(500, CORS).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    world,
    calls,
    reopened,
    get listed() {
      return state.listed;
    },
    close: async () => {
      await Promise.all([...connections.values()].map((c) => c.close().catch(() => undefined)));
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

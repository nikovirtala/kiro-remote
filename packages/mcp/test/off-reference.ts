/**
 * What a server answers with the view off, as bytes: `initialize`,
 * `server/discover`, `tools/list` and `resources/list` over `/mcp` and over
 * stdio, for a client that declares MCP Apps and for one that does not.
 *
 * It touches only what the server offered before the view existed (no option of
 * the view), so the same file runs on `main` and on a branch. The reference in
 * fixtures/off-reference.json was captured by running it on `main`, not on the
 * branch that added the view; capture again with CAPTURE_OFF_REFERENCE=<file> and
 * check the output out of a checkout of `main`.
 */

import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { vi } from "vitest";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { createMcpServerFactory } from "../src/server.ts";
import { buildInProcess, MODERN_META, principal, type RpcAnswer } from "./helpers.ts";

const UI = "io.modelcontextprotocol/ui";
const PAGE_TYPE = "text/html;profile=mcp-app";

/** The capabilities of a client that declares MCP Apps, or of one that declares nothing. */
export function clientCapabilities(declares: boolean) {
  return declares ? { extensions: { [UI]: { mimeTypes: [PAGE_TYPE] } } } : {};
}

/** The envelope of a 2026-07-28 request from such a client. */
function envelope(declares: boolean) {
  return {
    ...MODERN_META,
    "io.modelcontextprotocol/clientCapabilities": clientCapabilities(declares),
  };
}

const INITIALIZE = (declares: boolean) => ({
  protocolVersion: "2025-06-18",
  capabilities: clientCapabilities(declares),
  clientInfo: { name: "t", version: "0" },
});

type Seam = ReturnType<typeof createHttpTransportHandler>;

async function post(handler: Seam, headers: Record<string, string>, rpc: object) {
  const res = await handler.handle({
    principal: principal(),
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(rpc),
  });
  const sorted = Object.fromEntries(
    Object.entries(res.headers).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  return `${res.status} ${JSON.stringify(sorted)}\n${res.body}`;
}

/** Open stdio over a memory pair and send raw messages; each answer comes back as the bytes sent. */
async function stdioPeer(factory: ReturnType<typeof createMcpServerFactory>) {
  const [server, peer] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(factory, { transport: server });
  const inbox: RpcAnswer[] = [];
  peer.onmessage = (m) => {
    inbox.push(m as RpcAnswer);
  };
  await peer.start();
  let id = 0;
  return {
    async ask(method: string, params?: object) {
      const before = inbox.length;
      await peer.send({ jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) } as never);
      await vi.waitFor(() => {
        if (inbox.length <= before) throw new Error(`no answer to ${method}`);
      });
      return JSON.stringify(inbox[inbox.length - 1]);
    },
    notify: (method: string) => peer.send({ jsonrpc: "2.0", method } as never),
    close: () => handle.close(),
  };
}

/** Every answer, keyed by transport, era and whether the client declares MCP Apps. */
export async function captureOffReference(
  /** What the server is built with on top of its defaults: the view's options, on a branch that has them. */
  extra: Record<string, unknown> = {},
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const { client } = buildInProcess();

  const handler = createHttpTransportHandler({ client, ...extra });
  for (const declares of [true, false]) {
    const tag = declares ? "apps" : "plain";
    for (const method of ["server/discover", "tools/list", "resources/list"]) {
      out[`http/modern/${tag}/${method}`] = await post(
        handler,
        { "mcp-protocol-version": "2026-07-28", "mcp-method": method },
        { jsonrpc: "2.0", id: 1, method, params: { _meta: envelope(declares) } },
      );
    }
    out[`http/legacy/${tag}/initialize`] = await post(
      handler,
      {},
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: INITIALIZE(declares),
      },
    );
    for (const method of ["tools/list", "resources/list"]) {
      out[`http/legacy/${tag}/${method}`] = await post(
        handler,
        { "mcp-protocol-version": "2025-06-18" },
        { jsonrpc: "2.0", id: 2, method },
      );
    }
  }

  for (const declares of [true, false]) {
    const tag = declares ? "apps" : "plain";
    const legacy = await stdioPeer(
      createMcpServerFactory({ client, principal: () => principal(), ...extra }),
    );
    out[`stdio/legacy/${tag}/initialize`] = await legacy.ask("initialize", INITIALIZE(declares));
    await legacy.notify("notifications/initialized");
    out[`stdio/legacy/${tag}/tools/list`] = await legacy.ask("tools/list");
    out[`stdio/legacy/${tag}/resources/list`] = await legacy.ask("resources/list");
    await legacy.close();

    const modern = await stdioPeer(
      createMcpServerFactory({ client, principal: () => principal(), ...extra }),
    );
    for (const method of ["server/discover", "tools/list", "resources/list"]) {
      out[`stdio/modern/${tag}/${method}`] = await modern.ask(method, {
        _meta: envelope(declares),
      });
    }
    await modern.close();
  }
  return out;
}

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createHttpTransportHandler,
  sessionsPage,
  TOOL_NAMES,
  type ToolClient,
} from "@nikovirtala/kiro-remote-mcp";
import { afterEach, describe, expect, it } from "vitest";
import { connectMcp } from "./mcp-client.ts";
import { connectView } from "./view-client.ts";

const TOKEN = "eyJhbGciOiJub25lIn0.e30.sig";

async function serve(client: Partial<ToolClient>) {
  const handler = createHttpTransportHandler({ client: client as ToolClient });
  const auth: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }
    auth.push(req.headers.authorization ?? "");
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="x"' });
      res.end();
      return;
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") {
        headers[k] = v;
      }
    }
    const out = await handler.handle({
      principal: { sub: "u", clientId: "c", scopes: ["sessions:read"] },
      method: req.method ?? "GET",
      headers,
      body,
    });
    res.writeHead(out.status, out.headers);
    res.end(out.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, auth, baseUrl: `http://127.0.0.1:${port}` };
}

let running: Server | undefined;
afterEach(async () => {
  await new Promise((resolve) => running?.close(resolve));
  running = undefined;
});

const PAGE_URI = "ui://kiro-remote/sessions.html";

describe("connectView, against the /mcp handler as it is served", () => {
  it("lists 21 tools to a client that declares MCP Apps and 19 to one that does not", async () => {
    const s = await serve({});
    running = s.server;
    const view = connectView(s.baseUrl, { accessToken: async () => TOKEN });
    const withApps = await view.toolNames(true);
    expect(withApps).toEqual([...TOOL_NAMES, "kiro_show_sessions", "kiro_view_activity"]);
    expect(await view.toolNames(false)).toEqual([...TOOL_NAMES]);
    expect(s.auth.every((a) => a === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("reads the page, which resources/list does not name", async () => {
    const s = await serve({});
    running = s.server;
    const view = connectView(s.baseUrl, { accessToken: async () => TOKEN });
    expect(await view.resourceUris()).toEqual(["skill://kiro-remote-sessions/SKILL.md"]);
    const page = await view.readResource(PAGE_URI);
    expect(page).toEqual({
      uri: PAGE_URI,
      mimeType: "text/html;profile=mcp-app",
      text: sessionsPage(),
    });
  });

  it("calls the view's read, and a session that is not there is not found", async () => {
    const s = await serve({
      async getActivity() {
        throw new Error("session not found: x");
      },
    });
    running = s.server;
    const view = connectView(s.baseUrl, { accessToken: async () => TOKEN });
    const out = await view.callTool("kiro_view_activity", { sessionId: "x" });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/not found/i);
  });

  it("a 2025-era client that declares MCP Apps in initialize is listed the 19", async () => {
    const s = await serve({});
    running = s.server;
    const mcp = await connectMcp(s.baseUrl, { accessToken: async () => TOKEN }, fetch, {
      declareMcpApps: true,
    });
    expect(await mcp.listToolNames()).toEqual([...TOOL_NAMES]);
    await mcp.close();
  });
});

/**
 * A small stand-in for a host, for running the view in a browser without the
 * SDK or a tunnel: the page runs src/view/view.ts as it is (types stripped on
 * the fly, no bundler), and its "host" forwards the view's calls as JSON-RPC to
 * the real HTTP layer, the real tool handlers and the real run store. Only the
 * MCP SDK is missing from the chain: a small handler answers tools/call.
 *
 * It is not a host of any product. What it shows is that the view and the
 * recording work as built. What Claude does is for the real walk to show.
 */

import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { callProbeTool, type ProbeEnv } from "../src/handlers.ts";
import { createProbeHttp } from "../src/http.ts";
import { ResultFiles } from "../src/log.ts";
import { makeSecret } from "../src/route.ts";
import { RunStore } from "../src/runs.ts";
import { requestScope } from "../src/scope.ts";
import { TOOLS, wireTool } from "../src/tools.ts";

export interface FakeHostOptions {
  /** Divides the waits of the view, the server's slow call and the task. */
  speed?: number;
  /** Tools the fake host refuses, as a host that asks and is told no. */
  refuse?: string[];
  /** The host refuses ui/update-model-context. */
  rejectNote?: boolean;
  /** The request declares Tasks, and the host hands the view the result only when the task ends. */
  tasks?: boolean;
  resultsDir: string;
}

export interface FakeHost {
  url: string;
  secret: string;
  runs: RunStore;
  files: ResultFiles;
  close(): Promise<void>;
}

const ROOT = join(import.meta.dirname, "..");
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "fake-host", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {
    extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
  },
};

const page = (cfg: object) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${readFileSync(join(ROOT, "src/view/view.html"), "utf8").match(/<style>[\s\S]*?<\/style>/)?.[0] ?? ""}
</head><body>
<div style="height:48px;opacity:.6">fake host: conversation above</div>
<div id="app"></div>
<div style="height:2600px;opacity:.6">fake host: conversation below</div>
<script type="module">
import { startView } from "/src/view/view.ts";
const cfg = ${JSON.stringify(cfg)};
const envelope = ${JSON.stringify(ENVELOPE)};
const tasks = cfg.tasks ? { "io.modelcontextprotocol/tasks": {} } : {};
let n = 0;
async function post(method, params) {
  const meta = { ...envelope, "io.modelcontextprotocol/clientCapabilities": { extensions: { ...envelope["io.modelcontextprotocol/clientCapabilities"].extensions, ...tasks } } };
  const r = await fetch("/mcp/" + cfg.secret, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params: { ...params, _meta: meta } }) });
  return r.json();
}
const app = {
  async callServerTool(p) {
    if (cfg.refuse.includes(p.name)) throw new Error("The host refused " + p.name);
    const r = await post("tools/call", p);
    if (r.error) throw new Error(r.error.message);
    return r.result;
  },
  async updateModelContext() { if (cfg.rejectNote) throw new Error("ui/update-model-context is not supported"); },
  async sendMessage() {
    // The scripted model answers with the words it "saw": what a host that adds results to the context would show.
    const words = await (await fetch("/__words")).json();
    await post("tools/call", { name: "probe_report", arguments: { words } });
    return {};
  },
  getHostVersion: () => ({ name: "fake-host", version: "0" }),
  getHostCapabilities: () => ({ serverTools: {}, updateModelContext: { text: {} }, message: {}, persistedState: {} }),
  getHostContext: () => ({ platform: "web", userAgent: "fake-host/0", availableDisplayModes: ["inline", "fullscreen"] }),
};
let first = sessionStorage.getItem("first");
if (!first) {
  first = JSON.stringify((await post("tools/call", { name: "probe_open", arguments: {} })).result);
  sessionStorage.setItem("first", first);
}
startView(app, document, Promise.resolve(JSON.parse(first)), { speed: cfg.speed }).catch((e) => { window.__viewError = String(e); });
</script></body></html>`;

export async function startFakeHost(options: FakeHostOptions): Promise<FakeHost> {
  const speed = options.speed ?? 1;
  const secret = makeSecret();
  const files = new ResultFiles(new Date(), options.resultsDir);
  const runs = new RunStore({ onChange: (s) => files.writeRuns(s) });
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms / speed));
  const env: ProbeEnv = {
    runs,
    sleep,
    startTask: async () => undefined,
    opened(runId) {
      const store = requestScope.getStore();
      if (store) store.openedRunId = runId;
    },
  };

  // The one part of the MCP SDK the walk needs: tools/call and tools/list, answered as JSON.
  const mcp = {
    async fetch(request: Request): Promise<Response> {
      const body = (await request.json()) as {
        id: number;
        method: string;
        params?: Record<string, any>;
      };
      const reply = (r: object) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...r }), {
          headers: { "content-type": "application/json" },
        });
      if (body.method === "tools/list") {
        return reply({ result: { tools: TOOLS.map(wireTool) } });
      }
      if (body.method !== "tools/call" || !body.params) {
        return reply({ error: { code: -32601, message: "Method not found" } });
      }
      const caps =
        body.params._meta?.["io.modelcontextprotocol/clientCapabilities"]?.extensions ?? {};
      try {
        if (body.params.name === "probe_task" && "io.modelcontextprotocol/tasks" in caps) {
          await sleep(30_000);
          return reply({
            result: {
              content: [{ type: "text", text: "task done" }],
              structuredContent: { way: "task" },
            },
          });
        }
        return reply({
          result: await callProbeTool(body.params.name, body.params.arguments ?? {}, env),
        });
      } catch (e) {
        return reply({
          error: { code: -32603, message: e instanceof Error ? e.message : String(e) },
        });
      }
    },
  };
  const probe = createProbeHttp({ secret, handler: mcp, log: files });

  const cfg = {
    secret,
    speed,
    refuse: options.refuse ?? [],
    rejectNote: options.rejectNote ?? false,
    tasks: options.tasks ?? false,
  };
  const server: Server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url.startsWith("/mcp/")) {
      probe.emit("request", req, res);
    } else if (url.startsWith("/src/") && url.endsWith(".ts")) {
      try {
        const code = stripTypeScriptTypes(
          readFileSync(join(ROOT, url.split("?")[0] as string), "utf8"),
        );
        res.writeHead(200, { "content-type": "text/javascript" }).end(code);
      } catch {
        res.writeHead(404).end();
      }
    } else if (url === "/__words") {
      const run = runs.snapshot().runs.at(-1);
      // What a model that saw the text of the open result and the reads would report.
      const words = run
        ? [run.words.openText, run.words.read, run.noteWord ?? ""].filter(Boolean)
        : [];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(words));
    } else if (url === "/" || url.startsWith("/?")) {
      res.writeHead(200, { "content-type": "text/html" }).end(page(cfg));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    secret,
    runs,
    files,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

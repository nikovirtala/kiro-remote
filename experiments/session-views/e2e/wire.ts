/**
 * What a 2026-07-28 client that declares MCP Apps and Tasks gets from the real SDK: the tools as they
 * go over the wire against src/tools.ts, the page, and a task followed to its end (30 seconds).
 *
 *   node e2e/wire.ts
 */

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createProbeHttp } from "../src/http.ts";
import type { RequestRecord } from "../src/log.ts";
import { createProbeHandler } from "../src/mcp.ts";
import { RunStore } from "../src/runs.ts";
import { TOOLS, VIEW_URI } from "../src/tools.ts";

const log: RequestRecord[] = [];
const server = createProbeHttp({
  secret: "wire",
  log: { appendRequest: (r) => void log.push(r) },
  handler: createProbeHandler({
    runs: new RunStore({ now: () => new Date(), onChange: () => {} }),
    viewHtml: () => "<!doctype html><p>view</p>",
    onError: (m) => console.error("mcp:", m),
  }),
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/wire`;

// biome-ignore lint/suspicious/noExplicitAny: the answers are checked by the asserts.
async function call(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const name = (params.name ?? params.uri ?? params.taskId) as string | undefined;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "wire", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
              "io.modelcontextprotocol/tasks": {},
            },
          },
        },
      },
    }),
  });
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const body = JSON.parse(await res.text());
  assert.equal(body.error, undefined, JSON.stringify(body.error));
  return body.result;
}

try {
  const discovered = await call("server/discover");
  assert.ok(discovered.capabilities.extensions["io.modelcontextprotocol/ui"]);

  const { tools } = await call("tools/list");
  assert.deepEqual(
    tools.map((t: { name: string }) => t.name),
    TOOLS.map((t) => t.name),
  );
  for (const def of TOOLS) {
    const wire = tools.find((t: { name: string }) => t.name === def.name);
    assert.deepEqual(wire.annotations, def.annotations, def.name);
    assert.deepEqual(wire._meta.ui.visibility, def.visibility, def.name);
    assert.equal(wire._meta.ui.resourceUri, def.opensView ? VIEW_URI : undefined, def.name);
    console.log(
      `${def.name}: ${def.visibility.join("+")} ${JSON.stringify(wire.annotations)}${def.opensView ? " opens the view" : ""}`,
    );
  }

  const page = await call("resources/read", { uri: VIEW_URI });
  assert.equal(page.contents[0].mimeType, "text/html;profile=mcp-app");

  const opened = await call("tools/call", { name: "probe_open", arguments: {} });
  const runId = opened.structuredContent.runId;
  const t0 = Date.now();
  const handle = await call("tools/call", {
    name: "probe_task",
    arguments: { runId, step: "s5", via: "view" },
  });
  assert.equal(handle.resultType, "task");
  let task = await call("tasks/get", { taskId: handle.taskId });
  while (task.status === "working") {
    await new Promise((r) => setTimeout(r, 2_000));
    task = await call("tasks/get", { taskId: handle.taskId });
  }
  const seconds = (Date.now() - t0) / 1000;
  assert.equal(task.status, "completed");
  assert.ok(seconds >= 29 && seconds < 35, `${seconds}`);
  console.log(`probe_task: a handle at once, completed after ${seconds.toFixed(1)} s`, task.result);

  const list = log.find((r) => r.method === "tools/list");
  assert.equal(list?.era, "2026-07-28");
  assert.equal(list?.declaresApps, true);
  assert.equal(list?.extensionsFrom === "none", false);
  console.log("tools/list as logged:", list?.era, list?.extensions, `from ${list?.extensionsFrom}`);
} finally {
  server.closeAllConnections();
  server.close();
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_MIME, inspectBody, inspectMessage, UI_EXTENSION } from "../src/detect.ts";

const ui = { [UI_EXTENSION]: { mimeTypes: [APP_MIME] } };

test("a 2026-07-28 request declares its extensions in the envelope", () => {
  const i = inspectMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "claude", version: "1.2.3" },
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { ...ui, "io.modelcontextprotocol/tasks": {} },
        },
      },
    },
  });
  assert.equal(i?.era, "2026-07-28");
  assert.equal(i?.extensionsFrom, "envelope");
  assert.deepEqual(i?.extensions, [UI_EXTENSION, "io.modelcontextprotocol/tasks"]);
  assert.equal(i?.declaresApps, true);
  assert.equal(i?.declaresTasks, true);
  assert.equal(i?.clientName, "claude");
  assert.equal(i?.clientVersion, "1.2.3");
});

test("a 2025 initialize declares them in the initialize params", () => {
  const i = inspectMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "claude-ai", version: "0.1.0" },
      capabilities: { extensions: ui },
    },
  });
  assert.equal(i?.era, "2025");
  assert.equal(i?.extensionsFrom, "initialize");
  assert.deepEqual(i?.extensions, [UI_EXTENSION]);
  assert.equal(i?.declaresApps, true);
  assert.equal(i?.declaresTasks, false);
  assert.equal(i?.clientName, "claude-ai");
});

test("a 2025 tools/list carries no declaration, even when its _meta looks like an envelope", () => {
  const plain = inspectMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(plain?.era, "2025");
  assert.equal(plain?.extensionsFrom, "none");
  assert.equal(plain?.declaresApps, false);

  const old = inspectMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2025-11-25",
        "io.modelcontextprotocol/clientCapabilities": { extensions: ui },
      },
    },
  });
  assert.equal(old?.era, "2025");
  assert.deepEqual(old?.extensions, []);
  assert.equal(old?.declaresApps, false);
});

test("the extension needs the mime type of a view to count as MCP Apps", () => {
  const i = inspectMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { capabilities: { extensions: { [UI_EXTENSION]: {} } } },
  });
  assert.deepEqual(i?.extensions, [UI_EXTENSION]);
  assert.equal(i?.declaresApps, false);
});

test("a call by the view says so with its run id; any other tools/call is the model's", () => {
  const call = (args: Record<string, unknown>) =>
    inspectMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "probe_read_shared", arguments: args },
    });
  const view = call({ runId: "r1", step: "s1", via: "view" });
  assert.equal(view?.caller, "view");
  assert.equal(view?.runId, "r1");
  assert.equal(view?.step, "s1");
  assert.equal(view?.tool, "probe_read_shared");
  assert.equal(call({})?.caller, "model");
  assert.equal(call({ runId: "r1" })?.caller, "model");
  assert.equal(call({ via: "view" })?.caller, "model");
  assert.equal(inspectMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })?.caller, undefined);
});

test("a batch gives one record per request, and a reply gives none", () => {
  const records = inspectBody([
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { jsonrpc: "2.0", id: 2, result: {} },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ]);
  assert.deepEqual(
    records.map((r) => r.method),
    ["tools/list", "notifications/initialized"],
  );
  assert.deepEqual(inspectBody("nonsense"), []);
});

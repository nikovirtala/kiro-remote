import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createProbeHttp, unwrapSse } from "../src/http.ts";
import type { RequestRecord } from "../src/log.ts";

const secret = "s3cret-part";
const records: RequestRecord[] = [];
let seenHeaders: Headers | undefined;
let server: Server;
let base = "";

before(async () => {
  server = createProbeHttp({
    secret,
    log: { appendRequest: (r) => records.push(r) },
    handler: {
      async fetch(request) {
        seenHeaders = request.headers;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
          headers: { "content-type": "application/json" },
        });
      },
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

test("any other path answers 404, and nothing is logged", async () => {
  for (const path of ["/", "/mcp", "/mcp/nope", `/mcp/${secret}/x`]) {
    const r = await fetch(base + path, { method: "POST", body: "{}" });
    assert.equal(r.status, 404, path);
  }
  assert.equal(records.length, 0);
});

test("a GET on the path says the server is up and offers no stream", async () => {
  const r = await fetch(`${base}/mcp/${secret}`);
  assert.equal(r.status, 405);
  assert.equal(r.headers.get("x-probe"), "ready");
});

test("a request is answered in JSON and logged once, without addresses or other headers", async () => {
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "probe_read",
      arguments: { runId: "r1", step: "s1", via: "view" },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "claude", version: "9" },
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { "io.modelcontextprotocol/tasks": {} },
        },
      },
    },
  };
  const r = await fetch(`${base}/mcp/${secret}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "probe-test/1",
      "x-forwarded-for": "203.0.113.9",
      "cf-connecting-ip": "203.0.113.9",
      authorization: "Bearer nope",
    },
    body: JSON.stringify(body),
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/json");
  assert.equal(records.length, 1);
  const rec = records[0] as RequestRecord;
  assert.equal(rec.method, "tools/call");
  assert.equal(rec.tool, "probe_read");
  assert.equal(rec.era, "2026-07-28");
  assert.equal(rec.clientName, "claude");
  assert.equal(rec.clientVersion, "9");
  assert.deepEqual(rec.extensions, ["io.modelcontextprotocol/tasks"]);
  assert.equal(rec.extensionsFrom, "envelope");
  assert.equal(rec.userAgent, "probe-test/1");
  assert.equal(rec.runId, "r1");
  assert.equal(rec.caller, "view");
  assert.equal(rec.abortedByClient, false);
  assert.ok(rec.receivedAt <= rec.answeredAt);
  const line = JSON.stringify(rec);
  assert.ok(!line.includes("203.0.113.9"));
  assert.ok(!line.includes(secret));
  // Addresses and credentials never reach the SDK either.
  assert.equal(seenHeaders?.get("x-forwarded-for"), null);
  assert.equal(seenHeaders?.get("cf-connecting-ip"), null);
  assert.equal(seenHeaders?.get("authorization"), null);
  assert.equal(seenHeaders?.get("accept"), "application/json, text/event-stream");
});

test("a 2025-era SSE answer is unwrapped to JSON", () => {
  assert.equal(unwrapSse('event: message\ndata: {"a":1}\n\n'), '{"a":1}');
  assert.equal(unwrapSse('data: {"a":1}\n\ndata: {"b":2}\n\n'), '[{"a":1},{"b":2}]');
  assert.equal(unwrapSse("oops"), undefined);
});

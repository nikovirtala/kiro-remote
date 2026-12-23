/**
 * The HTTP side, on localhost: the path check, one JSON line per request, and
 * plain JSON answers (quick tunnels carry no SSE), the way http-transport.ts
 * answers.
 */

import { createServer, type IncomingMessage, type Server } from "node:http";
import { inspectBody } from "./detect.ts";
import type { RequestLog } from "./http-types.ts";
import { route } from "./route.ts";
import { type RequestScope, requestScope } from "./scope.ts";

export interface ProbeHttpDeps {
  secret: string;
  handler: { fetch(request: Request): Promise<Response> };
  log: RequestLog;
  now?: () => Date;
}

const MAX_BODY = 1_000_000;

/** Headers that carry an address or a credential never reach the SDK. */
const DROPPED =
  /^(host|connection|content-length|forwarded|x-forwarded-.*|x-real-ip|true-client-ip|cf-.*|cdn-loop|cookie|authorization)$/i;

function toWebRequest(req: IncomingMessage, body: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && !DROPPED.test(name)) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }
  // The answer is one JSON body for every caller, so these two are fixed (as http-transport.ts does).
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json, text/event-stream");
  return new Request("http://probe.invalid/mcp", { method: "POST", headers, body });
}

/**
 * The stateless 2025-era leg answers over SSE, one `message` event per reply.
 * Unwrap it to JSON (from packages/mcp/src/http-transport.ts, which does not export it).
 */
export function unwrapSse(body: string): string | undefined {
  const data: string[] = [];
  for (const event of body.trim().split(/\r?\n\r?\n/)) {
    const lines = event.split(/\r?\n/);
    const payload = lines.filter((l) => l.startsWith("data:"));
    const other = lines.filter((l) => !l.startsWith("data:") && !l.startsWith("event:"));
    if (payload.length !== 1 || other.length > 0) {
      return undefined;
    }
    data.push((payload[0] ?? "").slice(5).trimStart());
  }
  if (data.length === 0) {
    return undefined;
  }
  return data.length === 1 ? data[0] : `[${data.join(",")}]`;
}

export function createProbeHttp(deps: ProbeHttpDeps): Server {
  const now = deps.now ?? (() => new Date());

  return createServer(async (req, res) => {
    const where = route(req.method ?? "", req.url, deps.secret);
    if (where === "not-found") {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    if (where !== "mcp") {
      // The starter's readiness check reads this header. There is no SSE stream to offer.
      res.writeHead(405, { allow: "POST", "x-probe": "ready" }).end();
      return;
    }

    const receivedAt = now().toISOString();
    let closedEarly = false;
    res.on("close", () => {
      closedEarly ||= !res.writableFinished;
    });

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
    const inspected = parsed === undefined ? [] : inspectBody(parsed);
    const scope: RequestScope = {};

    let status = 500;
    let answer = "";
    let type = "application/json";
    try {
      const response = await requestScope.run(scope, () =>
        deps.handler.fetch(toWebRequest(req, body)),
      );
      status = response.status;
      answer = await response.text();
      type = response.headers.get("content-type") ?? type;
      if (type.startsWith("text/event-stream")) {
        const json = unwrapSse(answer);
        if (json !== undefined) {
          answer = json;
          type = "application/json";
        }
      }
    } catch {
      answer = JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "Internal error" },
      });
      type = "application/json";
    }
    const answeredAt = now().toISOString();
    if (!res.destroyed) {
      res.writeHead(status, { "content-type": type }).end(answer);
    }

    const userAgent = req.headers["user-agent"];
    for (const i of inspected) {
      deps.log.appendRequest({
        receivedAt,
        answeredAt,
        method: i.method,
        tool: i.tool,
        era: i.era,
        clientName: i.clientName,
        clientVersion: i.clientVersion,
        extensions: i.extensions,
        extensionsFrom: i.extensionsFrom,
        declaresApps: i.declaresApps,
        declaresTasks: i.declaresTasks,
        userAgent: typeof userAgent === "string" ? userAgent : undefined,
        runId: i.runId ?? (i.tool === "probe_open" ? scope.openedRunId : undefined),
        step: i.step,
        caller: i.caller,
        abortedByClient: closedEarly,
      });
    }
  });
}

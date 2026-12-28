#!/usr/bin/env node
/**
 * A fake engine for the engine smoke (src/engine-smoke.ts): it answers initialize, session/prompt
 * and session/new the way kiro-cli's engine does with a dummy key, or, with FAKE_SMOKE_MODE, the
 * way an engine that changed would. Real child process, newline-delimited JSON-RPC on stdio.
 */
import { createInterface } from "node:readline";

const mode = process.env.FAKE_SMOKE_MODE ?? "good";

if (mode === "exits") process.exit(3);

const capabilities = {
  loadSession: mode !== "no-load",
  sessionCapabilities: mode === "no-delete" ? { list: {} } : { list: {}, delete: {} },
};

function send(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line) as { id: number; method: string; params: { sessionId?: string } };
  if (mode === "silent") return;
  switch (msg.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: mode === "protocol-2" ? 2 : 1, agentCapabilities: capabilities },
      });
      return;
    case "session/prompt":
      if (mode === "prompt-succeeds") {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      } else if (mode === "prompt-other-error") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Internal error" } });
      } else if (mode === "prompt-renamed") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: `No such session: ${msg.params.sessionId}` },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: `Session '${msg.params.sessionId}' not found` },
        });
      }
      return;
    case "session/new":
      if (mode === "new-hangs") return;
      if (mode === "new-succeeds") {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_1" } });
      } else if (mode === "new-untrusted") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32000,
            message: "This is a cloud session, and untrusted runs cannot open cloud sessions.",
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32000,
            message: "Identity provider is required (Request ID: 0ac4b8c0)",
            data: { errorType: "UnauthorizedException" },
          },
        });
      }
      return;
    default:
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});

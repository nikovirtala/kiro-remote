/**
 * The MCP server: createMcpHandler with the legacy era "stateless", as
 * packages/mcp does, so every request gets a fresh server. Tools and
 * resources are answered by handlers of our own, as packages/mcp does it
 * (server.ts), so every tool is listed to every client.
 */

import {
  createMcpHandler,
  McpServer,
  type McpServerFactory,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import {
  declaresTasksExtension,
  TasksExtension,
} from "../../../packages/mcp/src/tasks/tasks-extension.ts";
import { APP_MIME, UI_EXTENSION } from "./detect.ts";
import { callProbeTool, type ProbeEnv, UnknownToolError } from "./handlers.ts";
import { ProbeTaskStore } from "./probe-tasks.ts";
import type { RunStore } from "./runs.ts";
import { requestScope } from "./scope.ts";
import { listWireTools, VIEW_URI } from "./tools.ts";

export interface ProbeMcpDeps {
  runs: RunStore;
  /** The view's page, read at each request so a rebuild shows without a restart. */
  viewHtml: () => string;
  onError?: (message: string) => void;
}

export function createProbeHandler(deps: ProbeMcpDeps) {
  const tasks = new TasksExtension(new ProbeTaskStore());
  const env: ProbeEnv = {
    runs: deps.runs,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    async startTask(ctx) {
      const serverCtx = ctx as Parameters<typeof declaresTasksExtension>[0];
      if (!declaresTasksExtension(serverCtx)) {
        return undefined;
      }
      return { ...(await tasks.create(serverCtx, { ttlMs: 10 * 60_000, pollIntervalMs: 2_000 })) };
    },
    opened(runId) {
      const scope = requestScope.getStore();
      if (scope) {
        scope.openedRunId = runId;
      }
    },
  };

  const factory: McpServerFactory = async () => {
    const mcp = new McpServer(
      { name: "session-views-probe", version: "0.0.0" },
      { capabilities: { tools: { listChanged: false }, resources: { listChanged: false } } },
    );
    // The server declares MCP Apps too: a client uses an extension only when both sides do.
    mcp.server.registerCapabilities({ extensions: { [UI_EXTENSION]: {} } } as never);

    mcp.server.setRequestHandler("tools/list", async () => ({ tools: listWireTools() }) as never);

    mcp.server.setRequestHandler("tools/call", async (req, ctx) => {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      try {
        return (await callProbeTool(req.params.name, args, env, ctx)) as never;
      } catch (err) {
        if (err instanceof UnknownToolError) {
          throw new ProtocolError(ProtocolErrorCode.MethodNotFound, err.message);
        }
        throw err;
      }
    });

    mcp.server.setRequestHandler("resources/list", async () => ({
      resources: [{ uri: VIEW_URI, name: "Probe view", mimeType: APP_MIME }],
    }));
    mcp.server.setRequestHandler("resources/read", async (req) => {
      if (req.params.uri !== VIEW_URI) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Resource not found");
      }
      return {
        contents: [
          {
            uri: VIEW_URI,
            mimeType: APP_MIME,
            text: deps.viewHtml(),
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      } as never;
    });

    tasks.attach(mcp);
    return mcp;
  };

  return createMcpHandler(factory, {
    legacy: "stateless",
    onerror: (err) => deps.onError?.(err.message),
  });
}

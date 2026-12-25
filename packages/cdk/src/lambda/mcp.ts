/**
 * The /mcp transport as the API Lambda assembles it: the tools run in this process
 * against the service the API already holds.
 *
 * It is a module of its own so that a test can bundle it with the options the
 * deployment uses (api-bundle-options.ts) and run the very assembly the entry runs.
 */

import type { ApiContext, McpTransportHandler } from "@nikovirtala/kiro-remote-api";
import { createHttpTransportHandler, InProcessClient } from "@nikovirtala/kiro-remote-mcp";

/** What the in-process client reads from the API's context. */
export type McpAssemblyContext = Pick<ApiContext, "service" | "repo" | "kiroCliVersion">;

/** The transport handler that goes into `ApiContext.mcp`. */
export function assembleMcp(base: McpAssemblyContext): McpTransportHandler {
  const client = new InProcessClient({
    service: base.service,
    repo: base.repo,
    kiroCliVersion: base.kiroCliVersion,
  });
  // The view is on by default; the bundle's plugin gives it the finished page (embed-page.ts).
  return createHttpTransportHandler({ client });
}

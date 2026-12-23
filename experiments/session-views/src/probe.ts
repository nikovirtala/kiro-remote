/**
 * `pnpm probe`: the server on localhost, a quick tunnel to it, and the address
 * to add to Claude. Ctrl-C stops both and prints the report. Nothing is left running.
 */

import { existsSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createProbeHttp } from "./http.ts";
import { loadLatest, ResultFiles } from "./log.ts";
import { createProbeHandler } from "./mcp.ts";
import { buildReport } from "./report.ts";
import { makeSecret } from "./route.ts";
import { RunStore } from "./runs.ts";
import { BREW_HINT, hasCloudflared, startTunnel, waitUntilAnswers } from "./tunnel.ts";

const viewPath = join(import.meta.dirname, "..", "dist", "view.html");
if (!existsSync(viewPath)) {
  console.error("dist/view.html is missing. Run `pnpm probe` (it builds the view first).");
  process.exit(1);
}
if (!hasCloudflared()) {
  console.error(BREW_HINT);
  process.exit(1);
}

const start = new Date();
const files = new ResultFiles(start);
const runs = new RunStore({
  now: () => new Date(),
  onChange: (snapshot) => files.writeRuns(snapshot),
});
const secret = makeSecret();
const handler = createProbeHandler({
  runs,
  viewHtml: () => readFileSync(viewPath, "utf8"),
  onError: (message) => console.error("mcp handler error:", message),
});
const server = createProbeHttp({ secret, handler, log: files });
files.writeRuns(runs.snapshot());

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as AddressInfo).port;
const tunnel = startTunnel(port);

let stopping = false;
async function stop(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    console.log("\nStopping the tunnel and the server...");
    await tunnel.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    console.log(`\n${buildReport(runs.snapshot(), readRequests())}`);
    console.log("\nThe report is printed again by `pnpm probe:report`. Nothing is left running.");
  }
  process.exit(code);
}

function readRequests() {
  return loadLatest()?.requests ?? [];
}

process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));
void tunnel.exited.then(() => {
  if (!stopping) {
    console.error("cloudflared ended by itself.");
    void stop(1);
  }
});

try {
  const base = await Promise.race([
    tunnel.url,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("no address within 30 s")), 30_000),
    ),
  ]);
  const address = `${base}/mcp/${secret}`;
  console.log("Waiting until the address answers from outside...");
  if (!(await waitUntilAnswers(address))) {
    console.error(
      "The address did not answer within 90 s. It may still come up; try it in a minute.",
    );
  }
  console.log(`
Connector address (it holds a random part, so share it with no one):

  ${address}

Next:
  1. In Claude, add a custom connector with that address and "No sign in".
  2. Start a conversation with the connector on and ask: "Open the probe."
  3. Follow the card, one step at a time. Walk it on the web, the desktop and the phone.
  4. Press Ctrl-C here when you are done: the report is printed.
`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  await stop(1);
}

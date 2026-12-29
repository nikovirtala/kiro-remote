// The last line of `pnpm check`: which kinds of suites did not run on this machine.
//
// The browser suites (packages/mcp/test/browser) need the MCP Inspector (a dev dependency of mcp,
// from `pnpm install`) and Playwright's Chromium, and the emulator suites need
// KIRO_REMOTE_EMULATOR_TEST=1 and a running AWS Emulator. Without
// them vitest skips those suites, and its own summary does not say which kind. CI runs both kinds
// and fails when one cannot run (docs/testing.md, "What runs where"). This mirrors the checks in
// packages/mcp/test/browser/card-host.ts and packages/core/src/testing/suites.ts.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const mcp = fileURLToPath(new URL("../packages/mcp/", import.meta.url));
const missing = [];

const why = [];
const fromMcp = createRequire(join(mcp, "package.json"));
try {
  const inspector = dirname(fromMcp.resolve("@modelcontextprotocol/inspector/package.json"));
  if (!existsSync(join(inspector, "clients", "launcher", "build", "index.js"))) {
    why.push("the MCP Inspector is not installed");
  }
} catch {
  why.push("the MCP Inspector is not installed");
}
try {
  const { chromium } = fromMcp("playwright");
  if (!existsSync(chromium.executablePath())) {
    why.push("no Chromium");
  }
} catch {
  why.push("no Chromium");
}
if (why.length > 0) {
  missing.push(`browser suites (${why.join(", ")})`);
}
if (process.env.KIRO_REMOTE_EMULATOR_TEST !== "1") {
  missing.push("emulator suites (KIRO_REMOTE_EMULATOR_TEST is not 1)");
}

console.log(
  missing.length > 0
    ? `Not run on this machine: ${missing.join("; ")}. CI runs them (docs/testing.md#what-runs-where).`
    : "Every kind of suite was set up to run on this machine: browser, emulator.",
);

/**
 * The MCP Inspector CLI against the real servers, over a real connection:
 * `skills/list --verify` (SEP-2640 conformance, sizes and digests), `initialize`
 * (the instructions) and `tools/list`, for stdio and for the /mcp handler served
 * on a local port, in each protocol era (`--protocol-era legacy` and `modern`).
 *
 * This is the Inspector of this package's dev dependencies, the one the browser
 * tests run the card in (test/browser/card-host.ts), and the release the live
 * harness fetches (e2e/src/inspector.ts, which its own test keeps in step).
 * There is no sign-in: the servers here hold every scope, and the sign-in is
 * the live harness's to prove. Its home and storage are a folder of its own,
 * removed afterwards.
 */

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INSTRUCTIONS } from "../src/instructions.ts";
import { TOOL_NAMES } from "../src/tools.ts";
import { startLocalHttp } from "./local-http.ts";

const require = createRequire(import.meta.url);
const INSPECTOR_DIR = dirname(require.resolve("@modelcontextprotocol/inspector/package.json"));
const INSPECTOR_VERSION = (
  require("@modelcontextprotocol/inspector/package.json") as { version: string }
).version;
const LAUNCHER = join(INSPECTOR_DIR, "clients", "launcher", "build", "index.js");
const STDIO_SERVER = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "stdio-server.ts");

const storage = mkdtempSync(join(tmpdir(), "kiro-mcp-inspector-"));
let http: Awaited<ReturnType<typeof startLocalHttp>>;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the Inspector without a shell. A non-zero exit is a result, not an exception. */
function inspector(args: string[], timeoutMs: number): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [LAUNCHER, ...args],
      {
        timeout: timeoutMs,
        env: {
          ...process.env,
          HOME: storage,
          USERPROFILE: storage,
          MCP_STORAGE_DIR: storage,
          MCP_INSPECTOR_SECRET_STORE: "memory",
        },
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code = err ? ((err as { code?: unknown }).code as number | undefined) : 0;
        resolve({ code: typeof code === "number" ? code : 1, stdout, stderr });
      },
    );
  });
}

beforeAll(async () => {
  http = await startLocalHttp();
  const version = await inspector(["--version"], 60_000);
  if (version.code !== 0 || !version.stdout.includes(INSPECTOR_VERSION)) {
    throw new Error(
      `could not run the Inspector ${INSPECTOR_VERSION}: ${version.stderr.slice(-300)}`,
    );
  }
}, 120_000);

afterAll(async () => {
  await http?.close();
  rmSync(storage, { recursive: true, force: true });
});

type Transport = "http" | "stdio";
type Era = "legacy" | "modern";

/** The Inspector arguments that name the server and the era. */
function target(transport: Transport, era: Era): string[] {
  return transport === "http"
    ? ["--cli", http.url, "--transport", "http", "--protocol-era", era]
    : ["--cli", "--transport", "stdio", "--protocol-era", era];
}

/** The server command goes last for stdio. */
function serverCommand(transport: Transport): string[] {
  return transport === "stdio" ? ["node", STDIO_SERVER] : [];
}

const cases: Array<[Transport, Era]> = [
  ["http", "legacy"],
  ["http", "modern"],
  ["stdio", "legacy"],
  ["stdio", "modern"],
];

describe.each(cases)("Inspector over %s, %s era", (transport, era) => {
  it("skills/list --verify passes: conformance, sizes and digests", {
    timeout: 120_000,
  }, async () => {
    const run = await inspector(
      [
        ...target(transport, era),
        "--method",
        "skills/list",
        "--verify",
        ...serverCommand(transport),
      ],
      110_000,
    );
    expect(run.code, run.stderr.slice(-500)).toBe(0);
    const reports = run.stdout
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map(
        (l) => JSON.parse(l) as { name: string; ok: boolean; outcome: string; files: unknown[] },
      );
    expect(reports.map((r) => r.name)).toEqual(["kiro-remote-sessions"]);
    expect(reports[0]).toMatchObject({ ok: true, outcome: "verified" });
    expect(reports[0]?.files).toHaveLength(4);
  });

  it("initialize shows the instructions and the Tasks capability", {
    timeout: 120_000,
  }, async () => {
    const run = await inspector(
      [...target(transport, era), "--method", "initialize", ...serverCommand(transport)],
      110_000,
    );
    expect(run.code, run.stderr.slice(-500)).toBe(0);
    const init = JSON.parse(run.stdout);
    expect(init.instructions).toBe(INSTRUCTIONS);
    // The Tasks extension is advertised next to Skills (served on the modern era only).
    expect(init.capabilities.extensions).toHaveProperty("io.modelcontextprotocol/tasks");
  });

  it("tools/list is the same 19 tools", { timeout: 120_000 }, async () => {
    const run = await inspector(
      [
        ...target(transport, era),
        "--method",
        "tools/list",
        "--format",
        "json",
        ...serverCommand(transport),
      ],
      110_000,
    );
    expect(run.code, run.stderr.slice(-500)).toBe(0);
    const names = (JSON.parse(run.stdout).result.tools as Array<{ name: string }>).map(
      (t) => t.name,
    );
    expect(names).toEqual([...TOOL_NAMES]);
  });
});

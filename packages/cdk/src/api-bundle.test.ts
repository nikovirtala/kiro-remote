/**
 * The API Lambda is one bundled file with no `skills` folder and no page sources beside it, so
 * the MCP skills and the sessions page are embedded at build time (embed-skills.ts,
 * embed-page.ts). These tests prove it with the same esbuild options the asset uses
 * (apiBundleOptions): the real entry's bundle holds the skill text and the finished page and
 * no esbuild, /mcp served from a bundle in an empty directory still lists and reads the skill,
 * and the API handler of a bundle, called as API Gateway calls it with a signed-in caller over
 * a fake store, lists 21 tools to a client that declares MCP Apps and 19 to every other.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, describe, expect, test } from "vitest";
import { sessionsPage } from "../../mcp/src/view/page-file.ts";
import { apiBundleOptions } from "./api-bundle-options.ts";
import { buildPage } from "./embed-page.ts";
import { readSkillFiles, SKILLS_DIR } from "./embed-skills.ts";

const here = dirname(fileURLToPath(import.meta.url));
const MCP_SRC = join(here, "..", "..", "mcp", "src");
/**
 * The API package's test harness: a signed-in caller's token, an offline context over a fake
 * store, and an API Gateway event. It is loaded by address, and typed here by what this file
 * uses, because that package's tests are not part of this one's type check.
 */
interface ApiHarness {
  authHeader(token: string): Record<string, string>;
  mintToken(opts: { sub?: string }): string;
  makeEvent(opts: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }): unknown;
  buildHarness(): {
    ctx: Record<string, unknown>;
    ddb: { put(item: Record<string, unknown>): void };
    seedSession(overrides: Record<string, unknown>): string;
  };
}
const API_HARNESS = pathToFileURL(join(here, "..", "..", "api", "test", "helpers.ts")).href;

const LAMBDA_DIR = join(here, "lambda");
const ENTRY = join(LAMBDA_DIR, "entry.ts");
/** Where the bundle under test is written: below a folder that resolves the AWS SDK, as the runtime does. */
const BUNDLE_HOME = join(here, "..", "..", "api", "node_modules", ".cache");

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Bundle `entry` (a file, or inline contents) the way the API asset is bundled. */
async function bundle(entry: string | { contents: string; resolveDir?: string }): Promise<string> {
  const result = await build({
    ...apiBundleOptions(),
    ...(typeof entry === "string"
      ? { entryPoints: [entry] }
      : {
          stdin: {
            contents: entry.contents,
            resolveDir: entry.resolveDir ?? MCP_SRC,
            loader: "ts",
          },
        }),
    write: false,
    logLevel: "silent",
  });
  return result.outputFiles.map((f) => f.text).join("\n");
}

describe("the API Lambda bundle carries the MCP skills", () => {
  test("the real entry's bundle holds every skill file and no disk reader", {
    timeout: 60_000,
  }, async () => {
    const code = await bundle(ENTRY);
    const files = readSkillFiles(SKILLS_DIR);
    expect(Object.keys(files)).toContain("kiro-remote-sessions/SKILL.md");
    for (const [path, text] of Object.entries(files)) {
      // esbuild may re-quote and escape a string, so look for a plain line of prose.
      const line = text.split("\n").find((l) => /^[A-Za-z ,.]{30,}$/.test(l));
      expect(line, `${path} has a plain line to look for`).toBeDefined();
      expect(code.includes(line ?? ""), `the bundle holds ${path}`).toBe(true);
    }
    // The disk reader is replaced: nothing in the bundle looks for a `skills` folder.
    expect(code).not.toContain("../skills");
    expect(code).toContain("embedded");
  });

  // buildApiLambdaCode runs bundle-api.ts in a child process (esbuild's sync API
  // cannot run the embedding plugin). Run that script as the asset build does.
  test("bundle-api.ts, which builds the asset, embeds the skills", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-bundle-script-"));
    dirs.push(dir);
    const out = join(dir, "index.js");
    execFileSync(process.execPath, [join(here, "bundle-api.ts"), ENTRY, out], { stdio: "pipe" });
    const code = readFileSync(out, "utf8");
    const skill = readFileSync(join(SKILLS_DIR, "kiro-remote-sessions", "SKILL.md"), "utf8");
    const line = skill.split("\n").find((l) => /^[A-Za-z ,.]{30,}$/.test(l)) ?? "";
    expect(line).not.toBe("");
    expect(code).toContain(line);
    expect(code).not.toContain("../skills");
  });

  test("/mcp served from a bundle in an empty directory lists and reads the skill", {
    timeout: 60_000,
  }, async () => {
    const code = await bundle({
      contents: `
        import { createHttpTransportHandler } from "./http-transport.ts";
        module.exports = { createHttpTransportHandler };
      `,
    });
    const dir = mkdtempSync(join(tmpdir(), "mcp-bundle-"));
    dirs.push(dir);
    const file = join(dir, "bundle.cjs");
    writeFileSync(file, code);

    // The bundle is loaded from a directory that holds nothing else, so a
    // skill that is served here came out of the bundled code.
    const { createHttpTransportHandler } = createRequire(file)(file) as {
      createHttpTransportHandler: typeof import("@nikovirtala/kiro-remote-mcp").createHttpTransportHandler;
    };
    const handler = createHttpTransportHandler({ client: {} as never });
    const principal = { sub: "u", clientId: "c", scopes: [] };
    const call = async (method: string, params: Record<string, unknown>) => {
      const res = await handler.handle({
        principal,
        method: "POST",
        headers: {
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      return JSON.parse(res.body);
    };

    const list = await call("skills/list", {});
    expect(list.result.skills.map((s: { uri: string }) => s.uri)).toEqual([
      "skill://kiro-remote-sessions/SKILL.md",
    ]);
    const read = await call("resources/read", {
      uri: "skill://kiro-remote-sessions/SKILL.md",
    });
    expect(read.result.contents[0].text).toBe(
      readFileSync(join(SKILLS_DIR, "kiro-remote-sessions", "SKILL.md"), "utf8"),
    );
  });
});

describe("the API Lambda bundle carries the sessions page", () => {
  test("the real entry's bundle holds the finished page and no esbuild", {
    timeout: 60_000,
  }, async () => {
    const code = await bundle(ENTRY);
    const page = await buildPage();
    // esbuild may re-quote and escape a string, so look for a plain run of the page's own text.
    const run = "<title>Kiro session</title>";
    expect(page).toContain(run);
    expect(code).toContain(run);
    expect(code.length).toBeGreaterThan(page.length);
    // Nothing of the builder is in the bundle: not the module, not the package.
    expect(code).not.toContain("esbuild");
    expect(code).not.toContain("buildSessionsPage");
  });

  test("the embedded page is the string that stdio builds from the same sources", {
    timeout: 60_000,
  }, async () => {
    const code = await bundle({
      contents: `
        import { sessionsPage } from "./index.ts";
        module.exports = { sessionsPage };
      `,
    });
    const dir = mkdtempSync(join(tmpdir(), "mcp-page-"));
    dirs.push(dir);
    const file = join(dir, "page.cjs");
    writeFileSync(file, code);
    const embedded = (createRequire(file)(file) as { sessionsPage(): string }).sessionsPage();
    expect(embedded).toBe(sessionsPage());
    expect(embedded).toBe(await buildPage());
    expect(embedded.length).toBeGreaterThan(100_000);
  });
});

describe("the API handler of the bundle serves the session view to clients that declare MCP Apps", () => {
  const MIME = "text/html;profile=mcp-app";
  const PAGE_URI = "ui://kiro-remote/sessions.html";
  const declares = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [MIME] } } };
  const envelope = (capabilities: Record<string, unknown>) => ({
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "host", version: "0" },
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  });

  type Handler = (event: unknown) => Promise<{
    statusCode?: number;
    body?: string;
  }>;
  type Built = {
    createHandler(ctx: unknown): Handler;
    assembleMcp(ctx: unknown): unknown;
  };

  /** The bundle, loaded from a folder below the AWS SDK's, and an API handler over a fake store. */
  async function deployed() {
    const { authHeader, buildHarness, makeEvent, mintToken } = (await import(
      /* @vite-ignore */ API_HARNESS
    )) as ApiHarness;
    const code = await bundle({
      resolveDir: LAMBDA_DIR,
      contents: `
        import { createHandler } from "@nikovirtala/kiro-remote-api";
        import { assembleMcp } from "./mcp.ts";
        module.exports = { createHandler, assembleMcp };
      `,
    });
    mkdirSync(BUNDLE_HOME, { recursive: true });
    const dir = mkdtempSync(join(BUNDLE_HOME, "api-bundle-"));
    dirs.push(dir);
    const file = join(dir, "bundle.cjs");
    writeFileSync(file, code);
    const built = createRequire(file)(file) as Built;

    const h = buildHarness();
    h.seedSession({ id: "s1", status: "running", activeTurnId: "t1", eventSeq: 1 });
    h.ddb.put({
      PK: "SESSION#s1",
      SK: `EVT#${"1".padStart(12, "0")}`,
      seq: 1,
      turnId: "t1",
      ts: "2026-01-01T00:00:00.000Z",
      type: "message.chunk",
      rawType: "agent_message_chunk",
      replay: false,
      payload: { content: { type: "text", text: "hello from the fake store" } },
      ttl: 9999999999,
    });
    const ctx = { ...h.ctx, mcp: built.assembleMcp(h.ctx) };
    const handler = built.createHandler(ctx);

    const call = async (
      method: string,
      params: Record<string, unknown>,
      opts: { token?: string | null; capabilities?: Record<string, unknown> | null } = {},
    ) => {
      const modern = opts.capabilities !== null;
      const token = opts.token === undefined ? mintToken({}) : opts.token;
      const result = await handler(
        makeEvent({
          method: "POST",
          path: "/mcp",
          headers: {
            "content-type": "application/json",
            ...(token ? authHeader(token) : {}),
            ...(modern
              ? {
                  "mcp-protocol-version": "2026-07-28",
                  "mcp-method": method,
                  ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
                  ...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
                }
              : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: modern ? { ...params, _meta: envelope(opts.capabilities ?? {}) } : params,
          }),
        }),
      );
      return { status: result.statusCode, json: JSON.parse(result.body ?? "null") };
    };
    return { call, code, mintToken };
  }

  const names = (answer: { result: { tools: Array<{ name: string }> } }) =>
    answer.result.tools.map((t) => t.name);

  test("lists 21 tools to a client that declares MCP Apps on 2026-07-28, and 19 to one that does not", {
    timeout: 60_000,
  }, async () => {
    const { call } = await deployed();
    const withApps = await call("tools/list", {}, { capabilities: declares });
    expect(withApps.status).toBe(200);
    expect(names(withApps.json)).toHaveLength(21);
    expect(names(withApps.json).slice(19)).toEqual(["kiro_show_sessions", "kiro_view_activity"]);

    const without = await call("tools/list", {}, { capabilities: {} });
    expect(names(without.json)).toHaveLength(19);
    expect(names(without.json)).not.toContain("kiro_show_sessions");

    const otherType = await call(
      "tools/list",
      {},
      {
        capabilities: {
          extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html"] } },
        },
      },
    );
    expect(names(otherType.json)).toHaveLength(19);

    // A 2025-era client over /mcp is listed the 19, whatever it declared in `initialize`.
    const legacyList = await call("tools/list", {}, { capabilities: null });
    expect(names(legacyList.json)).toHaveLength(19);
  });

  test("serves the page from resources/read, equal to what buildSessionsPage gives, and lists nothing of it", {
    timeout: 60_000,
  }, async () => {
    const { call } = await deployed();
    const read = await call("resources/read", { uri: PAGE_URI }, { capabilities: declares });
    expect(read.json.result.contents).toEqual([
      // The card asks the host for no border of its own (ADR c0zam4ng).
      {
        uri: PAGE_URI,
        mimeType: MIME,
        text: await buildPage(),
        _meta: { ui: { prefersBorder: false } },
      },
    ]);
    expect(read.json.result.contents[0].text).toBe(sessionsPage());
    const list = await call("resources/list", {}, { capabilities: declares });
    expect(list.json.result.resources.map((r: { uri: string }) => r.uri)).toEqual([
      "skill://kiro-remote-sessions/SKILL.md",
    ]);
    expect(JSON.stringify(list.json)).not.toContain("sessions.html");
    for (const tool of (await call("tools/list", {}, { capabilities: declares })).json.result
      .tools) {
      const named = JSON.stringify(tool._meta ?? {}).includes(PAGE_URI);
      expect(named, tool.name).toBe(tool.name === "kiro_show_sessions");
    }
  });

  test("runs both tools for the signed-in caller over the fake store, and refuses a caller without a token", {
    timeout: 60_000,
  }, async () => {
    const { call, mintToken } = await deployed();
    const shown = await call(
      "tools/call",
      { name: "kiro_show_sessions", arguments: { sessionId: "s1" } },
      { capabilities: declares },
    );
    expect(shown.json.result.structuredContent.session.id).toBe("s1");
    const activity = await call(
      "tools/call",
      { name: "kiro_view_activity", arguments: { sessionId: "s1" } },
      { capabilities: declares },
    );
    expect(activity.json.result.structuredContent.rows).toEqual([
      { kind: "said", turnId: "t1", text: "hello from the fake store" },
    ]);
    const stranger = await call(
      "tools/call",
      { name: "kiro_view_activity", arguments: { sessionId: "s1" } },
      { capabilities: declares, token: mintToken({ sub: "user-2" }) },
    );
    expect(stranger.json.result.isError).toBe(true);
    expect(stranger.json.result.content[0].text).toMatch(/not found/i);

    const unsigned = await call("tools/list", {}, { capabilities: declares, token: null });
    expect(unsigned.status).toBe(401);
  });
});

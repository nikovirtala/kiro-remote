/**
 * Telling a client with MCP Apps apart (src/mcp-apps.ts) and what the server adds for it.
 *
 * Clients here are the real SDK clients, so the table of the design (section 5.2)
 * is checked against what the SDK puts on the wire and keeps in the server:
 *
 *   2026-07-28, declares MCP Apps   /mcp and stdio   the 21 tools
 *   2026-07-28, does not            /mcp and stdio   the 19
 *   2025 era over /mcp                               the 19 (the server cannot see `initialize`)
 *   2025 era over stdio             declares / not   the 21 / the 19
 *
 * The four rows run on the servers as they are served (`createHttpTransportHandler` and
 * `createStdioFactory`, no option of the view set by the test). A page that a test hands in
 * (`APPS`) is for the tests of what is served at the page's address.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Client as ClientV2,
  InMemoryTransport as InMemoryTransportV2,
  StreamableHTTPClientTransport as StreamableHTTPClientTransportV2,
} from "@modelcontextprotocol/client";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as StreamableHTTPClientTransportV1 } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport as InMemoryTransportV1 } from "@modelcontextprotocol/sdk/inMemory.js";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { requiredScope, toMcpInputSchema } from "@nikovirtala/kiro-remote-core";
import { describe, expect, it } from "vitest";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import {
  appToolMeta,
  clientDeclaresMcpApps,
  declaresMcpApps,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
} from "../src/mcp-apps.ts";
import { createMcpServerFactory, listTools } from "../src/server.ts";
import { SKILLS_CACHE_HINT } from "../src/skills.ts";
import { createStdioFactory } from "../src/stdio.ts";
import { APP_TOOL_DEFS, SESSIONS_PAGE_URI, TOOL_NAMES } from "../src/tools.ts";
import { buildSessionsPage } from "../src/view/build.ts";
import {
  buildInProcess,
  type InProcHarness,
  modernCall,
  principal,
  type RpcAnswer,
  seamFetch,
} from "./helpers.ts";
import { captureOffReference, clientCapabilities } from "./off-reference.ts";
import { keychainFor } from "./view-world.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const PAGE = "<!doctype html><title>sessions</title><p>a page that is handed in</p>";
const APPS = { page: PAGE } as const;
const OTHER_TYPE = { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: ["text/html"] } } };

const plainList = JSON.parse(readFileSync(join(FIXTURES, "tools-list.json"), "utf8"));
const APPS_FIXTURE = join(FIXTURES, "tools-list-apps.json");
if (process.env.UPDATE_TOOLS_LIST_FIXTURE === "1") {
  writeFileSync(APPS_FIXTURE, `${JSON.stringify(listTools(true), null, 2)}\n`); // then: pnpm exec biome format --write test/fixtures
}
const appsList = JSON.parse(readFileSync(APPS_FIXTURE, "utf8"));
const NINETEEN = TOOL_NAMES;
const TWENTY_ONE = [...TOOL_NAMES, "kiro_show_sessions", "kiro_view_activity"];

type Caps = Record<string, unknown>;
type Wire = { kind: "http" | "stdio"; era: "2026-07-28" | "2025" };
/** How the server is built: as it is served, with a page handed in, or without the view. */
type View = "default" | "page" | "off";

/** A client of the SDK that sends what a host of this kind sends, connected over this transport. */
async function connect(
  wire: Wire,
  caps: Caps,
  opts: {
    /** `true` and `false` stand for "page" and "off". */
    apps?: boolean;
    view?: View;
    who?: ReturnType<typeof principal>;
    h?: InProcHarness;
  } = {},
) {
  const h = opts.h ?? buildInProcess({ ids: ["sess-1", "cmd-1"] });
  const who = opts.who ?? principal();
  const view: View = opts.view ?? (opts.apps === false ? "off" : "page");
  const seen: { version: string | null; method: string | null }[] = [];
  const closers: Array<() => Promise<unknown>> = [];

  const factory =
    view === "default"
      ? await createStdioFactory({ client: h.client, keychain: await keychainFor(who) })
      : createMcpServerFactory({
          client: h.client,
          principal: () => who,
          ...(view === "page" ? { apps: APPS } : {}),
        });
  const httpApps = view === "default" ? {} : { apps: view === "page" ? APPS : (false as const) };

  if (wire.era === "2026-07-28") {
    const client = new ClientV2({ name: "apps-host", version: "0.0.0" }, {
      capabilities: caps as never,
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    } as never);
    if (wire.kind === "http") {
      const handler = createHttpTransportHandler({ client: h.client, ...httpApps });
      const seam = seamFetch(handler, who);
      await client.connect(
        new StreamableHTTPClientTransportV2(new URL("https://seam.test/mcp"), {
          fetch: (async (input: string | URL | Request, init?: RequestInit) => {
            const req = new Request(input, init);
            seen.push({
              version: req.headers.get("mcp-protocol-version"),
              method: req.headers.get("mcp-method"),
            });
            return await seam(input, init);
          }) as typeof fetch,
        }),
      );
    } else {
      const [server, peer] = InMemoryTransportV2.createLinkedPair();
      const handle = serveStdio(factory, { transport: server as never });
      closers.push(async () => handle.close());
      await client.connect(peer);
    }
    closers.push(() => client.close());
    return { client, h, seen, close: () => Promise.all(closers.map((c) => c())) };
  }

  const client = new ClientV1(
    { name: "apps-host", version: "0.0.0" },
    { capabilities: caps as never },
  );
  if (wire.kind === "http") {
    const handler = createHttpTransportHandler({ client: h.client, ...httpApps });
    await client.connect(
      new StreamableHTTPClientTransportV1(new URL("https://seam.test/mcp"), {
        fetch: seamFetch(handler, who),
      }),
    );
  } else {
    const [server, peer] = InMemoryTransportV1.createLinkedPair();
    const handle = serveStdio(factory, { transport: server as never });
    closers.push(async () => handle.close());
    await client.connect(peer);
  }
  closers.push(() => client.close());
  return { client, h, seen, close: () => Promise.all(closers.map((c) => c())) };
}

const names = (list: { tools: Array<{ name: string }> }) => list.tools.map((t) => t.name);
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
/** The list as the fixtures hold it: a 2026-07-28 client adds its own `ttlMs` and `_meta` to the result. */
const listed = (list: { tools: unknown[] }) => ({ tools: json(list.tools) });

describe("the declaration the server counts", () => {
  it("is the extension with the page type among its mime types", () => {
    expect(declaresMcpApps(clientCapabilities(true))).toBe(true);
    expect(
      declaresMcpApps({
        extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: ["text/plain", MCP_APPS_MIME_TYPE] } },
      }),
    ).toBe(true);
  });

  it("is not another type, no type, no extension or no capabilities", () => {
    for (const caps of [
      OTHER_TYPE,
      { extensions: { [MCP_APPS_EXTENSION_ID]: {} } },
      { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: MCP_APPS_MIME_TYPE } } },
      { extensions: { "io.modelcontextprotocol/tasks": {} } },
      { extensions: [] },
      {},
      undefined,
      null,
      "text/html;profile=mcp-app",
    ]) {
      expect(declaresMcpApps(caps)).toBe(false);
    }
  });

  it("is read from a 2025 request's own `_meta` never: the protocol version decides", () => {
    const ctx = (envelope: Record<string, unknown>) => ({ mcpReq: { envelope } }) as never;
    const recorded = { getClientCapabilities: () => clientCapabilities(false) };
    const meta = { "io.modelcontextprotocol/clientCapabilities": clientCapabilities(true) };
    // A 2025 request that carries an envelope-shaped `_meta` is not a source of capabilities.
    expect(clientDeclaresMcpApps(recorded, ctx(meta))).toBe(false);
    expect(
      clientDeclaresMcpApps(
        recorded,
        ctx({ ...meta, "io.modelcontextprotocol/protocolVersion": "2025-06-18" }),
      ),
    ).toBe(false);
    expect(
      clientDeclaresMcpApps(
        recorded,
        ctx({ ...meta, "io.modelcontextprotocol/protocolVersion": "2026-07-28" }),
      ),
    ).toBe(true);
  });

  it("names its page in a tool's metadata with the current and the older key", () => {
    expect(appToolMeta("ui://x/y.html")).toEqual({
      ui: { resourceUri: "ui://x/y.html", visibility: ["model", "app"] },
      "ui/resourceUri": "ui://x/y.html",
    });
    expect(appToolMeta("ui://x/y.html", ["app"]).ui).toMatchObject({ visibility: ["app"] });
  });

  it("adds Antigravity's entrypoints only when it is given some", () => {
    expect(Object.keys(appToolMeta("ui://x/y.html", ["model", "app"], [])).sort()).toEqual([
      "ui",
      "ui/resourceUri",
    ]);
    expect(
      appToolMeta("ui://x/y.html", ["model", "app"], [{ type: "global", title: "T" }]),
    ).toEqual({
      ui: { resourceUri: "ui://x/y.html", visibility: ["model", "app"] },
      "ui/resourceUri": "ui://x/y.html",
      "com.google.antigravity/ui": { entrypoints: [{ type: "global", title: "T" }] },
    });
  });
});

describe("the four rows of the table (section 5.2), on the servers as they are served", () => {
  const declares = clientCapabilities(true);
  const real = { view: "default" } as const;

  for (const kind of ["http", "stdio"] as const) {
    it(`row 1: 2026-07-28 over ${kind}, declares MCP Apps: the 21`, async () => {
      const { client, seen, close } = await connect({ kind, era: "2026-07-28" }, declares, real);
      const list = await client.listTools();
      expect(names(list)).toEqual(TWENTY_ONE);
      expect(listed(list)).toEqual(appsList);
      if (kind === "http") {
        // The client spoke 2026-07-28 and declared it per request: the envelope is what the server read.
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((s) => s.version === "2026-07-28")).toBe(true);
        expect(seen.map((s) => s.method)).toContain("tools/list");
      }
      await close();
    });

    it(`row 2: 2026-07-28 over ${kind}, does not declare it: the 19`, async () => {
      const { client, close } = await connect({ kind, era: "2026-07-28" }, {}, real);
      const list = await client.listTools();
      expect(names(list)).toEqual(NINETEEN);
      expect(listed(list)).toEqual(plainList);
      await close();
    });

    it(`2026-07-28 over ${kind}, declares another mime type: the 19`, async () => {
      const { client, close } = await connect({ kind, era: "2026-07-28" }, OTHER_TYPE, real);
      expect(listed(await client.listTools())).toEqual(plainList);
      expect(client.getServerCapabilities()?.extensions).not.toHaveProperty(MCP_APPS_EXTENSION_ID);
      await close();
    });
  }

  it("row 3: 2025 era over /mcp, declares MCP Apps: the 19, since each request gets a fresh server", async () => {
    const { client, close } = await connect({ kind: "http", era: "2025" }, declares, real);
    expect(client.getServerVersion()?.name).toBe("kiro-remote");
    expect(names(await client.listTools())).toEqual(NINETEEN);
    expect(listed(await client.listTools())).toEqual(plainList);
    await close();
  });

  it("row 4: 2025 era over stdio, declares MCP Apps: the 21", async () => {
    const { client, close } = await connect({ kind: "stdio", era: "2025" }, declares, real);
    expect(client.getServerCapabilities()?.extensions).toHaveProperty(MCP_APPS_EXTENSION_ID);
    expect(names(await client.listTools())).toEqual(TWENTY_ONE);
    expect(listed(await client.listTools())).toEqual(appsList);
    await close();
  });

  it("row 4: 2025 era over stdio, does not declare it: the 19", async () => {
    const { client, close } = await connect({ kind: "stdio", era: "2025" }, {}, real);
    expect(listed(await client.listTools())).toEqual(plainList);
    expect(client.getServerCapabilities()?.extensions).not.toHaveProperty(MCP_APPS_EXTENSION_ID);
    await close();
  });

  it("row 4: 2025 era over stdio, declares another mime type: the 19", async () => {
    const { client, close } = await connect({ kind: "stdio", era: "2025" }, OTHER_TYPE, real);
    expect(listed(await client.listTools())).toEqual(plainList);
    await close();
  });

  for (const wire of [
    { kind: "http", era: "2026-07-28" },
    { kind: "stdio", era: "2026-07-28" },
    { kind: "stdio", era: "2025" },
  ] as const) {
    it(`the page is read, and not listed, on the defaults (${wire.kind}, ${wire.era})`, async () => {
      const { client, close } = await connect(wire, declares, real);
      const page = await client.readResource({ uri: SESSIONS_PAGE_URI });
      const [content] = json(page.contents);
      expect(content).toMatchObject({ uri: SESSIONS_PAGE_URI, mimeType: MCP_APPS_MIME_TYPE });
      // The card asks for no frame of the host's (ADR c0zam4ng).
      expect(content._meta).toEqual({ ui: { prefersBorder: false } });
      expect(content.text).toBe(buildSessionsPage());
      expect((await client.listResources()).resources.map((r) => r.uri)).toEqual([
        "skill://kiro-remote-sessions/SKILL.md",
      ]);
      await close();
    });
  }
});

describe("the longer list", () => {
  it("is the 19, then kiro_show_sessions and kiro_view_activity, as a fixture of its own", () => {
    expect(appsList.tools.slice(0, 19)).toEqual(plainList.tools);
    expect(appsList.tools).toHaveLength(21);
    expect(appsList.tools.slice(19).map((t: RpcAnswer) => t.name)).toEqual([
      "kiro_show_sessions",
      "kiro_view_activity",
    ]);
  });

  it("holds one tool that names the page, read-only, and one that only the page calls (SV-5, SV-6, SV-50)", () => {
    const [show, activity] = appsList.tools.slice(19);
    // Of all 21, the only tool that names the page is kiro_show_sessions.
    const naming = appsList.tools.filter(
      (t: RpcAnswer) => t._meta?.ui?.resourceUri !== undefined || t._meta?.["ui/resourceUri"],
    );
    expect(naming.map((t: RpcAnswer) => t.name)).toEqual(["kiro_show_sessions"]);
    expect(show._meta.ui.resourceUri).toBe(SESSIONS_PAGE_URI);
    expect(show._meta["ui/resourceUri"]).toBe(SESSIONS_PAGE_URI);
    // The side pane and the sidebar view of Antigravity (ADR c0zam4ng); other hosts ignore the key.
    expect(show._meta["com.google.antigravity/ui"]).toEqual({
      entrypoints: [
        { type: "aux_pane", title: "Kiro sessions", hideFloatingComposer: true },
        { type: "global", title: "Kiro sessions" },
      ],
    });
    expect(show.annotations.readOnlyHint).toBe(true);
    expect(show.inputSchema.properties).toEqual({
      sessionId: { type: "string", minLength: 1 },
    });
    expect(show.inputSchema.required).toBeUndefined();

    expect(activity._meta).toEqual({ ui: { visibility: ["app"] } });
    expect(activity.annotations.readOnlyHint).toBe(true);
    expect(Object.keys(activity.inputSchema.properties).sort()).toEqual([
      "after",
      "sessionId",
      "turns",
    ]);
    expect(activity.inputSchema.required).toEqual(["sessionId"]);
    expect(activity.inputSchema.properties.after).toMatchObject({ minimum: 0 });
    expect(activity.inputSchema.properties.turns).toMatchObject({ type: "array", maxItems: 50 });
  });

  it("takes its schema from the generator the OpenAPI document uses, and the session id as kiro_get_session does", () => {
    for (const def of APP_TOOL_DEFS) {
      const entry = appsList.tools.find((t: RpcAnswer) => t.name === def.name);
      expect(entry.inputSchema).toEqual(toMcpInputSchema(def.inputZod));
      expect(requiredScope(def.action)).toBe("sessions:read");
      expect(def.annotations.readOnlyHint).toBe(true);
    }
    const get = plainList.tools.find((t: RpcAnswer) => t.name === "kiro_get_session");
    expect(appsList.tools[19].inputSchema.properties.sessionId).toEqual(
      get.inputSchema.properties.sessionId,
    );
  });

  it("tells the model when to use the tool: to show, once, never to find out", () => {
    const text: string = appsList.tools[19].description;
    expect(text).toMatch(/asks to see or follow sessions/);
    expect(text).toMatch(/once/);
    expect(text).toMatch(/Never use it to find something out/);
  });

  it("tells the model to read the view's saved state or the session before it acts on that session (SV-54)", () => {
    const text: string = appsList.tools[19].description;
    expect(text).toMatch(
      /Before you act on a session that has been shown, read the view's saved state or the session \(kiro_get_session\)/,
    );
  });
});

describe("the page", () => {
  const read = async (wire: Wire, apps = true) => {
    const c = await connect(wire, clientCapabilities(true), { apps });
    return c;
  };

  for (const wire of [
    { kind: "http", era: "2026-07-28" },
    { kind: "http", era: "2025" },
    { kind: "stdio", era: "2026-07-28" },
    { kind: "stdio", era: "2025" },
  ] as const) {
    it(`is read as it was handed in, and not listed (${wire.kind}, ${wire.era})`, async () => {
      const { client, close } = await read(wire);
      const page = await client.readResource({ uri: SESSIONS_PAGE_URI });
      expect(json(page.contents)).toEqual([
        {
          uri: SESSIONS_PAGE_URI,
          mimeType: MCP_APPS_MIME_TYPE,
          text: PAGE,
          _meta: { ui: { prefersBorder: false } },
        },
      ]);
      const listed = await client.listResources();
      expect(listed.resources.map((r) => r.uri)).toEqual(["skill://kiro-remote-sessions/SKILL.md"]);
      await close();
    });

    it(`leaves the skills as they were (${wire.kind}, ${wire.era})`, async () => {
      const { client, close } = await read(wire);
      const skill = await client.readResource({ uri: "skill://kiro-remote-sessions/SKILL.md" });
      expect(JSON.stringify(skill.contents[0])).toContain("kiro_launch_session");
      await expect(
        client.readResource({ uri: "skill://not-a-skill/SKILL.md" }),
      ).rejects.toMatchObject({
        code: -32602,
      });
      await expect(
        client.readResource({ uri: "ui://kiro-remote/other.html" }),
      ).rejects.toMatchObject({
        code: -32602,
      });
      await close();
    });
  }

  it("answers with the skills' cache hint on 2026-07-28", async () => {
    const h = buildInProcess();
    const handler = createHttpTransportHandler({ client: h.client, apps: APPS });
    const { json: out } = await modernCall(handler, principal(), "resources/read", {
      uri: SESSIONS_PAGE_URI,
    });
    expect(out.result).toMatchObject({
      ttlMs: SKILLS_CACHE_HINT.ttlMs,
      cacheScope: SKILLS_CACHE_HINT.cacheScope,
      contents: [
        {
          uri: SESSIONS_PAGE_URI,
          mimeType: MCP_APPS_MIME_TYPE,
          text: PAGE,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    });
    const skill = await modernCall(handler, principal(), "resources/read", {
      uri: "skill://kiro-remote-sessions/SKILL.md",
    });
    expect(skill.json.result).toMatchObject({
      ttlMs: SKILLS_CACHE_HINT.ttlMs,
      cacheScope: SKILLS_CACHE_HINT.cacheScope,
    });
  });

  it("is not there with the view off: an unknown address", async () => {
    const { client, close } = await read({ kind: "http", era: "2026-07-28" }, false);
    await expect(client.readResource({ uri: SESSIONS_PAGE_URI })).rejects.toMatchObject({
      code: -32602,
    });
    await close();
  });

  it("is declared by the server as an extension only with the view on", async () => {
    for (const apps of [true, false]) {
      const { client, close } = await connect(
        { kind: "stdio", era: "2026-07-28" },
        clientCapabilities(true),
        { apps },
      );
      const extensions = (client.getServerCapabilities()?.extensions ?? {}) as Caps;
      expect(MCP_APPS_EXTENSION_ID in extensions).toBe(apps);
      await close();
    }
  });
});

describe("kiro_show_sessions", () => {
  async function withSession() {
    const h = buildInProcess({ ids: ["sess-1", "cmd-1"] });
    await h.client.launchSession(principal(), { prompt: "x", repos: ["acme/app"] }, {});
    return h;
  }
  const show = (args: Record<string, unknown>) => ({ name: "kiro_show_sessions", arguments: args });

  for (const wire of [
    { kind: "http", era: "2026-07-28" },
    { kind: "stdio", era: "2026-07-28" },
    { kind: "stdio", era: "2025" },
  ] as const) {
    it(`answers what kiro_get_session and kiro_list_sessions answer (${wire.kind}, ${wire.era})`, async () => {
      const h = await withSession();
      const { client, close } = await connect(wire, clientCapabilities(true), { h });
      const one = await client.callTool(show({ sessionId: "sess-1" }));
      const get = await client.callTool({
        name: "kiro_get_session",
        arguments: { sessionId: "sess-1" },
      });
      expect(one.isError).toBeFalsy();
      expect(json(one)).toEqual(json(get));
      const many = await client.callTool(show({}));
      const list = await client.callTool({ name: "kiro_list_sessions", arguments: {} });
      expect(json(many)).toEqual(json(list));
      expect((many.structuredContent as RpcAnswer).sessions).toHaveLength(1);
      await close();
    });
  }

  it("answers not found for another login's session, as kiro_get_session does", async () => {
    const h = await withSession();
    const { client, close } = await connect(
      { kind: "stdio", era: "2026-07-28" },
      clientCapabilities(true),
      { h, who: principal({ sub: "user-2" }) },
    );
    const mine = await client.callTool(show({ sessionId: "sess-1" }));
    const theirs = await client.callTool({
      name: "kiro_get_session",
      arguments: { sessionId: "sess-1" },
    });
    expect(mine.isError).toBe(true);
    expect(json(mine)).toEqual(json(theirs));
    expect(JSON.stringify(mine.content)).toMatch(/not found/i);
    const list = await client.callTool(show({}));
    expect((list.structuredContent as RpcAnswer).sessions).toEqual([]);
    await close();
  });

  it("needs sessions:read", async () => {
    const h = await withSession();
    const { client, close } = await connect(
      { kind: "stdio", era: "2026-07-28" },
      clientCapabilities(true),
      { h, who: principal({ scopes: ["sessions:write"] }) },
    );
    await expect(client.callTool(show({}))).rejects.toMatchObject({
      data: { error: "insufficient_scope", scope: "sessions:read" },
    });
    await close();
  });

  it("is called by name by a client that was not listed it, as the 19 are", async () => {
    // Not listing it is tidiness: a 2025 client over /mcp cannot be told apart and still may call it.
    const h = await withSession();
    const { client, close } = await connect({ kind: "http", era: "2025" }, {}, { h });
    expect(names(await client.listTools())).toEqual(NINETEEN);
    const out = await client.callTool(show({ sessionId: "sess-1" }));
    expect(out.isError).toBeFalsy();
    expect((out.structuredContent as RpcAnswer).session.id).toBe("sess-1");
    await close();
  });

  it("is an unknown tool when the view is off, over both transports", async () => {
    const h = await withSession();
    for (const kind of ["http", "stdio"] as const) {
      const off = await connect({ kind, era: "2026-07-28" }, clientCapabilities(true), {
        h,
        apps: false,
      });
      const unknown = await off.client
        .callTool(show({}))
        .then(() => undefined)
        .catch((e: unknown) => e);
      expect(unknown).toMatchObject({
        code: -32601,
        message: expect.stringContaining("unknown tool"),
      });
      // The same words as a tool that does not exist at all.
      await expect(
        off.client.callTool({ name: "kiro_no_such_tool", arguments: {} }),
      ).rejects.toMatchObject({ code: -32601, message: expect.stringContaining("unknown tool") });
      await off.close();
    }
  });
});

describe("with Tasks declared as well", () => {
  const both = {
    "io.modelcontextprotocol/clientCapabilities": {
      extensions: {
        "io.modelcontextprotocol/tasks": {},
        [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
      },
    },
  };

  it("a launch still answers with a task, and kiro_show_sessions never does", async () => {
    const h = buildInProcess({ ids: ["sess-1", "turn-1", "cmd-1"] });
    const handler = createHttpTransportHandler({
      client: h.client,
      apps: APPS,
      tasks: { defaultPollIntervalMs: 10 },
    });
    const who = principal();

    const list = await modernCall(handler, who, "tools/list", { _meta: both });
    expect(names(list.json.result)).toEqual(TWENTY_ONE);

    const launch = await modernCall(handler, who, "tools/call", {
      name: "kiro_launch_session",
      arguments: { prompt: "x", repos: ["acme/app"] },
      _meta: both,
    });
    expect(launch.json.result.resultType).toBe("task");
    expect(launch.json.result.taskId).toEqual(expect.any(String));

    for (const args of [{}, { sessionId: "sess-1" }]) {
      const shown = await modernCall(handler, who, "tools/call", {
        name: "kiro_show_sessions",
        arguments: args,
        _meta: both,
      });
      expect(shown.json.result.resultType).not.toBe("task");
      expect(shown.json.result.taskId).toBeUndefined();
      expect(shown.json.result.isError).toBeFalsy();
      expect(shown.json.result.structuredContent).toBeDefined();
    }
  });
});

describe("what the servers answer, against the reference captured on main", () => {
  const reference = JSON.parse(
    readFileSync(join(FIXTURES, "off-reference.json"), "utf8"),
  ) as Record<string, string>;
  const UI_EXTENSION = `,"${MCP_APPS_EXTENSION_ID}":{}`;
  /** The JSON of an answer's bytes: the line of a stdio answer, or the body after an HTTP answer's status line. */
  const bodyOf = (bytes: string) => JSON.parse(bytes.slice(bytes.indexOf("\n") + 1) || bytes);
  const toolsOf = (bytes: string) => bodyOf(bytes).result.tools as Array<{ name: string }>;

  it("a client that does not declare MCP Apps is answered the same bytes: initialize, server/discover, tools/list, resources/list, over /mcp and stdio (SV-2)", async () => {
    const now = await captureOffReference();
    expect(Object.keys(now)).toEqual(Object.keys(reference));
    const plain = Object.keys(reference).filter((k) => k.includes("/plain/"));
    expect(plain).toHaveLength(12);
    for (const key of plain) {
      expect(now[key] === reference[key], key).toBe(true);
    }
  });

  it("a client that declares MCP Apps differs by the two tools and the extension, and by nothing else", async () => {
    const now = await captureOffReference();
    for (const key of Object.keys(reference).filter((k) => k.includes("/apps/"))) {
      const then = reference[key] as string;
      const bytes = now[key] as string;
      if (key.endsWith("/resources/list")) {
        // The page is left out of the list (SV-3).
        expect(bytes === then, key).toBe(true);
      } else if (key.endsWith("/initialize") || key.endsWith("/server/discover")) {
        // Declared to the client that declared it, as the design asks (section 5.2).
        expect(bytes.includes(UI_EXTENSION), key).toBe(true);
        expect(bytes.replace(UI_EXTENSION, "") === then, key).toBe(true);
      } else if (key === "http/legacy/apps/tools/list") {
        // 2025 era over /mcp: the server cannot see the declaration (row 3).
        expect(bytes === then, key).toBe(true);
      } else {
        expect(key).toMatch(/tools\/list$/);
        expect(
          toolsOf(bytes).map((t) => t.name),
          key,
        ).toEqual(TWENTY_ONE);
        expect(toolsOf(bytes).slice(0, 19), key).toEqual(toolsOf(then));
      }
    }
  });

  it("the reference covers both transports, both eras and both kinds of client", () => {
    const keys = Object.keys(reference);
    for (const part of [
      "http/modern/",
      "http/legacy/",
      "stdio/modern/",
      "stdio/legacy/",
      "/apps/",
      "/plain/",
    ]) {
      expect(
        keys.some((k) => k.includes(part)),
        part,
      ).toBe(true);
    }
    for (const method of ["initialize", "server/discover", "tools/list", "resources/list"]) {
      expect(
        keys.some((k) => k.endsWith(`/${method}`)),
        method,
      ).toBe(true);
    }
  });

  it("the shared factory without the view lists the 19 whatever the client declares", async () => {
    const out = await connect({ kind: "stdio", era: "2026-07-28" }, clientCapabilities(true), {
      view: "off",
    });
    expect(listed(await out.client.listTools())).toEqual(plainList);
    await out.close();
  });
});

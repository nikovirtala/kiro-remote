/**
 * The page is built when `resources/read` asks for it and not before: not when the server is built,
 * not when a client connects, lists tools or reads something else. A server that builds it at
 * every start would load esbuild and spend about 150 ms on a page that nobody opened.
 *
 * The servers are built as they are served (`createStdioFactory`, `createHttpTransportHandler`
 * with its defaults), and the builder of the page (view/build.ts) is the real one, watched.
 */

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryKeychain } from "../src/keychain.ts";
import { SESSIONS_PAGE_URI } from "../src/tools.ts";
import { buildInProcess, modernCall, principal } from "./helpers.ts";
import { clientCapabilities } from "./off-reference.ts";

const built = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/view/build.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/view/build.ts")>();
  return {
    ...real,
    buildSessionsPage: () => {
      built.count++;
      return real.buildSessionsPage();
    },
  };
});

// The page is kept once built, so each test loads the server's modules anew.
beforeEach(() => {
  built.count = 0;
  vi.resetModules();
});

describe("the page is built when it is read", () => {
  it("over stdio: not at start, not while the client connects and lists, once at the first read", async () => {
    const { createStdioFactory } = await import("../src/stdio.ts");
    const factory = await createStdioFactory({
      client: buildInProcess().client,
      keychain: new MemoryKeychain(),
    });
    const [server, peer] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(factory, { transport: server as never });
    const client = new Client({ name: "host", version: "0" }, {
      capabilities: clientCapabilities(true),
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    } as never);
    await client.connect(peer);
    expect(built.count).toBe(0);

    expect((await client.listTools()).tools).toHaveLength(21);
    await client.listResources();
    await client.readResource({ uri: "skill://kiro-remote-sessions/SKILL.md" });
    expect(built.count).toBe(0);

    const first = await client.readResource({ uri: SESSIONS_PAGE_URI });
    expect(built.count).toBe(1);
    await client.readResource({ uri: SESSIONS_PAGE_URI });
    expect(built.count).toBe(1);
    expect(JSON.stringify(first.contents)).toContain("<!doctype html>");
    await client.close();
    await handle.close();
  });

  it("over /mcp: not by a request that does not read the page", async () => {
    const { createHttpTransportHandler } = await import("../src/http-transport.ts");
    const handler = createHttpTransportHandler({ client: buildInProcess().client });
    const who = principal();
    const meta = { "io.modelcontextprotocol/clientCapabilities": clientCapabilities(true) };
    await modernCall(handler, who, "tools/list", { _meta: meta });
    await modernCall(handler, who, "resources/list", { _meta: meta });
    expect(built.count).toBe(0);
    const read = await modernCall(handler, who, "resources/read", {
      uri: SESSIONS_PAGE_URI,
      _meta: meta,
    });
    expect(read.json.result.contents[0].uri).toBe(SESSIONS_PAGE_URI);
    expect(built.count).toBe(1);
  });
});

/**
 * The two tools of the session view on a real backend (the core service over memory):
 * `kiro_view_activity`, and `kiro_show_sessions` for the cases they share. They are checked
 * over `/mcp` (the handler the API serves, in process) and over stdio (the server of
 * `kiro-remote mcp`, calling the API's own router through the HTTP client), as a client that
 * declares MCP Apps calls them.
 *
 * The page's own decoder (view/wire.ts) reads what they answer, since the page and the server
 * hold separate copies of the contract (view/wire-contract.test.ts holds the types together).
 */

import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { activityWireSize, readActivity } from "@nikovirtala/kiro-remote-core";
import { describe, expect, it } from "vitest";
import type { ToolClient } from "../src/client.ts";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { createStdioFactory } from "../src/stdio.ts";
import { decodeActivity, errorOf, isNotFound, outcomeOf } from "../src/view/wire.ts";
import { type RpcAnswer, seamFetch } from "./helpers.ts";
import { clientCapabilities } from "./off-reference.ts";
import {
  buildWorld,
  chunk,
  keychainFor,
  login,
  restClientFor,
  toolCall,
  toolUpdate,
  type World,
} from "./view-world.ts";

const json = (value: unknown) => JSON.parse(JSON.stringify(value));
const declares = clientCapabilities(true);

type Kind = "http" | "stdio";

/** A 2026-07-28 client that declares MCP Apps, connected as the host connects. */
async function connect(kind: Kind, w: World, who = login()) {
  const client = new Client({ name: "apps-host", version: "0.0.0" }, {
    capabilities: declares as never,
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  } as never);
  if (kind === "http") {
    const handler = createHttpTransportHandler({ client: w.client });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://seam.test/mcp"), {
        fetch: seamFetch(handler, who),
      }),
    );
    return { client, close: () => client.close() };
  }
  const rest: ToolClient = restClientFor(w, who);
  const [server, peer] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(
    await createStdioFactory({ client: rest, keychain: await keychainFor(who) }),
    {
      transport: server as never,
    },
  );
  await client.connect(peer);
  return {
    client,
    close: async () => {
      await client.close();
      await handle.close();
    },
  };
}

const activity = (id: string, args: Record<string, unknown> = {}) => ({
  name: "kiro_view_activity",
  arguments: { sessionId: id, ...args },
});
const show = (args: Record<string, unknown>) => ({ name: "kiro_show_sessions", arguments: args });

/** A session with a finished turn, a running one, and a prompt in the queue. */
async function busy(w: World) {
  w.session("run", { status: "running", activeTurnId: "T2" });
  await w.event("run", toolCall("T1", "a", "Fetch notes"));
  await w.event("run", toolUpdate("T1", "a", "completed"));
  await w.event("run", chunk("T1", 'He said "done".\nNext line.'));
  await w.event("run", toolCall("T2", "b", "Run Command", "npm test -- --run parser"));
  await w.event("run", chunk("T2", "Tests are running"));
  await w.turn("run", "T1", "completed", { prompt: "Read the notes" });
  await w.turn("run", "T2", "running", { prompt: "Fix the parser", github: true });
  await w.repo.putQueuedPrompt({ sessionId: "run", id: "Q1", prompt: "Then add a test" });
  await w.repo.putQueuedPrompt({ sessionId: "run", id: "Q2", prompt: "Then drop it" });
  await w.repo.failQueuedPrompt("run", "Q2", { reason: "not_sent", source: "rest" });
}

describe.each(["http", "stdio"] as const)("kiro_view_activity over %s", (kind) => {
  it("answers what readActivity answers, as structuredContent and as the text", async () => {
    const w = buildWorld();
    await busy(w);
    const { client, close } = await connect(kind, w);
    const out = await client.callTool(activity("run"));
    expect(out.isError).toBeFalsy();
    const direct = json(await readActivity(w.service, login(), "run"));
    expect(out.structuredContent).toEqual(direct);
    const text = (out.content[0] as { text: string }).text;
    expect(JSON.parse(text)).toEqual(direct);
    // What the page shows of it.
    expect(direct.rows.map((r: RpcAnswer) => r.kind)).toEqual(["step", "said", "step", "said"]);
    expect(direct.turns.map((t: RpcAnswer) => [t.id, t.status, t.startedBy])).toEqual([
      ["T2", "running", "github"],
      ["T1", "completed", "person"],
    ]);
    expect(direct.queue.items.map((q: RpcAnswer) => [q.turnId, q.status])).toEqual([
      ["Q1", "queued"],
      ["Q2", "failed"],
    ]);
    await close();
  });

  it("is read by the page's decoder, from the structured result and from the text alone", async () => {
    const w = buildWorld();
    await busy(w);
    w.session("empty", { status: "provisioning" });
    w.session("gone", { status: "deleted" });
    const { client, close } = await connect(kind, w);
    for (const id of ["run", "empty", "gone"]) {
      const direct = json(await readActivity(w.service, login(), id));
      const out = await client.callTool(activity(id));
      const outcome = outcomeOf(out as never);
      expect(outcome.isError).toBe(false);
      expect(decodeActivity(outcome.payload), id).toEqual(direct);
      // A host may hand the page the text only.
      const textOnly = outcomeOf({ content: out.content } as never);
      expect(decodeActivity(textOnly.payload), id).toEqual(direct);
    }
    // The owner of a deleted session is told that it is deleted (SV-9).
    const gone = decodeActivity(
      outcomeOf((await client.callTool(activity("gone"))) as never).payload,
    );
    expect(gone.session).toEqual({ status: "deleted", deleting: false });
    expect(gone.rows).toEqual([]);
    await close();
  });

  it("reads from a cursor and for the turns the page asks for", async () => {
    const w = buildWorld();
    await busy(w);
    const { client, close } = await connect(kind, w);
    const after = json(await readActivity(w.service, login(), "run", { after: 3, turns: ["T1"] }));
    const out = await client.callTool(activity("run", { after: 3, turns: ["T1"] }));
    expect(out.structuredContent).toEqual(after);
    expect(after.rows.map((r: RpcAnswer) => r.kind)).toEqual(["step", "said"]);
    expect(after.turns.map((t: RpcAnswer) => t.id)).toContain("T1");
    await close();
  });

  it("keeps an answer that fills the limit under 120,000 characters, counted as sent (SV-12)", async () => {
    const w = buildWorld();
    w.session("big", { status: "running", activeTurnId: "T1" });
    // The bridge writes text in pieces of 4 KB. Quotes and line breaks grow when they are sent twice.
    const piece = `"quoted"\nline `.repeat(250).slice(0, 4000);
    for (let i = 0; i < 200; i++) {
      await w.event("big", chunk("T1", `${i}:${piece}`));
    }
    await w.turn("big", "T1", "running");
    const { client, close } = await connect(kind, w);
    const out = await client.callTool(activity("big"));
    expect(out.isError).toBeFalsy();
    const structured = out.structuredContent as RpcAnswer;
    const text = (out.content[0] as { text: string }).text;
    // The session fills it: there is more to read, and the answer is close to the limit.
    expect(structured.more).toBe(true);
    const sent = JSON.stringify(structured).length + JSON.stringify(text).length;
    expect(sent).toBeLessThanOrEqual(120_000);
    expect(sent).toBeGreaterThan(100_000);
    expect(sent).toBe(activityWireSize(structured as never));
    // The cursor is where the next read starts: nothing is lost between two answers.
    expect(structured.nextCursor).toBeGreaterThan(0);
    expect(structured.nextCursor).toBeLessThan(200);
    await close();
  });
});

describe("kiro_view_activity over /mcp, as the bytes are sent", () => {
  it("is under the limit with the whole JSON-RPC answer, and far under the 150,000 of Claude's sandbox", async () => {
    const w = buildWorld();
    w.session("big", { status: "running", activeTurnId: "T1" });
    const piece = `"quoted"\nline `.repeat(250).slice(0, 4000);
    for (let i = 0; i < 200; i++) {
      await w.event("big", chunk("T1", `${i}:${piece}`));
    }
    await w.turn("big", "T1", "running");
    const handler = createHttpTransportHandler({ client: w.client });
    const res = await handler.handle({
      principal: login(),
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "kiro_view_activity",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "kiro_view_activity",
          arguments: { sessionId: "big" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": declares,
          },
        },
      }),
    });
    expect(res.status).toBe(200);
    const result = JSON.parse(res.body).result;
    const counted =
      JSON.stringify(result.structuredContent).length +
      JSON.stringify(result.content[0].text).length;
    expect(counted).toBeLessThanOrEqual(120_000);
    // Everything else on the wire is the envelope of the answer: a few hundred characters.
    expect(res.body.length - counted).toBeLessThan(600);
    expect(res.body.length).toBeLessThan(120_600);
  });
});

describe.each(["http", "stdio"] as const)("a session that is not the caller's, over %s", (kind) => {
  async function world() {
    const w = buildWorld();
    w.session("theirs", { createdBy: "user-2", status: "running" });
    await w.event("theirs", chunk(null, "a secret"));
    w.session("mine", { status: "idle" });
    return w;
  }

  it("is not found, in the same words as a session that is missing, for both tools (SV-8)", async () => {
    const w = await world();
    const { client, close } = await connect(kind, w);
    const words = (id: string, tool: "show" | "activity") =>
      client.callTool(tool === "show" ? show({ sessionId: id }) : activity(id));
    for (const tool of ["show", "activity"] as const) {
      const theirs = await words("theirs", tool);
      const missing = await words("nobody", tool);
      expect(theirs.isError, tool).toBe(true);
      expect(missing.isError, tool).toBe(true);
      const said = (r: { content: unknown[] }, id: string) =>
        (r.content[0] as { text: string }).text.replaceAll(id, "<id>");
      expect(said(theirs as never, "theirs"), tool).toBe(said(missing as never, "nobody"));
      // Nothing of the session is in it.
      expect(JSON.stringify(theirs)).not.toContain("secret");
      expect(theirs.structuredContent).toBeUndefined();
    }
    await close();
  });

  it("is recognised by the page as not found, in the words the real server sends", async () => {
    const w = await world();
    const { client, close } = await connect(kind, w);
    for (const call of [activity("theirs"), activity("nobody"), show({ sessionId: "theirs" })]) {
      const out = await client.callTool(call);
      const text = (out.content[0] as { text: string }).text;
      expect(text).toMatch(/not found/i);
      expect(isNotFound(text), text).toBe(true);
      const error = errorOf(outcomeOf(out as never));
      expect(error.notFound).toBe(true);
    }
    // A failure that is not "not found" is not taken for it.
    expect(isNotFound("REST API error 500: internal error")).toBe(false);
    await close();
  });
});

describe.each(["http", "stdio"] as const)("the scope of both tools, over %s", (kind) => {
  it("is sessions:read: it is enough for both tools", async () => {
    const w = buildWorld();
    await busy(w);
    const { client, close } = await connect(kind, w, login({ scopes: ["sessions:read"] }));
    expect((await client.callTool(show({ sessionId: "run" }))).isError).toBeFalsy();
    expect((await client.callTool(show({}))).isError).toBeFalsy();
    expect((await client.callTool(activity("run"))).isError).toBeFalsy();
    await close();
  });

  it("is refused without it, as insufficient_scope, for both tools", async () => {
    const w = buildWorld();
    await busy(w);
    const { client, close } = await connect(kind, w, login({ scopes: ["sessions:write"] }));
    for (const call of [show({ sessionId: "run" }), show({}), activity("run")]) {
      await expect(client.callTool(call), call.name).rejects.toMatchObject({
        data: { error: "insufficient_scope", scope: "sessions:read" },
      });
    }
    await close();
  });
});

describe("Tasks and the two tools", () => {
  it("never change what they answer: a client that declared Tasks as well gets the answer itself", async () => {
    const w = buildWorld();
    await busy(w);
    const handler = createHttpTransportHandler({
      client: w.client,
      tasks: { defaultPollIntervalMs: 10 },
    });
    const both = {
      "io.modelcontextprotocol/clientCapabilities": {
        extensions: { ...declares.extensions, "io.modelcontextprotocol/tasks": {} },
      },
    };
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await handler.handle({
        principal: login(),
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
              ...both,
            },
          },
        }),
      });
      return JSON.parse(res.body).result as RpcAnswer;
    };
    const direct = json(await readActivity(w.service, login(), "run"));
    const out = await call("kiro_view_activity", { sessionId: "run" });
    expect(out.resultType).not.toBe("task");
    expect(out.taskId).toBeUndefined();
    expect(out.structuredContent).toEqual(direct);
    const shown = await call("kiro_show_sessions", { sessionId: "run" });
    expect(shown.resultType).not.toBe("task");
    expect(shown.structuredContent.session.id).toBe("run");
  });
});

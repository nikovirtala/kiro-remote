/**
 * What a client can see of the deployment's GITHUB_AUTO_CLOSE_ON_MERGE: the `server` section of
 * kiro_capabilities and `closesOnMerge` on kiro_get_session, over the MCP handler (JSON-RPC
 * tools/call) and through the HTTP client the stdio CLI uses.
 */

import { describe, expect, it } from "vitest";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { callTool } from "../src/server.ts";
import { buildInProcess, principal } from "./helpers.ts";

type Setting = "off" | "after_turn";

async function viaHandler(h: ReturnType<typeof buildInProcess>, name: string, args: object) {
  const handler = createHttpTransportHandler({ client: h.client });
  const res = await handler.handle({
    principal: principal(),
    method: "POST",
    headers: {},
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return JSON.parse(res.body).result.structuredContent;
}

describe("kiro_capabilities: server", () => {
  it.each<[string, { autoCloseOnMerge?: Setting; noGithubQueue?: boolean }, unknown]>([
    [
      "GitHub on, after_turn",
      { autoCloseOnMerge: "after_turn" },
      { github: { enabled: true, autoCloseOnMerge: "after_turn" } },
    ],
    [
      "GitHub on, setting off",
      { autoCloseOnMerge: "off" },
      { github: { enabled: true, autoCloseOnMerge: "off" } },
    ],
    ["GitHub on, setting unset", {}, { github: { enabled: true, autoCloseOnMerge: "off" } }],
    [
      "GitHub off, setting after_turn",
      { autoCloseOnMerge: "after_turn", noGithubQueue: true },
      { github: { enabled: false, autoCloseOnMerge: "off" } },
    ],
  ])("%s", async (_name, opts, server) => {
    const h = buildInProcess(opts);
    const out = await viaHandler(h, "kiro_capabilities", {});
    expect(out.server).toEqual(server);
    // Kept apart from what kiro-cli publishes.
    expect(out.capabilities.server).toBeUndefined();
    const direct = await callTool(h.client, principal(), "kiro_capabilities", {});
    expect(direct.structuredContent).toEqual(out);
  });
});

describe("kiro_get_session: closesOnMerge", () => {
  async function get(
    opts: { autoCloseOnMerge?: Setting; noGithubQueue?: boolean },
    prState: "open" | "merged" | "closed" | "unknown" | null,
  ) {
    const h = buildInProcess(opts);
    h.seedSession({ id: "s1", status: "idle" });
    if (prState) {
      await h.repo.createLink({
        repo: "acme/app",
        number: 7,
        sessionId: "s1",
        linkedBy: prState === "unknown" ? "manual" : "harvest",
        prState,
        headSha: null,
      });
    }
    return (await viaHandler(h, "kiro_get_session", { sessionId: "s1" })).session;
  }

  it("is true with after_turn and an open PR", async () => {
    expect((await get({ autoCloseOnMerge: "after_turn" }, "open")).closesOnMerge).toBe(true);
  });

  it("is true with after_turn and a manual (unknown) link", async () => {
    expect((await get({ autoCloseOnMerge: "after_turn" }, "unknown")).closesOnMerge).toBe(true);
  });

  it("is false with after_turn and only merged or closed PRs, or none", async () => {
    expect((await get({ autoCloseOnMerge: "after_turn" }, "merged")).closesOnMerge).toBe(false);
    expect((await get({ autoCloseOnMerge: "after_turn" }, "closed")).closesOnMerge).toBe(false);
    expect((await get({ autoCloseOnMerge: "after_turn" }, null)).closesOnMerge).toBe(false);
  });

  it("is false with the setting off, unset, or GitHub not deployed", async () => {
    expect((await get({ autoCloseOnMerge: "off" }, "open")).closesOnMerge).toBe(false);
    expect((await get({}, "open")).closesOnMerge).toBe(false);
    expect(
      (await get({ autoCloseOnMerge: "after_turn", noGithubQueue: true }, "open")).closesOnMerge,
    ).toBe(false);
  });
});

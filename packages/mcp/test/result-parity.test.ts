/**
 * The rule every result of this server holds: when a result has both
 * `structuredContent` and a text content block, `structuredContent` holds every
 * piece of information the text block has.
 *
 * Why: some hosts (claude.ai) show the model only `structuredContent` and drop
 * the text block, which the MCP spec treats as a copy of `structuredContent` for
 * older clients. A host that does so must lose nothing.
 *
 * "Holds" is checked per block: a text block that is JSON must equal the
 * structured content; a text block that is prose must be the value of one of its
 * string fields. The rule is run over every tool (tools.ts outcomes through
 * callTool) and over every result the Tasks module builds.
 *
 * The activity read of the session view has no tool yet: both clients are checked to answer it
 * the same, the in-process one and the HTTP one over the real REST route on the same table.
 */

import {
  type ApiContext,
  type ClientActivity,
  NoopObservability,
  route,
} from "@nikovirtala/kiro-remote-api";
import { describe, expect, it } from "vitest";
import { HttpClient, HttpClientError } from "../src/http-client.ts";
import { callTool } from "../src/server.ts";
import { completedResult, TurnTaskStore } from "../src/tasks/index.ts";
import { TOOL_NAMES } from "../src/tools.ts";
import { buildInProcess, type InProcHarness } from "./helpers.ts";
import { failQueued, NOW, OTHER, P, putTurn, seedCompletion, taskIdFor } from "./tasks-fixtures.ts";

interface Result {
  content?: ReadonlyArray<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

/** Every string value anywhere inside a JSON value. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(stringsIn);
  return [];
}

/** Why a text block's information is not all in `structured`, or `undefined` when it is. */
function lostByStructuredOnly(text: string, structured: unknown): string | undefined {
  // A JSON copy of the structured content: nothing may differ.
  try {
    if (JSON.stringify(JSON.parse(text)) === JSON.stringify(structured)) return undefined;
  } catch {
    // Not JSON: prose, which must be a value in structuredContent.
  }
  return stringsIn(structured).includes(text)
    ? undefined
    : `the text block ${JSON.stringify(text)} is not in structuredContent`;
}

/** Check the rule on one result; returns the problems (empty when it holds). */
function ruleProblems(result: Result): string[] {
  const texts = (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "");
  if (result.structuredContent === undefined || texts.length === 0) return [];
  return texts.flatMap((t) => lostByStructuredOnly(t, result.structuredContent) ?? []);
}

/** The results checked, for the summary line at the end. */
const checked: string[] = [];

function expectRule(name: string, result: Result) {
  checked.push(name);
  expect(ruleProblems(result), name).toEqual([]);
}

/* ------------------------------- the checker ------------------------------- */

describe("the rule checker", () => {
  it("fails the result a Tasks client got before the fix: text only in the text block", () => {
    const before = {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { sessionId: "s", turnId: "t", status: "completed" },
    };
    expect(ruleProblems(before)).toHaveLength(1);
  });

  it("passes prose that is a field of structuredContent, and JSON that is a copy of it", () => {
    expect(
      ruleProblems({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { status: "completed", text: "ok" },
      }),
    ).toEqual([]);
    expect(
      ruleProblems({
        content: [{ type: "text", text: '{"a":[1,2]}' }],
        structuredContent: { a: [1, 2] },
      }),
    ).toEqual([]);
  });

  it("fails JSON text that holds more than structuredContent", () => {
    expect(
      ruleProblems({
        content: [{ type: "text", text: '{"a":1,"b":2}' }],
        structuredContent: { a: 1 },
      }),
    ).toHaveLength(1);
  });

  it("has nothing to check on a result without structuredContent or without text", () => {
    expect(ruleProblems({ content: [{ type: "text", text: "boom" }] })).toEqual([]);
    expect(ruleProblems({ content: [], structuredContent: { a: 1 } })).toEqual([]);
  });
});

/* ------------------------------ every tool ------------------------------ */

/** The arguments for each tool, against the state {@link seeded} leaves. */
const TOOL_CALLS: Record<string, Record<string, unknown>> = {
  kiro_capabilities: {},
  kiro_list_models: {},
  kiro_launch_session: { prompt: "go", repos: ["acme/app"] },
  kiro_list_sessions: {},
  kiro_adopt_session: { kiroSessionId: "kiro-sess-1" },
  kiro_get_session: { sessionId: "s1" },
  kiro_send_prompt: { sessionId: "s1", prompt: "go", whenBusy: "queue" },
  kiro_wait_for_events: { sessionId: "s1", after: 0 },
  kiro_get_transcript: { sessionId: "s1" },
  kiro_list_permissions: { sessionId: "s1" },
  kiro_answer_permission: { sessionId: "s1", requestId: "r1", optionId: "allow" },
  kiro_set_config: { sessionId: "s1", model: "m1" },
  kiro_link_pull_request: { sessionId: "s1", pr: "acme/app#7" },
  kiro_unlink_pull_request: { sessionId: "s1", pr: "acme/app#7" },
  kiro_wait_for_pull_request: { sessionId: "s1", pr: "other/repo#43" },
  kiro_stop_waiting_for_pull_request: { sessionId: "s1", pr: "other/repo#43" },
  kiro_list_events: {},
  kiro_cancel_turn: { sessionId: "s1" },
  kiro_delete_session: { sessionId: "s1" },
};

async function seeded(): Promise<InProcHarness> {
  const h = buildInProcess();
  h.seedSession({ id: "s1", status: "running" });
  h.seedEvent("s1", 1, { turnId: "t1", payload: { content: { type: "text", text: "hi" } } });
  h.seedPermission("s1", "r1");
  // So the unlink and stop tools have something to remove.
  await h.client.linkPullRequest(P, "s1", { pr: "acme/app#7" });
  await h.client.waitForPullRequest(P, "s1", { pr: "other/repo#43" });
  return h;
}

describe("every tool outcome (tools.ts, through callTool)", () => {
  it("has a call here for every tool", () => {
    expect(Object.keys(TOOL_CALLS).sort()).toEqual([...TOOL_NAMES].sort());
  });

  it.each(TOOL_NAMES)("%s: structuredContent holds everything the text block has", async (name) => {
    const h = await seeded();
    const outcome = await callTool(h.client, P, name, TOOL_CALLS[name] ?? {});
    // A tool error has text only, which is nothing to lose; every tool here is meant to succeed.
    expect(outcome.isError, `${name}: ${outcome.content[0]?.text}`).toBeUndefined();
    expect(outcome.structuredContent, name).toBeDefined();
    expectRule(name, outcome);
  });

  it("a tool that fails has a text block and no structuredContent", async () => {
    const h = await seeded();
    const outcome = await callTool(h.client, P, "kiro_get_session", { sessionId: "nope" });
    expect(outcome.isError).toBe(true);
    expect(outcome.structuredContent).toBeUndefined();
    expectRule("kiro_get_session (error)", outcome);
  });
});

/* ------------------------------ every task result ------------------------------ */

describe("every result the Tasks module builds", () => {
  const store = (h: InProcHarness) =>
    new TurnTaskStore({ client: h.client, principal: () => P, now: () => NOW });

  it("a completed task: the answer is in both places, equal", async () => {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed");
    h.seedEvent(s, 1, { turnId: "t1", payload: { content: { type: "text", text: "ok" } } });
    seedCompletion(h, s, 2, "t1");
    const task = await store(h).get(taskIdFor(s, "t1"));
    const result = (task as { result: Result & { content: { text: string }[] } }).result;
    expect(result.structuredContent).toEqual({
      sessionId: s,
      turnId: "t1",
      status: "completed",
      text: "ok",
    });
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
    expectRule("tasks/get completed", result);
  });

  it("a completed task holds the rule for any text, JSON-looking or empty", () => {
    const ref = { sessionId: "s1", turnId: "t1", createdAtMs: NOW, ttlMs: null };
    for (const text of ["", "ok", '{"a":1}', "line one\nline two", "123"]) {
      const result = completedResult(ref, text);
      expect(result.structuredContent.text).toBe(text);
      expect(result.content[0]?.text).toBe(text);
      expectRule(`completedResult(${JSON.stringify(text)})`, result);
    }
  });

  it("a failed task carries its reason in the error, and has no result", async () => {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "failed", { stopReason: "error" });
    const task = await store(h).get(taskIdFor(s, "t1"));
    expect(task).not.toHaveProperty("result");
    expect(task?.error).toMatchObject({
      message: "The Kiro turn failed: error.",
      data: { sessionId: s, turnId: "t1", status: "failed", reason: "error" },
    });
  });

  it("reports what was checked", () => {
    // Printed by vitest's reporter; keeps the list in the output.
    console.log(`rule held for ${checked.length} results:\n${checked.join("\n")}`);
    expect(checked.length).toBeGreaterThanOrEqual(TOOL_NAMES.length + 2);
  });
});

/* ------------------------- the activity read, both clients ------------------------- */

const RESOURCE = "https://kiro.example.com/mcp";

/** A bearer token the stub verifier below reads back (no signature: this never leaves the test). */
function tokenFor(sub: string): string {
  const claims = {
    sub,
    token_use: "access",
    client_id: "cli-client",
    scope: ["sessions:read", "sessions:write", "sessions:delete"]
      .map((s) => `${RESOURCE}/${s}`)
      .join(" "),
    iss: "https://cognito.example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  return `json:${Buffer.from(JSON.stringify(claims)).toString("base64")}`;
}

/** The HTTP client over the real router, on the same repository as the in-process client. */
function httpOver(h: InProcHarness, sub: string): HttpClient {
  const ctx = {
    service: { repo: h.repo, queue: h.queue, allowedRepos: ["*/*"] },
    repo: h.repo,
    auth: {
      verifier: {
        async verify(token: string) {
          return JSON.parse(Buffer.from(token.slice(5), "base64").toString("utf8"));
        },
      },
      allowedClientIds: ["cli-client"],
      resourceIdentifier: RESOURCE,
    },
    resourceMetadataUrl: "https://kiro.example.com/.well-known/oauth-protected-resource/mcp",
    kiroCliVersion: async () => "1.2.3",
    publicBaseUrl: "https://kiro.example.com",
    obs: new NoopObservability(),
  } as unknown as ApiContext;
  return new HttpClient({
    baseUrl: "https://kiro.example.com",
    tokens: { accessToken: async () => tokenFor(sub) },
    fetch: async (url, init) => {
      const u = new URL(url);
      // API Gateway joins a repeated query parameter's values with commas.
      const query: Record<string, string> = {};
      for (const [k, v] of u.searchParams) query[k] = query[k] ? `${query[k]},${v}` : v;
      const res = await route(ctx, {
        method: init.method,
        path: u.pathname,
        query,
        headers: init.headers,
        params: {},
        host: u.host,
      });
      return { status: res.status, text: async () => res.body, headers: new Headers() };
    },
  });
}

describe("the activity read: both clients answer the same", () => {
  async function scene(): Promise<InProcHarness> {
    const h = buildInProcess();
    h.seedSession({ id: "s1", status: "running", activeTurnId: "t2", eventSeq: 5 });
    h.seedSession({ id: "s2", status: "deleted", eventSeq: 3 });
    await putTurn(h, "s1", "t1", "completed");
    await putTurn(h, "s1", "t2", "running");
    await putTurn(h, "s2", "t9", "running");
    const tool = (id: string, status: string, raw: Record<string, unknown> = {}) => ({
      type: status === "pending" ? "tool.call" : "tool.update",
      payload: {
        toolCallId: id,
        status,
        ...(status === "pending" ? { title: "Run Command" } : {}),
        payload: raw,
      },
    });
    h.seedEvent("s1", 1, {
      turnId: "t1",
      payload: { content: { type: "text", text: 'said "this"\n' } },
    });
    h.seedEvent("s1", 2, {
      turnId: "t2",
      ...tool("tc1", "pending", { rawInput: { command: "make test" } }),
    });
    h.seedEvent("s1", 3, {
      turnId: "t2",
      type: "turn.failed",
      payload: { payload: { error: "cancel refused" } },
    });
    h.seedEvent("s1", 4, { turnId: "t2", ...tool("tc1", "failed") });
    h.seedEvent("s1", 5, { turnId: "t2", type: "session.info", payload: {} });
    await h.repo.putQueuedPrompt({ sessionId: "s1", id: "q1", prompt: "next, please" });
    await h.repo.putQueuedPrompt({ sessionId: "s1", id: "q2", prompt: "and then this" });
    failQueued(h, "s1", "q2", "not_sent");
    return h;
  }

  const CASES: Array<[string, string, { after?: number; turns?: string[] }]> = [
    ["the latest", "s1", {}],
    ["from a cursor", "s1", { after: 2 }],
    ["at the end, with turns asked for", "s1", { after: 5, turns: ["t1", "q1"] }],
    ["the owner's deleted session", "s2", { turns: ["t9"] }],
  ];

  it.each(CASES)("%s", async (_name, sessionId, args) => {
    const h = await scene();
    const inProcess = await h.client.getActivity(P, sessionId, args);
    const overHttp = await httpOver(h, P.sub).getActivity(P, sessionId, args);
    expect(overHttp).toEqual(inProcess);
    expect(inProcess.session.status).toBe(sessionId === "s1" ? "running" : "deleted");
  });

  it("the running turn stays running though a refused cancel wrote turn.failed", async () => {
    const h = await scene();
    const a: ClientActivity = await h.client.getActivity(P, "s1", {});
    expect(a.turns.find((t) => t.id === "t2")).toMatchObject({ status: "running", reason: null });
    expect(a.queue).toEqual({
      items: [
        expect.objectContaining({ turnId: "q1", status: "queued", asked: "next, please" }),
        expect.objectContaining({ turnId: "q2", status: "failed", reason: "not_sent" }),
      ],
      omitted: 0,
    });
  });

  it("another login and a missing session: not found from both, alike", async () => {
    const h = await scene();
    const http = httpOver(h, OTHER.sub);
    for (const [who, id] of [
      [OTHER, "s1"],
      [OTHER, "s2"],
      [P, "nope"],
    ] as const) {
      await expect(h.client.getActivity(who, id, {})).rejects.toThrow(`session not found: ${id}`);
      const viaHttp = who === P ? httpOver(h, P.sub) : http;
      const err = await viaHttp.getActivity(who, id, {}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpClientError);
      expect((err as HttpClientError).status).toBe(404);
    }
  });
});

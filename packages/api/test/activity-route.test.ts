/** GET /v1/sessions/{id}/activity: what the session view reads, over REST. */

import { sessionPk, turnSk } from "@nikovirtala/kiro-remote-core";
import { describe, expect, test } from "vitest";
import type { HttpRequest } from "../src/http.ts";
import { createHandler, route } from "../src/router.ts";
import { authHeader, buildHarness, makeEvent, mintToken } from "./helpers.ts";

const req = (o: Partial<HttpRequest> & { method: string; path: string }): HttpRequest => ({
  query: {},
  headers: {},
  params: {},
  host: "kiro.example.com",
  ...o,
});
const get = (
  h: ReturnType<typeof buildHarness>,
  path: string,
  query: Record<string, string> = {},
  token = mintToken({}),
) => route(h.ctx, { ...req({ method: "GET", path, query }), headers: authHeader(token) });

function seeded() {
  const h = buildHarness();
  h.seedSession({ id: "s1", status: "running", activeTurnId: "t1", eventSeq: 2 });
  for (const [seq, ev] of [
    [
      1,
      {
        type: "tool.call",
        payload: {
          toolCallId: "tc1",
          title: "Run Command",
          status: "pending",
          payload: { rawInput: { command: "ls" } },
        },
      },
    ],
    [2, { type: "message.chunk", payload: { content: { type: "text", text: "hi" } } }],
  ] as const) {
    h.ddb.put({
      PK: sessionPk("s1"),
      SK: `EVT#${String(seq).padStart(12, "0")}`,
      seq,
      turnId: "t1",
      ts: "2026-01-01T00:00:00.000Z",
      rawType: "x",
      replay: false,
      ttl: 9999999999,
      ...ev,
    });
  }
  for (const [id, status] of [
    ["t1", "running"],
    ["t0", "completed"],
  ]) {
    h.ddb.put({
      PK: sessionPk("s1"),
      SK: turnSk(id as string),
      id,
      sessionId: "s1",
      prompt: `asked ${id}`,
      status,
      stopReason: null,
      startedAt: null,
      endedAt: null,
      metering: null,
    });
  }
  return h;
}

describe("GET /v1/sessions/{id}/activity", () => {
  test("200 with rows, turns, queue, status and cursor", async () => {
    const h = seeded();
    const res = await get(h, "/v1/sessions/s1/activity");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      session: { status: "running", deleting: false },
      rows: [
        {
          kind: "step",
          id: "tc1",
          turnId: "t1",
          title: "Run Command",
          status: "pending",
          command: "ls",
        },
        { kind: "said", turnId: "t1", text: "hi" },
      ],
      turns: [
        {
          id: "t1",
          status: "running",
          startedBy: "person",
          asked: "asked t1",
          reason: null,
          startedAt: null,
          endedAt: null,
        },
      ],
      queue: { items: [], omitted: 0 },
      nextCursor: 2,
      more: false,
      earlier: false,
    });
  });

  test("after and a repeated turns, as API Gateway passes them (joined with commas)", async () => {
    const h = seeded();
    const handler = createHandler(h.ctx);
    const res = await handler(
      makeEvent({
        method: "GET",
        path: "/v1/sessions/s1/activity",
        headers: authHeader(mintToken({})),
        query: { after: "2", turns: "t0,t1" },
      }),
    );
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(String(res.body));
    expect(body.rows).toEqual([]);
    expect(body.turns.map((t: { id: string }) => t.id)).toEqual(["t1", "t0"]);
    expect(body.nextCursor).toBe(2);
  });

  test("answers for the owner's deleted session, which the other session routes hide", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s2", status: "deleted", eventSeq: 5 });
    const res = await get(h, "/v1/sessions/s2/activity");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      session: { status: "deleted", deleting: false },
      rows: [],
      nextCursor: 5,
      more: false,
    });
    expect((await get(h, "/v1/sessions/s2")).status).toBe(404);
  });

  test("404 for a missing session and for another user's, alike, deleted or not", async () => {
    const h = seeded();
    h.seedSession({ id: "s2", status: "deleted" });
    const missing = await get(h, "/v1/sessions/nope/activity");
    const foreign = await get(h, "/v1/sessions/s1/activity", {}, mintToken({ sub: "user-2" }));
    const foreignDeleted = await get(
      h,
      "/v1/sessions/s2/activity",
      {},
      mintToken({ sub: "user-2" }),
    );
    expect([missing.status, foreign.status, foreignDeleted.status]).toEqual([404, 404, 404]);
    const strip = (body: string, id: string) => body.replaceAll(id, "<id>");
    expect(strip(foreign.body, "s1")).toBe(strip(missing.body, "nope"));
    expect(strip(foreignDeleted.body, "s2")).toBe(strip(missing.body, "nope"));
  });

  test("needs sessions:read, and refuses a bad cursor", async () => {
    const h = seeded();
    const res = await get(
      h,
      "/v1/sessions/s1/activity",
      {},
      mintToken({ scopes: ["sessions:write"] }),
    );
    expect(res.status).toBe(403);
    expect((await get(h, "/v1/sessions/s1/activity", { after: "-1" })).status).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `t${i}`).join(",");
    expect((await get(h, "/v1/sessions/s1/activity", { turns: many })).status).toBe(400);
  });
});

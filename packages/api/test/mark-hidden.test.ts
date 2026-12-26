/**
 * `deleteRequestedAt` and `lastTurnId` are not shown to clients in this version (issue z3gtkdsy,
 * ADR tdqj4fjt). A session that holds both is read and changed through every REST route that
 * answers with the session or what it holds; no answer carries either name or either value.
 * Task 1.4 adds `deleting` on purpose, and changes this test then.
 */

import { sessionPk, turnSk } from "@nikovirtala/kiro-remote-core";
import { describe, expect, test } from "vitest";
import type { HttpRequest } from "../src/http.ts";
import { route } from "../src/router.ts";
import { authHeader, buildHarness, mintToken } from "./helpers.ts";

const MARK = "2026-12-26T09:00:00.123Z";
const LAST_TURN = "t-last-turn-0001";

const req = (o: Partial<HttpRequest> & { method: string; path: string }): HttpRequest => ({
  query: {},
  headers: {},
  params: {},
  host: "kiro.example.com",
  ...o,
});

function marked() {
  const h = buildHarness({ ids: ["turn-1", "cmd-1", "cmd-2", "cmd-3"] });
  h.seedSession({
    id: "s1",
    status: "running",
    activeTurnId: "t1",
    eventSeq: 1,
    deleteRequestedAt: MARK,
    lastTurnId: LAST_TURN,
  });
  for (const id of ["s2", "s3"]) {
    h.seedSession({ id, status: "idle", deleteRequestedAt: MARK, lastTurnId: LAST_TURN });
  }
  h.ddb.put({
    PK: sessionPk("s1"),
    SK: "EVT#000000000001",
    seq: 1,
    turnId: "t1",
    ts: "2026-01-01T00:00:00.000Z",
    type: "message.chunk",
    rawType: "x",
    replay: false,
    payload: { content: { type: "text", text: "hi" } },
    ttl: 9999999999,
  });
  h.ddb.put({
    PK: sessionPk("s1"),
    SK: turnSk("t1"),
    id: "t1",
    sessionId: "s1",
    prompt: "hi",
    status: "running",
    stopReason: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: null,
    metering: null,
  });
  return h;
}

const call = (
  h: ReturnType<typeof buildHarness>,
  method: string,
  path: string,
  extra: Partial<HttpRequest> = {},
) =>
  route(h.ctx, {
    ...req({ method, path, ...extra }),
    headers: { ...authHeader(mintToken({})), ...(extra.headers ?? {}) },
  });

const READS: Array<[string, string]> = [
  ["GET", "/v1/sessions"],
  ["GET", "/v1/sessions/s1"],
  ["GET", "/v1/sessions/s2"],
  ["GET", "/v1/sessions/s1/state"],
  ["GET", "/v1/sessions/s1/activity"],
  ["GET", "/v1/sessions/s1/turns/t1"],
  ["GET", "/v1/sessions/s1/permissions"],
];

describe("what REST shows of a marked session", () => {
  test.each(READS)("%s %s answers neither field", async (method, path) => {
    const h = marked();

    const res = await call(h, method, path);

    expect(res.status).toBe(200);
    expect(res.body).not.toMatch(/deleteRequestedAt|lastTurnId/);
    expect(res.body).not.toContain(MARK);
    expect(res.body).not.toContain(LAST_TURN);
  });

  test("the session's own answer holds the fields it always did, and `deleting` is not one of them", async () => {
    const h = marked();

    const body = JSON.parse((await call(h, "GET", "/v1/sessions/s1")).body);

    expect(body).toMatchObject({ id: "s1", status: "running", activeTurnId: "t1" });
    expect(Object.keys(body)).not.toContain("deleting");
    const listed = JSON.parse((await call(h, "GET", "/v1/sessions")).body);
    for (const s of listed.sessions ?? listed.items ?? []) {
      expect(Object.keys(s)).not.toContain("deleting");
    }
  });

  test("a prompt to a marked idle session, and a delete, answer neither field", async () => {
    const h = marked();

    const prompted = await call(h, "POST", "/v1/sessions/s2/turns", {
      headers: { "idempotency-key": "k-1" },
      body: JSON.stringify({ prompt: "go on", whenBusy: "queue" }),
    });
    const deleted = await call(h, "DELETE", "/v1/sessions/s3", {
      headers: { "idempotency-key": "k-2" },
    });

    for (const res of [prompted, deleted]) {
      expect(res.status, res.body).toBeLessThan(300);
      expect(res.body).not.toMatch(/deleteRequestedAt|lastTurnId/);
      expect(res.body).not.toContain(MARK);
      expect(res.body).not.toContain(LAST_TURN);
    }
  });
});

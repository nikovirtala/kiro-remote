/** The prompt queue over REST: what POST /turns stores, and where GET shows it. */

import { waitSk } from "@nikovirtala/kiro-remote-core";
import { describe, expect, test } from "vitest";
import type { HttpRequest } from "../src/http.ts";
import { route } from "../src/router.ts";
import { authHeader, buildHarness, mintToken } from "./helpers.ts";

const req = (o: Partial<HttpRequest> & { method: string; path: string }): HttpRequest => ({
  query: {},
  headers: {},
  params: {},
  host: "kiro.example.com",
  ...o,
});
const post = (h: ReturnType<typeof buildHarness>, body: object, key: string) =>
  route(h.ctx, {
    ...req({ method: "POST", path: "/v1/sessions/s1/turns", body: JSON.stringify(body) }),
    headers: { ...authHeader(mintToken({})), "idempotency-key": key },
  });
const get = (h: ReturnType<typeof buildHarness>, path: string) =>
  route(h.ctx, { ...req({ method: "GET", path }), headers: authHeader(mintToken({})) });

describe("whenBusy queue over REST", () => {
  test("202 with the turn id and status queued; the prompt is on the session's queue and in GET", async () => {
    const h = buildHarness({ ids: ["turn-1", "cmd-1", "turn-2", "cmd-2"] });
    h.seedSession({ id: "s1", status: "running" });

    const first = await post(h, { prompt: "one", whenBusy: "queue" }, "k1");
    expect(first.status).toBe(202);
    expect(JSON.parse(first.body)).toMatchObject({ id: "turn-1", status: "queued" });
    expect(h.queue.commands).toMatchObject([
      { kind: "prompt", turnId: "turn-1", whenBusy: "queue" },
    ]);

    const session = JSON.parse((await get(h, "/v1/sessions/s1")).body);
    expect(session.queue).toEqual([
      { turnId: "turn-1", status: "queued", queuedAt: expect.any(String), reason: null },
    ]);
    // The prompt text is not part of the session view.
    expect((await get(h, "/v1/sessions/s1")).body).not.toContain("one");
  });

  test("GET /turns/{turnId} answers for a prompt that is still queued, and for one that failed", async () => {
    const h = buildHarness({ ids: ["turn-1", "cmd-1"] });
    h.seedSession({ id: "s1", status: "running" });
    await post(h, { prompt: "one", whenBusy: "queue" }, "k1");

    const queued = JSON.parse((await get(h, "/v1/sessions/s1/turns/turn-1")).body);
    expect(queued).toMatchObject({
      id: "turn-1",
      status: "queued",
      stopReason: null,
      prompt: "one",
      trigger: { source: "user", deliveryIds: [] },
    });

    h.ddb.put({
      ...((await h.repo.getQueuedPrompt("s1", "turn-1")) as never),
      status: "failed",
      failReason: "session_deleted",
      failedAt: "2026-01-01T00:00:00.000Z",
    });
    const failed = JSON.parse((await get(h, "/v1/sessions/s1/turns/turn-1")).body);
    expect(failed).toMatchObject({ status: "failed", stopReason: "session_deleted" });
    expect((await get(h, "/v1/sessions/s1/turns/nope")).status).toBe(404);
  });

  test("whenBusy reject is refused while prompts are queued, even when the session is idle", async () => {
    const h = buildHarness({ ids: ["turn-1", "cmd-1", "turn-2", "cmd-2"] });
    h.seedSession({ id: "s1", status: "idle" });
    await post(h, { prompt: "one", whenBusy: "queue" }, "k1");
    const res = await post(h, { prompt: "two", whenBusy: "reject" }, "k2");
    expect(res.status).toBe(409);
  });

  test("steer (the default) on a running turn is a 409 with reason steer_unsupported; nothing is stored or sent", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s1", status: "running" });
    for (const body of [{ prompt: "go" }, { prompt: "go", whenBusy: "steer" }]) {
      const res = await post(h, body, `k-${JSON.stringify(body).length}`);
      expect(res.status).toBe(409);
      expect(JSON.parse(res.body)).toMatchObject({
        reason: "steer_unsupported",
        detail: expect.stringContaining('whenBusy "queue"'),
      });
    }
    expect(h.queue.commands).toEqual([]);
    expect(await h.repo.listQueuedPrompts("s1")).toEqual([]);
  });

  test("steer on an idle session with prompts queued is a 409 too, and the queue is untouched", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s1", status: "idle" });
    await post(h, { prompt: "one", whenBusy: "queue" }, "k1");
    const before = await h.repo.listQueuedPrompts("s1");
    const res = await post(h, { prompt: "two", whenBusy: "steer" }, "k2");
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).reason).toBe("steer_unsupported");
    expect(h.queue.commands).toHaveLength(1);
    expect(await h.repo.listQueuedPrompts("s1")).toEqual(before);
  });

  test("steer on an idle session with an empty queue is 202, as before", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s1", status: "idle" });
    const res = await post(h, { prompt: "go" }, "k1");
    expect(res.status).toBe(202);
    expect(h.queue.commands).toMatchObject([{ kind: "prompt", whenBusy: "steer" }]);
  });
});

describe("POST /v1/sessions answers with the first turn's id", () => {
  test("202 { sessionId, turnId }; the first turn reads queued under that id, sent as a launch", async () => {
    const h = buildHarness({ ids: ["s9", "turn-9", "cmd-9"] });
    const res = await route(h.ctx, {
      ...req({
        method: "POST",
        path: "/v1/sessions",
        body: JSON.stringify({ prompt: "build it", repos: ["acme/app"] }),
      }),
      headers: { ...authHeader(mintToken({})), "idempotency-key": "launch-1" },
    });
    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ sessionId: "s9", turnId: "turn-9" });
    expect(h.queue.commands).toMatchObject([{ kind: "launch", turnId: "turn-9" }]);

    const turn = JSON.parse((await get(h, "/v1/sessions/s9/turns/turn-9")).body);
    expect(turn).toMatchObject({ id: "turn-9", status: "queued", sentAs: "launch" });
  });

  test("a turn read from its TURN# row carries no sentAs", async () => {
    const h = buildHarness({ ids: ["turn-1", "cmd-1"] });
    h.seedSession({ id: "s1", status: "idle" });
    await post(h, { prompt: "one", whenBusy: "steer" }, "k1");
    expect(JSON.parse((await get(h, "/v1/sessions/s1/turns/turn-1")).body)).toMatchObject({
      sentAs: "steer",
    });
    await h.repo.putTurn({
      PK: "SESSION#s1",
      SK: "TURN#turn-1",
      id: "turn-1",
      sessionId: "s1",
      prompt: "one",
      status: "running",
      stopReason: null,
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: null,
      metering: null,
    });
    const started = JSON.parse((await get(h, "/v1/sessions/s1/turns/turn-1")).body);
    expect(started.status).toBe("running");
    expect(started).not.toHaveProperty("sentAs");
  });
});

describe("GET /v1/sessions/{id}/state", () => {
  const getAs = (h: ReturnType<typeof buildHarness>, path: string, token: string) =>
    route(h.ctx, { ...req({ method: "GET", path }), headers: authHeader(token) });

  test("200 with the owner's session's status, deleted included", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s1", status: "idle", updatedAt: "2026-01-01T00:00:01.000Z" });
    h.seedSession({ id: "s2", status: "deleted" });
    expect(JSON.parse((await get(h, "/v1/sessions/s1/state")).body)).toEqual({
      id: "s1",
      status: "idle",
      updatedAt: "2026-01-01T00:00:01.000Z",
    });
    const deleted = await get(h, "/v1/sessions/s2/state");
    expect(deleted.status).toBe(200);
    expect(JSON.parse(deleted.body)).toMatchObject({ id: "s2", status: "deleted" });
    // GET /v1/sessions/{id} still hides it.
    expect((await get(h, "/v1/sessions/s2")).status).toBe(404);
  });

  test("404 for a missing session and for another user's, alike", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s1", status: "idle" });
    const missing = await get(h, "/v1/sessions/nope/state");
    const foreign = await getAs(h, "/v1/sessions/s1/state", mintToken({ sub: "user-2" }));
    expect([missing.status, foreign.status]).toEqual([404, 404]);
    expect(JSON.parse(foreign.body).type).toBe(JSON.parse(missing.body).type);
  });

  test("needs sessions:read", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s1", status: "idle" });
    const res = await getAs(h, "/v1/sessions/s1/state", mintToken({ scopes: ["sessions:write"] }));
    expect(res.status).toBe(403);
  });
});

describe("GET /v1/sessions/{id}/waits/{owner}/{repo}/{n}/state", () => {
  const SINCE = "2026-01-01T00:00:00.000Z";
  const path = (id: string) => `/v1/sessions/${id}/waits/octo/repo/7/state`;

  test("200 with where the owner's wait stands", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s1", status: "idle" });
    // The wait row as createWait writes it (this fake DynamoDB has no transactions).
    h.ddb.put({
      PK: "SESSION#s1",
      SK: waitSk("octo/repo#7"),
      sessionId: "s1",
      pr: "octo/repo#7",
      repo: "octo/repo",
      number: 7,
      source: "mcp",
      createdAt: SINCE,
      GSI1PK: "GHWAIT#octo/repo#7",
      GSI1SK: "s1",
    });
    const res = await route(h.ctx, {
      ...req({ method: "GET", path: path("s1"), query: { since: SINCE } }),
      headers: authHeader(mintToken({})),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      sessionId: "s1",
      pr: "octo/repo#7",
      sessionStatus: "idle",
      waiting: true,
      wake: null,
    });
  });

  test("400 without since, 404 for a missing session and another user's alike, 403 without sessions:read", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s1", status: "idle" });
    const at = (id: string, token: string, query: Record<string, string> = { since: SINCE }) =>
      route(h.ctx, {
        ...req({ method: "GET", path: path(id), query }),
        headers: authHeader(token),
      });
    expect((await at("s1", mintToken({}), {})).status).toBe(400);
    const missing = await at("nope", mintToken({}));
    const foreign = await at("s1", mintToken({ sub: "user-2" }));
    expect([missing.status, foreign.status]).toEqual([404, 404]);
    expect(JSON.parse(foreign.body).type).toBe(JSON.parse(missing.body).type);
    expect((await at("s1", mintToken({ scopes: ["sessions:write"] }))).status).toBe(403);
  });
});

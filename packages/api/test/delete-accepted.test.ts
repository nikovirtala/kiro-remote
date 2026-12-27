/**
 * An accepted delete over REST (task 1.4, issue 9gb0zaa7, ADR tdqj4fjt, design sections 5.1, 5.3,
 * 5.6 and 7): what the routes answer to a delete and to what comes after it, what every reader
 * says, the OpenAPI document, and a retry with the same key after the function died at each step.
 * The routes are the real router over the real Repository on the in-memory DynamoDB.
 */

import { IDEMPOTENCY_RESERVATION_MS, sessionPk } from "@nikovirtala/kiro-remote-core";
import { sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, test } from "vitest";
import { buildOpenApiDocument } from "../src/openapi.ts";
import { facadeConfig } from "./helpers.ts";
import { afterReservation, atCompletion, type Built, build, SUB } from "./retry-harness.ts";

const json = (res: { body: string }) => JSON.parse(res.body) as Record<string, unknown>;
const S1 = "/v1/sessions/s1";

/** A session that runs a turn, with a prompt waiting behind it, as in the design's first example. */
async function running(t: Built): Promise<void> {
  t.mem.put(
    sessionItem("s1", {
      status: "running",
      activeTurnId: "T1",
      repos: ["acme/app"],
      createdBy: SUB,
      GSI1PK: `USER#${SUB}`,
      eventSeq: 1,
    }),
  );
  await t.repo.putQueuedPrompt({
    sessionId: "s1",
    id: "P2",
    prompt: "later",
    sentAs: "queue",
    claimed: false,
  });
}

describe("the answers of a delete and of what comes after it", () => {
  test("a delete answers 202 at once, and the next read says `deleting: true`", async () => {
    const t = build();
    await running(t);

    const res = await t.call("DELETE", S1, "k-1");

    expect(res.status).toBe(202);
    expect(json(res)).toEqual({ sessionId: "s1", status: "deleting" });
    expect(json(await t.call("GET", S1, undefined))).toMatchObject({
      id: "s1",
      status: "running",
      activeTurnId: "T1",
      deleting: true,
    });
    expect(t.sent("delete")).toHaveLength(1);
    expect((await t.repo.getQueuedPrompt("s1", "P2"))?.status).toBe("failed");
  });

  test("a prompt after it is refused: 409, problem+json, reason session_deleting", async () => {
    const t = build();
    await running(t);
    await t.call("DELETE", S1, "k-1");

    const res = await t.call("POST", `${S1}/turns`, "k-2", { prompt: "go on", whenBusy: "queue" });

    expect(res.status).toBe(409);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(json(res)).toMatchObject({
      type: expect.stringContaining("invalid-state"),
      title: "Conflict",
      status: 409,
      reason: "session_deleting",
    });
    expect(String(json(res).detail)).toContain("being deleted");
    expect(t.sent("prompt")).toEqual([]);
    expect(await t.repo.listQueuedPrompts("s1")).toHaveLength(1);
  });

  test.each([
    ["POST", `${S1}/links`, { pr: "acme/app#7" }],
    ["POST", `${S1}/waits`, { pr: "acme/app#8" }],
    ["PATCH", `${S1}/config`, { mode: "plan" }],
    ["POST", `${S1}/cancel`, undefined],
    ["POST", `${S1}/permissions/r1`, { optionId: "allow" }],
  ] as const)("%s %s is refused with the reason session_deleting", async (method, path, body) => {
    const t = build();
    await running(t);
    await t.call("DELETE", S1, "k-1");
    const before = t.queue.sent.length;

    const res = await t.call(method, path, "k-x", body);

    expect(res.status).toBe(409);
    expect(json(res).reason).toBe("session_deleting");
    expect(t.queue.sent.length).toBe(before);
  });

  test("a second delete answers the same, an unlink and the end of a wait are accepted", async () => {
    const t = build();
    await running(t);
    const first = await t.call("DELETE", S1, "k-1");
    const marked = (await t.repo.getSession("s1"))?.deleteRequestedAt;

    const second = await t.call("DELETE", S1, "k-2");

    expect(second.status).toBe(first.status);
    expect(second.body).toBe(first.body);
    expect((await t.repo.getSession("s1"))?.deleteRequestedAt).toBe(marked);
    expect(t.sent("delete")).toHaveLength(2);
    expect((await t.call("DELETE", `${S1}/links/acme/app/7`, undefined)).status).toBe(409);
    // "not linked" is the answer for a link that was never there, the same as without the mark.
    expect(json(await t.call("DELETE", `${S1}/waits/acme/app/8`, undefined)).reason).not.toBe(
      "session_deleting",
    );
  });

  test("every reader says `deleting` only while it is being deleted: get, list, events, activity", async () => {
    const t = build();
    await running(t);
    t.mem.put(sessionItem("s2", { status: "idle", createdBy: SUB, GSI1PK: `USER#${SUB}` }));
    await t.call("DELETE", S1, "k-1");

    const get = json(await t.call("GET", S1, undefined));
    const other = json(await t.call("GET", "/v1/sessions/s2", undefined));
    const list = json(await t.call("GET", "/v1/sessions", undefined)) as {
      sessions: Array<{ id: string; deleting?: true }>;
    };
    const events = json(await t.call("GET", `${S1}/events`, undefined));
    const activity = json(await t.call("GET", `${S1}/activity`, undefined)) as {
      session: unknown;
    };
    const idleActivity = json(await t.call("GET", "/v1/sessions/s2/activity", undefined)) as {
      session: unknown;
    };

    expect(get.deleting).toBe(true);
    expect(Object.keys(other)).not.toContain("deleting");
    expect(list.sessions.find((s) => s.id === "s1")?.deleting).toBe(true);
    expect(Object.keys(list.sessions.find((s) => s.id === "s2") ?? {})).not.toContain("deleting");
    expect(events).toMatchObject({ deleting: true, turnStatus: "running" });
    expect(activity.session).toEqual({ status: "running", deleting: true });
    expect(idleActivity.session).toEqual({ status: "idle", deleting: false });
    // What a reader gets of the mark is the field, and not the time.
    for (const body of [get, list, events, activity]) {
      expect(JSON.stringify(body)).not.toMatch(/deleteRequestedAt|lastTurnId/);
    }
  });

  test("a session without the mark answers as it did: none of its answers has the new field", async () => {
    const t = build();
    t.mem.put(
      sessionItem("s1", { status: "idle", repos: ["acme/app"], createdBy: SUB, eventSeq: 0 }),
    );

    const get = json(await t.call("GET", S1, undefined));
    const list = json(await t.call("GET", "/v1/sessions", undefined));
    const events = json(await t.call("GET", `${S1}/events`, undefined));

    expect(Object.keys(get).sort()).toEqual(
      [
        "activeTurnId",
        "closesOnMerge",
        "createdAt",
        "effort",
        "eventSeq",
        "id",
        "kiroSessionId",
        "links",
        "mode",
        "model",
        "queue",
        "repos",
        "status",
        "title",
        "updatedAt",
        "waits",
      ].sort(),
    );
    expect(JSON.stringify(list)).not.toContain("deleting");
    expect(Object.keys(events).sort()).toEqual(["events", "nextCursor", "turnStatus"]);
  });
});

describe("the OpenAPI document follows", () => {
  const doc = buildOpenApiDocument(facadeConfig()) as {
    paths: Record<string, Record<string, Record<string, unknown>>>;
  };
  const text = JSON.stringify(doc);

  test("the session says `deleting` (true, optional), and so does the events page", () => {
    const session = JSON.stringify(
      ((doc.paths["/sessions/{id}"]?.get?.responses ?? {}) as Record<string, unknown>)["200"],
    );
    expect(session).toContain('"deleting":{"type":"boolean","const":true}');
    const events = JSON.stringify(
      ((doc.paths["/sessions/{id}/events"]?.get?.responses ?? {}) as Record<string, unknown>)[
        "200"
      ],
    );
    expect(events).toContain('"deleting"');
    expect(events).not.toMatch(/"required":\[[^\]]*"deleting"/);
  });

  test("session_deleting is a reason of the 409, and the delete says that it ends the running turn", () => {
    expect(text).toContain("session_deleting");
    const del = doc.paths["/sessions/{id}"]?.delete;
    expect(String(del?.description)).toMatch(/does not wait for a turn/);
    expect(String(del?.description)).toMatch(/pushed to GitHub/);
  });

  test("the activity read keeps its field, always there", () => {
    const activity = JSON.stringify(doc.paths["/sessions/{id}/activity"]);
    expect(activity).toContain('"deleting":{"type":"boolean"}');
  });
});

describe("a retry with the same key after the function died at each step", () => {
  type Point =
    "(a) before the command" | "(b) after the command" | "(c) after the mark" | "(d) after all";
  const POINTS: Point[] = [
    "(a) before the command",
    "(b) after the command",
    "(c) after the mark",
    "(d) after all",
  ];

  const isMark = (name: string, input: Record<string, unknown>) =>
    name === "UpdateCommand" &&
    JSON.stringify(input.ExpressionAttributeNames ?? {}).includes("deleteRequestedAt");
  const isFailedPrompt = (name: string, input: Record<string, unknown>) =>
    name === "TransactWriteCommand" && JSON.stringify(input).includes("QPROMPT#");

  async function dieAt(t: Built, point: Point): Promise<void> {
    const hold =
      point === "(a) before the command"
        ? t.ddb.holdNext(afterReservation())
        : point === "(b) after the command"
          ? t.ddb.holdNext(isMark)
          : point === "(c) after the mark"
            ? t.ddb.holdNext(isFailedPrompt)
            : t.ddb.holdNext(atCompletion);
    void t.call("DELETE", S1, "k-died");
    await hold.entered;
    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
  }

  /** What a delete leaves, to compare a retry with an undisturbed call. */
  const left = async (t: Built) => ({
    marked: (await t.repo.getSession("s1"))?.deleteRequestedAt !== undefined,
    prompt: (await t.repo.getQueuedPrompt("s1", "P2"))?.status,
    // One command per id: the queue drops the same command sent twice.
    commands: [...new Set(t.sent("delete").map((c) => c.commandId))].length,
  });

  test.each(POINTS)(
    "%s: one delete, the mark, the prompt failed, and the answer of an undisturbed call",
    async (point) => {
      const t = build({ dedupWindowMs: 0 });
      await running(t);
      await dieAt(t, point);

      const retry = await t.call("DELETE", S1, "k-died");

      const u = build({ dedupWindowMs: 0 });
      await running(u);
      const undisturbed = await u.call("DELETE", S1, "k-undisturbed");
      expect(retry.status).toBe(202);
      expect(retry.body).toBe(undisturbed.body);
      expect(await left(t)).toEqual(await left(u));
      expect(await left(t)).toEqual({ marked: true, prompt: "failed", commands: 1 });
      // The same key again replays the answer, and sends nothing.
      const sent = t.queue.sent.length;
      expect(await t.call("DELETE", S1, "k-died")).toEqual(retry);
      expect(t.queue.sent.length).toBe(sent);
    },
  );

  test.each(POINTS.slice(1))(
    "%s, and the bridge carried the delete out before the retry: the retry answers 202",
    async (point) => {
      const t = build({ dedupWindowMs: 0 });
      await running(t);
      await dieAt(t, point);
      // The bridge: deleted, as it writes it for a delete with no reason of its own.
      t.mem.put({
        ...(t.mem.get(sessionPk("s1"), "META") as Record<string, unknown>),
        status: "deleted",
        activeTurnId: null,
      } as never);

      const retry = await t.call("DELETE", S1, "k-died");

      expect(retry.status).toBe(202);
      expect(json(retry)).toEqual({ sessionId: "s1", status: "deleting" });
    },
  );
});

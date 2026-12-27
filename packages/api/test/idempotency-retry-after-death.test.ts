/**
 * A retry after the function died, for the calls that keep no ids on their rows: link, unlink,
 * wait, stop waiting, set config, cancel, answer permission and steer.
 *
 * Each call is ended at a point (a) before anything is written, (b) after the write and before
 * what follows it (a wait: the check of the PR is asked for after the wait is stored; the other
 * writes have nothing after them, they are one transaction with their event and their record on
 * the reservation), (c) after everything and before the result is stored. The reservation runs
 * out, the same call comes again with the same key, and what it leaves behind (rows, events,
 * commands, messages) and what it answers are compared with an undisturbed call.
 */

import {
  IDEMPOTENCY_RESERVATION_MS,
  type Principal,
  type PrWaitItem,
  sessionPk,
  steer,
} from "@nikovirtala/kiro-remote-core";
import { sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, test, vi } from "vitest";
import { fingerprintRequest, withIdempotency } from "../src/idempotency.ts";
import {
  afterReservation,
  atCompletion,
  type Built,
  build,
  normalized,
  SUB,
} from "./retry-harness.ts";

type Point = "(a) before the write" | "(b) after the write, before the check" | "(c) after all";
const A: Point = "(a) before the write";
const B: Point = "(b) after the write, before the check";
const C: Point = "(c) after all";

const PR = "acme/app#7";
const LINKS = "/v1/sessions/s1/links";
const WAITS = "/v1/sessions/s1/waits";

/** Run `start` until the function ends at `point`; the reservation then runs out. */
async function dieAt(t: Built, point: Point, start: () => Promise<unknown>): Promise<void> {
  const hold =
    point === A
      ? t.ddb.holdNext(afterReservation())
      : point === B
        ? t.holdGithub()
        : t.ddb.holdNext(atCompletion);
  void start();
  await hold.entered;
  t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
}

interface Case {
  name: string;
  points: Point[];
  /** What the caller has before the call. */
  setup?: (t: Built) => Promise<void>;
  start: (t: Built, key: string) => Promise<{ status: number; body: string }>;
  /** What the retry must leave behind that the tally does not show. */
  after?: (t: Built) => void;
}

const putPermission = (t: Built): void =>
  t.mem.put({
    PK: sessionPk("s1"),
    SK: "PERM#r1",
    requestId: "r1",
    toolCallId: "tc1",
    toolCall: {},
    options: [{ optionId: "allow" }],
    consent: null,
    status: "pending",
    answer: null,
    ttl: 9_999_999_999,
  });

const linked = async (t: Built): Promise<void> => {
  expect((await t.call("POST", LINKS, "k-setup", { pr: PR })).status).toBe(201);
};
const waiting = async (t: Built): Promise<void> => {
  expect((await t.call("POST", WAITS, "k-setup-wait", { pr: PR })).status).toBe(201);
  t.github.length = 0;
};

const CASES: Case[] = [
  {
    name: "link",
    points: [A, C],
    start: (t, k) => t.call("POST", LINKS, k, { pr: PR }),
    after: (t) => expect(t.rows("LINK#", "SESSION#s1")).toBe(1),
  },
  {
    name: "unlink",
    points: [A, C],
    setup: linked,
    start: (t, k) => t.call("DELETE", `${LINKS}/acme/app/7`, k),
    after: (t) => expect(t.rows("LINK#", "SESSION#s1")).toBe(0),
  },
  {
    name: "wait",
    points: [A, B, C],
    start: (t, k) => t.call("POST", WAITS, k, { pr: PR }),
    after: (t) => expect(t.rows("WAIT#", "SESSION#s1")).toBe(1),
  },
  {
    name: "stop waiting",
    points: [A, C],
    setup: waiting,
    start: (t, k) => t.call("DELETE", `${WAITS}/acme/app/7`, k),
    after: (t) => expect(t.rows("WAIT#", "SESSION#s1")).toBe(0),
  },
  {
    name: "set config",
    points: [A, C],
    start: (t, k) => t.call("PATCH", "/v1/sessions/s1/config", k, { mode: "plan" }),
  },
  {
    name: "cancel",
    points: [A, C],
    start: (t, k) => t.call("POST", "/v1/sessions/s1/cancel", k),
  },
  {
    name: "answer permission",
    points: [A, C],
    setup: async (t) => putPermission(t),
    start: (t, k) => t.call("POST", "/v1/sessions/s1/permissions/r1", k, { optionId: "allow" }),
  },
];

describe.each(CASES)("$name: the retry of a call that died", (c) => {
  test.each(c.points)("%s: one effect, and the answer of an undisturbed call", async (point) => {
    // A window of zero: the queue delivers every command sent, as it does after five minutes.
    const t = build({ dedupWindowMs: 0 });
    await c.setup?.(t);
    const before = t.tally();
    const start = () => c.start(t, "k-died");
    await dieAt(t, point, start);

    const retry = await start();

    const u = build({ dedupWindowMs: 0 });
    await c.setup?.(u);
    const undisturbed = await c.start(u, "k-undisturbed");

    expect(retry.status).toBe(undisturbed.status);
    expect(normalized(retry)).toBe(normalized(undisturbed));
    const mine = t.tally();
    const theirs = u.tally();
    expect(mine).toEqual(theirs);
    expect(mine).not.toEqual(before);
    // Every command sent is the same command: the queue drops a second one it sees within five
    // minutes, and the bridge drops one it sees after that.
    expect(new Set(t.queue.sent.map((m) => m.commandId)).size).toBeLessThanOrEqual(1);
    c.after?.(t);
    // The reservation is gone and the result stands.
    expect(t.reservation("k-died")).toBeUndefined();
    expect(t.result("k-died")).toBeDefined();
    // The same key again replays the result (no second run).
    const sentBefore = t.queue.sent.length;
    const again = await start();
    expect(again).toEqual(retry);
    expect(t.queue.sent.length).toBe(sentBefore);
  });
});

describe("steer: the retry of a call that died", () => {
  const principal: Principal = { sub: SUB, clientId: "c", scopes: ["sessions:write"] };
  const run = (t: Built, key: string) =>
    withIdempotency(
      t.repo,
      SUB,
      key,
      fingerprintRequest("TEST", "steer", { sessionId: "s1", content: "go on" }),
      async (r) => {
        await steer(t.service, principal, "s1", "go on", r);
        return { status: 202, headers: {}, body: "{}" };
      },
      { ids: 1, newId: t.service.newId },
    );

  test.each([A, C])("%s: one steer command id", async (point) => {
    const t = build({ dedupWindowMs: 0 });
    await dieAt(t, point, () => run(t, "k-steer"));
    const ids = t.reservation("k-steer")?.ids ?? [];
    expect(ids).toHaveLength(1);

    expect((await run(t, "k-steer")).status).toBe(202);

    const u = build({ dedupWindowMs: 0 });
    await run(u, "k-undisturbed");
    expect(t.tally()).toEqual(u.tally());
    expect(t.sent("steer").every((c) => c.commandId === ids[0])).toBe(true);
    expect(t.sent("steer").length).toBe(point === A ? 1 : 2);
  });
});

describe("someone else changes the row between the death and the retry", () => {
  test("link (c): a webhook has updated the link; the retry answers what the call answered", async () => {
    const t = build();
    const start = () => t.call("POST", LINKS, "k-l", { pr: PR });
    await dieAt(t, C, start);
    await t.repo.updateLinkState("acme/app#7", { prState: "merged", headSha: "abc" });

    const retry = await start();
    expect(retry.status).toBe(201);
    expect(JSON.parse(retry.body)).toMatchObject({ pr: PR, prState: "unknown", headSha: null });
    expect(t.feed("link.added")).toBe(1);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
  });

  test("link (c): another caller unlinked it and linked it to another session; the retry does not touch it", async () => {
    const t = build();
    t.mem.put(sessionItem("s2", { repos: ["acme/app"], createdBy: SUB }));
    const start = () => t.call("POST", LINKS, "k-l", { pr: PR });
    await dieAt(t, C, start);
    expect((await t.call("DELETE", `${LINKS}/acme/app/7`, "k-other-unlink")).status).toBe(204);
    expect((await t.call("POST", "/v1/sessions/s2/links", "k-other-link", { pr: PR })).status).toBe(
      201,
    );

    const retry = await start();
    expect(retry.status).toBe(201);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(0);
    expect(t.rows("LINK#", "SESSION#s2")).toBe(1);
    expect(t.feed("link.added")).toBe(2);
    expect(t.feed("link.removed")).toBe(1);
  });

  test("link (a): another caller linked the same PR to this session; the retry finds it and answers 200", async () => {
    const t = build();
    const start = () => t.call("POST", LINKS, "k-l", { pr: PR });
    await dieAt(t, A, start);
    expect((await t.call("POST", LINKS, "k-other", { pr: PR })).status).toBe(201);

    // The call that died never wrote: an undisturbed call that came now answers the same.
    const retry = await start();
    expect(retry.status).toBe(200);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
    expect(t.feed("link.added")).toBe(1);
  });

  test("link (a): another caller linked the PR to another session; the retry is refused as before", async () => {
    const t = build();
    t.mem.put(sessionItem("s2", { repos: ["acme/app"], createdBy: SUB }));
    const start = () => t.call("POST", LINKS, "k-l", { pr: PR });
    await dieAt(t, A, start);
    await t.call("POST", "/v1/sessions/s2/links", "k-other", { pr: PR });

    const retry = await start();
    expect(retry.status).toBe(409);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(0);
    // The failed call gave its key up: the next try with it runs again.
    expect(t.reservation("k-l")).toBeUndefined();
  });

  test("unlink (a): another caller unlinked it; the call never wrote, so the retry says not linked", async () => {
    const t = build();
    await linked(t);
    const start = () => t.call("DELETE", `${LINKS}/acme/app/7`, "k-u");
    await dieAt(t, A, start);
    expect((await t.call("DELETE", `${LINKS}/acme/app/7`, "k-other")).status).toBe(204);

    const retry = await start();
    expect(retry.status).toBe(409);
    expect(t.feed("link.removed")).toBe(1);
  });

  test("unlink (c): another caller linked the PR again; the retry answers 204 and leaves the new link", async () => {
    const t = build();
    await linked(t);
    const start = () => t.call("DELETE", `${LINKS}/acme/app/7`, "k-u");
    await dieAt(t, C, start);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(0);
    expect((await t.call("POST", LINKS, "k-other", { pr: PR })).status).toBe(201);

    const retry = await start();
    expect(retry.status).toBe(204);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
    expect(t.feed("link.removed")).toBe(1);
  });

  test("wait (b): the PR merged and the wait fired; the retry answers 201 and registers no second wait", async () => {
    const t = build();
    const start = () => t.call("POST", WAITS, "k-w", { pr: PR });
    await dieAt(t, B, start);
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(1);
    // What a webhook or the sweep does to a wait that fires: it removes the row.
    expect(
      await t.repo.deleteWait("s1", "acme/app#7", { reason: "stopped", source: "webhook" }),
    ).toBe(true);

    const retry = await start();
    expect(retry.status).toBe(201);
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(0);
    expect(t.feed("wait.registered")).toBe(1);
    // The check of the PR is asked for (it may never have been); a wait that is gone ignores it.
    expect(t.github.map((m) => m.kind)).toEqual(["wait_check"]);
  });

  test("wait (a): another caller registered the wait; the retry answers 200", async () => {
    const t = build();
    const start = () => t.call("POST", WAITS, "k-w", { pr: PR });
    await dieAt(t, A, start);
    expect((await t.call("POST", WAITS, "k-other", { pr: PR })).status).toBe(201);
    const retry = await start();
    expect(retry.status).toBe(200);
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(1);
    expect(t.feed("wait.registered")).toBe(1);
  });

  test("stop waiting (a): another caller stopped it; the retry says not waiting", async () => {
    const t = build();
    await waiting(t);
    const start = () => t.call("DELETE", `${WAITS}/acme/app/7`, "k-s");
    await dieAt(t, A, start);
    expect((await t.call("DELETE", `${WAITS}/acme/app/7`, "k-other")).status).toBe(204);
    const retry = await start();
    expect(retry.status).toBe(409);
    expect(t.feed("wait.removed")).toBe(1);
  });

  test("stop waiting (c): another caller registered the wait again; the retry answers 204 and leaves it", async () => {
    const t = build();
    await waiting(t);
    const start = () => t.call("DELETE", `${WAITS}/acme/app/7`, "k-s");
    await dieAt(t, C, start);
    expect((await t.call("POST", WAITS, "k-other", { pr: PR })).status).toBe(201);
    const retry = await start();
    expect(retry.status).toBe(204);
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(1);
    expect(t.feed("wait.removed")).toBe(1);
  });

  test("stop waiting (a): a wait that fired meanwhile is not called stopped by this call", async () => {
    const t = build();
    await waiting(t);
    const start = () => t.call("DELETE", `${WAITS}/acme/app/7`, "k-s");
    await dieAt(t, A, start);
    const gone = (await t.repo.getWait("s1", "acme/app#7")) as PrWaitItem;
    expect(gone).not.toBeNull();
    await t.repo.deleteWait("s1", "acme/app#7", { reason: "stopped", source: "webhook" });
    expect((await start()).status).toBe(409);
  });
});

describe("a write that finds its key taken over", () => {
  test("a late first call writes nothing and is told to send the key again", async () => {
    const t = build();
    // The first call is held at its write; its reservation runs out and a retry takes the key.
    const start = () => t.call("POST", WAITS, "k-late", { pr: PR });
    const hold = t.holdGithub();
    const late = start();
    await hold.entered;
    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    expect((await start()).status).toBe(201);
    hold.release();
    await late;
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(1);
    expect(t.feed("wait.registered")).toBe(1);
  });

  test("the call that lost its key answers 409 idempotency-key-in-progress with Retry-After", async () => {
    const t = build();
    const start = () => t.call("POST", LINKS, "k-late-link", { pr: PR });
    // The first call is held at the transaction of its write; its reservation runs out, and a
    // retry takes the key and is held at its own write.
    const firstHold = t.ddb.holdNext((name) => name === "TransactWriteCommand");
    const late = start();
    await firstHold.entered;
    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    const retryHold = t.ddb.holdNext((name) => name === "TransactWriteCommand");
    const retry = start();
    await retryHold.entered;

    // The late call's write finds the reservation under another owner: it writes nothing.
    firstHold.release();
    const res = await late;
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      type: expect.stringContaining("idempotency-key-in-progress"),
      reason: "idempotency-key-in-progress",
    });
    expect(res.headers["retry-after"] ?? res.headers["Retry-After"]).toBeDefined();
    expect(t.rows("LINK#", "SESSION#s1")).toBe(0);

    retryHold.release();
    expect((await retry).status).toBe(201);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
    expect(t.feed("link.added")).toBe(1);
  });

  test("the record on the reservation needs the call's token", async () => {
    const t = build();
    await t.repo.reserveIdempotency(SUB, "k-tok", { owner: "mine", fingerprint: "f", ids: [] });
    await expect(
      t.repo.createLink({
        repo: "acme/app",
        number: 9,
        sessionId: "s1",
        linkedBy: "manual",
        prState: "unknown",
        headSha: null,
        mark: { hold: { sub: SUB, key: "k-tok", owner: "someone-else" }, effect: { kind: "link" } },
      }),
    ).rejects.toMatchObject({ name: "IdempotencyKeyLostError" });
    expect(t.rows("LINK#", "SESSION#s1")).toBe(0);
    expect(t.feed("link.added")).toBe(0);
    // With its own token the write and the record are one.
    await t.repo.createLink({
      repo: "acme/app",
      number: 9,
      sessionId: "s1",
      linkedBy: "manual",
      prState: "unknown",
      headSha: null,
      mark: { hold: { sub: SUB, key: "k-tok", owner: "mine" }, effect: { kind: "link" } },
    });
    expect(t.reservation("k-tok")?.effect).toEqual({ kind: "link" });
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
  });

  test("a transaction cancelled by a write to the reservation is tried again", async () => {
    const t = build();
    await t.repo.reserveIdempotency(SUB, "k-busy", { owner: "mine", fingerprint: "f", ids: [] });
    t.mem.failNext.set(
      "TransactWriteCommand",
      Object.assign(new Error("cancelled"), {
        name: "TransactionCanceledException",
        CancellationReasons: [
          { Code: "None" },
          { Code: "None" },
          { Code: "TransactionConflict" },
          { Code: "None" },
          { Code: "None" },
        ],
      }),
    );
    await t.repo.createLink({
      repo: "acme/app",
      number: 9,
      sessionId: "s1",
      linkedBy: "manual",
      prState: "unknown",
      headSha: null,
      mark: { hold: { sub: SUB, key: "k-busy", owner: "mine" }, effect: { kind: "link" } },
    });
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
    expect(t.feed("link.added")).toBe(1);
  });
});

describe("a conflict on the reservation that never ends", () => {
  test("is tried 12 times in all, by the feed's one loop, and then thrown", async () => {
    const t = build();
    await t.repo.reserveIdempotency(SUB, "k-stuck", { owner: "mine", fingerprint: "f", ids: [] });
    let transactions = 0;
    const send = t.mem.send.bind(t.mem);
    t.mem.send = (async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === "TransactWriteCommand") {
        transactions++;
        throw Object.assign(new Error("cancelled"), {
          name: "TransactionCanceledException",
          CancellationReasons: [
            { Code: "None" },
            { Code: "None" },
            { Code: "TransactionConflict" },
            { Code: "None" },
            { Code: "None" },
          ],
        });
      }
      return send(cmd as never);
    }) as typeof t.mem.send;
    const pauses: number[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      pauses.push(ms ?? 0);
      fn();
      return 0;
    }) as never);
    try {
      await expect(
        t.repo.createLink({
          repo: "acme/app",
          number: 10,
          sessionId: "s1",
          linkedBy: "manual",
          prState: "unknown",
          headSha: null,
          mark: { hold: { sub: SUB, key: "k-stuck", owner: "mine" }, effect: { kind: "link" } },
        }),
      ).rejects.toMatchObject({ name: "TransactionCanceledException" });
    } finally {
      vi.restoreAllMocks();
    }
    // One loop, not one inside another (48 before): 12 transactions and 11 pauses of at most
    // 640 ms, under 5 seconds in all.
    expect(transactions).toBe(12);
    expect(pauses).toHaveLength(11);
    expect(pauses.reduce((a, b) => a + b, 0)).toBeLessThan(5_000);
  });
});

describe("the same calls without a key behave as before", () => {
  test("unlink and stop waiting twice: the second says not linked, not waiting", async () => {
    const t = build();
    await linked(t);
    expect((await t.call("DELETE", `${LINKS}/acme/app/7`, undefined)).status).toBe(204);
    expect((await t.call("DELETE", `${LINKS}/acme/app/7`, undefined)).status).toBe(409);
    await waiting(t);
    expect((await t.call("DELETE", `${WAITS}/acme/app/7`, undefined)).status).toBe(204);
    expect((await t.call("DELETE", `${WAITS}/acme/app/7`, undefined)).status).toBe(409);
    expect(t.mem.items().filter((i) => i.SK === "R")).toEqual([]);
  });

  test("set config twice: two commands with two ids", async () => {
    const t = build();
    await t.call("PATCH", "/v1/sessions/s1/config", undefined, { mode: "plan" });
    await t.call("PATCH", "/v1/sessions/s1/config", undefined, { mode: "plan" });
    const ids = t.sent("setConfig").map((c) => c.commandId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  test("link twice answers 201, then 200; a missing key is still refused where it is required", async () => {
    const t = build();
    await t.call("POST", LINKS, "k-1", { pr: PR });
    expect((await t.call("POST", LINKS, "k-2", { pr: PR })).status).toBe(200);
    expect((await t.call("POST", LINKS, undefined, { pr: PR })).status).toBe(400);
    expect((await t.call("POST", "/v1/sessions/s1/cancel", undefined)).status).toBe(400);
  });
});

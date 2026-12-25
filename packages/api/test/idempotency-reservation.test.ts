/**
 * A call takes its idempotency key before it runs. Over the REST routes, on the in-memory
 * DynamoDB (which understands the conditions and the transaction the reservation uses; the
 * emulator test is the proof for DynamoDB itself):
 *
 *  - two overlapping calls with one key have one effect, counted in commands the queue delivers
 *    and rows in the table, for launch, prompt, delete, link, unlink, wait and stop waiting;
 *  - a call that died at (a) before anything was written, (b) after the rows and before the
 *    command, (c) after the command and before its result was stored, is finished by the retry
 *    under the same ids: one session, one prompt row, one turn;
 *  - a retry that finds the reservation run out takes it over once, and the late owner's result
 *    does not replace the one that took over;
 *  - a second caller that waits long enough is told the first is still running (409).
 */

import {
  type Command,
  IDEMPOTENCY_RESERVATION_MS,
  IDEMPOTENCY_TTL_MS,
  type IdempotencyReservationItem,
  Repository,
} from "@nikovirtala/kiro-remote-core";
import {
  DedupQueue,
  HoldableDdb,
  MemoryDdb,
  MemoryS3,
  notIdempotency,
  sessionItem,
  touchesIdempotency,
} from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, test } from "vitest";
import type { HttpResponse } from "../src/http.ts";
import { withIdempotency } from "../src/idempotency.ts";
import { route } from "../src/router.ts";
import { authHeader, buildHarness, mintToken } from "./helpers.ts";

const SUB = "user-1";

/** Holds the call at its first command after it took the key. */
function afterReservation() {
  let reserved = false;
  return (name: string, input: Record<string, unknown>): boolean => {
    if (name === "UpdateCommand" && touchesIdempotency(name, input)) {
      reserved = true;
    }
    return reserved && notIdempotency(name, input);
  };
}

/** The transaction that stores the result and releases the reservation. */
const atCompletion = (name: string, input: Record<string, unknown>): boolean =>
  name === "TransactWriteCommand" && touchesIdempotency(name, input);

function build(options: { dedupWindowMs?: number } = {}) {
  const clock = { t: Date.now() };
  const now = () => clock.t;
  const mem = new MemoryDdb();
  const ddb = new HoldableDdb(mem);
  const repo = new Repository({
    ddb: ddb as never,
    s3: new MemoryS3() as never,
    tableName: "t",
    bucketName: "b",
    now,
  });
  const queue = new DedupQueue(now, options.dedupWindowMs);
  const github: unknown[] = [];
  const state = {
    onSleep: async (): Promise<void> => {},
    failNextEnqueue: false,
  };
  const realEnqueue = queue.enqueue.bind(queue);
  queue.enqueue = async (c: object) => {
    if (state.failNextEnqueue) {
      state.failNextEnqueue = false;
      throw new Error("the command queue is down");
    }
    return realEnqueue(c);
  };
  const h = buildHarness({ now, github: { autoCloseOnMerge: "off" } });
  const service = {
    ...h.ctx.service,
    repo,
    queue,
    now,
    githubQueue: { send: async (m: unknown) => void github.push(m) },
    sleep: () => state.onSleep(),
  };
  const ctx = { ...h.ctx, repo, service };

  mem.put(sessionItem("s1", { status: "idle", repos: ["acme/app"], createdBy: SUB }));

  const call = (method: string, path: string, key: string, body?: unknown): Promise<HttpResponse> =>
    route(ctx, {
      method,
      path,
      query: {},
      params: {},
      host: "kiro.example.com",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { ...authHeader(mintToken({})), "idempotency-key": key },
    });

  const rows = (sk: string, pk = ""): number =>
    mem.items().filter((i) => String(i.SK).startsWith(sk) && String(i.PK).startsWith(pk)).length;
  const sessions = (): number =>
    mem.items().filter((i) => i.SK === "META" && String(i.PK).startsWith("SESSION#")).length;
  const delivered = (kind: string): Command[] =>
    queue.delivered.filter((c) => c.kind === kind) as unknown as Command[];
  const reservation = (key: string) =>
    mem.get(`IDEMP#${SUB}#${key}`, "R") as unknown as IdempotencyReservationItem | undefined;
  const result = (key: string) => mem.get(`IDEMP#${SUB}#${key}`, "A");

  return {
    clock,
    mem,
    ddb,
    repo,
    queue,
    github,
    state,
    ctx,
    call,
    rows,
    sessions,
    delivered,
    reservation,
    result,
  };
}
type Built = ReturnType<typeof build>;

const macrotask = () => new Promise<void>((r) => setTimeout(r, 1));

/**
 * Start `start` twice with the first held open at its first command after it took the key. The
 * second call finds the key taken. When it waits (it sleeps between looks) the first is let go,
 * so a waiting second caller gets the first's result; a second call that does not wait runs
 * beside the first, which is what the old code did.
 */
async function overlapping(t: Built, start: () => Promise<HttpResponse>) {
  // The routes under test touch the table first for the key, then for their own work: the first
  // command that is not the key's is the call's own.
  const hold = t.ddb.holdNext(notIdempotency);
  const first = start();
  await hold.entered;
  t.state.onSleep = async () => {
    hold.release();
    await first;
  };
  const second = start();
  await Promise.race([second.catch(() => undefined), new Promise((r) => setTimeout(r, 50))]);
  hold.release();
  return Promise.all([first, second]);
}

const bothSame = (a: HttpResponse, b: HttpResponse, status: number) => {
  expect([a.status, b.status]).toEqual([status, status]);
  expect(b.body).toBe(a.body);
};

describe("two overlapping calls with one key have one effect (REST)", () => {
  test("launch", async () => {
    const t = build();
    const before = { sessions: t.sessions(), prompts: t.rows("QPROMPT#") };
    const [a, b] = await overlapping(t, () =>
      t.call("POST", "/v1/sessions", "k-launch", { prompt: "hi", repos: ["acme/app"] }),
    );
    bothSame(a, b, 202);
    expect(t.delivered("launch")).toHaveLength(1);
    expect(t.sessions() - before.sessions).toBe(1);
    expect(t.rows("QPROMPT#") - before.prompts).toBe(1);
  });

  test("prompt", async () => {
    const t = build();
    const [a, b] = await overlapping(t, () =>
      t.call("POST", "/v1/sessions/s1/turns", "k-prompt", { prompt: "hi", whenBusy: "steer" }),
    );
    bothSame(a, b, 202);
    expect(t.delivered("prompt")).toHaveLength(1);
    expect(t.rows("QPROMPT#")).toBe(1);
  });

  test("delete", async () => {
    const t = build();
    const [a, b] = await overlapping(t, () => t.call("DELETE", "/v1/sessions/s1", "k-delete"));
    bothSame(a, b, 202);
    expect(t.delivered("delete")).toHaveLength(1);
  });

  test("link", async () => {
    const t = build();
    const [a, b] = await overlapping(t, () =>
      t.call("POST", "/v1/sessions/s1/links", "k-link", { pr: "acme/app#7" }),
    );
    bothSame(a, b, 201);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
  });

  test("unlink", async () => {
    const t = build();
    await t.call("POST", "/v1/sessions/s1/links", "k-link-setup", { pr: "acme/app#7" });
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
    const [a, b] = await overlapping(t, () =>
      t.call("DELETE", "/v1/sessions/s1/links/acme/app/7", "k-unlink"),
    );
    // Without the reservation the second answers "not linked" (409) to a call that worked.
    bothSame(a, b, 204);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(0);
  });

  test("wait", async () => {
    const t = build();
    const [a, b] = await overlapping(t, () =>
      t.call("POST", "/v1/sessions/s1/waits", "k-wait", { pr: "acme/app#7" }),
    );
    bothSame(a, b, 201);
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(1);
    expect(t.github).toHaveLength(1);
  });

  test("stop waiting", async () => {
    const t = build();
    await t.call("POST", "/v1/sessions/s1/waits", "k-wait-setup", { pr: "acme/app#7" });
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(1);
    const [a, b] = await overlapping(t, () =>
      t.call("DELETE", "/v1/sessions/s1/waits/acme/app/7", "k-unwait"),
    );
    bothSame(a, b, 204);
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(0);
  });
});

describe("a call that died is finished by its retry, with one effect", () => {
  const dies = {
    "(a) before anything was written": () => afterReservation(),
    "(b) after the rows, before the command": undefined,
    "(c) after the command, before the result": () => atCompletion,
  } as const;
  type Point = keyof typeof dies;
  const points = Object.keys(dies) as Point[];

  /** Run the call until it dies at `point`: it stops there and never goes on. */
  async function dieAt(t: Built, point: Point, start: () => Promise<HttpResponse>) {
    const hold = point.startsWith("(b)")
      ? t.queue.holdNext()
      : t.ddb.holdNext((dies[point] as () => (n: string, i: Record<string, unknown>) => boolean)());
    void start();
    await hold.entered;
    // The function is gone: the reservation is all that is left. It runs out.
    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
  }

  describe.each(points)("prompt, died %s", (point) => {
    test("one prompt row, one command, one turn id", async () => {
      const t = build();
      const start = () =>
        t.call("POST", "/v1/sessions/s1/turns", "k-p", { prompt: "hi", whenBusy: "steer" });
      await dieAt(t, point, start);
      const ids = t.reservation("k-p")?.ids ?? [];
      expect(ids).toHaveLength(2);

      const retry = await start();
      expect(retry.status).toBe(202);
      expect(JSON.parse(retry.body).id).toBe(ids[0]);
      expect(t.rows("QPROMPT#")).toBe(1);
      // The same command twice is one message on the queue (the queue drops a body it saw in
      // the last five minutes), and the bridge drops it after that (bridge/test).
      expect(t.delivered("prompt")).toHaveLength(1);
      expect(t.queue.sent.every((c) => c.commandId === ids[1] && c.turnId === ids[0])).toBe(true);
      expect(t.reservation("k-p")).toBeUndefined();
      expect(t.result("k-p")).toBeDefined();
    });
  });

  describe.each(points)("launch, died %s", (point) => {
    test("one session, one first turn, one command", async () => {
      const t = build();
      const start = () =>
        t.call("POST", "/v1/sessions", "k-l", { prompt: "hi", repos: ["acme/app"] });
      const before = t.sessions();
      await dieAt(t, point, start);
      const ids = t.reservation("k-l")?.ids ?? [];
      expect(ids).toHaveLength(3);

      const retry = await start();
      expect(retry.status).toBe(202);
      expect(JSON.parse(retry.body)).toEqual({ sessionId: ids[0], turnId: ids[1] });
      expect(t.sessions() - before).toBe(1);
      expect(t.rows("QPROMPT#")).toBe(1);
      expect(t.delivered("launch")).toHaveLength(1);
      expect(t.queue.sent.every((c) => c.commandId === ids[2])).toBe(true);
    });
  });

  describe.each(points)("delete, died %s", (point) => {
    test("one delete command", async () => {
      const t = build();
      const start = () => t.call("DELETE", "/v1/sessions/s1", "k-d");
      await dieAt(t, point, start);
      const retry = await start();
      expect(retry.status).toBe(202);
      expect(t.delivered("delete")).toHaveLength(1);
    });
  });

  test("a delete the bridge already carried out is not answered 'not found' to its retry", async () => {
    const t = build();
    const start = () => t.call("DELETE", "/v1/sessions/s1", "k-d2");
    await dieAt(t, "(c) after the command, before the result", start);
    // The bridge got the command and deleted the session.
    t.mem.put({ ...sessionItem("s1", { createdBy: SUB, status: "deleted" }) });
    const retry = await start();
    expect(retry.status).toBe(202);
    expect(t.queue.sent.filter((c) => c.kind === "delete")).toHaveLength(1);
    // Without a recovered run the same answer stays 404.
    const other = await t.call("DELETE", "/v1/sessions/s1", "k-d3");
    expect(other.status).toBe(404);
  });

  test("a launch's own session is not counted against the limit of 10 by its retry", async () => {
    const t = build();
    for (let i = 0; i < 9; i++) {
      t.mem.put(
        sessionItem(`full-${i}`, {
          status: "running",
          createdBy: SUB,
          GSI1PK: `USER#${SUB}`,
          GSI1SK: `2024-01-01T00:00:0${i}.000Z`,
        }),
      );
    }
    const start = () =>
      t.call("POST", "/v1/sessions", "k-lim", { prompt: "hi", repos: ["acme/app"] });
    await dieAt(t, "(b) after the rows, before the command", start);
    // Ten sessions now: nine and the one the dead call made. A new launch is refused...
    const refused = await t.call("POST", "/v1/sessions", "k-lim-2", {
      prompt: "other",
      repos: ["acme/app"],
    });
    expect(refused.status).toBe(429);
    // ...and the retry of the dead one goes on.
    expect((await start()).status).toBe(202);
    expect(t.delivered("launch")).toHaveLength(1);
  });

  test("a prompt of the dead call does not make its own retry 'busy'", async () => {
    const t = build();
    const start = () =>
      t.call("POST", "/v1/sessions/s1/turns", "k-busy", { prompt: "hi", whenBusy: "reject" });
    await dieAt(t, "(b) after the rows, before the command", start);
    expect(t.rows("QPROMPT#")).toBe(1);
    // Another prompt with another key sees the stored one and is refused: it is busy.
    const other = await t.call("POST", "/v1/sessions/s1/turns", "k-busy-2", {
      prompt: "x",
      whenBusy: "reject",
    });
    expect(other.status).toBe(409);
    // The retry is not refused by its own row.
    expect((await start()).status).toBe(202);
    expect(t.delivered("prompt")).toHaveLength(1);
  });

  test("a prompt whose command could not be sent was an error: its key is released and the retry has new ids", async () => {
    const t = build();
    const start = () =>
      t.call("POST", "/v1/sessions/s1/turns", "k-fail", { prompt: "hi", whenBusy: "steer" });
    t.state.failNextEnqueue = true;
    const failed = await start();
    expect(failed.status).toBe(500);
    expect(t.reservation("k-fail")).toBeUndefined();
    const firstRow = t.mem.items().find((i) => String(i.SK).startsWith("QPROMPT#"));
    expect(firstRow?.status).toBe("failed");

    const retry = await start();
    expect(retry.status).toBe(202);
    expect(JSON.parse(retry.body).id).not.toBe(firstRow?.id);
    expect(t.delivered("prompt")).toHaveLength(1);
    expect(t.rows("QPROMPT#")).toBe(2);
  });
});

describe("the ids of a dead call are kept as long as a result", () => {
  /** What DynamoDB does some time after an item's ttl: it removes it. */
  const sweepExpired = (t: Built) => {
    for (const item of t.mem.items()) {
      if (typeof item.ttl === "number" && item.ttl * 1000 <= t.clock.t) {
        t.mem.store.delete(`${String(item.PK)}\u0000${String(item.SK)}`);
      }
    }
  };

  test("the reservation lives for as long as a stored result", async () => {
    const t = build();
    await t.repo.reserveIdempotency(SUB, "k", { owner: "a", fingerprint: "f", ids: ["1"] });
    expect((t.reservation("k")?.ttl as number) * 1000 - t.clock.t).toBeGreaterThanOrEqual(
      IDEMPOTENCY_TTL_MS - 1000,
    );
  });

  test("a call that died after its command was sent has one effect when its retry comes ten minutes later", async () => {
    const t = build();
    const start = () =>
      t.call("POST", "/v1/sessions/s1/turns", "k-late-retry", { prompt: "hi", whenBusy: "steer" });
    const hold = t.ddb.holdNext(atCompletion);
    void start();
    await hold.entered;
    const ids = t.reservation("k-late-retry")?.ids ?? [];
    expect(ids).toHaveLength(2);

    // Past the queue's deduplication, and past any ttl DynamoDB would act on within the day.
    t.clock.t += 10 * 60 * 1000;
    sweepExpired(t);
    const retry = await start();
    expect(retry.status).toBe(202);
    expect(JSON.parse(retry.body).id).toBe(ids[0]);
    expect(t.rows("QPROMPT#")).toBe(1);
    // The queue delivers the command again (its window is over); it is the same command, which the
    // bridge drops (bridge/test/duplicate-command.test.ts).
    expect(t.queue.sent.every((c) => c.turnId === ids[0] && c.commandId === ids[1])).toBe(true);
  });

  test("a call that succeeds or fails leaves no reservation behind", async () => {
    const t = build();
    await t.call("POST", "/v1/sessions/s1/links", "k-ok", { pr: "acme/app#7" });
    await t.call("POST", "/v1/sessions/nope/turns", "k-bad", { prompt: "x", whenBusy: "steer" });
    expect(t.mem.items().filter((i) => i.SK === "R")).toEqual([]);
  });
});

describe("taking over a reservation that ran out", () => {
  test("two retries find it run out and one gets it", async () => {
    const t = build();
    const fp = "fp";
    const first = await t.repo.reserveIdempotency(SUB, "k", {
      owner: "dead",
      fingerprint: fp,
      ids: ["a", "b"],
    });
    expect(first).toMatchObject({ outcome: "reserved", recovered: false });
    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    const got = await Promise.all(
      ["x", "y"].map((owner) =>
        t.repo.reserveIdempotency(SUB, "k", { owner, fingerprint: fp, ids: ["new", "new"] }),
      ),
    );
    expect(got.filter((g) => g.outcome === "reserved")).toHaveLength(1);
    expect(got.filter((g) => g.outcome === "held")).toHaveLength(1);
    // The winner keeps the dead call's ids, not the ones it brought.
    expect(got.find((g) => g.outcome === "reserved")).toMatchObject({
      ids: ["a", "b"],
      recovered: true,
    });
  });

  test("an open reservation is not taken, and a different request is refused against it", async () => {
    const t = build();
    await t.repo.reserveIdempotency(SUB, "k", { owner: "o1", fingerprint: "fp", ids: [] });
    expect(
      await t.repo.reserveIdempotency(SUB, "k", { owner: "o2", fingerprint: "fp", ids: [] }),
    ).toEqual({ outcome: "held" });
    expect(
      await t.repo.reserveIdempotency(SUB, "k", { owner: "o2", fingerprint: "other", ids: [] }),
    ).toEqual({ outcome: "mismatch" });
    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    expect(
      await t.repo.reserveIdempotency(SUB, "k", { owner: "o2", fingerprint: "other", ids: [] }),
    ).toEqual({ outcome: "mismatch" });
  });

  test("a key whose holder is storing its result right now is held, not an error", async () => {
    const t = build();
    t.mem.failNext.set(
      "UpdateCommand",
      Object.assign(new Error("Transaction is ongoing for the item"), {
        name: "TransactionConflictException",
      }),
    );
    expect(
      await t.repo.reserveIdempotency(SUB, "k", { owner: "o", fingerprint: "fp", ids: [] }),
    ).toEqual({ outcome: "held" });
  });

  test("two concurrent retries over REST run the call once", async () => {
    const t = build();
    const start = () =>
      t.call("POST", "/v1/sessions/s1/turns", "k-race", { prompt: "hi", whenBusy: "steer" });
    const hold = t.queue.holdNext();
    void start();
    await hold.entered;
    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    t.state.onSleep = macrotask;
    const [a, b] = await Promise.all([start(), start()]);
    bothSame(a, b, 202);
    expect(t.rows("QPROMPT#")).toBe(1);
    expect(t.delivered("prompt")).toHaveLength(1);
  });

  test("the late owner does not replace the result of the call that took over", async () => {
    const t = build();
    const start = () =>
      t.call("POST", "/v1/sessions/s1/turns", "k-late", { prompt: "hi", whenBusy: "steer" });
    const hold = t.ddb.holdNext(atCompletion);
    const late = start();
    await hold.entered;
    const ids = t.reservation("k-late")?.ids ?? [];

    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    const second = await start();
    expect(second.status).toBe(202);
    const stored = JSON.stringify(t.result("k-late")?.response);

    // The first call wakes up after its reservation was taken over.
    hold.release();
    const lateResponse = await late;
    expect(JSON.stringify(t.result("k-late")?.response)).toBe(stored);
    expect(lateResponse.body).toBe(second.body);
    expect(JSON.parse(second.body).id).toBe(ids[0]);
    expect(t.reservation("k-late")).toBeUndefined();
    expect(t.rows("QPROMPT#")).toBe(1);
  });

  test("storing the result needs the owner's token", async () => {
    const t = build();
    await t.repo.reserveIdempotency(SUB, "k", { owner: "mine", fingerprint: "fp", ids: [] });
    expect(await t.repo.completeIdempotency(SUB, "k", "not-mine", { status: 202 }, "fp")).toBe(
      false,
    );
    expect(t.result("k")).toBeUndefined();
    expect(await t.repo.releaseIdempotency(SUB, "k", "not-mine")).toBe(false);
    expect(t.reservation("k")).toBeDefined();
    expect(await t.repo.completeIdempotency(SUB, "k", "mine", { status: 202 }, "fp")).toBe(true);
    expect(t.reservation("k")).toBeUndefined();
    expect(t.result("k")?.fingerprint).toBe("fp");
  });
});

describe("a second caller while the first still runs", () => {
  test("is told so with its own reason (409 problem+json), and can send the same key again", async () => {
    const t = build();
    const start = () =>
      t.call("POST", "/v1/sessions/s1/turns", "k-run", { prompt: "hi", whenBusy: "steer" });
    const hold = t.ddb.holdNext(afterReservation());
    const first = start();
    await hold.entered;

    // Looks every poll and never sees a result.
    let looks = 0;
    t.state.onSleep = async () => void looks++;
    const refused = await start();
    expect(refused.status).toBe(409);
    expect(refused.headers["content-type"]).toBe("application/problem+json");
    expect(refused.headers["retry-after"]).toBeDefined();
    const problem = JSON.parse(refused.body);
    expect(problem.type).toMatch(/\/idempotency-key-in-progress$/);
    expect(problem.reason).toBe("idempotency-key-in-progress");
    expect(problem.detail).toMatch(/still running/);
    expect(problem.detail).toMatch(/same key/);
    expect(looks).toBeGreaterThan(0);
    expect(t.delivered("prompt")).toHaveLength(0);

    hold.release();
    const firstResponse = await first;
    const again = await start();
    bothSame(firstResponse, again, 202);
    expect(t.delivered("prompt")).toHaveLength(1);
  });

  test("a different request on the key is refused as reused, not as running", async () => {
    const t = build();
    const hold = t.ddb.holdNext(afterReservation());
    void t.call("POST", "/v1/sessions/s1/turns", "k-mix", { prompt: "hi", whenBusy: "steer" });
    await hold.entered;
    const other = await t.call("POST", "/v1/sessions/s1/turns", "k-mix", {
      prompt: "something else",
      whenBusy: "steer",
    });
    expect(other.status).toBe(422);
    expect(JSON.parse(other.body).type).toMatch(/idempotency-key-reused$/);
  });
});

describe("the reservation is its own item", () => {
  test("a version that reads only results sees nothing while a call runs", async () => {
    const t = build();
    await t.repo.reserveIdempotency(SUB, "k", { owner: "o", fingerprint: "fp", ids: [] });
    // What the old withIdempotency reads: the item under SK "A".
    expect(t.result("k")).toBeUndefined();
    expect(await t.repo.getIdempotency(SUB, "k")).toBeNull();
    expect(t.reservation("k")?.SK).toBe("R");
  });

  test("a result stored before reservations existed is replayed, with or without a fingerprint", async () => {
    const t = build();
    const stored = { status: 202, headers: {}, body: '{"old":true}' };
    await t.repo.putIdempotency(SUB, "old-fp", stored, undefined);
    const body = { prompt: "hi", whenBusy: "steer" };
    const a = await t.call("POST", "/v1/sessions/s1/turns", "old-fp", body);
    expect([a.status, a.body]).toEqual([202, '{"old":true}']);
    expect(t.delivered("prompt")).toHaveLength(0);
    expect(t.reservation("old-fp")).toBeUndefined();
  });

  test("a failed call is released at once and can be retried; a reused key is refused", async () => {
    const t = build();
    const missing = await t.call("POST", "/v1/sessions/nope/turns", "k-404", {
      prompt: "hi",
      whenBusy: "steer",
    });
    expect(missing.status).toBe(404);
    expect(t.reservation("k-404")).toBeUndefined();
    expect(t.result("k-404")).toBeUndefined();

    const ok = await t.call("POST", "/v1/sessions/s1/turns", "k-ok", {
      prompt: "hi",
      whenBusy: "steer",
    });
    expect(ok.status).toBe(202);
    const reused = await t.call("POST", "/v1/sessions/s1/turns", "k-ok", {
      prompt: "different",
      whenBusy: "steer",
    });
    expect(reused.status).toBe(422);
  });
});

describe("writes the SDK or DynamoDB repeats or cancels", () => {
  type Send = (c: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }) => Promise<unknown>;
  const mk = (wrap?: (send: Send) => Send) => {
    const clock = { t: Date.now() };
    const mem = new MemoryDdb();
    const send: Send = (c) => mem.send(c);
    const repo = new Repository({
      ddb: { send: wrap ? wrap(send) : send } as never,
      s3: new MemoryS3() as never,
      tableName: "t",
      bucketName: "b",
      now: () => clock.t,
    });
    return { clock, mem, repo };
  };
  const response = { status: 202, headers: {}, body: "x" };
  const cancelled = (...codes: string[]) =>
    Object.assign(new Error("cancelled"), {
      name: "TransactionCanceledException",
      CancellationReasons: codes.map((Code) => ({ Code })),
    });

  /** A call that counts what it did, with ids the test can read. */
  const counting = () => {
    const seen: string[] = [];
    let n = 0;
    return {
      seen,
      opts: { ids: 1, newId: () => `id${++n}`, sleep: async () => {} },
      fn: async (run: { ids: readonly string[] }) => {
        seen.push(run.ids[0] as string);
        return response;
      },
    };
  };

  test("a throttled completing transaction does not lead to a second effect", async () => {
    let throttle = true;
    const { repo, mem } = mk((send) => async (c) => {
      if (c.constructor.name === "TransactWriteCommand" && throttle) {
        throttle = false;
        throw cancelled("ThrottlingError", "None");
      }
      return send(c);
    });
    const c = counting();
    await withIdempotency(repo, "u", "k", "f", c.fn, c.opts);
    await withIdempotency(repo, "u", "k", "f", c.fn, c.opts).catch(() => {});
    expect(c.seen).toEqual(["id1"]);
    expect(mem.get("IDEMP#u#k", "A")).toBeDefined();
    expect(mem.get("IDEMP#u#k", "R")).toBeUndefined();
  });

  test("a transaction that keeps being cancelled leaves the reservation, and the retry takes over with the same ids", async () => {
    let cancel = true;
    const { repo, mem, clock } = mk((send) => async (c) => {
      if (c.constructor.name === "TransactWriteCommand" && cancel) {
        throw cancelled("TransactionConflict", "None");
      }
      return send(c);
    });
    const c = counting();
    expect((await withIdempotency(repo, "u", "k", "f", c.fn, c.opts)).status).toBe(202);
    // Still this call's own, and no result.
    expect(mem.get("IDEMP#u#k", "R")).toMatchObject({ ids: ["id1"] });
    expect(mem.get("IDEMP#u#k", "A")).toBeUndefined();

    cancel = false;
    clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    await withIdempotency(repo, "u", "k", "f", c.fn, c.opts);
    expect(c.seen).toEqual(["id1", "id1"]);
    expect(mem.get("IDEMP#u#k", "A")).toBeDefined();
  });

  test("only a failed condition means the key was lost", async () => {
    const { repo } = mk();
    await repo.reserveIdempotency("u", "k", { owner: "a", fingerprint: "f", ids: [] });
    expect(await repo.completeIdempotency("u", "k", "b", { n: 1 }, "f")).toBe(false);
    const { repo: other } = mk((send) => async (c) => {
      if (c.constructor.name === "TransactWriteCommand") {
        throw cancelled("ProvisionedThroughputExceeded", "None");
      }
      return send(c);
    });
    await expect(other.completeIdempotency("u", "k", "a", { n: 1 }, "f")).rejects.toMatchObject({
      name: "TransactionCanceledException",
    });
  });

  test("a call that sees a failed condition and finds no result does not delete its own reservation", async () => {
    let first = true;
    const { repo, mem } = mk((send) => async (c) => {
      if (c.constructor.name === "TransactWriteCommand" && first) {
        first = false;
        throw cancelled("None", "ConditionalCheckFailed");
      }
      return send(c);
    });
    const c = counting();
    expect((await withIdempotency(repo, "u", "k", "f", c.fn, c.opts)).status).toBe(202);
    expect(mem.get("IDEMP#u#k", "R")).toMatchObject({ ids: ["id1"] });
    expect(mem.get("IDEMP#u#k", "A")).toBeUndefined();
  });

  test("a reservation write that the SDK sends twice is still ours", async () => {
    const { repo } = mk((send) => async (c) => {
      if (c.constructor.name === "UpdateCommand") {
        await send(c);
      }
      return send(c);
    });
    expect(
      await repo.reserveIdempotency("u", "k", { owner: "a", fingerprint: "f", ids: ["1"] }),
    ).toEqual({ outcome: "reserved", ids: ["1"], recovered: false });
  });

  test("a takeover that the SDK sends twice keeps the dead call's ids and is a takeover", async () => {
    let twice = false;
    const { repo, clock } = mk((send) => async (c) => {
      if (c.constructor.name === "UpdateCommand" && twice) {
        await send(c);
      }
      return send(c);
    });
    await repo.reserveIdempotency("u", "k", { owner: "dead", fingerprint: "f", ids: ["old"] });
    clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    twice = true;
    expect(
      await repo.reserveIdempotency("u", "k", { owner: "b", fingerprint: "f", ids: ["new"] }),
    ).toEqual({ outcome: "reserved", ids: ["old"], recovered: true });
  });

  test("a call whose reservation write was sent twice runs, and is not refused as still running", async () => {
    const { repo } = mk((send) => async (c) => {
      if (c.constructor.name === "UpdateCommand") {
        await send(c);
      }
      return send(c);
    });
    const c = counting();
    expect((await withIdempotency(repo, "u", "k", "f", c.fn, c.opts)).status).toBe(202);
    expect(c.seen).toEqual(["id1"]);
  });

  test("a completing transaction and a release that are sent twice do no harm", async () => {
    const { repo, mem } = mk((send) => async (c) => {
      const name = c.constructor.name;
      if (name === "TransactWriteCommand" || name === "DeleteCommand") {
        await send(c).catch(() => undefined);
      }
      return send(c);
    });
    const c = counting();
    const a = await withIdempotency(repo, "u", "k", "f", c.fn, c.opts);
    expect(a.status).toBe(202);
    expect(mem.get("IDEMP#u#k", "A")).toBeDefined();
    expect(c.seen).toEqual(["id1"]);

    await repo.reserveIdempotency("u", "k2", { owner: "o", fingerprint: "f", ids: [] });
    expect(await repo.releaseIdempotency("u", "k2", "o").catch(() => "threw")).toBe(false);
    expect(mem.get("IDEMP#u#k2", "R")).toBeUndefined();
  });
});

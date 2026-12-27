/**
 * Task 2.2 (issue 4v8fxyc0) and 2.3 (issue bjqrpym6), ADR 25z69sk5, design 5.1, 5.5, 5.6 and 7,
 * requirements DL-17 to DL-22, DL-25 and DL-27: a session is `deleted` when Kiro has said so, a
 * delete that Kiro does not confirm is tried again for 24 hours without a call by the client, and
 * the reconcile sends a delete again that was lost altogether.
 *
 * The worker is the real consumer with the fake ACP agent as its engine, over the real Repository.
 * Every case runs on the in-memory fake and on the AWS Emulator's DynamoDB (skipped unless
 * KIRO_REMOTE_EMULATOR_TEST=1, see docs/testing.md). Time is a {@link ManualClock}: an attempt
 * takes 3 seconds because the key's reader moves the clock by that much, and the queue is a model
 * that delivers the command again after the visibility timeout the consumer set.
 */

import {
  type Command,
  DELETE_RESEND_AFTER_MS,
  DELETE_RETRY_WINDOW_MS,
} from "@nikovirtala/kiro-remote-core";
import { sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { KiroKeyUnavailableError } from "../src/kiro-keys.ts";
import { DeleteNotConfirmedError, deleteRetryWaitMs } from "../src/lambda-consumer.ts";
import type { MessageVisibility } from "../src/visibility.ts";
import { echoed } from "./fake-agent-spawn.ts";
import {
  type Backend,
  backends,
  clearHooks,
  eventSeqWrite,
  kiroCalls,
  metaRead,
  metaStatusWrite,
  worldOn,
} from "./mark-world.ts";
import { DETACHED_DONE, SUB } from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

/** Kiro answers every call with an internal error: it is down. */
const DOWN = {
  initialize: initResult(),
  onDelete: { error: { code: -32603, message: "Internal error" } },
  onLoad: { error: { code: -32603, message: "Internal error" } },
};
/** Kiro answers: `session/delete` works. */
const UP = { initialize: initResult() };
/** `session/delete` fails and `session/load` says the session does not exist: it is gone. */
const GONE = {
  initialize: initResult(),
  onDelete: { error: { code: -32603, message: "Internal error" } },
  onLoad: { error: { code: -32000, message: `Session '${CLOUD}' not found` } },
};
/** `session/delete` fails and `session/load` works: the session is there. */
const STILL_THERE = {
  initialize: initResult(),
  onDelete: { error: { code: -32603, message: "Internal error" } },
};

/** What the consumer asked the queue for: the visibility timeout of each record, in seconds. */
class Waits implements MessageVisibility {
  readonly calls: Array<{ handle: string; seconds: number }> = [];
  fail = false;
  async set(handle: string, seconds: number): Promise<void> {
    if (this.fail) {
      throw new Error("the queue did not take it");
    }
    this.calls.push({ handle, seconds });
  }
}

const del = (id = "caller", source?: "bridge"): Command => ({
  kind: "delete",
  sub: SUB,
  sessionId: "",
  commandId: `c-delete-${id}`,
  ...(source ? { source } : {}),
});

const iso = (ms: number) => new Date(ms).toISOString();

describe("the wait before the next attempt", () => {
  test("is the age of the mark, held between 30 seconds and 15 minutes (DL-27)", () => {
    expect(deleteRetryWaitMs(0)).toBe(30_000);
    expect(deleteRetryWaitMs(7_000)).toBe(30_000);
    expect(deleteRetryWaitMs(30_000)).toBe(30_000);
    expect(deleteRetryWaitMs(83_000)).toBe(83_000);
    expect(deleteRetryWaitMs(14 * MINUTE)).toBe(14 * MINUTE);
    expect(deleteRetryWaitMs(15 * MINUTE)).toBe(15 * MINUTE);
    expect(deleteRetryWaitMs(HOUR)).toBe(15 * MINUTE);
    expect(deleteRetryWaitMs(23 * HOUR)).toBe(15 * MINUTE);
  });

  test("makes waits that double: 30 seconds, 1, 2, 4 and 8 minutes, then 15", () => {
    // Each wait is the age of the delete at the failure, so the age doubles: the next failure comes
    // after the age plus the wait, with the attempt's own seconds ignored. The first failures come
    // within seconds of the mark, so the waits that count start at the 30 seconds that is the least.
    let age = 30_000;
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const wait = deleteRetryWaitMs(age);
      waits.push(wait / 1000);
      age += wait;
    }
    expect(waits).toEqual([30, 60, 120, 240, 480, 900, 900, 900]);
  });
});

/** What a group of tests needs on one backend: the world, the clock helpers and the readers. */
function kit(b: Backend) {
  const world = worldOn(b);
  type W = Awaited<ReturnType<typeof world>>;

  /** Move the clock to `at` (it only goes forward). */
  const moveTo = (at: number) => b.clock.advance(at - b.clock.t);

  /**
   * A session with a Kiro id, a worker, and a queue model. `scenarios` is what Kiro does for the
   * engine of each attempt (the last one repeats; a test changes `scenarios[0]` to make Kiro come
   * back). The key's reader moves the clock by 3 seconds, so an attempt fails 3 seconds after it
   * began, as in the design's example.
   */
  async function session(
    scenarios: unknown[],
    over: Record<string, unknown> = {},
    opts: { keyRead?: () => Promise<string> } = {},
  ) {
    const waits = new Waits();
    const w = await world(
      scenarios,
      { status: "idle", kiroSessionId: CLOUD, ...over },
      {
        visibility: waits,
        kiroKeys: {
          forLogin:
            opts.keyRead ??
            (async () => {
              b.clock.advance(3_000);
              return "ksk_test_key";
            }),
        },
      },
    );
    return { w, waits };
  }

  const mark = async (w: W) => (await b.repo.getSession(w.id))?.deleteRequestedAt;
  const state = async (w: W) => b.repo.getSession(w.id);
  /** What Kiro was asked, in order, over all the engines of a worker. */
  const calls = (w: W) => kiroCalls(w.logLines);
  return { world, moveTo, session, mark, state, calls };
}

type Kit = ReturnType<typeof kit> & { b: Backend };

/** A group of tests on every backend, each with a table and a clock of its own. */
function group(title: string, tests: (k: Kit) => void) {
  for (const [name, make, enabled] of backends) {
    describe.skipIf(!enabled)(`${title}, on the ${name}`, () => {
      const b: Backend = make();
      const k = kit(b);
      beforeAll(async () => {
        await b.setup?.();
      });
      afterAll(async () => {
        await b.teardown?.();
      });
      afterEach(async () => {
        clearHooks(b);
        expect(b.clock.pending).toBe(0);
        await k.world.endsAgree();
      });
      tests({ ...k, b });
    });
  }
}

group("the hour in which Kiro is down (design 7)", ({ b, moveTo, session, mark, state, calls }) => {
  test("is tried again at the design's times, and deleted at about 13:10 with no call by the client", async () => {
    // A turn T1 runs, and a prompt P2 is queued, when the delete is accepted at 12:02:00.
    const scenarios: unknown[] = [DOWN];
    const { w, waits } = await session(scenarios, {
      status: "running",
      activeTurnId: "T1",
    });
    await b.repo.putQueuedPrompt({
      sessionId: w.id,
      id: "P2",
      prompt: "second",
      sentAs: "queue",
    });
    // The design's clock reads 12:00:00 when the session is made, whatever the test's own is.
    const t0 = b.clock.t;
    const clockOf = (ms: number) => iso(Date.parse("2026-12-26T12:00:00.000Z") + (ms - t0));
    moveTo(t0 + 2 * MINUTE);
    await b.other.markDeleteRequested(w.id);
    expect(clockOf(b.clock.t)).toBe("2026-12-26T12:02:00.000Z");
    // 12:02:04 the command is delivered. Kiro is back at 13:02.
    moveTo(t0 + 2 * MINUTE + 4_000);
    const kiroBack = t0 + HOUR + 2 * MINUTE;

    const failedAt: string[] = [];
    let next = b.clock.t;
    let closedAt: string | null = null;
    for (let attempt = 0; attempt < 30 && closedAt === null; attempt++) {
      moveTo(next);
      if (b.clock.t >= kiroBack) {
        scenarios[0] = UP;
      }
      const before = waits.calls.length;
      const answer = await w.send(del(), `m-${attempt}`);
      if (answer.batchItemFailures.length === 0) {
        closedAt = clockOf(b.clock.t);
        break;
      }
      // The failure is reported only after the wait is set for this record, and the wait is the
      // age of the mark held between 30 seconds and 15 minutes.
      expect(answer.batchItemFailures).toEqual([{ itemIdentifier: `m-${attempt}` }]);
      expect(waits.calls).toHaveLength(before + 1);
      const set = waits.calls[before];
      expect(set?.handle).toBe(`handle-m-${attempt}`);
      const age = b.clock.t - Date.parse((await mark(w)) as string);
      expect(set?.seconds).toBe(deleteRetryWaitMs(age) / 1000);
      failedAt.push(clockOf(b.clock.t).slice(11, 19));
      next = b.clock.t + (set?.seconds ?? 0) * 1000;

      // Between the attempts nothing is closed or started: the session shows as being deleted.
      const s = await state(w);
      expect(s?.status).toBe("running");
      expect(s?.deleteRequestedAt).toBeDefined();
      expect(s?.deletedReason).toBeUndefined();
      // A prompt sent now is refused by the repository's write: the mark is there.
      expect((await b.other.patchSession(w.id, { activeTurnId: "T-late" })).result).toBe(
        "deleting",
      );
    }

    // The attempts, as the rule gives them (age of the mark at each failure, 3 s into the attempt) ...
    expect(failedAt).toEqual([
      "12:02:07",
      "12:02:40",
      "12:03:23",
      "12:04:49",
      "12:07:41",
      "12:13:25",
      "12:24:53",
      "12:39:56",
      "12:54:59",
    ]);
    // ... and as the design lists them ("about 12:02:40, 12:03:20, 12:04:50, 12:07:40, 12:13 and
    // 12:25, then every 15 minutes, at 12:40 and 12:55"), within half a minute.
    const design = [
      "12:02:40",
      "12:03:20",
      "12:04:50",
      "12:07:40",
      "12:13:00",
      "12:25:00",
      "12:40:00",
      "12:55:00",
    ];
    const secs = (t: string) => {
      const [h, m, s] = t.split(":").map(Number) as [number, number, number];
      return h * 3600 + m * 60 + s;
    };
    design.forEach((t, i) => {
      expect(Math.abs(secs(failedAt[i + 1] as string) - secs(t))).toBeLessThanOrEqual(30);
    });
    // The one at about 13:10 succeeds and closes the record, at 13:09:59 + 3 s.
    expect(closedAt).toBe("2026-12-26T13:10:02.000Z");
    expect(await state(w)).toMatchObject({
      status: "deleted",
      activeTurnId: null,
      deletedTurnId: "T1",
    });
    expect((await state(w))?.deletedReason).toBeUndefined();

    // The turn and the queued prompt ended at the first attempt, once, and nothing ended again.
    expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
    expect(await w.endings("P2")).toEqual([["turn.failed", "queued_prompt_failed"]]);
    expect(await b.repo.getQueuedPrompt(w.id, "P2")).toMatchObject({
      status: "failed",
      failReason: "session_deleted",
    });

    // Kiro was asked three things in each failed attempt, and two in the last.
    const perAttempt = ["initialize", "session/delete", "session/load"];
    expect(calls(w)).toEqual([...Array(9).fill(perAttempt).flat(), "initialize", "session/delete"]);
    // The metrics: nine calls Kiro did not confirm, no `unconfirmed`, and the time to `deleted`.
    expect(w.sink.sum("DeleteNotConfirmed")).toBe(9);
    expect(w.sink.names()).not.toContain("DeletesUnconfirmed");
    expect(w.sink.names()).not.toContain("DeleteRetryWaitNotSet");
    expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toEqual([
      expect.objectContaining({ value: 68 * MINUTE + 2_000 }),
    ]);
  });
});

/* ------------------------------------ ways to close ------------------------------------ */

group("an ordinary delete", ({ session, state, calls }) => {
  test("makes the same calls to Kiro as before: initialize and session/delete, and no load", async () => {
    const { w, waits } = await session([UP]);

    const answer = await w.send(del());

    expect(answer.batchItemFailures).toEqual([]);
    expect(calls(w)).toEqual(["initialize", "session/delete"]);
    expect(await state(w)).toMatchObject({ status: "deleted" });
    expect((await state(w))?.deletedReason).toBeUndefined();
    expect(waits.calls).toEqual([]);
    expect(w.sink.names()).not.toContain("DeleteNotConfirmed");
  });

  test("of a session with no Kiro id is closed at once and asks nobody", async () => {
    const { w, waits } = await session([DOWN], { status: "failed", kiroSessionId: null });

    expect((await w.send(del())).batchItemFailures).toEqual([]);

    expect(calls(w)).toEqual([]);
    expect(w.spawner.specs).toEqual([]);
    expect(await state(w)).toMatchObject({ status: "deleted" });
    expect((await state(w))?.deletedReason).toBeUndefined();
    expect(waits.calls).toEqual([]);
  });

  test("of a session that is deleted already asks Kiro no more, and finishes what was left", async () => {
    const { w } = await session([UP]);
    await w.send(del(), "m-1");
    const asked = calls(w).length;

    expect((await w.send(del("again"), "m-2")).batchItemFailures).toEqual([]);

    expect(calls(w)).toHaveLength(asked);
    expect(await state(w)).toMatchObject({ status: "deleted" });
  });
});

group("confirmed by a session/load after a failed call", ({ session, state, calls }) => {
  test("that says the session does not exist closes the record as a plain delete", async () => {
    const { w, waits } = await session([GONE]);

    const answer = await w.send(del());

    expect(answer.batchItemFailures).toEqual([]);
    expect(calls(w)).toEqual(["initialize", "session/delete", "session/load"]);
    expect(await state(w)).toMatchObject({ status: "deleted" });
    // Ours, and confirmed: neither `external` nor `unconfirmed`.
    expect((await state(w))?.deletedReason).toBeUndefined();
    expect(waits.calls).toEqual([]);
    expect(w.said("delete_confirmed_by_load")).toHaveLength(1);
    expect(w.sink.names()).not.toContain("DeleteNotConfirmed");
    expect(w.sink.names()).not.toContain("SessionsDeletedExternally");
  });

  test("that fails too, for any other reason, confirms nothing", async () => {
    const { w, waits } = await session([DOWN]);

    const answer = await w.send(del());

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect(calls(w)).toEqual(["initialize", "session/delete", "session/load"]);
    expect((await state(w))?.status).toBe("idle");
    expect(waits.calls).toHaveLength(1);
  });

  test("that finds the session confirms nothing: it is there", async () => {
    const { w } = await session([STILL_THERE]);

    const answer = await w.send(del());

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect((await state(w))?.status).toBe("idle");
  });

  test("whose answer names another session confirms nothing", async () => {
    const other = {
      ...GONE,
      onLoad: { error: { code: -32000, message: "Session 'sess_other' not found" } },
    };
    const { w } = await session([other]);

    expect((await w.send(del())).batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect((await state(w))?.status).toBe("idle");
  });
});

group("closed as unconfirmed", ({ b, session, state, calls }) => {
  /** A delete accepted `ageMs` before the command's attempt begins, with Kiro down. */
  async function failedAfter(ageMs: number, over: Record<string, unknown> = {}) {
    const { w, waits } = await session([DOWN], {
      status: "running",
      activeTurnId: "T1",
      ...over,
    });
    await b.other.markDeleteRequested(w.id);
    const markAt = b.clock.t;
    b.clock.advance(ageMs - 3_000); // the attempt's key read takes the last 3 seconds
    const answer = await w.send(del());
    return { w, waits, answer, markAt };
  }

  test("23 hours after the mark: still tried again, in 15 minutes", async () => {
    const { w, waits, answer } = await failedAfter(23 * HOUR);

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect((await state(w))?.status).toBe("running");
    expect((await state(w))?.deletedReason).toBeUndefined();
    expect(waits.calls.map((c) => c.seconds)).toEqual([900]);
    expect(w.sink.names()).not.toContain("DeletesUnconfirmed");
  });

  test("exactly 24 hours after the mark: still tried again (it has to be later)", async () => {
    const { w, answer } = await failedAfter(DELETE_RETRY_WINDOW_MS);

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect((await state(w))?.status).toBe("running");
  });

  test("a moment after 24 hours: closed, after Kiro was asked, with the reason", async () => {
    const { w, waits, answer } = await failedAfter(DELETE_RETRY_WINDOW_MS + 1);

    expect(answer.batchItemFailures).toEqual([]);
    // Every delivery asks Kiro first (DL-25).
    expect(calls(w)).toEqual(["initialize", "session/delete", "session/load"]);
    expect(await state(w)).toMatchObject({
      status: "deleted",
      deletedReason: "unconfirmed",
      deletedTurnId: "T1",
    });
    expect(waits.calls).toEqual([]);
    expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
    expect(w.sink.data.filter((d) => d.name === "DeletesUnconfirmed")).toEqual([
      expect.objectContaining({ value: 1, dimensions: { why: "window" } }),
    ]);
    expect(w.said("delete_unconfirmed")).toEqual([
      expect.objectContaining({ why: "window", sessionId: w.id, kiroSessionId: CLOUD }),
    ]);
  });

  test("25 hours after the mark: closed on the first attempt that fails", async () => {
    const { w, answer } = await failedAfter(25 * HOUR);

    expect(answer.batchItemFailures).toEqual([]);
    expect(await state(w)).toMatchObject({ status: "deleted", deletedReason: "unconfirmed" });
  });

  test("late, but Kiro answers: confirmed, and not unconfirmed", async () => {
    const { w, waits } = await session([UP], { status: "running", activeTurnId: "T1" });
    await b.other.markDeleteRequested(w.id);
    b.clock.advance(30 * HOUR);

    expect((await w.send(del())).batchItemFailures).toEqual([]);

    expect(await state(w)).toMatchObject({ status: "deleted" });
    expect((await state(w))?.deletedReason).toBeUndefined();
    expect(waits.calls).toEqual([]);
    expect(w.sink.names()).not.toContain("DeletesUnconfirmed");
  });

  test("a login with no usable key: closed at once, at any age, and Kiro is not asked", async () => {
    const noKey = {
      keyRead: async () => {
        throw new KiroKeyUnavailableError("no_key");
      },
    };
    const { w, waits } = await session([DOWN], { status: "running", activeTurnId: "T1" }, noKey);
    await b.other.markDeleteRequested(w.id);

    const answer = await w.send(del());

    expect(answer.batchItemFailures).toEqual([]);
    expect(w.spawner.specs).toEqual([]);
    expect(await state(w)).toMatchObject({ status: "deleted", deletedReason: "unconfirmed" });
    expect(waits.calls).toEqual([]);
    expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
    expect(w.sink.data.filter((d) => d.name === "DeletesUnconfirmed")).toEqual([
      expect.objectContaining({ dimensions: { why: "no_key" } }),
    ]);
  });

  test("a key that can't be read this time is a failed attempt: tried again, and closed only after 24 hours", async () => {
    const unreadable = {
      keyRead: async () => {
        b.clock.advance(3_000);
        throw new KiroKeyUnavailableError("unreadable");
      },
    };
    for (const [age, closed] of [
      [10 * MINUTE, false],
      [23 * HOUR, false],
      [DELETE_RETRY_WINDOW_MS + 1, true],
    ] as const) {
      const { w, waits } = await session(
        [UP],
        { status: "running", activeTurnId: "T1" },
        unreadable,
      );
      await b.other.markDeleteRequested(w.id);
      b.clock.advance(age - 3_000);

      const answer = await w.send(del());

      expect(w.spawner.specs).toEqual([]);
      if (closed) {
        expect(answer.batchItemFailures).toEqual([]);
        expect(await state(w)).toMatchObject({ status: "deleted", deletedReason: "unconfirmed" });
      } else {
        expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
        expect((await state(w))?.status).toBe("running");
        expect(waits.calls.map((c) => c.seconds)).toEqual([deleteRetryWaitMs(age) / 1000]);
      }
      expect(w.sink.data.filter((d) => d.name === "DeleteNotConfirmed")).toEqual([
        expect.objectContaining({ dimensions: { cause: "key_unreadable" } }),
      ]);
    }
  });

  test("an unconfirmed session is final: a later delete finds it deleted and keeps its reason", async () => {
    const { w } = await failedAfter(25 * HOUR);
    const first = await state(w);

    expect((await w.send(del("again"), "m-2")).batchItemFailures).toEqual([]);

    expect(await state(w)).toEqual(first);
  });
});

group("an attempt that fails for another reason", ({ b, session, state }) => {
  const waitOf = (waits: Waits) => waits.calls.map((c) => c.seconds);

  test("Kiro confirms and the closing write is throttled: the wait is set, and the error is logged", async () => {
    const { w, waits } = await session([UP], { status: "running", activeTurnId: "T1" });
    await b.other.markDeleteRequested(w.id);
    b.client.interleave(metaStatusWrite("deleted"), () => {
      throw Object.assign(new Error("throttled"), { name: "ThrottlingException" });
    });

    const answer = await w.send(del());

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect(waitOf(waits)).toEqual([30]);
    expect(w.said("delete_attempt_failed")).toEqual([
      expect.objectContaining({ sessionId: w.id, error: expect.stringContaining("throttled") }),
    ]);
    expect((await state(w))?.status).toBe("running");
    clearHooks(b);
    // The next delivery finishes it.
    b.clock.advance(30_000);
    expect((await w.send(del(), "m-2")).batchItemFailures).toEqual([]);
    expect((await state(w))?.status).toBe("deleted");
  });

  test("Kiro fails and the write that ends the turn is throttled: the wait is set, and the error is logged", async () => {
    const { w, waits } = await session([DOWN], { status: "running", activeTurnId: "T1" });
    await b.other.markDeleteRequested(w.id);
    b.client.interleave(eventSeqWrite, () => {
      throw Object.assign(new Error("throttled"), { name: "ThrottlingException" });
    });

    const answer = await w.send(del());

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect(waitOf(waits)).toEqual([30]);
    expect(w.said("delete_attempt_failed")).toEqual([
      expect.objectContaining({ error: expect.stringContaining("throttled") }),
    ]);
  });

  test("without a mark that is known it still fails as before: no wait", async () => {
    const { w, waits } = await session([UP], { status: "running", activeTurnId: "T1" });
    b.client.interleave(
      (n, input) =>
        n === "UpdateCommand" &&
        (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":at"] !==
          undefined,
      () => {
        throw new Error("the table refused the mark");
      },
    );
    b.client.interleave(metaStatusWrite("deleted"), () => {
      throw new Error("throttled");
    });

    expect((await w.send(del())).batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect(waits.calls).toEqual([]);
  });
});

group("the end of the turn in the event log", ({ b, session, state }) => {
  test("an event that could not be written is written by the next attempt, once", async () => {
    const { w } = await session([DOWN], { status: "running", activeTurnId: "T1" });
    await b.repo.putTurn({
      PK: `SESSION#${w.id}`,
      SK: "TURN#T1",
      id: "T1",
      sessionId: w.id,
      prompt: "x",
      status: "running",
      stopReason: null,
      startedAt: new Date(b.clock.t).toISOString(),
      endedAt: null,
      metering: null,
      sendState: "sending",
    });
    await b.other.markDeleteRequested(w.id);
    // The row is ended, and the write of the event fails.
    b.client.interleave(eventSeqWrite, () => {
      throw Object.assign(new Error("throttled"), { name: "ThrottlingException" });
    });
    expect((await w.send(del(), "m-1")).batchItemFailures).toHaveLength(1);
    expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "failed" });
    expect(await w.endings("T1")).toEqual([]);
    clearHooks(b);

    b.clock.advance(60_000);
    expect((await w.send(del(), "m-2")).batchItemFailures).toHaveLength(1);
    expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);

    // And no second one, in a later attempt or when the delete closes the record.
    b.clock.advance(60_000);
    expect((await w.send(del(), "m-3")).batchItemFailures).toHaveLength(1);
    expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
    expect((await state(w))?.status).toBe("running");
  });
});

/* ----------------------------------- the first attempt ----------------------------------- */

group("the first attempt that fails", ({ b, session, state }) => {
  test("ends the turn and keeps the queued prompts failed, once, and the session shows as being deleted", async () => {
    const { w } = await session([DOWN], { status: "running", activeTurnId: "T1" });
    await b.repo.putQueuedPrompt({ sessionId: w.id, id: "P2", prompt: "x", sentAs: "queue" });
    await b.other.markDeleteRequested(w.id);

    await w.send(del(), "m-1");
    const afterFirst = (await w.events()).length;
    b.clock.advance(MINUTE);
    await w.send(del(), "m-2");
    b.clock.advance(MINUTE);
    await w.send(del(), "m-3");

    expect(await state(w)).toMatchObject({ status: "running", activeTurnId: "T1" });
    expect(await b.repo.getTurn(w.id, "T1")).toBeNull(); // a turn with no row, as a wake's
    expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
    expect(await b.repo.getQueuedPrompt(w.id, "P2")).toMatchObject({ status: "failed" });
    // The later attempts wrote no event at all.
    expect((await w.events()).length).toBe(afterFirst);
    expect(w.said("queued_prompts_failed_on_delete")).toHaveLength(1);
  });
});

/* -------------------------------- a mark that is not known -------------------------------- */

group("a command whose mark is not known", ({ b, session, state }) => {
  test("comes back after the queue's 15 minutes, as today: no wait is set", async () => {
    const { w, waits } = await session([DOWN]);
    // The mark can't be written, and the session has none.
    b.client.interleave(
      (n, input) =>
        n === "UpdateCommand" &&
        (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":at"] !==
          undefined,
      () => {
        throw new Error("the table refused the mark");
      },
    );

    const answer = await w.send(del());

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect(waits.calls).toEqual([]);
    expect((await state(w))?.status).toBe("idle");
    expect((await state(w))?.deleteRequestedAt).toBeUndefined();
    expect(w.said("delete_retry_scheduled")).toEqual([]);
  });
});

/* ------------------------------- the wait that is not set ------------------------------- */

group("a wait that can't be set", ({ session, state }) => {
  test("leaves the 15 minutes, still reports the failure, and counts it", async () => {
    const { w, waits } = await session([DOWN]);
    waits.fail = true;

    const answer = await w.send(del());

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect(waits.calls).toEqual([]);
    expect(w.said("delete_retry_wait_failed")).toHaveLength(1);
    expect(w.sink.data.filter((d) => d.name === "DeleteRetryWaitNotSet")).toEqual([
      expect.objectContaining({ dimensions: { why: "call_failed" } }),
    ]);
    expect((await state(w))?.status).toBe("idle");
  });

  test("a record with no receipt handle leaves the 15 minutes too", async () => {
    const { w, waits } = await session([DOWN]);

    const answer = await w.consumer.handleEvent({
      Records: [{ messageId: "m", body: JSON.stringify(w.cmd(del())) }],
    });

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect(waits.calls).toEqual([]);
    expect(w.sink.data.filter((d) => d.name === "DeleteRetryWaitNotSet")).toEqual([
      expect.objectContaining({ dimensions: { why: "no_receipt_handle" } }),
    ]);
  });
});

/* ------------------------------- a worker that dies ------------------------------- */

group("a worker that dies between Kiro's answer and the record", ({ b, session, state, calls }) => {
  test("leaves the delete to the next delivery, which finishes it once", async () => {
    const scenarios: unknown[] = [UP];
    const { w } = await session(scenarios, { status: "running", activeTurnId: "T1" });
    await b.other.markDeleteRequested(w.id);
    // Kiro confirms, and the write that closes the record dies.
    b.client.interleave(metaStatusWrite("deleted"), () => {
      throw new Error("the worker died");
    });
    const first = await w.send(del(), "m-1");
    expect(first.batchItemFailures).toEqual([{ itemIdentifier: "m-1" }]);
    expect(calls(w)).toEqual(["initialize", "session/delete"]);
    expect((await state(w))?.status).toBe("running");
    clearHooks(b);

    // The next delivery asks again. Kiro no longer has the session: what `session/delete` answers
    // for a session that is gone is not known, and the load says it, so the delete is confirmed.
    scenarios[0] = GONE;
    const second = await w.send(del(), "m-2");

    expect(second.batchItemFailures).toEqual([]);
    expect(calls(w)).toEqual([
      "initialize",
      "session/delete",
      "initialize",
      "session/delete",
      "session/load",
    ]);
    expect(await state(w)).toMatchObject({ status: "deleted", deletedTurnId: "T1" });
    // Not `external`: the mark says the delete was ours.
    expect((await state(w))?.deletedReason).toBeUndefined();
    expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
    expect(w.sink.names()).not.toContain("SessionsDeletedExternally");
  });

  test("also when Kiro answers the second session/delete with success", async () => {
    const { w } = await session([UP]);
    await b.other.markDeleteRequested(w.id);
    b.client.interleave(metaStatusWrite("deleted"), () => {
      throw new Error("the worker died");
    });
    expect((await w.send(del(), "m-1")).batchItemFailures).toHaveLength(1);
    clearHooks(b);

    expect((await w.send(del(), "m-2")).batchItemFailures).toEqual([]);

    expect(await state(w)).toMatchObject({ status: "deleted" });
  });
});

/* ------------------------------ an automatic close ------------------------------ */

group("an automatic close", ({ session, state }) => {
  test("is a delete like any other: Kiro does not confirm it, it is tried again", async () => {
    const { w, waits } = await session([DOWN], { lastTurnId: "T0" });
    const close: Command = {
      kind: "delete",
      sub: SUB,
      sessionId: "",
      commandId: "c-close",
      source: "webhook",
      afterTurnId: "T0",
    };

    const answer = await w.send(close);

    expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect(waits.calls).toHaveLength(1);
    expect((await state(w))?.deleteRequestedAt).toBeDefined();
    expect((await state(w))?.status).toBe("idle");
  });
});

/* ------------------------------- the lost delete (2.3) ------------------------------- */

group("the reconcile and a delete that was lost (DL-21)", ({ b, world, session, state, calls }) => {
  type W = Awaited<ReturnType<typeof world>>;
  /** A session whose mark is `ageMs` old, as it is when the reconcile runs. */
  async function markedFor(ageMs: number, over: Record<string, unknown> = {}) {
    const scenarios: unknown[] = [DOWN];
    const { w, waits } = await session(scenarios, over);
    // The mark is written ageMs before the clock now: write it at the earlier instant.
    const at = b.clock.t - ageMs;
    await b.put({
      ...((await b.repo.getSession(w.id)) as unknown as Record<string, unknown>),
      deleteRequestedAt: iso(at),
    });
    return { w, waits, scenarios };
  }

  const reconcileAll = (): Command => ({
    kind: "reconcileAll",
    sub: "scheduler",
    sessionId: "reconcile",
    commandId: "c-reconcile",
  });
  const sentBy = (w: W) => w.commands.commands as Command[];

  test("sends the delete again for a marked session of any status older than 25 hours, and not for a younger one", async () => {
    // Start the run on a clock that has moved: marks are `ageMs` before it.
    b.clock.advance(100 * HOUR);
    const old = await markedFor(DELETE_RESEND_AFTER_MS + MINUTE, {
      status: "running",
      activeTurnId: "T1",
    });
    const idleOld = await markedFor(26 * HOUR, { status: "idle" });
    const failed = await markedFor(30 * HOUR, { status: "failed" });
    const provisioning = await markedFor(30 * HOUR, {
      status: "provisioning",
      kiroSessionId: null,
    });
    const young = await markedFor(DELETE_RESEND_AFTER_MS - MINUTE, {
      status: "running",
      activeTurnId: "T2",
    });
    const justUnder = await markedFor(24 * HOUR, { status: "running", activeTurnId: "T3" });
    const deleted = await markedFor(40 * HOUR, { status: "deleted" });
    const unmarkedIdle = await session([DOWN], { status: "idle" });

    // Any worker handles the scheduled command: the one of `old`.
    await old.w.send(reconcileAll());

    const resent = sentBy(old.w).filter((c) => c.kind === "delete");
    expect(resent.map((c) => c.sessionId).sort()).toEqual(
      [old.w.id, idleOld.w.id, failed.w.id, provisioning.w.id].sort(),
    );
    for (const c of resent) {
      expect(c).toMatchObject({ kind: "delete", source: "bridge" });
      expect(c.commandId).toMatch(/^resend-/);
      expect(c.sub).toBeTruthy();
    }
    // A marked session is not also asked about by the reconcile; an unmarked idle one still is.
    const asked = sentBy(old.w)
      .filter((c) => c.kind === "reconcile")
      .map((c) => c.sessionId);
    expect(asked).toContain(unmarkedIdle.w.id);
    expect(asked).not.toContain(idleOld.w.id);
    expect(asked).not.toContain(young.w.id);
    expect(sentBy(old.w).map((c) => c.sessionId)).not.toContain(deleted.w.id);
    expect(sentBy(old.w).map((c) => c.sessionId)).not.toContain(justUnder.w.id);
    expect(old.w.sink.sum("DeletesResent")).toBe(4);
    expect(old.w.said("reconcile_requested")).toEqual([
      expect.objectContaining({ deletesResent: 4 }),
    ]);
    // Settle the sessions that were left running so the end-of-test check holds.
    for (const s of [young, justUnder, deleted]) {
      await b.repo.patchSession(s.w.id, { status: "deleted", activeTurnId: null });
    }
    for (const s of [old, idleOld, failed, provisioning]) {
      await b.repo.patchSession(s.w.id, { status: "deleted", activeTurnId: null });
    }
  });

  test("takes a session the idle limit would leave out, and reads the table once", async () => {
    const lost = await markedFor(26 * HOUR, { status: "running", activeTurnId: "T1" });
    // More idle sessions than the limit of 200, older than the lost one in `updatedAt`.
    for (let i = 0; i < 205; i++) {
      await b.put(
        sessionItem(`IDLE${lost.w.id}-${i}`, {
          status: "idle",
          kiroSessionId: `k-${i}`,
          updatedAt: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
          createdBy: SUB,
        }),
      );
    }
    let scans = 0;
    const send = (
      b.client as unknown as { send: (c: { constructor: { name: string } }) => unknown }
    ).send.bind(b.client);
    (b.client as unknown as { send: unknown }).send = (c: { constructor: { name: string } }) => {
      if (c.constructor.name === "ScanCommand") {
        scans++;
      }
      return send(c);
    };

    const already = sentBy(lost.w).length;
    await lost.w.send(reconcileAll());

    (b.client as unknown as { send: unknown }).send = send;
    const sent = sentBy(lost.w).slice(already);
    const ours = (id: string) => id === lost.w.id || id.startsWith(`IDLE${lost.w.id}-`);
    expect(
      sent
        .filter((c) => c.kind === "delete")
        .map((c) => c.sessionId)
        .filter(ours),
    ).toEqual([lost.w.id]);
    expect(sent.filter((c) => c.kind === "reconcile")).toHaveLength(200);
    // One scan, as before: the lost deletes are read from the same pages.
    expect(scans).toBe(1);
    for (let i = 0; i < 205; i++) {
      await b.repo.patchSession(`IDLE${lost.w.id}-${i}`, { status: "deleted" });
    }
    await b.repo.patchSession(lost.w.id, { status: "deleted", activeTurnId: null });
  });

  test("the command it sends gets one attempt, and the record is closed as unconfirmed if that fails", async () => {
    const lost = await markedFor(26 * HOUR, { status: "running", activeTurnId: "T1" });
    await lost.w.send(reconcileAll());
    const resend = sentBy(lost.w).find((c) => c.kind === "delete") as Command;

    const answer = await lost.w.send(resend, "m-resend");

    expect(answer.batchItemFailures).toEqual([]);
    expect(calls(lost.w)).toEqual(["initialize", "session/delete", "session/load"]);
    expect(await state(lost.w)).toMatchObject({
      status: "deleted",
      deletedReason: "unconfirmed",
    });
    expect(lost.waits.calls).toEqual([]);
    expect(await lost.w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
  });

  test("the command it sends deletes the session when Kiro answers", async () => {
    const lost = await markedFor(26 * HOUR, { status: "idle" });
    lost.scenarios[0] = UP;
    await lost.w.send(reconcileAll());
    const resend = sentBy(lost.w).find((c) => c.kind === "delete") as Command;

    expect((await lost.w.send(resend, "m-resend")).batchItemFailures).toEqual([]);

    expect(await state(lost.w)).toMatchObject({ status: "deleted" });
    expect((await state(lost.w))?.deletedReason).toBeUndefined();
  });

  test("sends nothing for a session whose delete is still being tried", async () => {
    const live = await markedFor(23 * HOUR, { status: "running", activeTurnId: "T1" });

    await live.w.send(reconcileAll());

    expect(sentBy(live.w).filter((c) => c.kind === "delete" && c.sessionId === live.w.id)).toEqual(
      [],
    );
    await b.repo.patchSession(live.w.id, { status: "deleted", activeTurnId: null });
  });
});

group("a worker that finishes late after an unconfirmed close", ({ b, session, state }) => {
  test("ends its turn as session_deleted, not as deleted outside kiro-remote", async () => {
    // A detached turn whose catch-up round loads the session; the delete closes the record as
    // unconfirmed while the round loads, so the round finds the session deleted at its second read.
    const { w } = await session([DETACHED_DONE], { status: "running", activeTurnId: "T1" });
    let reads = 0;
    b.client.interleave(
      (n, input) => metaRead(n, input) && ++reads === 2,
      async () => {
        await b.other.patchSession(w.id, {
          status: "deleted",
          activeTurnId: null,
          deletedReason: "unconfirmed",
        });
      },
    );

    const answer = await w.consumer.catchUpOnce({
      kind: "catchUp",
      sessionId: w.id,
      kiroSessionId: CLOUD,
      turnId: "T1",
      afterSeq: 0,
      attempt: 1,
      detachedAt: b.clock.t,
    });

    expect(answer.state).toBe("stale");
    expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
    expect(await state(w)).toMatchObject({ status: "deleted", deletedReason: "unconfirmed" });
  });
});

describe("the error that carries the wait", () => {
  test("names the session and the wait", () => {
    const err = new DeleteNotConfirmedError("s1", 30_000);
    expect(err.waitMs).toBe(30_000);
    expect(err.message).toContain("s1");
    expect(echoed([], "x")).toEqual([]);
  });
});

/**
 * Task 1.2 (issue yame00wh, ADR tdqj4fjt and 25z69sk5, design 5.1, 5.2, 5.6 and 7): the delete
 * command and the mark. A caller's delete writes the mark when it is missing and a delete that finds
 * the mark is never put off; a followed turn, a detached turn and a turn that never got its row end
 * with one `turn.failed`; Kiro saying that a marked session is gone is not `external`; the time from
 * the mark to `deleted` is a metric. The worker is the real consumer with the fake ACP agent as its
 * engine. Each case runs on the in-memory fake and on the AWS Emulator (skipped unless
 * KIRO_REMOTE_EMULATOR_TEST=1; see docs/testing.md). Time is a {@link ManualClock}.
 */

import {
  type Command,
  failOpenQueuedPrompts,
  failQueuedPrompt,
} from "@nikovirtala/kiro-remote-core";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MARK_POLL_MS } from "../src/lambda-consumer.ts";
import { echoed } from "./fake-agent-spawn.ts";
import {
  afterRead,
  type Backend,
  backends,
  clearHooks,
  eventSeqWrite,
  metaRead,
  metaStatusWrite,
  spyOnReads,
  tick as tickOn,
  until,
  worldOn,
} from "./mark-world.ts";
import { FOLLOW_UP, LAUNCH, LAUNCH_NEVER_ENDS, launch, prompt, SUB } from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";
/** What Kiro answers to a session/load of a session that no longer exists. */
const GONE = {
  initialize: initResult(),
  onLoad: { error: { code: -32000, message: `Session '${CLOUD}' not found` } },
};
const DETACHED_GONE = GONE;

const del = (source?: "webhook" | "rest"): Command => ({
  kind: "delete",
  sub: SUB,
  sessionId: "",
  commandId: `c-delete-${source ?? "caller"}`,
  ...(source ? { source } : {}),
});

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(`the delete command and the mark, on the ${name}`, () => {
    const b: Backend = make();
    const world = worldOn(b);
    type W = Awaited<ReturnType<typeof world>>;

    beforeAll(async () => {
      await b.setup?.();
    });
    afterAll(async () => {
      await b.teardown?.();
    });
    afterEach(async () => {
      clearHooks(b);
      expect(b.clock.pending).toBe(0);
      // The row and the log of every turn agree, and say one end.
      await world.endsAgree();
    });

    const tick = (seen: ReturnType<typeof spyOnReads>) => tickOn(b, seen);
    const typesOf = async (w: W) => (await w.events()).map((e) => e.type);
    const mark = async (w: W) => (await b.repo.getSession(w.id))?.deleteRequestedAt;

    /** A launched session: idle, with its Kiro session. */
    async function idle(
      scenarios: unknown[] = [LAUNCH, FOLLOW_UP],
      over: Record<string, unknown> = {},
      opts = {},
    ) {
      const w = await world(scenarios, over, opts);
      await w.send(launch());
      expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle", kiroSessionId: CLOUD });
      return w;
    }

    /** A launch whose turn is followed, until the mark is seen. Resolves with the handler's promise. */
    async function followedLaunch(w: W) {
      const seen = spyOnReads(w);
      const run = w.send(launch());
      await until(
        async () => (await typesOf(w)).length > 0 && b.clock.pending === 1,
        "the turn to be followed",
      );
      const turnId = (await b.repo.getSession(w.id))?.activeTurnId as string;
      return { run, seen, turnId };
    }

    /** A launch that detached: the clock runs the detach timer, and the catch-up message is returned. */
    async function detachedLaunch(w: W) {
      const before = w.scheduler.scheduled.length;
      const running = w.send(launch(), "m", { remainingTimeMs: () => 300 });
      await until(
        async () => (await typesOf(w)).length > 0 && b.clock.pending === 2,
        "the turn to be followed",
      );
      b.clock.advance(200);
      await running;
      const msg = w.scheduler.scheduled.slice(before).find((m) => m.sessionId === w.id);
      if (!msg) {
        throw new Error("the launch turn did not detach");
      }
      return msg;
    }

    /* ------------------------------- the worked examples ------------------------------- */

    describe("a delete two minutes into a turn, from the mark on", () => {
      test("the worker sees the mark within 2 seconds, and the delete command behind it ends the turn and the session", async () => {
        const w = await world([LAUNCH_NEVER_ENDS, FOLLOW_UP]);
        const { run, seen, turnId } = await followedLaunch(w);
        // A prompt P2 waits in the queue.
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "P2",
          prompt: "second",
          sentAs: "queue",
        });
        // 12:00:00 to 12:02:00: sixty reads, no mark.
        for (let i = 0; i < 60; i++) {
          await tick(seen);
        }
        expect(b.clock.t).toBe(Date.parse("2026-12-26T12:02:00.000Z"));

        // 12:02:00 The API sends the command (the test holds it), writes the mark, fails P2 and answers.
        const command = w.cmd(del());
        await b.other.markDeleteRequested(w.id);
        await failOpenQueuedPrompts({ repo: b.other, now: b.clock.now }, w.id, {
          reason: "session_deleted",
          source: "rest",
        });
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: turnId,
        });

        // 12:02:02 The worker sees the mark, writes its last events and returns.
        b.clock.advance(MARK_POLL_MS);
        const res = await run;
        expect(res.batchItemFailures).toEqual([]);
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: turnId,
        });
        expect(w.said("worker_stopped_for_delete_mark")).toEqual([
          expect.objectContaining({ sessionId: w.id, turnId, markAgeMs: MARK_POLL_MS }),
        ]);

        // 12:02:04 The delete command is delivered, and Kiro confirms.
        b.clock.advance(MARK_POLL_MS);
        const out = await w.consumer.handleEvent({
          Records: [{ messageId: "m-del", body: JSON.stringify(command) }],
        });
        expect(out.batchItemFailures).toEqual([]);

        // 12:02:07 The record is closed: deleted, T1 failed with session_deleted.
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "deleted",
          activeTurnId: null,
          deletedTurnId: turnId,
        });
        expect((await b.repo.getSession(w.id))?.deletedReason).toBeUndefined();
        expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({
          status: "failed",
          stopReason: "session_deleted",
        });
        // One turn.failed for T1, one for the prompt P2 (failed by the API), and no turn.completed.
        expect(await w.endings(turnId)).toEqual([["turn.failed", "session_deleted"]]);
        expect(await w.endings("P2")).toEqual([["turn.failed", "queued_prompt_failed"]]);
        expect((await typesOf(w)).filter((t) => t === "turn.completed")).toEqual([]);
        expect(await b.repo.getQueuedPrompt(w.id, "P2")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        // Kiro was asked to delete the session once, and the metric says how long it took: 4 seconds.
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toHaveLength(1);
        expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toEqual([
          expect.objectContaining({ value: 2 * MARK_POLL_MS, unit: "Milliseconds" }),
        ]);
      });
    });

    describe("a followed turn and a detached one end the same way", () => {
      test("one turn.failed with session_deleted, no turn.completed, and a deleted session", async () => {
        // Followed: the worker stops for the mark.
        const f = await world([LAUNCH_NEVER_ENDS, FOLLOW_UP]);
        const followed = await followedLaunch(f);
        await b.other.markDeleteRequested(f.id);
        b.clock.advance(MARK_POLL_MS);
        await followed.run;
        await f.send(del(), "m-del");

        // Detached: the catch-up is scheduled, the mark lands, the delete runs behind it.
        const d = await world([LAUNCH_NEVER_ENDS, FOLLOW_UP]);
        const msg = await detachedLaunch(d);
        await b.other.markDeleteRequested(d.id);
        await d.send(del(), "m-del");

        for (const [w, turnId] of [
          [f, followed.turnId],
          [d, msg.turnId],
        ] as const) {
          expect(await w.endings(turnId)).toEqual([["turn.failed", "session_deleted"]]);
          expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({
            status: "failed",
            stopReason: "session_deleted",
          });
          expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
          expect((await typesOf(w)).filter((t) => t === "turn.completed")).toEqual([]);
        }
        // The round of the catch-up that comes after the delete finds the session deleted.
        expect((await d.consumer.catchUpOnce(msg)).state).toBe("stale");
        expect(await d.endings(msg.turnId)).toEqual([["turn.failed", "session_deleted"]]);
      });
    });

    describe("the turn ends by itself in the same second", () => {
      test("it stays completed, the session is deleted, and the delete finds the turn ended", async () => {
        const w = await world([LAUNCH, FOLLOW_UP]);
        // The mark lands as the turn is about to end by itself: the worker has not looked yet.
        b.client.interleave(metaStatusWrite("idle"), async () => {
          await b.other.markDeleteRequested(w.id);
        });

        await w.send(launch());

        const turnId = (await b.repo.getSession(w.id))?.lastTurnId as string;
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle", activeTurnId: null });
        expect(await mark(w)).toBeDefined();
        expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({ status: "completed" });

        await w.send(del(), "m-del");

        expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
        expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({ status: "completed" });
        expect((await w.endings(turnId)).map((e) => e[0])).toEqual(["turn.completed"]);
      });
    });

    /* -------------------------------- the delete command -------------------------------- */

    describe("a caller's delete", () => {
      test("writes the mark when it is missing, before it asks Kiro", async () => {
        const seen: { mark: string | undefined; asked: number }[] = [];
        const holder: { w?: W } = {};
        const w = await idle(
          [LAUNCH, FOLLOW_UP],
          {},
          {
            kiroKeys: {
              forLogin: async () => {
                const w = holder.w;
                if (!w) {
                  return "ksk_test_key"; // the launch, before the test looks
                }
                seen.push({ mark: await mark(w), asked: w.spawner.specs.length });
                return "ksk_test_key";
              },
            },
          },
        );
        holder.w = w;
        seen.length = 0;
        const asked = w.spawner.specs.length;
        expect(await mark(w)).toBeUndefined();

        await w.send(del(), "m-del");

        // The key is read just before the engine starts: the mark was there, and Kiro was not asked.
        expect(seen).toEqual([{ mark: expect.any(String), asked }]);
        const s = await b.repo.getSession(w.id);
        expect(s?.status).toBe("deleted");
        expect(s?.deleteRequestedAt).toBe(seen[0]?.mark);
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toHaveLength(1);
      });

      test("is not stopped by a mark that cannot be written", async () => {
        const w = await idle();
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":at"] !==
              undefined,
          () => {
            throw new Error("the table refused the mark");
          },
        );

        const res = await w.send(del(), "m-del");

        expect(res.batchItemFailures).toEqual([]);
        expect(w.said("delete_mark_write_failed")).toHaveLength(1);
        const s = await b.repo.getSession(w.id);
        expect(s?.status).toBe("deleted");
        expect(s?.deleteRequestedAt).toBeUndefined();
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toHaveLength(1);
        // Without a mark there is nothing to time.
        expect(w.sink.names()).not.toContain("TimeToDeleted");
      });

      test("delivered twice: no harm and no second mark", async () => {
        const w = await idle();
        await w.send(del(), "m-1");
        const first = await b.repo.getSession(w.id);
        const eventsAfterFirst = (await w.events()).length;
        b.clock.advance(60_000);

        const res = await w.send(del(), "m-2");

        expect(res.batchItemFailures).toEqual([]);
        const second = await b.repo.getSession(w.id);
        expect(second?.status).toBe("deleted");
        expect(second?.deleteRequestedAt).toBe(first?.deleteRequestedAt);
        expect(second?.deletedTurnId).toBe(first?.deletedTurnId);
        expect((await w.events()).length).toBe(eventsAfterFirst);
        expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toHaveLength(1);
      });

      test("delivered after the session is deleted without a mark: no mark is written", async () => {
        const w = await idle();
        await b.repo.patchSession(w.id, { status: "deleted", activeTurnId: null });

        const res = await w.send(del(), "m-del");

        expect(res.batchItemFailures).toEqual([]);
        expect((await b.repo.getSession(w.id))?.deleteRequestedAt).toBeUndefined();
        expect(w.sink.names()).not.toContain("TimeToDeleted");
      });
    });

    describe("a delete that finds the mark is never put off", () => {
      /** The order that broke it: marked, a queued prompt refused and left `delivered`, then the close. */
      async function markedWithRefusedPrompt() {
        const w = await idle();
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "t-queued",
          prompt: "later",
          sentAs: "queue",
          claimed: true,
        });
        await b.other.markDeleteRequested(w.id);
        await w.send({ ...prompt("t-queued", "queue"), queued: true }, "m-prompt");
        // The prompt was refused, and it stays `delivered`: nothing has failed it yet.
        expect((await b.repo.getQueuedPrompt(w.id, "t-queued"))?.status).toBe("delivered");
        expect(await b.repo.getTurn(w.id, "t-queued")).toBeNull();
        return w;
      }

      test("a marked session, a refused queued prompt, then a delete with source webhook: the session is deleted", async () => {
        const w = await markedWithRefusedPrompt();

        const res = await w.send(del("webhook"), "m-close");

        expect(res.batchItemFailures).toEqual([]);
        const s = await b.repo.getSession(w.id);
        expect(s?.status).toBe("deleted");
        expect(s?.closeAfterQueue).not.toBe(true);
        expect(await b.repo.getQueuedPrompt(w.id, "t-queued")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(w.said("auto_close_deferred_queue")).toEqual([]);
        expect(w.said("queued_prompts_failed_on_delete")).toHaveLength(1);
        expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toHaveLength(1);
      });

      test("the one read of the mark fails: the put-off finds the mark on the item it writes over", async () => {
        const w = await markedWithRefusedPrompt();
        // The first read of the session in the delete command is the look for the mark.
        b.client.interleave(metaRead, () => {
          throw new Error("the table is not answering");
        });

        const res = await w.send(del("webhook"), "m-close");

        expect(res.batchItemFailures).toEqual([]);
        expect(w.said("mark_read_failed")).toHaveLength(1);
        expect(w.said("auto_close_not_deferred_mark_found")).toHaveLength(1);
        expect(w.said("auto_close_deferred_queue")).toEqual([]);
        expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
        expect(await b.repo.getQueuedPrompt(w.id, "t-queued")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
      });

      test("the mark lands between the look and the write of the put-off", async () => {
        const w = await idle();
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "t-queued",
          prompt: "later",
          sentAs: "queue",
          claimed: true,
        });
        // The look finds no mark; the mark lands just before the put-off's own write, which carries
        // the condition that there is none and is refused.
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":owed"] === true,
          async () => {
            await b.other.markDeleteRequested(w.id);
          },
        );

        await w.send(del("webhook"), "m-close");

        expect(w.said("auto_close_not_deferred_mark_found")).toHaveLength(1);
        expect(w.said("auto_close_deferred_queue")).toEqual([]);
        expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
        expect((await b.repo.getSession(w.id))?.closeAfterQueue).not.toBe(true);
        expect(await b.repo.getQueuedPrompt(w.id, "t-queued")).toMatchObject({ status: "failed" });
      });

      test("without the mark the same close is put off, as before", async () => {
        const w = await idle();
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "t-queued",
          prompt: "later",
          sentAs: "queue",
          claimed: true,
        });

        await w.send(del("webhook"), "m-close");

        const s = await b.repo.getSession(w.id);
        expect(s).toMatchObject({ status: "idle", closeAfterQueue: true });
        expect(s?.deleteRequestedAt).toBeUndefined();
        expect((await b.repo.getQueuedPrompt(w.id, "t-queued"))?.status).toBe("delivered");
        expect(w.said("auto_close_deferred_queue")).toHaveLength(1);
      });

      test("an automatic close writes the mark itself, on its conditions, before it deletes", async () => {
        const w = await idle();

        await w.send(del("webhook"), "m-close");

        const s = await b.repo.getSession(w.id);
        expect(s?.status).toBe("deleted");
        expect(s?.deleteRequestedAt).toBeDefined();
        expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toHaveLength(1);
      });
    });

    /* --------------------------------- one end per turn --------------------------------- */

    describe("a turn whose start was stored and whose answer was lost", () => {
      /**
       * The write that gives the session its active turn is stored and its answer is lost, the mark
       * lands, and the SDK sends the write again: the repository refuses it as `deleting`, so the caller
       * hears `deleting`, the session carries the turn and no turn row exists.
       */
      function lostAnswer(
        when: (n: string, i: Record<string, unknown>) => boolean,
        then: () => Promise<unknown>,
      ) {
        const original = b.client.send.bind(b.client);
        let once = true;
        b.client.send = async (cmd) => {
          if (once && when(cmd.constructor.name, cmd.input)) {
            once = false;
            await original(cmd);
            await then();
          }
          return original(cmd);
        };
        return () => {
          b.client.send = original;
        };
      }
      const startsTurn = (n: string, input: Record<string, unknown>) =>
        metaStatusWrite("running")(n, input) &&
        typeof (input.ExpressionAttributeValues as Record<string, unknown>)[":activeTurnId"] ===
          "string";

      test("a launch: the delete writes one turn.failed for the turn, not two", async () => {
        const w = await world([LAUNCH, FOLLOW_UP]);
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "T-first",
          prompt: "first",
          sentAs: "launch",
          claimed: true,
        });
        const restore = lostAnswer(startsTurn, () => b.other.markDeleteRequested(w.id));
        try {
          await w.send({ ...launch(), turnId: "T-first" });
        } finally {
          restore();
        }
        // What the launch left: the session says the turn runs, there is no turn row, and the mark.
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: "T-first",
        });
        expect(await b.repo.getTurn(w.id, "T-first")).toBeNull();
        expect(await mark(w)).toBeDefined();

        await w.send(del(), "m-del");

        expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
        expect(await b.repo.getQueuedPrompt(w.id, "T-first")).toMatchObject({ status: "failed" });
        expect(await w.endings("T-first")).toEqual([["turn.failed", "queued_prompt_failed"]]);
      });

      test("a queued prompt: the delete writes one turn.failed for the turn, not two", async () => {
        const w = await idle();
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "T-q",
          prompt: "later",
          sentAs: "queue",
          claimed: true,
        });
        const restore = lostAnswer(startsTurn, () => b.other.markDeleteRequested(w.id));
        try {
          await w.send({ ...prompt("T-q", "queue"), queued: true }, "m-prompt");
        } finally {
          restore();
        }
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: "T-q",
        });
        expect(await b.repo.getTurn(w.id, "T-q")).toBeNull();

        await w.send(del(), "m-del");

        expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
        expect(await b.repo.getQueuedPrompt(w.id, "T-q")).toMatchObject({ status: "failed" });
        expect(await w.endings("T-q")).toEqual([["turn.failed", "queued_prompt_failed"]]);
      });

      test("the event of the prompt's failure could not be written: the turn writes its own end", async () => {
        const w = await idle();
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "T-q",
          prompt: "later",
          sentAs: "queue",
          claimed: true,
        });
        const restore = lostAnswer(startsTurn, () => b.other.markDeleteRequested(w.id));
        try {
          await w.send({ ...prompt("T-q", "queue"), queued: true }, "m-prompt");
        } finally {
          restore();
        }
        // The first event the delete writes is the prompt's failure, and the table refuses it (the
        // queue swallows that: the status and the feed event are written).
        b.client.interleave(eventSeqWrite, () => {
          throw new Error("the table refused the event");
        });

        await w.send(del(), "m-del");

        expect(await b.repo.getQueuedPrompt(w.id, "T-q")).toMatchObject({ status: "failed" });
        expect(await w.endings("T-q")).toEqual([["turn.failed", "session_deleted"]]);
      });

      test.each([
        ["another turn's turn.failed", "T-other", "session_deleted"],
        ["a refused command under its own id", "T-q", "operation_rejected"],
      ])(
        "%s is not the end of the turn: it writes its own when the prompt's event is lost",
        async (_what, onTurn, rawType) => {
          const w = await idle();
          await b.repo.putQueuedPrompt({
            sessionId: w.id,
            id: "T-q",
            prompt: "later",
            sentAs: "queue",
            claimed: true,
          });
          const restore = lostAnswer(startsTurn, () => b.other.markDeleteRequested(w.id));
          try {
            await w.send({ ...prompt("T-q", "queue"), queued: true }, "m-prompt");
          } finally {
            restore();
          }
          await b.repo.appendEvent(w.id, {
            turnId: onTurn,
            ts: new Date(b.clock.t).toISOString(),
            type: "turn.failed",
            rawType,
            replay: false,
            payload: {},
          });
          b.client.interleave(eventSeqWrite, () => {
            throw new Error("the table refused the event");
          });

          await w.send(del(), "m-del");

          // The turn's own end is written, once, besides what the log already said.
          expect((await w.endings("T-q")).filter((e) => e[1] === "session_deleted")).toEqual([
            ["turn.failed", "session_deleted"],
          ]);
        },
      );

      test("a wake turn, which has no queued prompt, still gets its one turn.failed", async () => {
        const w = await idle();
        // The wake's turn is stored on the session and has no row and no prompt on the queue.
        await b.repo.patchSession(w.id, { status: "running", activeTurnId: "T-wake" });
        await b.other.markDeleteRequested(w.id);

        await w.send(del(), "m-del");

        expect(await w.endings("T-wake")).toEqual([["turn.failed", "session_deleted"]]);
      });

      test("the prompt is asked before the row is ended: a read of it that fails leaves the row open, and the redelivery gives the turn its one end", async () => {
        const w = await idle();
        await b.repo.patchSession(w.id, { status: "running", activeTurnId: "T-q" });
        await b.repo.putTurn({
          PK: `SESSION#${w.id}`,
          SK: "TURN#T-q",
          id: "T-q",
          sessionId: w.id,
          prompt: "x",
          status: "running",
          stopReason: null,
          startedAt: new Date(b.clock.t).toISOString(),
          endedAt: null,
          metering: null,
          sendState: "sending",
        });
        // The prompt failed and its event was never written.
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "T-q",
          prompt: "x",
          sentAs: "queue",
          claimed: true,
        });
        await b.repo.failQueuedPrompt(w.id, "T-q", { reason: "not_sent", source: "rest" });
        await b.other.markDeleteRequested(w.id);
        b.client.interleave(
          (n, i) => n === "GetCommand" && String((i.Key as { SK?: string }).SK) === "QPROMPT#T-q",
          () => {
            throw Object.assign(new Error("injected"), { name: "InternalServerError" });
          },
        );
        expect((await w.send(del(), "m-1")).batchItemFailures).toHaveLength(1);
        expect(await b.repo.getTurn(w.id, "T-q")).toMatchObject({ status: "running" });
        expect((await w.send(del(), "m-2")).batchItemFailures).toEqual([]);
        expect(await w.endings("T-q")).toEqual([["turn.failed", "session_deleted"]]);
      });

      test("a delete delivered twice leaves one turn.failed for a turn with no row, with the mark or without it (q9q48kas)", async () => {
        for (const marked of [true, false]) {
          const w = await idle();
          await b.repo.patchSession(w.id, { status: "running", activeTurnId: "T-wake" });
          if (marked) {
            await b.other.markDeleteRequested(w.id);
          }

          await w.send(del(), "m-1");
          await w.send(del(), "m-2");

          expect(await w.endings("T-wake")).toEqual([["turn.failed", "session_deleted"]]);
        }
      });

      test("without the mark: Kiro no longer has the session, and the turn with no row gets one turn.failed (q9q48kas)", async () => {
        const w = await world([LAUNCH, DETACHED_GONE]);
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "T-first",
          prompt: "first",
          sentAs: "launch",
          claimed: true,
        });
        await w.send({ ...launch(), turnId: "T-first" });
        // A session that runs a turn with no row (a worker died between the two writes), unmarked.
        await b.repo.patchSession(w.id, { status: "running", activeTurnId: "T-lost" });
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "T-lost",
          prompt: "x",
          sentAs: "queue",
          claimed: true,
        });

        await w.consumer.catchUpOnce({
          kind: "catchUp",
          sessionId: w.id,
          kiroSessionId: CLOUD,
          turnId: "T-lost",
          afterSeq: 0,
          attempt: 1,
          detachedAt: b.clock.t,
        });

        expect((await b.repo.getSession(w.id))?.deletedReason).toBe("external");
        // One: the prompt's own end is the turn's end, and the close and the delete it finishes
        // find it in the log. (It was three before issue q9q48kas: the turn ended twice, its prompt once.)
        expect(await w.endings("T-lost")).toEqual([["turn.failed", "queued_prompt_failed"]]);
      });
    });

    /* ------- endedByItsPrompt in a session without the mark: one end for each entry ------- */

    describe("Kiro no longer has an unmarked session: one end for each state of the turn's entry", () => {
      type Entry = "none" | "queued" | "delivered" | "started" | "failed" | "failed, no event";
      type Log = "nothing" | "turn.completed";
      const ENTRIES: Entry[] = [
        "none",
        "queued",
        "delivered",
        "started",
        "failed",
        "failed, no event",
      ];
      for (const row of ["a row", "no row"] as const) {
        for (const entry of ENTRIES) {
          // A completion in the log beside an open row (or no row) is a worker that died between
          // the event and the row's end. Its prompt had started, or it has no entry (a wake, a
          // launch or a prompt of the version before): a prompt still queued or delivered never
          // runs, and one that failed does not since issue w2d84w8s. A prompt that failed without
          // its event and ran anyway is that issue's state from before; it keeps the rule that only
          // a `turn.failed` says that the prompt owned the end.
          const logs: Log[] =
            entry === "none" || entry === "started" || entry === "failed, no event"
              ? ["nothing", "turn.completed"]
              : ["nothing"];
          for (const logged of logs) {
            test(`${row}, entry ${entry}, log ${logged}`, async () => {
              const w = await world([LAUNCH, DETACHED_GONE]);
              await b.repo.putQueuedPrompt({
                sessionId: w.id,
                id: "T-first",
                prompt: "first",
                sentAs: "launch",
                claimed: true,
              });
              await w.send({ ...launch(), turnId: "T-first" });
              await b.repo.patchSession(w.id, { status: "running", activeTurnId: "T-x" });
              if (row === "a row") {
                await b.repo.putTurn({
                  PK: `SESSION#${w.id}`,
                  SK: "TURN#T-x",
                  id: "T-x",
                  sessionId: w.id,
                  prompt: "x",
                  status: "running",
                  stopReason: null,
                  startedAt: new Date(b.clock.t).toISOString(),
                  endedAt: null,
                  metering: null,
                  sendState: "sending",
                });
              }
              if (entry !== "none") {
                await b.repo.putQueuedPrompt({
                  sessionId: w.id,
                  id: "T-x",
                  prompt: "x",
                  sentAs: "queue",
                  claimed: entry !== "queued",
                });
                if (entry === "started") {
                  await b.repo.startQueuedPrompt(w.id, "T-x");
                }
                if (entry === "failed") {
                  await failQueuedPrompt({ repo: b.other, now: b.clock.now }, w.id, "T-x", {
                    reason: "not_sent",
                    source: "rest",
                  });
                }
                if (entry === "failed, no event") {
                  await b.repo.failQueuedPrompt(w.id, "T-x", {
                    reason: "not_sent",
                    source: "rest",
                  });
                }
              }
              if (logged === "turn.completed") {
                await b.repo.appendEvent(w.id, {
                  turnId: "T-x",
                  ts: new Date(b.clock.t).toISOString(),
                  type: "turn.completed",
                  rawType: "turn_completion",
                  replay: false,
                  payload: {},
                });
              }

              await w.consumer.catchUpOnce({
                kind: "catchUp",
                sessionId: w.id,
                kiroSessionId: CLOUD,
                turnId: "T-x",
                afterSeq: 0,
                attempt: 1,
                detachedAt: b.clock.t,
              });

              expect((await b.repo.getSession(w.id))?.deletedReason).toBe("external");
              const ends = await w.endings("T-x");
              const turn = await b.repo.getTurn(w.id, "T-x");
              if (logged === "turn.completed" && row === "a row") {
                // The completion does not say that the prompt owned the end, so the delete ends the
                // open row as it ends any turn it finds running (ADR sfnv3ncg: an event written just
                // before the delete stays ahead of the delete's own failure), and no row says that
                // its prompt failed.
                w.exempt = {
                  reason: "sfnv3ncg: a completion written before the delete, then the delete's end",
                  ends: {
                    "T-x": [
                      ["turn.completed", "turn_completion"],
                      ["turn.failed", "session_deleted_externally"],
                    ],
                  },
                };
                return;
              }
              expect(ends, JSON.stringify(ends)).toHaveLength(1);
              if (logged === "turn.completed") {
                // No row: the log is the only record of the end. It stands, and nothing is added.
                expect(ends).toEqual([["turn.completed", "turn_completion"]]);
              } else if (entry === "queued" || entry === "delivered" || entry === "failed") {
                expect(ends).toEqual([["turn.failed", "queued_prompt_failed"]]);
              } else {
                expect(ends).toEqual([["turn.failed", "session_deleted_externally"]]);
              }
              if (turn !== null && logged === "nothing") {
                expect(turn).toMatchObject({
                  status: "failed",
                  stopReason: "session_deleted_externally",
                });
              }
            });
          }
        }
      }
    });

    /* ------------------------------------- the reason ------------------------------------- */

    describe("Kiro says that the session is gone", () => {
      const reasonOf = async (w: W) => (await b.repo.getSession(w.id))?.deletedReason;

      test("a turn finds it, and the session has the mark: session_deleted, not external", async () => {
        const w = await idle([LAUNCH, GONE]);
        // P2 is claimed and starts as the turn; P3 waits behind it.
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "P2",
          prompt: "second",
          sentAs: "queue",
          claimed: true,
        });
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "P3",
          prompt: "third",
          sentAs: "queue",
        });
        // The mark lands once the turn has begun, right after the worker's read before the load
        // (task 1.3: a mark that is there before that read stops the turn, and Kiro is not asked).
        afterRead(w, "session_load", () => b.other.markDeleteRequested(w.id));

        await w.send({ ...prompt("P2", "queue"), queued: true }, "m-prompt");

        const s = await b.repo.getSession(w.id);
        expect(s?.status).toBe("deleted");
        expect(await reasonOf(w)).toBeUndefined();
        expect(await b.repo.getTurn(w.id, "P2")).toMatchObject({
          status: "failed",
          stopReason: "session_deleted",
        });
        expect(await w.endings("P2")).toEqual([["turn.failed", "session_deleted"]]);
        expect(await b.repo.getQueuedPrompt(w.id, "P3")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(
          (await w.events()).filter((e) => e.rawType === "session_deleted_externally"),
        ).toEqual([]);
        expect(w.sink.names()).not.toContain("SessionsDeletedExternally");
        expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toHaveLength(1);
      });

      test("a catch-up round finds it, and the session has the mark: session_deleted, not external", async () => {
        const w = await world([LAUNCH_NEVER_ENDS, DETACHED_GONE]);
        const msg = await detachedLaunch(w);
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "P2",
          prompt: "second",
          sentAs: "queue",
        });
        // The mark lands after the round has read the session and before Kiro's answer is handled.
        let reads = 0;
        b.client.interleave(
          (n, input) =>
            n === "GetCommand" && (input.Key as { SK?: string }).SK === "META" && ++reads === 2,
          async () => {
            await b.other.markDeleteRequested(w.id);
          },
        );

        const result = await w.consumer.catchUpOnce(msg);

        expect(result.state).toBe("stale");
        expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
        expect(await reasonOf(w)).toBeUndefined();
        expect(await w.endings(msg.turnId)).toEqual([["turn.failed", "session_deleted"]]);
        expect(await b.repo.getQueuedPrompt(w.id, "P2")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(w.sink.names()).not.toContain("SessionsDeletedExternally");
      });

      test("the reconcile finds it, and the session has the mark: session_deleted, not external", async () => {
        const w = await idle([LAUNCH, GONE]);
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "P2",
          prompt: "second",
          sentAs: "queue",
        });
        await b.other.markDeleteRequested(w.id);

        await w.send(
          { kind: "reconcile", sub: SUB, sessionId: w.id, commandId: "c-reconcile" },
          "m-rec",
        );

        expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
        expect(await reasonOf(w)).toBeUndefined();
        expect(await b.repo.getQueuedPrompt(w.id, "P2")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(
          (await w.events()).filter((e) => e.rawType === "session_deleted_externally"),
        ).toEqual([]);
        expect(w.sink.names()).not.toContain("SessionsDeletedExternally");
      });

      test("the mark lands while the close runs: the item it writes over has it, so the reason is not external", async () => {
        const w = await idle([LAUNCH, GONE]);
        // The close reads the session without a mark, writes its event, and then the mark lands.
        b.client.interleave(eventSeqWrite, async () => {
          await b.other.markDeleteRequested(w.id);
        });

        await w.send(
          { kind: "reconcile", sub: SUB, sessionId: w.id, commandId: "c-reconcile" },
          "m-rec",
        );

        expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
        expect(await reasonOf(w)).toBeUndefined();
      });

      test("without the mark nothing changes: external, for each of the three", async () => {
        const reconciled = await idle([LAUNCH, GONE]);
        await reconciled.send(
          { kind: "reconcile", sub: SUB, sessionId: reconciled.id, commandId: "c-r" },
          "m-rec",
        );
        expect(await reasonOf(reconciled)).toBe("external");

        const prompted = await idle([LAUNCH, GONE]);
        await prompted.send(prompt("t-2", "steer"), "m-prompt");
        expect(await reasonOf(prompted)).toBe("external");
        expect(await prompted.endings("t-2")).toEqual([
          ["turn.failed", "session_deleted_externally"],
        ]);

        const caught = await world([LAUNCH_NEVER_ENDS, DETACHED_GONE]);
        const msg = await detachedLaunch(caught);
        await caught.consumer.catchUpOnce(msg);
        expect(await reasonOf(caught)).toBe("external");
        expect(await caught.endings(msg.turnId)).toEqual([
          ["turn.failed", "session_deleted_externally"],
        ]);
        for (const w of [reconciled, prompted, caught]) {
          expect(w.sink.names()).toContain("SessionsDeletedExternally");
          // No mark, no time to measure.
          expect(w.sink.names()).not.toContain("TimeToDeleted");
        }
      });
    });
  });
}

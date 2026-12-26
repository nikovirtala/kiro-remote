/**
 * Task 1.2 (issue yame00wh, ADR tdqj4fjt, design 5.2): a worker that follows a turn reads the
 * session's delete mark every 2 seconds and stops when it is there, and so does a catch-up round.
 * The worker is the real consumer. Most cases use the fake ACP agent as the engine; the ones that
 * need an exact order (both contenders ready, a read that is held, an event that cannot be written)
 * hand `runTurn` an engine of their own. Each case runs on the in-memory fake and on the AWS
 * Emulator (skipped unless KIRO_REMOTE_EMULATOR_TEST=1; see docs/testing.md). Time is a
 * {@link ManualClock}: the 2 seconds and the detach timer pass when a test says so.
 *
 * The mark is written by `markDeleteRequested` on a client of its own (`b.other`), as the API will
 * write it in task 1.4.
 */

import type { SessionMetaItem } from "@nikovirtala/kiro-remote-core";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MARK_POLL_MS } from "../src/lambda-consumer.ts";
import {
  type Backend,
  backends,
  clearHooks,
  eventSeqWrite,
  holdFollowerReads,
  metaRead,
  type ReadSpy,
  spyOnReads,
  tick as tickOn,
  until,
  worldOn,
} from "./mark-world.ts";
import { DETACHED_DONE, LAUNCH, LAUNCH_NEVER_ENDS, launch, prompt } from "./queue-harness.ts";

const CLOUD = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";

/** An engine of the test's own: what `runTurn` needs of it, and nothing else. */
function stubEngine() {
  const handlers = new Set<(sessionId: string, update: unknown) => void>();
  let answer: (r: { stopReason?: string }) => void = () => {};
  let fail: (err: unknown) => void = () => {};
  const promise = new Promise<{ stopReason?: string }>((resolve, reject) => {
    answer = resolve;
    fail = reject;
  });
  return {
    engine: {
      onUpdate(fn: (sessionId: string, update: unknown) => void) {
        handlers.add(fn);
        return () => handlers.delete(fn);
      },
      prompt: () => promise,
    },
    say(text: string) {
      for (const h of handlers) {
        h(CLOUD, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      }
    },
    /** Kiro's own end of the turn: its `turn_completion`, which comes before the answer to the prompt. */
    complete(status = "end_turn") {
      for (const h of handlers) {
        h(CLOUD, {
          sessionUpdate: "session_info_update",
          _meta: { kiro: { kind: "turn_completion" } },
          status,
        });
      }
    },
    /** A completion of the turn that the session's history replays, which is not this turn's end. */
    completeReplay() {
      for (const h of handlers) {
        h(CLOUD, {
          sessionUpdate: "session_info_update",
          _meta: { kiro: { kind: "turn_completion", replay: true } },
          status: "end_turn",
        });
      }
    },
    /** The answer to the prompt, after Kiro's completion, as Kiro sends them. */
    answer(stopReason = "end_turn") {
      this.complete(stopReason);
      answer({ stopReason });
    },
    /** The answer alone: not what Kiro does, for the test of an answer that is in hand. */
    answerOnly: (stopReason = "end_turn") => answer({ stopReason }),
    /** The prompt fails. */
    fail: (err: unknown) => fail(err),
  };
}

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(`a worker that follows a turn, on the ${name}`, () => {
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
      // Nothing a test started is left on the clock, and no hook of a test is left on the table.
      clearHooks(b);
      expect(b.clock.pending).toBe(0);
      // The row and the log of every turn agree, and say one end.
      await world.endsAgree();
    });

    const tick = (seen: ReadSpy, expectPending = 1) => tickOn(b, seen, expectPending);

    /** A session that is running a turn that this worker follows, with a stub for an engine. */
    async function followed(scenarios: unknown[] = [LAUNCH], turnId = "T1") {
      const w = await world(scenarios, {
        status: "running",
        kiroSessionId: CLOUD,
        activeTurnId: turnId,
      });
      await b.repo.putTurn({
        PK: `SESSION#${w.id}`,
        SK: `TURN#${turnId}`,
        id: turnId,
        sessionId: w.id,
        prompt: "do it",
        status: "running",
        stopReason: null,
        startedAt: new Date(b.clock.t).toISOString(),
        endedAt: null,
        metering: null,
        trigger: { source: "user", deliveryIds: [] },
      } as never);
      const stub = stubEngine();
      const internals = w.consumer as unknown as {
        refresh(id: string): Promise<{ rt: unknown }>;
        runTurn(
          rt: unknown,
          engine: unknown,
          turnId: string,
          text: string,
          place: { afterSeq: number; turnOrdinal: number },
          opts: { remainingTimeMs?: () => number },
        ): Promise<void>;
      };
      const run = async (opts: { remainingTimeMs?: () => number } = {}) => {
        const { rt } = await internals.refresh(w.id);
        await internals.runTurn(
          rt,
          stub.engine,
          turnId,
          "do it",
          { afterSeq: 0, turnOrdinal: 1 },
          opts,
        );
      };
      return { w, stub, run };
    }

    const sentOf = (w: W) => ({
      commands: w.commands.commands.length,
      github: w.githubQueue.sent.length,
      catchUps: w.scheduler.scheduled.length,
    });
    const typesOf = async (w: W) => (await w.events()).map((e) => e.type);

    /* ------------------------------ the third contender ------------------------------ */

    describe("the mark wins the race", () => {
      test("a mark during a followed turn: the worker returns within 5 seconds, writes what it held, and settles nothing", async () => {
        const w = await world([LAUNCH_NEVER_ENDS]);
        const sent = sentOf(w);
        const seen = spyOnReads(w);
        let returned = false;
        const run = w.send(launch()).then((r) => {
          returned = true;
          return r;
        });
        await until(
          async () => (await typesOf(w)).length > 0 && b.clock.pending === 1,
          "the turn to be followed",
        );
        const turnId = (await b.repo.getSession(w.id))?.activeTurnId as string;
        expect(turnId).toBeTruthy();

        await tick(seen); // 2 s after the start: no mark
        await b.other.markDeleteRequested(w.id); // another process, 0 s after the last read
        b.clock.advance(MARK_POLL_MS - 1);
        await new Promise((r) => setTimeout(r, 20));
        expect(returned).toBe(false); // the next read is due in 1 ms
        b.clock.advance(1);
        const res = await run;

        // 2 seconds after the mark, well inside the 5 that DL-6 allows.
        expect(res.batchItemFailures).toEqual([]);
        const s = await b.repo.getSession(w.id);
        // Still `running` with its turn: the delete command behind this one ends it.
        expect(s).toMatchObject({ status: "running", activeTurnId: turnId });
        expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({ status: "running" });
        // What the worker held was written: the text of the chunk that had not been flushed.
        const text = (await w.events()).filter((e) => /message/.test(e.type));
        expect(JSON.stringify(text.map((e) => e.payload))).toContain("Hello wo");
        // No settle, harvest, drain or catch-up, and nothing says the turn ended.
        expect((await typesOf(w)).filter((t) => /^turn\.(completed|failed)$/.test(t))).toEqual([]);
        expect(sentOf(w)).toEqual(sent);
        expect(w.sink.names()).not.toContain("TurnDuration");
        expect(w.sink.names()).not.toContain("CloudTurnFailed");
        expect(w.sink.names()).not.toContain("TurnDetached");
        expect(w.consumer.runtime(w.id)).toBeUndefined();
        // One line, with the session, the turn and how old the mark was.
        expect(w.said("worker_stopped_for_delete_mark")).toEqual([
          expect.objectContaining({
            sessionId: w.id,
            turnId,
            markAgeMs: MARK_POLL_MS,
            stoppedIn: "turn",
          }),
        ]);
        expect(seen.maxInFlight).toBe(1);
      });

      test("a mark that is there when the first read is made stops the worker at once", async () => {
        const { w, stub, run } = await followed();
        const sent = sentOf(w);

        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        await b.other.markDeleteRequested(w.id);
        stub.say("held");
        b.clock.advance(MARK_POLL_MS);
        await done;

        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: "T1",
        });
        expect(w.said("worker_stopped_for_delete_mark")).toHaveLength(1);
        expect(JSON.stringify((await w.events()).map((e) => e.payload))).toContain("held");
        expect(sentOf(w)).toEqual(sent);
      });
    });

    describe("the reads", () => {
      test("one read at a time: the next is scheduled when the last has answered", async () => {
        const { w, stub, run } = await followed();
        const seen = spyOnReads(w);
        let release: () => void = () => {};
        const held = new Promise<void>((r) => {
          release = r;
        });

        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        b.client.interleave(metaRead, () => held);
        b.clock.advance(MARK_POLL_MS);
        await until(() => seen.started === 1, "the first read to begin");
        // 10 seconds pass while the read is held: no second read, no second timer.
        b.clock.advance(10_000);
        await new Promise((r) => setTimeout(r, 20));
        expect(seen.started).toBe(1);
        expect(b.clock.pending).toBe(0);

        release();
        await until(() => b.clock.pending === 1, "the next read to be scheduled");
        expect(seen.maxInFlight).toBe(1);
        expect(b.clock.dueIn()).toEqual([MARK_POLL_MS]);

        stub.answer();
        await done;
      });

      test("a turn that ends by itself leaves no timer and no read", async () => {
        const { w, stub, run } = await followed();
        const seen = spyOnReads(w);
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        stub.answer();
        await done;

        expect(seen.started).toBe(0);
        expect(b.clock.pending).toBe(0);
        expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "completed" });
      });

      test("a turn that ends by itself leaves neither the detach timer nor the read on the clock", async () => {
        const { w, stub, run } = await followed();
        const done = run({ remainingTimeMs: () => 300 });
        await until(() => b.clock.pending === 2, "the timers to be set");
        stub.answer();
        await done;

        expect(b.clock.pending).toBe(0);
        expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "completed" });
      });

      test.each([
        ["finds the mark", true],
        ["finds none", false],
      ])(
        "a read that is under way when the turn ends by itself, and %s, changes nothing and starts no timer",
        async (_what, marked) => {
          const { w, stub, run } = await followed();
          const seen = spyOnReads(w);
          let release: () => void = () => {};
          const done = run();
          await until(() => b.clock.pending === 1, "the first read to be scheduled");
          if (marked) {
            await b.other.markDeleteRequested(w.id);
          }
          b.client.interleave(metaRead, () => new Promise<void>((r) => (release = r)));
          b.clock.advance(MARK_POLL_MS);
          await until(() => seen.inFlight === 1, "the read to be under way");

          stub.answer();
          await done;
          release();
          await until(() => seen.inFlight === 0, "the read to answer");
          await new Promise((r) => setTimeout(r, 20));

          // The turn stayed completed and the worker went on as for a turn that ended: no stop line.
          expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "completed" });
          expect(w.said("worker_stopped_for_delete_mark")).toEqual([]);
          expect(b.clock.pending).toBe(0);
          expect(seen.started).toBe(1);
        },
      );

      test("a turn of 13.5 minutes makes 405 reads, and no read is made after it has ended", async () => {
        const { w, stub, run } = await followed();
        const seen = spyOnReads(w);
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        const thirteenAndAHalfMinutes = 13.5 * 60 * 1000;
        for (let at = MARK_POLL_MS; at <= thirteenAndAHalfMinutes; at += MARK_POLL_MS) {
          await tick(seen);
        }
        expect(seen.finished).toBe(405);
        stub.answer();
        await done;
        expect(b.clock.pending).toBe(0);
        expect(seen.started).toBe(405);
      });

      test("a read that fails counts as no mark, is logged once for the turn, and the race goes on", async () => {
        const { w, stub, run } = await followed();
        const seen = spyOnReads(w);
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        for (let i = 0; i < 3; i++) {
          b.client.interleave(metaRead, () => {
            throw new Error(`the table is not answering (${i})`);
          });
        }

        await tick(seen);
        await tick(seen);
        await tick(seen);
        expect(w.said("mark_read_failed")).toHaveLength(1);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "running" });

        // The race goes on: the mark is found by the next read that works.
        await b.other.markDeleteRequested(w.id);
        b.clock.advance(MARK_POLL_MS);
        await done;
        expect(w.said("worker_stopped_for_delete_mark")).toHaveLength(1);
        expect(w.said("mark_read_failed")).toHaveLength(1);
        void stub;
      });

      test("without the mark, the only new thing is the reads: the turn ends as it always did", async () => {
        const { w, stub, run } = await followed();
        const seen = spyOnReads(w);
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        stub.say("Hello");
        await tick(seen);
        await tick(seen);
        stub.answer("end_turn");
        await done;

        expect(seen.finished).toBe(2);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle", activeTurnId: null });
        expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({
          status: "completed",
          stopReason: "end_turn",
        });
        expect(w.said("worker_stopped_for_delete_mark")).toEqual([]);
        expect(w.said("mark_read_failed")).toEqual([]);
        expect(b.clock.pending).toBe(0);
        // The settle ran: a harvest was asked for.
        expect(w.githubQueue.sent.filter((m) => m.sessionId === w.id)).toHaveLength(1);
      });
    });

    describe("an event that cannot be written", () => {
      test("after the mark: logged and dropped, the worker returns and the delete is not kept waiting", async () => {
        const { w, stub, run } = await followed();
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        await b.other.markDeleteRequested(w.id);
        stub.say("held and lost");
        for (let i = 0; i < 4; i++) {
          b.client.interleave(eventSeqWrite, () => {
            throw new Error("the table refused the event");
          });
        }
        b.clock.advance(MARK_POLL_MS);

        await expect(done).resolves.toBeUndefined();
        expect(w.said("turn_events_dropped_for_delete_mark")).toHaveLength(1);
        expect(w.said("worker_stopped_for_delete_mark")).toHaveLength(1);
        expect(JSON.stringify((await w.events()).map((e) => e.payload))).not.toContain(
          "held and lost",
        );
      });

      test("before the mark: as today, the write error is raised when the turn ends", async () => {
        const { w, stub, run } = await followed();
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        b.client.interleave(eventSeqWrite, () => {
          throw new Error("the table refused the event");
        });
        stub.say("lost");
        stub.answer(); // the flush at the end writes the held chunk, which fails

        await expect(done).rejects.toThrow("the table refused the event");
        expect(w.said("turn_events_dropped_for_delete_mark")).toEqual([]);
      });
    });

    /* ------------------------------------- ties -------------------------------------- */

    describe("both contenders are ready", () => {
      /** Make the read of the mark answer when the test says, and the prompt at the same moment. */
      async function bothAtOnce(order: "mark first" | "answer first") {
        const { w, stub, run } = await followed();
        const held = holdFollowerReads(w);
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        await b.other.markDeleteRequested(w.id);
        b.clock.advance(MARK_POLL_MS);
        const at = (await b.repo.getSession(w.id))?.deleteRequestedAt as string;
        // In one synchronous step, so that neither is seen before the other is ready.
        w.exempt = {
          reason: "the answer alone: Kiro sends its completion first",
          // The stub answers without the completion Kiro sends first: the turn completes, and its
          // log holds no end at all. That is what this test pins, and nothing else may be there.
          ends: { T1: [] },
        };
        if (order === "mark first") {
          held.found(at);
          stub.answerOnly();
        } else {
          stub.answerOnly();
          held.found(at);
        }
        await done;
        return w;
      }

      test.each(["mark first", "answer first"] as const)(
        "%s: the turn that ended by itself stays completed",
        async (order) => {
          const w = await bothAtOnce(order);

          expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({
            status: "completed",
            stopReason: "end_turn",
          });
          expect(await b.repo.getSession(w.id)).toMatchObject({
            status: "idle",
            activeTurnId: null,
          });
          expect(w.said("worker_stopped_for_delete_mark")).toEqual([]);
          expect(b.clock.pending).toBe(0);
        },
      );

      test("the mark and the detach timer: a marked session is never handed to a catch-up", async () => {
        const { w, run } = await followed();
        const sent = sentOf(w);
        const done = run({ remainingTimeMs: () => 300 }); // detach after 300 - 100 ms
        await until(() => b.clock.pending === 2, "the timers to be set");
        await b.other.markDeleteRequested(w.id);
        expect(b.clock.dueIn()).toEqual([200, MARK_POLL_MS]);

        b.clock.advance(200); // the detach timer, before the next read
        await done;

        expect(sentOf(w)).toEqual(sent); // no catch-up, and nothing else
        expect(w.said("turn_detached")).toEqual([]);
        expect(w.said("worker_stopped_for_delete_mark")).toEqual([
          expect.objectContaining({ sessionId: w.id, turnId: "T1", stoppedIn: "turn" }),
        ]);
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: "T1",
        });
        expect(b.clock.pending).toBe(0);
      });

      test("the detach timer, the mark and an event that cannot be written: the mark is looked at first", async () => {
        const { w, stub, run } = await followed();
        const sent = sentOf(w);
        const done = run({ remainingTimeMs: () => 300 });
        await until(() => b.clock.pending === 2, "the timers to be set");
        await b.other.markDeleteRequested(w.id);
        stub.say("held and lost");
        b.client.interleave(eventSeqWrite, () => {
          throw new Error("the table refused the event");
        });

        b.clock.advance(200);

        await expect(done).resolves.toBeUndefined();
        expect(w.said("turn_events_dropped_for_delete_mark")).toHaveLength(1);
        expect(sentOf(w)).toEqual(sent);
      });

      test("the detach timer, no mark and an event that cannot be written: as before, the error is raised", async () => {
        const { w, stub, run } = await followed();
        const done = run({ remainingTimeMs: () => 300 });
        await until(() => b.clock.pending === 2, "the timers to be set");
        stub.say("held and lost");
        b.client.interleave(eventSeqWrite, () => {
          throw new Error("the table refused the event");
        });

        b.clock.advance(200);

        await expect(done).rejects.toThrow("the table refused the event");
        expect(w.said("turn_events_dropped_for_delete_mark")).toEqual([]);
      });

      test("the detach timer without a mark: the turn is handed to a catch-up, as before", async () => {
        const { w, run } = await followed();
        const sent = sentOf(w);
        const done = run({ remainingTimeMs: () => 300 });
        await until(() => b.clock.pending === 2, "the timers to be set");

        b.clock.advance(200);
        await done;

        expect(sentOf(w)).toEqual({ ...sent, catchUps: sent.catchUps + 1 });
        expect(w.said("turn_detached")).toHaveLength(1);
        expect(w.sink.sum("TurnDetached")).toBe(1);
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: "T1",
        });
      });
    });

    /* ------------------------- a turn that Kiro has completed ------------------------- */

    describe("the mark is found after Kiro has completed the turn", () => {
      const completions = async (w: W) =>
        (await w.events()).filter((e) => e.type === "turn.completed" && e.turnId === "T1");

      test.each([
        ["the answer comes late", true],
        ["the answer never comes", false],
      ])(
        "the completion is seen and %s: the turn stays completed, with no wait for the answer",
        async (_what, lateAnswer) => {
          const { w, stub, run } = await followed();
          const startedAt = b.clock.t;
          const done = run();
          await until(() => b.clock.pending === 1, "the first read to be scheduled");
          stub.complete();
          await until(
            async () => (await completions(w)).length === 1,
            "the completion to be written",
          );
          await b.other.markDeleteRequested(w.id);

          // One read, 2 seconds on: the worker takes the completion as the end of the turn.
          b.clock.advance(MARK_POLL_MS);
          await done;
          if (lateAnswer) {
            stub.answer();
            await new Promise((r) => setTimeout(r, 20));
          }

          expect(b.clock.t - startedAt).toBeLessThanOrEqual(MARK_POLL_MS);
          expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({
            status: "completed",
            stopReason: "end_turn",
          });
          expect(await b.repo.getSession(w.id)).toMatchObject({
            status: "idle",
            activeTurnId: null,
          });
          expect(await completions(w)).toHaveLength(1);
          expect(w.said("worker_stopped_for_delete_mark")).toEqual([]);

          // The delete finds the turn ended: it stays completed, and the log has no turn.failed for it.
          await w.send(
            { kind: "delete", sub: "user-sub-1", sessionId: w.id, commandId: "c-del" },
            "m-del",
          );
          expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
          expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "completed" });
          expect(await w.endings("T1")).toEqual([["turn.completed", "session_info_update"]]);
        },
      );

      test("the completion is among the events the worker still holds when the mark wins", async () => {
        const { w, stub, run } = await followed();
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        // The write of the completion is held: the worker has seen it and not yet stored it.
        let release: () => void = () => {};
        let held = false;
        b.client.interleave(eventSeqWrite, () => {
          held = true;
          return new Promise<void>((r) => (release = r));
        });
        stub.complete();
        await until(() => held, "the write of the completion to be held");
        await b.other.markDeleteRequested(w.id);
        b.clock.advance(MARK_POLL_MS);
        await until(() => b.clock.pending === 0, "the read to be made");
        release();
        await done;

        expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "completed" });
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle", activeTurnId: null });
        expect(await completions(w)).toHaveLength(1);
        expect(w.said("worker_stopped_for_delete_mark")).toEqual([]);
      });

      test.each([
        ["the mark", false],
        ["the detach timer in a marked session", true],
      ])(
        "the completion and the answer arrive while the held events are written, after %s has won: one end, the delete's",
        async (_what, detach) => {
          const { w, stub, run } = await followed();
          const sent = sentOf(w);
          const done = run(detach ? { remainingTimeMs: () => 300 } : {});
          await until(() => b.clock.pending === (detach ? 2 : 1), "the timers to be set");
          await b.other.markDeleteRequested(w.id);
          stub.say("held");
          let release: () => void = () => {};
          let held = false;
          b.client.interleave(eventSeqWrite, () => {
            held = true;
            return new Promise<void>((r) => (release = r));
          });
          b.clock.advance(detach ? 200 : MARK_POLL_MS);
          await until(() => held, "the held events to be written");
          // Nobody listens to the completion any more, and the answer comes with it.
          stub.complete();
          stub.answer();
          release();
          await done;

          expect(w.said("worker_stopped_for_delete_mark")).toHaveLength(1);
          expect(sentOf(w)).toEqual(sent);
          expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "running" });
          expect(await completions(w)).toEqual([]);
          await w.send(
            { kind: "delete", sub: "user-sub-1", sessionId: w.id, commandId: "c-del" },
            "m-del",
          );
          expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({
            status: "failed",
            stopReason: "session_deleted",
          });
          expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
        },
      );

      test("the completion Kiro replays from history is not the end of the turn", async () => {
        const { w, stub, run } = await followed();
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        stub.completeReplay();
        await b.other.markDeleteRequested(w.id);
        b.clock.advance(MARK_POLL_MS);
        await done;

        expect(w.said("worker_stopped_for_delete_mark")).toHaveLength(1);
        expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "running" });
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: "T1",
        });
      });

      test("the completion's stop reason is the turn's", async () => {
        const { w, stub, run } = await followed();
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        stub.complete("max_tokens");
        await until(
          async () => (await completions(w)).length === 1,
          "the completion to be written",
        );
        await b.other.markDeleteRequested(w.id);
        b.clock.advance(MARK_POLL_MS);
        await done;

        expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({
          status: "completed",
          stopReason: "max_tokens",
        });
      });

      test("an answer that is in, an error, is the end of the turn and not the completion before it", async () => {
        const { w, stub, run } = await followed();
        w.exempt = {
          reason: "the log has the completion Kiro sent and the failure of the prompt after it",
          ends: {
            T1: [
              ["turn.completed", "session_info_update"],
              ["turn.failed", "turn_failed"],
            ],
          },
        };
        // The read of the mark answers in the same step in which the prompt fails: the mark wins the
        // race, and the answer is in hand when the worker stops.
        const held = holdFollowerReads(w);
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        await b.other.markDeleteRequested(w.id);
        stub.complete();
        await until(
          async () => (await completions(w)).length === 1,
          "the completion to be written",
        );
        b.clock.advance(MARK_POLL_MS);
        const at = (await b.repo.getSession(w.id))?.deleteRequestedAt as string;
        held.found(at);
        stub.fail(new Error("the prompt failed"));
        await done;

        expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "failed" });
        expect(w.said("worker_stopped_for_delete_mark")).toEqual([]);
      });

      test.each([
        ["written again", 1],
        ["not written again either", 2],
      ])("the completion's own write failed: it is %s", async (_what, refusals) => {
        const { w, stub, run } = await followed();
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        let refused = 0;
        for (let i = 0; i < refusals; i++) {
          b.client.interleave(eventSeqWrite, () => {
            refused++;
            throw new Error("the table refused the event");
          });
        }
        stub.complete();
        await until(() => refused === 1, "the write of the completion to fail");
        await b.other.markDeleteRequested(w.id);
        b.clock.advance(MARK_POLL_MS);
        await done;

        expect(w.said("turn_events_dropped_for_delete_mark")).toHaveLength(1);
        if (refusals === 1) {
          expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "completed" });
          expect(await completions(w)).toHaveLength(1);
        } else {
          // The row would say completed and the log nothing: the delete ends the turn as failed.
          expect(w.said("turn_completion_not_written_for_delete_mark")).toHaveLength(1);
          expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({ status: "running" });
          await w.send(
            { kind: "delete", sub: "user-sub-1", sessionId: w.id, commandId: "c-del" },
            "m-del",
          );
          expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({
            status: "failed",
            stopReason: "session_deleted",
          });
          expect(await completions(w)).toEqual([]);
        }
      });

      test("the mark first and the completion after it: the turn had not ended, and the delete ends it as failed", async () => {
        const { w, stub, run } = await followed();
        const done = run();
        await until(() => b.clock.pending === 1, "the first read to be scheduled");
        await b.other.markDeleteRequested(w.id);
        b.clock.advance(MARK_POLL_MS);
        await done;
        stub.complete(); // nobody is listening any more
        stub.answer();
        expect(w.said("worker_stopped_for_delete_mark")).toHaveLength(1);
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: "T1",
        });

        await w.send(
          { kind: "delete", sub: "user-sub-1", sessionId: w.id, commandId: "c-del" },
          "m-del",
        );

        expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({
          status: "failed",
          stopReason: "session_deleted",
        });
        expect(await w.endings("T1")).toEqual([["turn.failed", "session_deleted"]]);
      });
    });

    /* ----------------------------------- catch-up ------------------------------------ */

    describe("a catch-up round", () => {
      /** Detach a launch turn: the clock runs the detach timer. */
      async function detachedTurn(scenarios: unknown[]) {
        const w = await world(scenarios);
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
        return { w, msg };
      }

      test("a round that finds the mark at its start writes nothing, settles nothing, and no round follows", async () => {
        const { w, msg } = await detachedTurn([LAUNCH_NEVER_ENDS, DETACHED_DONE]);
        await b.other.markDeleteRequested(w.id);
        const sent = sentOf(w);
        const eventsBefore = (await w.events()).length;
        const specs = w.spawner.specs.length;

        const result = await w.consumer.catchUpOnce(msg);

        expect(result).toEqual({ state: "stale", eventsWritten: 0 });
        expect((await w.events()).length).toBe(eventsBefore);
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: msg.turnId,
        });
        expect(await b.repo.getTurn(w.id, msg.turnId)).toMatchObject({ status: "running" });
        expect(sentOf(w)).toEqual(sent);
        // It did not even load the session from Kiro.
        expect(w.spawner.specs.length).toBe(specs);
        expect(w.said("worker_stopped_for_delete_mark")).toEqual([
          expect.objectContaining({ sessionId: w.id, turnId: msg.turnId, stoppedIn: "catch_up" }),
        ]);
      });

      test("a mark that lands while the round loads the session stops it before its first write", async () => {
        const { w, msg } = await detachedTurn([LAUNCH_NEVER_ENDS, DETACHED_DONE]);
        const sent = sentOf(w);
        const eventsBefore = (await w.events()).length;
        // The round reads the session twice: at its start, and after the load, before it writes. The
        // mark lands between the two, as it does while Kiro's replay is being read.
        let reads = 0;
        b.client.interleave(
          (name, input) => metaRead(name, input) && ++reads === 2,
          async () => {
            await b.other.markDeleteRequested(w.id);
          },
        );

        const result = await w.consumer.catchUpOnce(msg);

        expect(result).toEqual({ state: "stale", eventsWritten: 0 });
        expect((await w.events()).length).toBe(eventsBefore);
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: msg.turnId,
        });
        expect(sentOf(w)).toEqual(sent);
        expect(w.said("worker_stopped_for_delete_mark")).toHaveLength(1);
      });

      test("without the mark the round ends the turn as before", async () => {
        const { w, msg } = await detachedTurn([LAUNCH_NEVER_ENDS, DETACHED_DONE]);

        const result = await w.consumer.catchUpOnce(msg);

        expect(result.state).toBe("completed");
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle", activeTurnId: null });
        expect(await b.repo.getTurn(w.id, msg.turnId)).toMatchObject({ status: "completed" });
        expect(w.said("worker_stopped_for_delete_mark")).toEqual([]);
      });

      test("a redelivered command that finds a marked session's turn running starts no catch-up", async () => {
        const { w, msg } = await detachedTurn([LAUNCH_NEVER_ENDS, DETACHED_DONE]);
        const before = w.scheduler.scheduled.length;
        await w.send(prompt(msg.turnId, "steer"), "again");
        expect(w.scheduler.scheduled.length).toBe(before + 1); // no mark: as before

        await b.other.markDeleteRequested(w.id);
        await w.send(prompt(msg.turnId, "steer"), "again-2");

        expect(w.scheduler.scheduled.length).toBe(before + 1);
        expect(w.said("catch_up_not_started_session_deleting")).toHaveLength(1);
      });
    });

    test("the session is deleted while it is followed, without a mark: as before", async () => {
      const { w, stub, run } = await followed();
      const seen = spyOnReads(w);
      const done = run();
      await until(() => b.clock.pending === 1, "the first read to be scheduled");
      await tick(seen);
      w.exempt = {
        reason:
          "pins today's end of a turn in a session deleted without a mark: the completion Kiro sent, then the delete's failure",
        ends: {
          T1: [
            ["turn.completed", "session_info_update"],
            ["turn.failed", "session_deleted"],
          ],
        },
      };
      // What a delete of an older version, or Kiro Web, leaves: `deleted` and no mark.
      const row = (await b.repo.getSession(w.id)) as SessionMetaItem;
      await b.repo.patchSession(w.id, {
        status: "deleted",
        activeTurnId: null,
        deletedTurnId: row.activeTurnId ?? "T1",
      });
      await tick(seen); // the read finds no mark: the race goes on
      stub.answer();
      await done;

      expect(seen.finished).toBe(2);
      expect(w.said("worker_stopped_for_delete_mark")).toEqual([]);
      expect(w.said("turn_finished_after_delete")).toHaveLength(1);
      expect((await b.repo.getSession(w.id))?.status).toBe("deleted");
      expect(await b.repo.getTurn(w.id, "T1")).toMatchObject({
        status: "failed",
        stopReason: "session_deleted",
      });
    });
  });
}

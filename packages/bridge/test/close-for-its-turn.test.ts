/**
 * Task 1.5 (issue zyttczxc, ADR tdqj4fjt, design 5.4 and the worked example "A close meets a person's
 * turn" in section 7, DL-14 to DL-16): an automatic close is carried out only for the turn it was
 * decided after. The bridge writes the mark with two conditions of the write itself (the session is
 * idle, and that turn is still the last one), and otherwise puts the close off (a turn runs or a
 * prompt is queued: `closeAfterQueue`) or asks for the decision again (a later turn has ended).
 *
 * The worker is the real consumer with the fake ACP agent as its engine; the GitHub consumer is the
 * real one too, where a test goes through a decision (`autoCloseIfDone`) or a webhook. Each case
 * runs on the in-memory fake and on the AWS Emulator (skipped unless KIRO_REMOTE_EMULATOR_TEST=1;
 * see docs/testing.md). Time is a {@link ManualClock}. Every test that runs a turn ends with
 * `endsAgree`: the row and the log of each turn agree, and say one end.
 */

import {
  type Command,
  failQueuedPrompt,
  type InboxItem,
  inboxSk,
  type PrState,
  sessionPk,
  turnSk,
} from "@nikovirtala/kiro-remote-core";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  type ConsumerDeps,
  handleQueueMessage,
  processDelivery,
} from "../../github/src/consumer.ts";
import { CollectingMetrics } from "../../github/src/log.ts";
import { autoCloseIfDone } from "../../github/src/wake.ts";
import { CONFIG, collectingLogger, fixture } from "../../github/test/helpers.ts";
import { createLogger } from "../src/logger.ts";
import { Metrics } from "../src/metrics.ts";
import { TurnSettler } from "../src/settle.ts";
import { type Backend, backends, clearHooks, until, type World, worldOn } from "./mark-world.ts";
import {
  DETACHED_DONE,
  FOLLOW_UP,
  LAUNCH,
  LAUNCH_NEVER_ENDS,
  launch,
  prompt,
  SUB,
} from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";
const SHA = "1".repeat(40);

const notify = (params: Record<string, unknown>) => ({
  kind: "notify",
  method: "session/update",
  params,
});
const info = (kind: string, extra: Record<string, unknown> = {}) =>
  notify({ sessionUpdate: "session_info_update", _meta: { kiro: { kind } }, ...extra });
const chunk = (text: string) =>
  notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const completion = () => info("turn_completion", { status: "end_turn" });

/** A turn that opens the pull request `n` and ends. */
const opensPr = (n: number) => ({
  initialize: initResult(),
  onLoad: {
    replayBeforeResponse: true,
    messages: [info("turn_start"), chunk("old"), info("turn_end")],
  },
  onPrompt: {
    messages: [
      info("turn_start"),
      chunk(`Opened https://github.com/octo/repo/pull/${n}`),
      completion(),
      info("turn_end"),
    ],
    response: { stopReason: "end_turn" },
  },
});
/** A turn that ends on its own after 1.5 seconds (real time): long enough for a close to meet it. */
const SLOW_LAUNCH = {
  ...LAUNCH,
  promptDelayMs: 1_500,
};
const T1_MESSAGES = [info("turn_start"), chunk("Hello"), completion(), info("turn_end")];
/** A person's turn on a resumed session that does not end within its invocation: it detaches. */
const T6_NEVER_ENDS = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: T1_MESSAGES },
  onPrompt: { messages: [info("turn_start"), chunk("Working")], neverRespond: true },
};
/** What the catch-up loads once that turn has opened the pull request `n` and ended: both turns replayed. */
const t6OpenedPr = (n: number) => ({
  initialize: initResult(),
  onLoad: {
    replayBeforeResponse: true,
    messages: [
      ...T1_MESSAGES,
      info("turn_start"),
      chunk(`Opened https://github.com/octo/repo/pull/${n}`),
      completion(),
      info("turn_end"),
    ],
  },
});
/** A first turn that mentions a pull request of a repository that is not the session's: the harvest rejects it. */
const LAUNCH_MENTIONS_OTHER = {
  ...LAUNCH,
  onPrompt: {
    messages: [
      info("turn_start"),
      chunk("See https://github.com/other/repo/pull/3"),
      completion(),
      info("turn_end"),
    ],
    response: { stopReason: "end_turn" },
  },
};
/** What Kiro answers to a delete of the session. */
const DELETES = { initialize: initResult() };

/** A close, as the GitHub consumer sends it: source `webhook`, naming the turn it was decided after. */
const close = (afterTurnId?: string, id = "c-close"): Command => ({
  kind: "delete",
  sub: SUB,
  sessionId: "",
  commandId: id,
  source: "webhook",
  ...(afterTurnId !== undefined ? { afterTurnId } : {}),
});
/** A caller's delete. */
const callersDelete = (): Command => ({
  kind: "delete",
  sub: SUB,
  sessionId: "",
  commandId: "c-callers-delete",
  source: "rest",
});

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(
    `an automatic close is carried out for its turn, on the ${name}`,
    () => {
      const b: Backend = make();
      const world = worldOn(b);
      type W = World;

      beforeAll(async () => {
        await b.setup?.();
      });
      afterAll(async () => {
        await b.teardown?.();
      });
      afterEach(async () => {
        clearHooks(b);
        expect(b.clock.pending).toBe(0);
        await world.endsAgree();
      });

      const session = async (w: W) =>
        (await b.repo.getSession(w.id)) as NonNullable<
          Awaited<ReturnType<typeof b.repo.getSession>>
        >;
      const lastTurn = async (w: W) => (await session(w)).lastTurnId as string;
      const metric = (w: W, metricName: string, dims?: Record<string, string>) =>
        w.sink.data.filter(
          (d) =>
            d.name === metricName &&
            (dims === undefined || JSON.stringify(d.dimensions) === JSON.stringify(dims)),
        ).length;

      /** A launched session: its first turn ended, so it is idle and that turn is its last. */
      async function idle(scenarios: unknown[] = [LAUNCH, FOLLOW_UP, DELETES], over = {}) {
        const w = await world(scenarios, over);
        await w.send(launch());
        expect(await session(w)).toMatchObject({ status: "idle", kiroSessionId: CLOUD });
        return w;
      }

      /** A person's prompt on an idle session: a turn that runs to its end in this call. */
      async function personsTurn(w: W, turnId: string) {
        await w.send(prompt(turnId, "steer"), `m-${turnId}`);
        expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({ status: "completed" });
        expect(await lastTurn(w)).toBe(turnId);
      }

      const wake = (w: W, id: string): InboxItem => ({
        PK: sessionPk(w.id),
        SK: inboxSk(id),
        id,
        sessionId: w.id,
        source: "github",
        deliveryId: `d-${id}`,
        deliveryIds: [`d-${id}`],
        kind: "review",
        key: "octo/repo#7",
        prompt: `[GitHub webhook] wake ${id}`,
        data: null,
        createdAt: new Date(b.clock.t).toISOString(),
        // Not due: a wake that waits for its turn, so that nothing drains it while the test looks.
        notBefore: new Date(b.clock.t + 3_600_000).toISOString(),
        status: "pending",
        dropReason: null,
        deliveredTurnId: null,
        autoClose: false,
        ttl: 9_999_999_999,
      });
      const pendingWakes = async (w: W) =>
        (await b.repo.queryInbox(w.id, { status: "pending" })).length;
      const wakeStatus = async (w: W, id: string) =>
        (await b.repo.queryInbox(w.id)).find((i) => i.id === id);

      /** The GitHub consumer on this backend, with the PRs it can read. */
      function github(w: W, pulls: Record<string, unknown> = {}) {
        const metrics = new CollectingMetrics();
        const deps: ConsumerDeps = {
          repo: b.repo,
          github: {
            async getPull(r: string, n: number) {
              return (pulls[`${r}#${n}`] as never) ?? null;
            },
            async listReviewComments() {
              return [];
            },
            async listAppDeliveries() {
              return [];
            },
            async redeliver() {},
          },
          queue: w.commands,
          githubQueue: w.githubQueue,
          config: {
            ...CONFIG,
            trustedLogins: ["octocat"],
            autoCloseOnMerge: "after_turn",
            conflictDebounceMs: 120_000,
            conflictRecheckDelaysSec: [40, 80],
            wakeOnBehind: false,
            requireTrailer: false,
            allowedRepos: ["*/*"],
          },
          metrics,
          logger: collectingLogger().logger,
          now: b.clock.now,
        };
        return { deps, metrics };
      }
      /** Pull requests are linked to one session for the whole table: each test takes numbers of its own. */
      let prCounter = 100;
      const nextPr = () => ++prCounter;
      const pull = (number: number, over: Record<string, unknown> = {}) => ({
        number,
        state: "open",
        merged: false,
        createdAt: "2026-02-01T10:00:00Z",
        headSha: SHA,
        headRef: "kiro/two",
        authorLogin: "kiro-agent[bot]",
        body: null,
        ...over,
      });
      const link = (w: W, number: number, prState: PrState) =>
        b.repo.createLink({
          repo: "octo/repo",
          number,
          sessionId: w.id,
          linkedBy: "harvest",
          prState,
          headSha: SHA,
        });

      /** The queues are shared by the sessions of a backend: what a test looks at is its own session's. */
      const sent = (w: W) => w.commands.commands.filter((c) => c.sessionId === w.id);
      /** Deliver the commands the system enqueued for this session since `from`, as the command queue would. */
      async function deliver(w: W, from: number) {
        const all = sent(w);
        for (let i = from; i < all.length; i++) {
          const res = await w.consumer.handleEvent({
            Records: [{ messageId: `m-q-${w.id}-${i}`, body: JSON.stringify(all[i]) }],
          });
          expect(res.batchItemFailures).toEqual([]);
        }
      }
      const deletes = (w: W) =>
        sent(w).filter((c) => c.kind === "delete") as Array<Extract<Command, { kind: "delete" }>>;
      /** The requests for a decision of a close (a harvest with `autoClose`), as the GitHub queue got them. */
      const harvests = (w: W) =>
        w.githubQueue.sent.filter(
          (m) => m.kind === "harvest" && m.sessionId === w.id && m.autoClose,
        );

      /** A launch whose turn is followed, delayed in the agent: it ends by itself after 1.5 seconds. */
      async function followedTurn() {
        const w = await world([SLOW_LAUNCH, FOLLOW_UP, DELETES]);
        const run = w.send(launch());
        await until(async () => {
          const s = await session(w);
          return s.status === "running" && s.activeTurnId !== null && b.clock.pending === 1;
        }, "the turn to be followed");
        return { w, run, turnId: (await session(w)).activeTurnId as string };
      }

      /** A launch that detached: the catch-up message is returned, and the session is `running`. */
      async function detachedTurn(over: unknown[] = [DETACHED_DONE, DELETES]) {
        const w = await world([LAUNCH_NEVER_ENDS, ...over]);
        const running = w.send(launch(), "m", { remainingTimeMs: () => 300 });
        await until(async () => {
          const s = await session(w);
          return s.activeTurnId !== null && b.clock.pending === 2;
        }, "the turn to be followed");
        b.clock.advance(200);
        await running;
        const msg = w.scheduler.scheduled.find((m) => m.sessionId === w.id);
        if (!msg) {
          throw new Error("the launch turn did not detach");
        }
        return { w, msg, turnId: msg.turnId };
      }

      /* ------------------------- the table: the session when the close arrives ------------------------- */

      describe("idle, and the turn the close was decided after is the last", () => {
        test("the mark is written, the session is deleted, its turn stays completed, and the wakes are dropped as auto_closed", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          await b.repo.putInboxItem(wake(w, "W1"));

          const res = await w.send(close(turn));

          expect(res.batchItemFailures).toEqual([]);
          expect(await session(w)).toMatchObject({ status: "deleted", activeTurnId: null });
          expect((await session(w)).deleteRequestedAt).toBeDefined();
          expect(await b.repo.getTurn(w.id, turn)).toMatchObject({ status: "completed" });
          expect(await wakeStatus(w, "W1")).toMatchObject({
            status: "dropped",
            dropReason: "auto_closed",
          });
          expect(metric(w, "WakesDropped", { reason: "auto_closed" })).toBe(1);
          expect(w.said("auto_close_carried_out")).toHaveLength(1);
          expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toHaveLength(1);
          expect(harvests(w)).toEqual([]);
        });

        test("the next command finds a deleted session: a prompt starts no turn", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          await w.send(close(turn));

          await w.send(prompt("T-late", "steer"), "m-late");

          expect(await b.repo.getTurn(w.id, "T-late")).toBeNull();
          expect(await session(w)).toMatchObject({ status: "deleted" });
        });
      });

      describe("idle, and a later turn has run and ended", () => {
        test("no delete, nothing marked, the decision is asked for again for the last turn, and the wakes stay", async () => {
          const w = await idle();
          const decidedAfter = await lastTurn(w);
          await personsTurn(w, "T-later");
          await b.repo.putInboxItem(wake(w, "W1"));

          const res = await w.send(close(decidedAfter));

          expect(res.batchItemFailures).toEqual([]);
          const s = await session(w);
          expect(s).toMatchObject({ status: "idle", lastTurnId: "T-later" });
          expect(s.deleteRequestedAt).toBeUndefined();
          expect(await b.repo.getTurn(w.id, "T-later")).toMatchObject({ status: "completed" });
          // The message that the end of a post-merge turn sends, for the last turn.
          expect(harvests(w)).toEqual([
            {
              kind: "harvest",
              sessionId: w.id,
              turnId: "T-later",
              afterSeq: 0,
              autoClose: true,
              sinceTurnId: decidedAfter,
            },
          ]);
          expect(await pendingWakes(w)).toBe(1);
          expect(metric(w, "AutoCloseDecidedAgain", { reason: "later_turn" })).toBe(1);
          expect(w.said("auto_close_decided_again")).toEqual([
            expect.objectContaining({ reason: "later_turn", lastTurnId: "T-later" }),
          ]);
          expect(metric(w, "WakesDropped")).toBe(0);
        });

        test("the next command is a person's prompt, and it runs: the session was not closed under it", async () => {
          // Each person's turn is a spawn of its own, and each ends the way a real turn does.
          const w = await idle([LAUNCH, FOLLOW_UP, FOLLOW_UP, DELETES]);
          const decidedAfter = await lastTurn(w);
          await personsTurn(w, "T-later");
          await w.send(close(decidedAfter));

          await personsTurn(w, "T-again");

          expect(await session(w)).toMatchObject({ status: "idle", lastTurnId: "T-again" });
        });

        test("the new decision names the last turn and is carried out, so it ends after one round", async () => {
          const w = await idle();
          const decidedAfter = await lastTurn(w);
          await personsTurn(w, "T-later");
          await w.send(close(decidedAfter));
          const gh = github(w);
          const from = sent(w).length;

          // The GitHub consumer decides again: no PR is open, so it asks for a close of the last turn.
          for (const h of harvests(w)) {
            await handleQueueMessage(gh.deps, h);
          }
          expect(deletes(w).at(-1)).toMatchObject({ afterTurnId: "T-later" });
          await deliver(w, from);

          expect(await session(w)).toMatchObject({ status: "deleted" });
          // One round each: one decision again, and no more.
          expect(metric(w, "AutoCloseDecidedAgain")).toBe(1);
          expect(harvests(w)).toHaveLength(1);
        });

        test("it goes round once for each turn that started since, and ends when none has", async () => {
          const w = await idle([LAUNCH, FOLLOW_UP, FOLLOW_UP, DELETES]);
          const gh = github(w);
          const t1 = await lastTurn(w);
          await personsTurn(w, "T-2");
          // The close was decided after T1: it is decided again for T-2 ...
          await w.send(close(t1), "m-close-1");
          expect(harvests(w)).toHaveLength(1);
          // ... and while that decision is under way another turn runs and ends.
          await personsTurn(w, "T-3");
          let from = sent(w).length;
          await handleQueueMessage(gh.deps, harvests(w)[0] as never);
          expect(deletes(w).at(-1)).toMatchObject({ afterTurnId: "T-2" });
          await deliver(w, from);
          // The close named T-2, T-3 is the last: decided again, for T-3 since T-2.
          expect(await session(w)).toMatchObject({ status: "idle" });
          expect(harvests(w).at(-1)).toMatchObject({ turnId: "T-3", sinceTurnId: "T-2" });
          expect(harvests(w)).toHaveLength(2);
          // No turn has started since: the close names T-3, matches, and is carried out.
          from = sent(w).length;
          await handleQueueMessage(gh.deps, harvests(w)[1] as never);
          await deliver(w, from);

          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(harvests(w)).toHaveLength(2);
          expect(metric(w, "AutoCloseDecidedAgain")).toBe(2);
        });
      });

      describe("a turn runs", () => {
        test("followed: the close is put off with the condition that the session is still running, the turn ends by itself, and the decision is made again", async () => {
          const { w, run, turnId } = await followedTurn();

          const res = await w.send(close(turnId), "m-close");

          expect(res.batchItemFailures).toEqual([]);
          const s = await session(w);
          expect(s).toMatchObject({
            status: "running",
            activeTurnId: turnId,
            closeAfterQueue: true,
          });
          expect(s.deleteRequestedAt).toBeUndefined();
          expect(w.said("auto_close_deferred_turn")).toEqual([
            expect.objectContaining({ reason: "turn_running", status: "running" }),
          ]);
          expect(metric(w, "AutoCloseDeferred", { reason: "turn_running" })).toBe(1);
          // The turn is not cut off: it ends by itself, and its settle reads the flag.
          await run;
          expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({ status: "completed" });
          expect(await session(w)).toMatchObject({ status: "idle", closeAfterQueue: false });
          expect(harvests(w)).toEqual([
            expect.objectContaining({ kind: "harvest", turnId, autoClose: true }),
          ]);
          expect(w.said("auto_close_due_queue_empty")).toHaveLength(1);
        });

        test("detached: the same, and the catch-up that ends the turn decides again", async () => {
          const { w, msg, turnId } = await detachedTurn();

          await w.send(close(turnId), "m-close");

          expect(await session(w)).toMatchObject({
            status: "running",
            activeTurnId: turnId,
            closeAfterQueue: true,
          });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
          expect(metric(w, "AutoCloseDeferred", { reason: "turn_running" })).toBe(1);
          // The catch-up ends the turn, and its settle decides again.
          expect((await w.consumer.catchUpOnce(msg)).state).toBe("completed");
          expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({ status: "completed" });
          expect(await session(w)).toMatchObject({ status: "idle", closeAfterQueue: false });
          expect(harvests(w)).toEqual([
            expect.objectContaining({ kind: "harvest", turnId, autoClose: true }),
          ]);
        });

        test("the turn ended in the moment between the refusal and the put-off: the close looks again and is carried out", async () => {
          const { w, msg, turnId } = await detachedTurn();
          // The put-off's write is the one that sets the flag; the catch-up's end lands just before it.
          b.client.interleave(
            (n, input) =>
              n === "UpdateCommand" &&
              (input.ExpressionAttributeValues as Record<string, unknown>)[":owed"] === true,
            async () => {
              expect((await w.consumer.catchUpOnce(msg)).state).toBe("completed");
            },
          );

          await w.send(close(turnId), "m-close");

          // The put-off was refused (the session is idle now), the close looked again and found an
          // idle session whose last turn is the one it was decided after.
          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(w.said("auto_close_deferred_turn")).toEqual([]);
          expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({ status: "completed" });
        });

        test("a mark that lands before the put-off is seen by its condition, and the delete goes on", async () => {
          const { w, turnId } = await detachedTurn();
          b.client.interleave(
            (n, input) =>
              n === "UpdateCommand" &&
              (input.ExpressionAttributeValues as Record<string, unknown>)[":owed"] === true,
            async () => {
              await b.other.markDeleteRequested(w.id);
            },
          );

          await w.send(close(turnId), "m-close");

          const s = await session(w);
          expect(s.status).toBe("deleted");
          expect(s.closeAfterQueue).not.toBe(true);
          // The delete ended the turn it interrupted, as any delete does.
          expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({
            status: "failed",
            stopReason: "session_deleted",
          });
        });
      });

      describe("a prompt is queued", () => {
        test("the close is put off, the queue is drained, and nothing is dropped", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          await b.repo.putQueuedPrompt({
            sessionId: w.id,
            id: "Q1",
            prompt: "later",
            sentAs: "queue",
          });
          await b.repo.putInboxItem(wake(w, "W1"));

          await w.send(close(turn));

          const s = await session(w);
          expect(s).toMatchObject({
            status: "idle",
            closeAfterQueue: true,
            closeAfterTurnId: turn,
          });
          expect(s.deleteRequestedAt).toBeUndefined();
          expect(metric(w, "AutoCloseDeferred", { reason: "prompt_queued" })).toBe(1);
          expect(w.said("auto_close_deferred_queue")).toHaveLength(1);
          expect(await pendingWakes(w)).toBe(1);
          // The next command: the drain started the queued prompt.
          expect(sent(w).filter((c) => c.kind === "prompt")).toEqual([
            expect.objectContaining({ turnId: "Q1", queued: true }),
          ]);
        });

        test("a prompt that is queued between the look and the mark fails with session_deleted: the mark is on the status and the turn alone", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          b.client.interleave(
            (n, input) =>
              n === "UpdateCommand" &&
              (input.ExpressionAttributeValues as Record<string, unknown>)[":at"] !== undefined,
            async () => {
              await b.other.putQueuedPrompt({
                sessionId: w.id,
                id: "Q-slipped",
                prompt: "just now",
                sentAs: "queue",
              });
            },
          );

          await w.send(close(turn));

          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(await b.repo.getQueuedPrompt(w.id, "Q-slipped")).toMatchObject({
            status: "failed",
            failReason: "session_deleted",
          });
        });
      });

      describe("the session is marked", () => {
        test("a close that finds the mark goes on whatever its turn did, and asks none of the questions", async () => {
          const w = await idle();
          const decidedAfter = await lastTurn(w);
          await personsTurn(w, "T-later"); // a later turn: a close without the mark would not be carried out
          await b.repo.putQueuedPrompt({ sessionId: w.id, id: "Q1", prompt: "q", sentAs: "queue" });
          await b.other.markDeleteRequested(w.id);

          await w.send(close(decidedAfter));

          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(harvests(w)).toEqual([]);
          expect(w.said("auto_close_deferred_queue")).toEqual([]);
          expect(await b.repo.getQueuedPrompt(w.id, "Q1")).toMatchObject({
            status: "failed",
            failReason: "session_deleted",
          });
          expect(metric(w, "AutoCloseDeferred")).toBe(0);
          expect(metric(w, "AutoCloseDecidedAgain")).toBe(0);
        });

        test("a marked session whose turn runs is closed too, and the turn ends as failed", async () => {
          const { w, turnId } = await detachedTurn();
          await b.other.markDeleteRequested(w.id);

          await w.send(close(turnId));

          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({
            status: "failed",
            stopReason: "session_deleted",
          });
          expect(w.said("auto_close_deferred_turn")).toEqual([]);
        });

        test("the look for the mark fails: the mark's own write says `already`, and the delete goes on", async () => {
          const w = await idle();
          const decidedAfter = await lastTurn(w);
          await personsTurn(w, "T-later");
          await b.other.markDeleteRequested(w.id);
          // The first read of the session in the close is the look for the mark.
          let reads = 0;
          b.client.interleave(
            (n, input) =>
              n === "GetCommand" && (input.Key as { SK?: string }).SK === "META" && ++reads === 1,
            () => {
              throw new Error("the table is not answering");
            },
          );

          const res = await w.send(close(decidedAfter));

          expect(res.batchItemFailures).toEqual([]);
          expect(w.said("mark_read_failed")).toHaveLength(1);
          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(harvests(w)).toEqual([]);
        });
      });

      describe("the session is deleted", () => {
        test("a close finishes what is left, and changes nothing else", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          await w.send(callersDelete(), "m-delete");
          const before = await session(w);
          await b.repo.putInboxItem(wake(w, "W1"));

          const res = await w.send(close(turn), "m-close");

          expect(res.batchItemFailures).toEqual([]);
          expect(await session(w)).toEqual(before);
          expect(harvests(w)).toEqual([]);
        });

        test("a session that is not there is not created", async () => {
          const w = await idle();
          const res = await w.send({ ...close("T1"), sessionId: "SNOSUCH" }, "m-close");

          expect(res.batchItemFailures).toEqual([]);
          expect(await b.repo.getSession("SNOSUCH")).toBeNull();
        });
      });

      describe("a close that names no turn", () => {
        test("no lastTurnId in the record: an idle session is closed", async () => {
          const w = await world([LAUNCH, DELETES], { status: "idle", kiroSessionId: CLOUD });
          expect((await session(w)).lastTurnId).toBeUndefined();
          await b.repo.putInboxItem(wake(w, "W1"));

          await w.send(close(undefined));

          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(await wakeStatus(w, "W1")).toMatchObject({ dropReason: "auto_closed" });
        });

        test("a close from before this change (no turn) closes an idle session whatever its last turn is", async () => {
          const w = await idle();
          await personsTurn(w, "T-later");

          await w.send(close(undefined));

          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(harvests(w)).toEqual([]);
        });

        test("a close that names a turn for a record that has none matches, and an idle session is closed", async () => {
          const w = await world([LAUNCH, DELETES], { status: "idle", kiroSessionId: CLOUD });

          await w.send(close("T-unknown"), "m-close");

          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(harvests(w)).toEqual([]);
        });

        test("a lastTurnId that names an older turn than the real last one is read as it stands: the status protects a running turn", async () => {
          // A worker of the old version started T-new without writing lastTurnId (it stays T-old).
          const w = await world([LAUNCH, DELETES], {
            status: "running",
            activeTurnId: "T-new",
            lastTurnId: "T-old",
            kiroSessionId: CLOUD,
          });

          await w.send(close("T-old"), "m-close");

          // The turn is not cut off: not idle, so the close is put off.
          expect(await session(w)).toMatchObject({
            status: "running",
            activeTurnId: "T-new",
            closeAfterQueue: true,
          });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
        });
      });

      /* ------------------------------ a close and its errors, twice, and a caller ------------------------------ */

      describe("an error of the mark's write", () => {
        test("fails the command, which comes back; nothing is closed or put off in between", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          b.client.interleave(
            (n, input) =>
              n === "UpdateCommand" &&
              (input.ExpressionAttributeValues as Record<string, unknown>)[":at"] !== undefined,
            () => {
              throw new Error("the table is not answering");
            },
          );

          const res = await w.send(close(turn), "m-close");

          expect(res.batchItemFailures).toEqual([{ itemIdentifier: "m-close" }]);
          expect(await session(w)).toMatchObject({ status: "idle" });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
          expect((await session(w)).closeAfterQueue).not.toBe(true);
          // The queue delivers it again, and it is carried out.
          const again = await w.send(close(turn), "m-close-again");
          expect(again.batchItemFailures).toEqual([]);
          expect(await session(w)).toMatchObject({ status: "deleted" });
        });

        test("the write landed and its answer was lost: the redelivery finds the mark and goes on", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          const original = b.client.send.bind(b.client);
          let once = true;
          b.client.send = async (cmd) => {
            const isMark =
              cmd.constructor.name === "UpdateCommand" &&
              (cmd.input.ExpressionAttributeValues as Record<string, unknown>)[":at"] !== undefined;
            if (once && isMark) {
              once = false;
              await original(cmd);
              throw new Error("the answer was lost");
            }
            return original(cmd);
          };
          try {
            const res = await w.send(close(turn), "m-close");
            expect(res.batchItemFailures).toEqual([{ itemIdentifier: "m-close" }]);
          } finally {
            b.client.send = original;
          }
          expect((await session(w)).deleteRequestedAt).toBeDefined();
          expect(await session(w)).toMatchObject({ status: "idle" });

          const again = await w.send(close(turn), "m-close-again");

          expect(again.batchItemFailures).toEqual([]);
          expect(await session(w)).toMatchObject({ status: "deleted" });
        });
      });

      describe("a close delivered twice", () => {
        test("the second finds the session deleted and does nothing more: one mark, one delete, one drop", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          await b.repo.putInboxItem(wake(w, "W1"));

          await w.send(close(turn, "c-close"), "m-1");
          const marked = (await session(w)).deleteRequestedAt;
          const second = await w.send(close(turn, "c-close"), "m-2");

          expect(second.batchItemFailures).toEqual([]);
          expect((await session(w)).deleteRequestedAt).toBe(marked);
          expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toHaveLength(1);
          expect(metric(w, "WakesDropped", { reason: "auto_closed" })).toBe(1);
        });

        test("the second, delivered while the first is put off, is put off once more and the flag stays one", async () => {
          const { w, turnId } = await detachedTurn();

          await w.send(close(turnId, "c-close-1"), "m-1");
          await w.send(close(turnId, "c-close-2"), "m-2");

          expect(await session(w)).toMatchObject({ status: "running", closeAfterQueue: true });
          expect(metric(w, "AutoCloseDeferred")).toBe(2);
        });
      });

      describe("a close and a caller's delete", () => {
        test("the close first: the delete finds a deleted session and answers as it does", async () => {
          const w = await idle();
          const turn = await lastTurn(w);

          await w.send(close(turn), "m-close");
          const res = await w.send(callersDelete(), "m-delete");

          expect(res.batchItemFailures).toEqual([]);
          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toHaveLength(1);
        });

        test("the delete first: the close finds a deleted session and changes nothing", async () => {
          const w = await idle();
          const turn = await lastTurn(w);

          await w.send(callersDelete(), "m-delete");
          const before = await session(w);
          const res = await w.send(close(turn), "m-close");

          expect(res.batchItemFailures).toEqual([]);
          expect(await session(w)).toEqual(before);
        });

        test("the caller's mark lands while the close is put off: the delete ends the turn, and no flag is left that nobody reads", async () => {
          const { w, msg, turnId } = await detachedTurn();
          await w.send(close(turnId), "m-close");
          expect((await session(w)).closeAfterQueue).toBe(true);

          await b.other.markDeleteRequested(w.id);
          await w.send(callersDelete(), "m-delete");

          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({ status: "failed" });
          // The catch-up that was scheduled finds the session deleted and writes nothing.
          expect((await w.consumer.catchUpOnce(msg)).state).toBe("stale");
        });
      });

      /* ------------------------------ the worked example of section 7 ------------------------------ */

      describe("a close meets a person's turn (design section 7)", () => {
        /** The close was decided after the session's last turn; the merged PR 7 is the one that woke it. */
        async function decidedAfterTurn() {
          const opened = nextPr();
          const w = await idle([LAUNCH, opensPr(opened), DELETES]);
          await link(w, nextPr(), "merged");
          return { w, opened, decidedAfter: await lastTurn(w) };
        }

        test("the turn has ended and opened a pull request: no delete, the decision is made again, and the session stays", async () => {
          const { w, opened, decidedAfter } = await decidedAfterTurn();
          // A person's prompt reaches the queue just before the close; T6 runs, opens PR 8 and ends.
          await personsTurn(w, "T6");
          const gh = github(w, { [`octo/repo#${opened}`]: pull(opened) });
          const from = sent(w).length;

          // The bridge takes the close: the session is idle, but its last turn is T6.
          await w.send(close(decidedAfter), "m-close");
          expect(await session(w)).toMatchObject({ status: "idle", lastTurnId: "T6" });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
          expect(harvests(w)).toEqual([
            expect.objectContaining({ kind: "harvest", turnId: "T6", autoClose: true }),
          ]);

          // The decision is made again after T6: its harvest links PR 8, which is open.
          await handleQueueMessage(gh.deps, harvests(w)[0] as never);

          expect((await b.repo.getPrLink(`octo/repo#${opened}`))?.prState).toBe("open");
          expect(
            sent(w)
              .slice(from)
              .filter((c) => c.kind === "delete"),
          ).toEqual([]);
          expect(gh.metrics.sum("AutoCloseSkipped")).toBe(1);
          expect(gh.metrics.sum("AutoClosed")).toBe(0);
          expect(await session(w)).toMatchObject({ status: "idle" });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
          // T6 ran to its end and was not cut off.
          expect(await b.repo.getTurn(w.id, "T6")).toMatchObject({ status: "completed" });
        });

        test("the turn is detached and still runs: closeAfterQueue is written, and the decision comes when it ends", async () => {
          const opened = nextPr();
          const w = await world([LAUNCH, T6_NEVER_ENDS, t6OpenedPr(opened), DELETES]);
          await w.send(launch());
          await link(w, nextPr(), "merged");
          const decidedAfter = await lastTurn(w);
          // A person's prompt T6 starts, and its worker detaches.
          const running = w.send(prompt("T6", "steer"), "m-t6", { remainingTimeMs: () => 300 });
          await until(async () => {
            const s = await session(w);
            return s.activeTurnId === "T6" && b.clock.pending === 2;
          }, "T6 to be followed");
          b.clock.advance(200);
          await running;
          const msg = w.scheduler.scheduled.find((m) => m.turnId === "T6");
          if (!msg) {
            throw new Error("T6 did not detach");
          }
          const gh = github(w, { [`octo/repo#${opened}`]: pull(opened) });

          await w.send(close(decidedAfter), "m-close");

          expect(await session(w)).toMatchObject({
            status: "running",
            activeTurnId: "T6",
            closeAfterQueue: true,
          });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
          expect(deletes(w)).toEqual([]);

          // T6 ends: the catch-up settles it, the flag is read, and the decision is made again.
          expect((await w.consumer.catchUpOnce(msg)).state).toBe("completed");
          const decision = harvests(w).at(-1);
          expect(decision).toMatchObject({ kind: "harvest", turnId: "T6", autoClose: true });
          await handleQueueMessage(gh.deps, decision as never);

          expect((await b.repo.getPrLink(`octo/repo#${opened}`))?.prState).toBe("open");
          expect(deletes(w)).toEqual([]);
          expect(gh.metrics.sum("AutoCloseSkipped")).toBe(1);
          expect(await session(w)).toMatchObject({ status: "idle", closeAfterQueue: false });
          expect(await b.repo.getTurn(w.id, "T6")).toMatchObject({ status: "completed" });
        });
      });

      /* ------------------------ the whole way: from the merge webhook to deleted ------------------------ */

      describe("from the webhook of a merge to deleted, with the wake turn between", () => {
        test("the merge wakes the idle session, the wake turn ends, the decision asks for the close, and the bridge closes the session", async () => {
          const w = await idle([LAUNCH, FOLLOW_UP, DELETES]);
          const gh = github(w);
          await b.repo.createLink({
            repo: "octo/repo",
            number: 7,
            sessionId: w.id,
            linkedBy: "harvest",
            prState: "open",
            headSha: SHA,
          });
          await b.repo.putInboxItem(wake(w, "W-unrelated"));
          const from = sent(w).length;

          // 1. The webhook of the merge: the consumer routes it and wakes the session.
          await b.repo.putDelivery({
            deliveryId: "del-merge",
            event: "pull_request",
            action: "closed",
            repo: "octo/repo",
            rawBody: JSON.stringify(fixture("pull_request.closed.merged")),
          });
          await processDelivery(gh.deps, "del-merge");
          const wakePrompt = sent(w)
            .slice(from)
            .find((c) => c.kind === "prompt") as Extract<Command, { kind: "prompt" }>;
          expect(wakePrompt.trigger?.autoClose).toBe(true);

          // 2. The wake turn runs in the bridge and settles: it asks for the decision.
          await deliver(w, from);
          expect(await b.repo.getTurn(w.id, wakePrompt.turnId)).toMatchObject({
            status: "completed",
          });
          expect(await lastTurn(w)).toBe(wakePrompt.turnId);
          // An ordinary post-merge turn owes nothing, and asks once, without a turn since.
          expect(harvests(w)).toHaveLength(1);
          const decision = harvests(w)[0];
          expect(decision).toMatchObject({ turnId: wakePrompt.turnId, autoClose: true });
          expect(decision).not.toHaveProperty("sinceTurnId");

          // 3. The GitHub consumer decides: no PR is open, so it asks for the close of that turn.
          const afterDecision = sent(w).length;
          await handleQueueMessage(gh.deps, decision as never);
          expect(deletes(w)).toEqual([
            expect.objectContaining({ source: "webhook", afterTurnId: wakePrompt.turnId }),
          ]);
          // Decided, not carried out: nothing is dropped yet, and the session is as it was.
          expect(await session(w)).toMatchObject({ status: "idle" });
          expect(await pendingWakes(w)).toBe(1);

          // 4. The bridge carries the close out.
          await deliver(w, afterDecision);
          expect(await session(w)).toMatchObject({ status: "deleted", activeTurnId: null });
          expect((await session(w)).deleteRequestedAt).toBeDefined();
          expect(await wakeStatus(w, "W-unrelated")).toMatchObject({
            status: "dropped",
            dropReason: "auto_closed",
          });
          expect(await b.repo.getTurn(w.id, wakePrompt.turnId)).toMatchObject({
            status: "completed",
          });
          expect(gh.metrics.sum("AutoClosed")).toBe(1);
          expect(metric(w, "WakesDropped", { reason: "auto_closed" })).toBe(1);
        });

        test("the settler's own close (no GitHub queue configured) names the turn too, and drops nothing", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          await personsTurn(w, "T-later"); // a later turn: the close still names the turn that settled
          await b.repo.putInboxItem(wake(w, "W1"));
          // A close is owed: the settle of the turn that has ended due it.
          expect(await b.repo.markCloseOwed(w.id)).toBe("written");
          const settler = new TurnSettler({
            repo: b.repo,
            logger: createLogger({ level: "debug", sink: () => undefined }),
            metrics: new Metrics(w.sink),
            queue: w.commands,
            now: b.clock.now,
          });

          await settler.settled({ sessionId: w.id, turnId: turn, outcome: "completed" });

          expect(deletes(w)).toEqual([
            expect.objectContaining({ source: "webhook", afterTurnId: turn }),
          ]);
          expect(await pendingWakes(w)).toBe(1);
          expect(metric(w, "WakesDropped")).toBe(0);
        });

        test("autoCloseIfDone alone: names the turn of the message, and drops nothing", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          await b.repo.putInboxItem(wake(w, "W1"));
          await link(w, nextPr(), "merged");
          const gh = github(w);

          expect(
            await autoCloseIfDone(
              {
                repo: b.repo,
                queue: w.commands,
                githubQueue: w.githubQueue,
                metrics: gh.metrics,
                logger: gh.deps.logger,
                now: b.clock.now,
              },
              w.id,
              turn,
            ),
          ).toBe("closed");

          expect(deletes(w)).toEqual([expect.objectContaining({ afterTurnId: turn })]);
          expect(await pendingWakes(w)).toBe(1);
        });
      });

      /* ------------- the close names the turn of the message that asked for the decision ------------- */

      describe("a close names the turn of the message that asked for the decision", () => {
        const decisionOf = (w: W, turnId: string) =>
          ({ kind: "harvest", sessionId: w.id, turnId, afterSeq: 0, autoClose: true }) as const;

        test("a turn opened a pull request and ended before the message was handled: the session stays and the pull request is linked", async () => {
          const opened = nextPr();
          const w = await idle([LAUNCH, opensPr(opened), DELETES]);
          await link(w, nextPr(), "merged");
          const t5 = await lastTurn(w);
          const message = decisionOf(w, t5);
          await personsTurn(w, "T6"); // opens the pull request and ends; the message is still queued
          const gh = github(w, { [`octo/repo#${opened}`]: pull(opened) });
          const from = sent(w).length;

          await handleQueueMessage(gh.deps, message);

          // Only T5's events were harvested, no link is open, and the close names T5: not T6.
          expect(deletes(w)).toEqual([expect.objectContaining({ afterTurnId: t5 })]);
          await deliver(w, from);
          expect(await session(w)).toMatchObject({ status: "idle", lastTurnId: "T6" });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
          const again = harvests(w).at(-1);
          expect(again).toMatchObject({ turnId: "T6", sinceTurnId: t5 });
          await handleQueueMessage(gh.deps, again as never);
          expect((await b.repo.getPrLink(`octo/repo#${opened}`))?.prState).toBe("open");
          expect(gh.metrics.sum("AutoCloseSkipped")).toBe(1);
          expect(deletes(w)).toHaveLength(1);
          expect(await session(w)).toMatchObject({ status: "idle" });
        });

        test("T6 is followed at the decision and the close waits behind it: when T6 ends, with its link stored, the session stays", async () => {
          const opened = nextPr();
          const w = await world([LAUNCH, { ...opensPr(opened), promptDelayMs: 1_500 }, DELETES]);
          await w.send(launch());
          await link(w, nextPr(), "merged");
          const t5 = await lastTurn(w);
          const gh = github(w, { [`octo/repo#${opened}`]: pull(opened) });
          const run = w.send(prompt("T6", "steer"), "m-t6");
          await until(async () => {
            const s = await session(w);
            return s.status === "running" && s.activeTurnId === "T6" && b.clock.pending === 1;
          }, "T6 to be followed");
          const from = sent(w).length;

          // The decision is made while T6 runs: the close is queued behind it in the group.
          await handleQueueMessage(gh.deps, decisionOf(w, t5));
          expect(deletes(w)).toEqual([expect.objectContaining({ afterTurnId: t5 })]);
          await run;
          // T6's own harvest has stored its open link by the time the close is taken.
          const own = w.githubQueue.sent.filter(
            (m) =>
              m.kind === "harvest" && m.sessionId === w.id && m.turnId === "T6" && !m.autoClose,
          );
          expect(own).toHaveLength(1);
          await handleQueueMessage(gh.deps, own[0] as never);
          expect((await b.repo.getPrLink(`octo/repo#${opened}`))?.prState).toBe("open");

          await deliver(w, from);

          expect(await session(w)).toMatchObject({ status: "idle", lastTurnId: "T6" });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
          expect(harvests(w).at(-1)).toMatchObject({ turnId: "T6", sinceTurnId: t5 });
        });

        test("an owed close is settled for one turn while a later one has already run: the decision is made again for the later one", async () => {
          const opened = nextPr();
          const w = await idle([LAUNCH, FOLLOW_UP, opensPr(opened), DELETES]);
          await link(w, nextPr(), "merged");
          expect(await b.repo.markCloseOwed(w.id)).toBe("written");
          await personsTurn(w, "T-2"); // its settle reads the flag and asks for the decision
          const settled = harvests(w)[0];
          expect(settled).toMatchObject({ turnId: "T-2" });
          await personsTurn(w, "T-3"); // opens the pull request before that message is handled
          const gh = github(w, { [`octo/repo#${opened}`]: pull(opened) });
          const from = sent(w).length;

          await handleQueueMessage(gh.deps, settled as never);
          expect(deletes(w)).toEqual([expect.objectContaining({ afterTurnId: "T-2" })]);
          await deliver(w, from);

          expect(await session(w)).toMatchObject({ status: "idle", lastTurnId: "T-3" });
          expect(harvests(w).at(-1)).toMatchObject({ turnId: "T-3", sinceTurnId: "T-2" });
          await handleQueueMessage(gh.deps, harvests(w).at(-1) as never);
          expect((await b.repo.getPrLink(`octo/repo#${opened}`))?.prState).toBe("open");
          expect(await session(w)).toMatchObject({ status: "idle" });
        });

        test("no lastTurnId at the decision, then T6 starts, opens a pull request and ends: the close does not match", async () => {
          const opened = nextPr();
          const w = await world([opensPr(opened), DELETES], {
            status: "idle",
            kiroSessionId: CLOUD,
          });
          expect((await session(w)).lastTurnId).toBeUndefined();
          await link(w, nextPr(), "merged");
          const gh = github(w, { [`octo/repo#${opened}`]: pull(opened) });
          const from = sent(w).length;
          await handleQueueMessage(gh.deps, decisionOf(w, "T5"));
          expect(deletes(w)).toEqual([expect.objectContaining({ afterTurnId: "T5" })]);
          await personsTurn(w, "T6");

          await deliver(w, from);

          expect((await session(w)).deleteRequestedAt).toBeUndefined();
          expect(harvests(w).at(-1)).toMatchObject({ turnId: "T6", sinceTurnId: "T5" });
          await handleQueueMessage(gh.deps, harvests(w).at(-1) as never);
          expect((await b.repo.getPrLink(`octo/repo#${opened}`))?.prState).toBe("open");
          expect(await session(w)).toMatchObject({ status: "idle" });
        });

        test("a stale lastTurnId costs one more round and then matches: nothing goes round for ever", async () => {
          // A worker of the old version ran T-real and wrote activeTurnId alone: the record says T-old.
          const w = await world([DELETES], {
            status: "idle",
            kiroSessionId: CLOUD,
            lastTurnId: "T-old",
          });
          const gh = github(w);
          let from = sent(w).length;

          await handleQueueMessage(gh.deps, decisionOf(w, "T-real"));
          await deliver(w, from);
          // Round one: the close names T-real, the record says T-old, so it is decided again for T-old.
          expect(await session(w)).toMatchObject({ status: "idle" });
          expect(harvests(w)).toHaveLength(1);
          expect(harvests(w)[0]).toMatchObject({ turnId: "T-old", sinceTurnId: "T-real" });

          // Round two: it names T-old, which is what the record says.
          from = sent(w).length;
          await handleQueueMessage(gh.deps, harvests(w)[0] as never);
          await deliver(w, from);

          expect(await session(w)).toMatchObject({ status: "deleted" });
          expect(harvests(w)).toHaveLength(1);
          expect(metric(w, "AutoCloseDecidedAgain")).toBe(1);
        });

        test("the turns between are harvested too: T6 opened a pull request and its own harvest is late, T7 ran and ended", async () => {
          const opened = nextPr();
          const w = await idle([LAUNCH, opensPr(opened), FOLLOW_UP, DELETES]);
          await link(w, nextPr(), "merged");
          const t5 = await lastTurn(w);
          await personsTurn(w, "T6"); // its own harvest message is never handled here: a GitHub error
          await personsTurn(w, "T7");
          const gh = github(w, { [`octo/repo#${opened}`]: pull(opened) });
          expect(
            w.githubQueue.sent.filter(
              (m) => m.kind === "harvest" && m.sessionId === w.id && m.turnId === "T6",
            ),
          ).toHaveLength(1);

          await w.send(close(t5), "m-close");
          const again = harvests(w).at(-1);
          expect(again).toMatchObject({ turnId: "T7", sinceTurnId: t5 });
          await handleQueueMessage(gh.deps, again as never);

          expect((await b.repo.getPrLink(`octo/repo#${opened}`))?.prState).toBe("open");
          expect(gh.metrics.sum("AutoCloseSkipped")).toBe(1);
          expect(deletes(w)).toEqual([]);
          expect(await session(w)).toMatchObject({ status: "idle" });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
        });
      });

      describe("what a close that is not carried out does not do, and what it does not hide", () => {
        test("a close put off for a running turn drops no pending wake", async () => {
          const { w, msg, turnId } = await detachedTurn();
          await b.repo.putInboxItem(wake(w, "W1"));

          await w.send(close(turnId), "m-close");

          expect(await pendingWakes(w)).toBe(1);
          expect(metric(w, "WakesDropped")).toBe(0);
          expect(await wakeStatus(w, "W1")).toMatchObject({ status: "pending" });
          await w.consumer.catchUpOnce(msg);
          expect(await pendingWakes(w)).toBe(1);
        });

        test("a decision that cannot be asked for again fails the command, which comes back and asks", async () => {
          const w = await idle();
          const decidedAfter = await lastTurn(w);
          await personsTurn(w, "T-later");
          const original = w.githubQueue.send.bind(w.githubQueue);
          w.githubQueue.send = async () => {
            throw new Error("the queue is not answering");
          };
          try {
            const res = await w.send(close(decidedAfter), "m-close");
            expect(res.batchItemFailures).toEqual([{ itemIdentifier: "m-close" }]);
          } finally {
            w.githubQueue.send = original;
          }
          expect(harvests(w)).toEqual([]);

          const again = await w.send(close(decidedAfter), "m-close-again");

          expect(again.batchItemFailures).toEqual([]);
          expect(harvests(w)).toHaveLength(1);
          expect(await session(w)).toMatchObject({ status: "idle" });
        });

        test("a close that finds the session changing five times fails the command and does not end silently", async () => {
          const { w, turnId } = await detachedTurn();
          const repo = (w.consumer as unknown as { repo: { markCloseOwed: () => Promise<string> } })
            .repo;
          const original = repo.markCloseOwed;
          let tries = 0;
          repo.markCloseOwed = async () => {
            tries++;
            return "moved";
          };
          try {
            const res = await w.send(close(turnId), "m-close");
            expect(res.batchItemFailures).toEqual([{ itemIdentifier: "m-close" }]);
          } finally {
            repo.markCloseOwed = original;
          }

          expect(tries).toBe(5);
          expect(await session(w)).toMatchObject({ status: "running", activeTurnId: turnId });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
          expect((await session(w)).closeAfterQueue).not.toBe(true);
        });
      });

      /* ------------- the turns between, for a decision that was asked for again or put off ------------- */

      describe("the turns since the one the close was decided after are harvested", () => {
        const decisionOf = (w: W, turnId: string) =>
          ({ kind: "harvest", sessionId: w.id, turnId, afterSeq: 0, autoClose: true }) as const;

        test("the harvest of an old turn ran after a later turn: its record does not hide the later turn", async () => {
          const opened = nextPr();
          const w = await idle([LAUNCH_MENTIONS_OTHER, opensPr(opened), DELETES]);
          await link(w, nextPr(), "merged");
          const t5 = await lastTurn(w);
          await personsTurn(w, "T6"); // opens a pull request and ends; its own harvest is late
          const gh = github(w, { [`octo/repo#${opened}`]: pull(opened) });
          // T5's own harvest runs now: it rejects the other repository's pull request and records
          // that under T5, after T6's events.
          const own = w.githubQueue.sent.find(
            (m) => m.kind === "harvest" && m.sessionId === w.id && m.turnId === t5 && !m.autoClose,
          );
          await handleQueueMessage(gh.deps, own as never);
          const events = await w.events();
          expect(events.at(-1)).toMatchObject({ turnId: t5, rawType: "pr_link_rejected" });
          const from = sent(w).length;

          await handleQueueMessage(gh.deps, decisionOf(w, t5));
          await deliver(w, from);

          expect(harvests(w).at(-1)).toMatchObject({ turnId: "T6", sinceTurnId: t5 });
          await handleQueueMessage(gh.deps, harvests(w).at(-1) as never);
          expect((await b.repo.getPrLink(`octo/repo#${opened}`))?.prState).toBe("open");
          expect(deletes(w)).toHaveLength(1);
          expect(await session(w)).toMatchObject({ status: "idle" });
          expect((await session(w)).deleteRequestedAt).toBeUndefined();
        });

        test("a close put off for T7 carries the turn it was decided after, and T7's settle sends it: T6's pull request is linked", async () => {
          const opened = nextPr();
          const w = await world([
            LAUNCH,
            opensPr(opened),
            { ...FOLLOW_UP, promptDelayMs: 1_500 },
            DELETES,
          ]);
          await w.send(launch());
          await link(w, nextPr(), "merged");
          const t5 = await lastTurn(w);
          await personsTurn(w, "T6"); // opens a pull request and ends; its own harvest is late
          const gh = github(w, { [`octo/repo#${opened}`]: pull(opened) });
          const run = w.send(prompt("T7", "steer"), "m-t7");
          await until(async () => {
            const s = await session(w);
            return s.status === "running" && s.activeTurnId === "T7" && b.clock.pending === 1;
          }, "T7 to be followed");

          // The close, decided after T5, arrives while T7 runs.
          await w.send(close(t5), "m-close");
          expect(await session(w)).toMatchObject({
            status: "running",
            closeAfterQueue: true,
            closeAfterTurnId: t5,
          });
          await run;

          // T7's settle clears the flag with the turn, and sends the turn as sinceTurnId.
          expect(await session(w)).toMatchObject({ status: "idle", closeAfterQueue: false });
          expect(await session(w)).not.toHaveProperty("closeAfterTurnId");
          const decision = harvests(w).at(-1);
          expect(decision).toMatchObject({ turnId: "T7", sinceTurnId: t5 });
          await handleQueueMessage(gh.deps, decision as never);

          expect((await b.repo.getPrLink(`octo/repo#${opened}`))?.prState).toBe("open");
          expect(gh.metrics.sum("AutoCloseSkipped")).toBe(1);
          expect(deletes(w)).toEqual([]);
          expect(await session(w)).toMatchObject({ status: "idle" });
        });

        test("a second close put off while one is owed keeps the first turn", async () => {
          const { w, turnId } = await detachedTurn();

          await w.send(close("T-first", "c-close-1"), "m-1");
          await w.send(close("T-second", "c-close-2"), "m-2");

          expect(await session(w)).toMatchObject({
            status: "running",
            activeTurnId: turnId,
            closeAfterQueue: true,
            closeAfterTurnId: "T-first",
          });
        });

        test("a flag from before this change has no turn: the decision is asked as it was, for the turn that settled", async () => {
          const w = await world([FOLLOW_UP, DELETES], {
            status: "idle",
            kiroSessionId: CLOUD,
            closeAfterQueue: true,
          });

          await personsTurn(w, "T-x");

          expect(harvests(w)).toEqual([
            { kind: "harvest", sessionId: w.id, turnId: "T-x", afterSeq: 0, autoClose: true },
          ]);
          expect(await session(w)).toMatchObject({ closeAfterQueue: false });
        });

        test("two settles at once ask once, with the turn: the one whose clear finds nothing owed asks for nothing", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          expect(await b.repo.markCloseOwed(w.id, { sinceTurnId: "T-first" })).toBe("written");
          const settlerOn = () =>
            new TurnSettler({
              repo: b.repo,
              logger: createLogger({ level: "debug", sink: () => undefined }),
              metrics: new Metrics(w.sink),
              queue: w.commands,
              githubQueue: w.githubQueue,
              now: b.clock.now,
            });
          const first = settlerOn();
          const second = settlerOn();
          const args = { sessionId: w.id, turnId: turn, outcome: "completed" as const };
          // The first has read the flag and is held before its clear; the second runs through.
          b.client.interleave(
            (n, input) =>
              n === "UpdateCommand" &&
              String(input.UpdateExpression).includes("REMOVE #closeAfterTurnId"),
            async () => {
              await second.settled(args);
            },
          );

          await first.settled(args);

          expect(harvests(w)).toEqual([
            {
              kind: "harvest",
              sessionId: w.id,
              turnId: turn,
              afterSeq: 0,
              autoClose: true,
              sinceTurnId: "T-first",
            },
          ]);
          expect(await session(w)).toMatchObject({ closeAfterQueue: false });
        });

        test("a post-merge turn whose clear finds nothing owed still asks for its own close, once, without a turn", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          await b.repo.putTurn({
            PK: sessionPk(w.id),
            SK: turnSk("T-wake2"),
            id: "T-wake2",
            sessionId: w.id,
            prompt: "[GitHub webhook] merged",
            status: "running",
            stopReason: null,
            startedAt: new Date(b.clock.t).toISOString(),
            endedAt: null,
            metering: null,
            trigger: { source: "github", deliveryIds: ["d-2"], autoClose: true },
          });
          expect(await b.repo.markCloseOwed(w.id, { sinceTurnId: "T-first" })).toBe("written");
          const settlerOn = () =>
            new TurnSettler({
              repo: b.repo,
              logger: createLogger({ level: "debug", sink: () => undefined }),
              metrics: new Metrics(w.sink),
              queue: w.commands,
              githubQueue: w.githubQueue,
              now: b.clock.now,
            });
          // Another settle takes the owed close while this one is held before its clear.
          b.client.interleave(
            (n, input) =>
              n === "UpdateCommand" &&
              String(input.UpdateExpression).includes("REMOVE #closeAfterTurnId"),
            async () => {
              await settlerOn().settled({ sessionId: w.id, turnId: turn, outcome: "completed" });
            },
          );

          await settlerOn().settled({ sessionId: w.id, turnId: "T-wake2", outcome: "completed" });

          expect(harvests(w)).toEqual([
            expect.objectContaining({ turnId: turn, sinceTurnId: "T-first" }),
            { kind: "harvest", sessionId: w.id, turnId: "T-wake2", afterSeq: 0, autoClose: true },
          ]);
        });

        test("the settle's own put-off for a post-merge turn that ends with prompts queued stores that turn, and the settle that empties the queue sends it", async () => {
          const w = await idle();
          const turn = await lastTurn(w);
          await b.repo.putTurn({
            PK: sessionPk(w.id),
            SK: turnSk("T-wake"),
            id: "T-wake",
            sessionId: w.id,
            prompt: "[GitHub webhook] merged",
            status: "running",
            stopReason: null,
            startedAt: new Date(b.clock.t).toISOString(),
            endedAt: null,
            metering: null,
            trigger: { source: "github", deliveryIds: ["d-1"], autoClose: true },
          });
          await b.repo.putQueuedPrompt({ sessionId: w.id, id: "Q1", prompt: "q", sentAs: "queue" });
          const settler = new TurnSettler({
            repo: b.repo,
            logger: createLogger({ level: "debug", sink: () => undefined }),
            metrics: new Metrics(w.sink),
            queue: w.commands,
            githubQueue: w.githubQueue,
            now: b.clock.now,
          });

          await settler.settled({ sessionId: w.id, turnId: "T-wake", outcome: "completed" });

          // Owed after the wake turn, with that turn beside the flag; nothing asked yet.
          expect(await session(w)).toMatchObject({
            closeAfterQueue: true,
            closeAfterTurnId: "T-wake",
          });
          expect(harvests(w)).toEqual([]);
          // The queue is empty when the last queued turn settles: the decision carries the turn.
          await failQueuedPrompt({ repo: b.repo, now: b.clock.now }, w.id, "Q1", {
            reason: "session_busy",
            source: "bridge",
          });
          await settler.settled({ sessionId: w.id, turnId: turn, outcome: "completed" });
          expect(harvests(w)).toEqual([
            expect.objectContaining({ turnId: turn, autoClose: true, sinceTurnId: "T-wake" }),
          ]);
        });

        test("a close put off for the turn that then settles asks without a sinceTurnId: the turn is its own", async () => {
          const { w, msg, turnId } = await detachedTurn();
          await w.send(close(turnId), "m-close");

          await w.consumer.catchUpOnce(msg);

          expect(harvests(w)).toEqual([
            { kind: "harvest", sessionId: w.id, turnId, afterSeq: msg.afterSeq, autoClose: true },
          ]);
        });
      });
    },
  );
}

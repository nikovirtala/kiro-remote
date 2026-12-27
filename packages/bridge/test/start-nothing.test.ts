/**
 * Task 1.3 (issue qwdgfdf4, ADR tdqj4fjt, design 5.2 and 5.3, requirements DL-7, DL-11 and DL-26):
 * after an accepted delete nothing starts. No launch, queued prompt or wake reaches Kiro with its
 * prompt, and a launch never loses the id of its Kiro session.
 *
 * The worker is the real consumer with the fake ACP agent as its engine, over the real Repository,
 * on the in-memory fake and on the AWS Emulator's DynamoDB (skipped unless
 * KIRO_REMOTE_EMULATOR_TEST=1; see docs/testing.md). Time is a {@link ManualClock}. The mark is
 * written by `markDeleteRequested` on a client of its own (`b.other`), as the API will write it in
 * task 1.4, at the moments the cells of the table below name:
 *
 *   a  before the first read          the mark is there when the command is taken
 *   b  right after the first read     between that read and the call behind it
 *   c  during the call                while Kiro answers `session/new` (a launch) or `session/load`
 *   d  after the turn is stored       the write that gives the session its turn is done; the next
 *                                     read has not been made
 *   e  right after the last read      between the read before the prompt and the prompt reaching Kiro
 *   f  after the prompt was sent      the worker follows the turn and has looked once without finding it
 *
 * Each cell is followed by the delete command, which is what ends the session in production, and
 * the test says what the stop left (rows) and what the log holds for the turn afterwards.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Command,
  drainInbox,
  type InboxItem,
  inboxSk,
  sessionPk,
} from "@nikovirtala/kiro-remote-core";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MARK_POLL_MS } from "../src/lambda-consumer.ts";
import { echoed } from "./fake-agent-spawn.ts";
import {
  afterRead,
  type Backend,
  backends,
  clearHooks,
  kiroCalls,
  metaRead,
  spyOnReads,
  tick as tickOn,
  until,
  type World,
  worldOn,
} from "./mark-world.ts";
import { FOLLOW_UP, LAUNCH, LAUNCH_NEVER_ENDS, launch, prompt, SUB } from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";
const T = "T1";
const DELETER = { initialize: initResult() };
/** The prompt that never ends, for a session that is loaded first. */
const FOLLOW_NEVER_ENDS = {
  initialize: FOLLOW_UP.initialize,
  onLoad: FOLLOW_UP.onLoad,
  onPrompt: LAUNCH_NEVER_ENDS.onPrompt,
};

const del = (): Command => ({ kind: "delete", sub: SUB, sessionId: "", commandId: "c-delete" });

type Kind = "launch" | "queued prompt" | "wake";
type Moment = "a" | "b" | "c" | "d" | "e" | "f";
type Stop = "turn_write" | "session_new" | "session_new_write" | "session_load" | "prompt" | "mark";

/**
 * What each cell leaves. `calls` is what Kiro was asked before the delete command ran, `stop` says
 * what stopped the work (a step of `turn_not_started_session_deleting`, or the race's
 * `worker_stopped_for_delete_mark`), `session` and `turn` and `entry` are the rows the stop left for
 * the delete command, and `ends` is what the log holds for the turn after the delete has run.
 */
interface Cell {
  calls: string[];
  stop: Stop;
  session: { status: string; kiroSessionId: string | null; activeTurnId: string | null };
  turn: "none" | "running";
  /** The launch's or the queued prompt's entry on the queue, or the wake's inbox item. */
  entry: "delivered" | "started" | "pending" | "n/a";
  /** The entry after the delete command: a prompt failed with `session_deleted`, a wake dropped. */
  entryAfter: "failed" | "started" | "dropped" | "delivered";
  ends: Array<[string, string]>;
  /** Whether the delete command asks Kiro to delete the session. */
  deletesRemote: boolean;
}

const INIT = "initialize";
const NEW = "session/new";
const LOAD = "session/load";
const PROMPT = "session/prompt";
const IDLE = { status: "idle", kiroSessionId: CLOUD, activeTurnId: null };
const RUNNING = { status: "running", kiroSessionId: CLOUD, activeTurnId: T };
const PROVISIONING = { status: "provisioning", kiroSessionId: null, activeTurnId: null };
const FAILED_PROMPT: Array<[string, string]> = [["turn.failed", "queued_prompt_failed"]];
const FAILED_TURN: Array<[string, string]> = [["turn.failed", "session_deleted"]];

const CELLS: Record<Kind, Record<Moment, Cell>> = {
  launch: {
    a: {
      calls: [INIT],
      stop: "session_new",
      session: PROVISIONING,
      turn: "none",
      entry: "delivered",
      entryAfter: "failed",
      ends: FAILED_PROMPT,
      deletesRemote: false,
    },
    b: {
      calls: [INIT, NEW],
      stop: "session_new_write",
      session: { ...PROVISIONING, kiroSessionId: CLOUD },
      turn: "none",
      entry: "delivered",
      entryAfter: "failed",
      ends: FAILED_PROMPT,
      deletesRemote: true,
    },
    c: {
      calls: [INIT, NEW],
      stop: "session_new_write",
      session: { ...PROVISIONING, kiroSessionId: CLOUD },
      turn: "none",
      entry: "delivered",
      entryAfter: "failed",
      ends: FAILED_PROMPT,
      deletesRemote: true,
    },
    d: {
      calls: [INIT, NEW],
      stop: "prompt",
      session: RUNNING,
      turn: "running",
      entry: "started",
      entryAfter: "started",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    e: {
      calls: [INIT, NEW, PROMPT],
      stop: "mark",
      session: RUNNING,
      turn: "running",
      entry: "started",
      entryAfter: "started",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    f: {
      calls: [INIT, NEW, PROMPT],
      stop: "mark",
      session: RUNNING,
      turn: "running",
      entry: "started",
      entryAfter: "started",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
  },
  "queued prompt": {
    a: {
      calls: [],
      stop: "turn_write",
      session: IDLE,
      turn: "none",
      entry: "delivered",
      entryAfter: "failed",
      ends: FAILED_PROMPT,
      deletesRemote: true,
    },
    b: {
      calls: [INIT, LOAD],
      stop: "prompt",
      session: RUNNING,
      turn: "running",
      entry: "started",
      entryAfter: "started",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    c: {
      calls: [INIT, LOAD],
      stop: "prompt",
      session: RUNNING,
      turn: "running",
      entry: "started",
      entryAfter: "started",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    d: {
      calls: [INIT],
      stop: "session_load",
      session: RUNNING,
      turn: "running",
      entry: "started",
      entryAfter: "started",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    e: {
      calls: [INIT, LOAD, PROMPT],
      stop: "mark",
      session: RUNNING,
      turn: "running",
      entry: "started",
      entryAfter: "started",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    f: {
      calls: [INIT, LOAD, PROMPT],
      stop: "mark",
      session: RUNNING,
      turn: "running",
      entry: "started",
      entryAfter: "started",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
  },
  wake: {
    a: {
      calls: [],
      stop: "turn_write",
      session: IDLE,
      turn: "none",
      entry: "pending",
      entryAfter: "dropped",
      ends: [],
      deletesRemote: true,
    },
    b: {
      calls: [INIT, LOAD],
      stop: "prompt",
      session: RUNNING,
      turn: "running",
      entry: "pending",
      entryAfter: "dropped",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    c: {
      calls: [INIT, LOAD],
      stop: "prompt",
      session: RUNNING,
      turn: "running",
      entry: "pending",
      entryAfter: "dropped",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    d: {
      calls: [INIT],
      stop: "session_load",
      session: RUNNING,
      turn: "running",
      entry: "pending",
      entryAfter: "dropped",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    e: {
      calls: [INIT, LOAD, PROMPT],
      stop: "mark",
      session: RUNNING,
      turn: "running",
      entry: "delivered",
      entryAfter: "delivered",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
    f: {
      calls: [INIT, LOAD, PROMPT],
      stop: "mark",
      session: RUNNING,
      turn: "running",
      entry: "delivered",
      entryAfter: "delivered",
      ends: FAILED_TURN,
      deletesRemote: true,
    },
  },
};

const MOMENTS: Record<Moment, string> = {
  a: "before the first read",
  b: "right after the first read, before its call",
  c: "during the call (session/new or session/load)",
  d: "after the turn is stored, before the next read",
  e: "right after the last read, before the prompt reaches Kiro",
  f: "after the prompt was sent",
};

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(`nothing starts after an accepted delete, on the ${name}`, () => {
    const b: Backend = make();
    const world = worldOn(b);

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

    const tick = (seen: ReturnType<typeof spyOnReads>) => tickOn(b, seen);
    const markIt = (w: World) => () => b.other.markDeleteRequested(w.id);
    /** The worker follows the turn, and Kiro has the prompt: what the fake agent echoes is the proof. */
    const following = async (w: World) => {
      await until(() => b.clock.pending === 1, "the worker to follow the turn");
      await until(() => kiroCalls(w.logLines).includes(PROMPT), "Kiro to get the prompt");
    };

    const wakeItem = (w: World, id: string): InboxItem => ({
      PK: sessionPk(w.id),
      SK: inboxSk(id),
      id,
      sessionId: w.id,
      source: "github",
      deliveryId: `d-${id}`,
      deliveryIds: [`d-${id}`],
      kind: "pr_merged",
      key: "octo/repo#7",
      prompt: `[GitHub webhook] wake ${id}`,
      data: null,
      createdAt: new Date(0).toISOString(),
      notBefore: new Date(0).toISOString(),
      status: "pending",
      dropReason: null,
      deliveredTurnId: null,
      autoClose: false,
      ttl: 9_999_999_999,
    });

    /**
     * A session that is about to start its turn T1 in the way `kind` says, and the command that
     * starts it, as the API and the drains leave them: the prompt of a launch or a queued prompt is
     * on the queue and claimed (`delivered`), a wake's item is claimed for the turn.
     */
    async function setup(kind: Kind, scenarios: unknown[]) {
      const w = await world(
        scenarios,
        kind === "launch" ? {} : { status: "idle", kiroSessionId: CLOUD },
      );
      let command: Command;
      if (kind === "launch") {
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: T,
          prompt: "first",
          sentAs: "launch",
          claimed: true,
        });
        command = { ...launch(), turnId: T };
      } else if (kind === "queued prompt") {
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: T,
          prompt: "later",
          sentAs: "queue",
          claimed: true,
        });
        command = { ...prompt(T, "queue"), queued: true };
      } else {
        await b.repo.putInboxItem(wakeItem(w, "i1"));
        expect(await b.repo.claimInbox(w.id, ["i1"], T)).toEqual(["i1"]);
        command = {
          kind: "prompt",
          sub: SUB,
          sessionId: "",
          commandId: "c-wake",
          turnId: T,
          prompt: "[GitHub webhook] PR merged",
          whenBusy: "reject",
          trigger: { source: "github", deliveryIds: ["d-i1"], inboxIds: ["i1"] },
        };
      }
      return { w, command };
    }

    /** The scenarios of a cell: the turn runs to its end, or never ends where the worker follows it. */
    async function scenariosFor(kind: Kind, moment: Moment) {
      const gate = join(await mkdtemp(join(tmpdir(), "kiro-remote-gate-")), "open");
      const follows = moment === "e" || moment === "f";
      const first =
        kind === "launch"
          ? {
              ...(follows ? LAUNCH_NEVER_ENDS : LAUNCH),
              ...(moment === "c" ? { holdNewUntilFile: gate } : {}),
            }
          : {
              ...(follows ? FOLLOW_NEVER_ENDS : FOLLOW_UP),
              ...(moment === "c" ? { holdLoadUntilFile: gate } : {}),
            };
      return { scenarios: [first, DELETER], gate };
    }

    /** Make the mark land at `moment`, and run the command to where the worker stops. */
    async function run(kind: Kind, moment: Moment, w: World, command: Command, gate: string) {
      const firstRead = kind === "launch" ? "session_new" : "session_load";
      const firstCall = kind === "launch" ? NEW : LOAD;
      switch (moment) {
        case "a":
          await markIt(w)();
          await w.send(command);
          return;
        case "b":
          afterRead(w, firstRead, markIt(w));
          await w.send(command);
          return;
        case "c": {
          const done = w.send(command);
          await until(() => kiroCalls(w.logLines).includes(firstCall), `${firstCall} to arrive`);
          await markIt(w)();
          await writeFile(gate, "open");
          await done;
          return;
        }
        case "d":
          b.client.interleave(
            (n, input) =>
              n === "PutCommand" &&
              String((input.Item as { SK?: string } | undefined)?.SK).startsWith("TURN#"),
            markIt(w),
          );
          await w.send(command);
          return;
        case "e": {
          afterRead(w, "prompt", markIt(w));
          const done = w.send(command);
          await following(w);
          b.clock.advance(MARK_POLL_MS);
          await done;
          return;
        }
        case "f": {
          const seen = spyOnReads(w);
          const done = w.send(command);
          await following(w);
          await tick(seen);
          await markIt(w)();
          b.clock.advance(MARK_POLL_MS);
          await done;
          return;
        }
      }
    }

    for (const kind of ["launch", "queued prompt", "wake"] as const) {
      describe(`a ${kind}`, () => {
        for (const moment of ["a", "b", "c", "d", "e", "f"] as const) {
          const cell = CELLS[kind][moment];
          test(`${moment}: the mark lands ${MOMENTS[moment]}`, async () => {
            const { scenarios, gate } = await scenariosFor(kind, moment);
            const { w, command } = await setup(kind, scenarios);

            await run(kind, moment, w, command, gate);

            // What stopped it, and what it asked Kiro.
            expect(kiroCalls(w.logLines)).toEqual(cell.calls);
            if (cell.stop === "mark") {
              expect(w.said("worker_stopped_for_delete_mark")).toHaveLength(1);
              expect(w.said("turn_not_started_session_deleting")).toEqual([]);
            } else {
              expect(w.said("turn_not_started_session_deleting")).toEqual([
                expect.objectContaining({ sessionId: w.id, at: cell.stop }),
              ]);
              expect(w.said("worker_stopped_for_delete_mark")).toEqual([]);
            }
            if (!cell.calls.includes(PROMPT)) {
              expect(echoed(w.logLines, "fakeAgentPromptCalled")).toEqual([]);
            }
            // The rows it left for the delete command.
            const session = await b.repo.getSession(w.id);
            expect(session).toMatchObject(cell.session);
            expect(session?.deleteRequestedAt).toBeDefined();
            const turn = await b.repo.getTurn(w.id, T);
            expect(turn?.status ?? "none").toBe(cell.turn);
            if (kind === "wake") {
              expect((await b.repo.queryInbox(w.id)).map((i) => i.status)).toEqual([
                cell.entry === "n/a" ? "pending" : cell.entry,
              ]);
            } else {
              expect((await b.repo.getQueuedPrompt(w.id, T))?.status).toBe(cell.entry);
            }
            // No turn has ended: nothing says so before the delete does.
            expect(await w.endings(T)).toEqual([]);
            expect(w.consumer.runtime(w.id)).toBeUndefined();

            // The delete command behind it.
            const res = await w.send(del(), "m-delete");
            expect(res.batchItemFailures).toEqual([]);

            expect(await b.repo.getSession(w.id)).toMatchObject({
              status: "deleted",
              activeTurnId: null,
            });
            const deletes = echoed(w.logLines, "fakeAgentDeleteParams");
            if (cell.deletesRemote) {
              expect(deletes).toEqual([expect.objectContaining({ sessionId: CLOUD })]);
            } else {
              expect(deletes).toEqual([]);
            }
            expect(kiroCalls(w.logLines).filter((c) => c === PROMPT)).toEqual(
              cell.calls.filter((c) => c === PROMPT),
            );
            if (kind === "wake") {
              const [item] = await b.repo.queryInbox(w.id);
              expect(item?.status).toBe(cell.entryAfter);
              if (cell.entryAfter === "dropped") {
                expect(item?.dropReason).toBe("session_deleted");
              }
            } else {
              const entry = await b.repo.getQueuedPrompt(w.id, T);
              expect(entry?.status).toBe(cell.entryAfter);
              if (cell.entryAfter === "failed") {
                expect(entry?.failReason).toBe("session_deleted");
              }
            }
            if (cell.turn === "running") {
              expect(await b.repo.getTurn(w.id, T)).toMatchObject({
                status: "failed",
                stopReason: "session_deleted",
              });
            } else {
              expect(await b.repo.getTurn(w.id, T)).toBeNull();
            }
            // One end for the turn, and no turn.completed.
            expect(await w.endings(T)).toEqual(cell.ends);
          });
        }
      });
    }

    /* --------------------------------- the worked examples --------------------------------- */

    describe("design section 7", () => {
      test("A delete while the sandbox starts: the id is written alone, no turn starts, the delete command deletes the session", async () => {
        const { scenarios, gate } = await scenariosFor("launch", "c");
        const { w, command } = await setup("launch", scenarios);

        // The call comes while session/new is under way.
        const done = w.send(command);
        await until(() => kiroCalls(w.logLines).includes(NEW), "session/new to arrive");
        await b.other.markDeleteRequested(w.id);
        await writeFile(gate, "open");
        await done;

        // Kiro answered with k1 (CLOUD). The write with activeTurnId was refused, k1 is written
        // alone, and the launch returned without a turn.
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "provisioning",
          kiroSessionId: CLOUD,
          activeTurnId: null,
        });
        expect(await b.repo.getTurn(w.id, T)).toBeNull();
        expect(kiroCalls(w.logLines)).toEqual([INIT, NEW]);
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toEqual([]);

        await w.send(del(), "m-delete");

        // The first turn has no turn record, its prompt failed with session_deleted, and Kiro
        // was asked to delete k1.
        expect(await b.repo.getTurn(w.id, T)).toBeNull();
        expect(await b.repo.getQueuedPrompt(w.id, T)).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toEqual([
          expect.objectContaining({ sessionId: CLOUD }),
        ]);
        expect(await w.endings(T)).toEqual(FAILED_PROMPT);
      });

      test("A delete while the session is loaded: Kiro never gets the prompt, and the turn is failed with session_deleted", async () => {
        const { scenarios, gate } = await scenariosFor("queued prompt", "c");
        const { w, command } = await setup("queued prompt", scenarios);

        // A queued prompt has written its turn, and session/load takes 20 seconds.
        const done = w.send(command);
        await until(() => kiroCalls(w.logLines).includes(LOAD), "session/load to arrive");
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "running" });
        b.clock.advance(5_000);
        await b.other.markDeleteRequested(w.id); // accepted at second 5
        b.clock.advance(15_000);
        await writeFile(gate, "open"); // the load answers at second 20
        await done;

        expect(kiroCalls(w.logLines)).toEqual([INIT, LOAD]);
        expect(echoed(w.logLines, "fakeAgentPromptCalled")).toEqual([]);
        expect(w.said("turn_not_started_session_deleting")).toEqual([
          expect.objectContaining({ at: "prompt" }),
        ]);
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "running" });

        await w.send(del(), "m-delete");

        expect(await b.repo.getTurn(w.id, T)).toMatchObject({
          status: "failed",
          stopReason: "session_deleted",
        });
        expect(await w.endings(T)).toEqual(FAILED_TURN);
        expect(kiroCalls(w.logLines)).toEqual([INIT, LOAD, INIT, "session/delete"]);
      });
    });

    /* --------------------------- a launch keeps its Kiro session --------------------------- */

    describe("a launch that finds the mark after session/new", () => {
      test("the write of the id alone fails too: the worker deletes the Kiro session itself", async () => {
        const { scenarios } = await scenariosFor("launch", "b");
        const { w, command } = await setup("launch", scenarios);
        afterRead(w, "session_new", markIt(w));
        // The write that carries only the Kiro id (no status, no turn).
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            (input.Key as { SK?: string }).SK === "META" &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":kiroSessionId"] ===
              CLOUD &&
            !(":activeTurnId" in (input.ExpressionAttributeValues as Record<string, unknown>)),
          () => {
            throw new Error("the table refused the write of the id");
          },
        );

        const res = await w.send(command);

        // The launch is not retried for it: the Kiro session is gone, the delete has nothing to find.
        expect(res.batchItemFailures).toEqual([]);
        expect(w.said("launch_kiro_id_write_failed")).toHaveLength(1);
        expect(w.said("launch_kiro_id_not_stored")).toEqual([
          expect.objectContaining({ kiroSessionId: CLOUD, answer: "failed" }),
        ]);
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toEqual([
          expect.objectContaining({ sessionId: CLOUD }),
        ]);
        expect((await b.repo.getSession(w.id))?.kiroSessionId).toBeNull();
        expect(await b.repo.getTurn(w.id, T)).toBeNull();
        expect(kiroCalls(w.logLines)).toEqual([INIT, NEW, "session/delete"]);

        await w.send(del(), "m-delete");
        // The delete found no Kiro id, so it asked Kiro nothing.
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toHaveLength(1);
        expect(await b.repo.getQueuedPrompt(w.id, T)).toMatchObject({ status: "failed" });
      });

      test("the write of the id answers deleted: the worker deletes the Kiro session itself", async () => {
        const { scenarios } = await scenariosFor("launch", "b");
        const { w, command } = await setup("launch", scenarios);
        afterRead(w, "session_new", markIt(w));
        // The delete command finishes between the refused write and the write of the id.
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            (input.Key as { SK?: string }).SK === "META" &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":kiroSessionId"] ===
              CLOUD &&
            !(":activeTurnId" in (input.ExpressionAttributeValues as Record<string, unknown>)),
          async () => {
            await b.other.patchSession(w.id, { status: "deleted" });
          },
        );

        const res = await w.send(command);

        expect(res.batchItemFailures).toEqual([]);
        expect(w.said("launch_kiro_id_not_stored")).toEqual([
          expect.objectContaining({ kiroSessionId: CLOUD, answer: "deleted" }),
        ]);
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toEqual([
          expect.objectContaining({ sessionId: CLOUD }),
        ]);
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "deleted",
          kiroSessionId: null,
        });
        expect(await b.repo.getTurn(w.id, T)).toBeNull();
      });

      test("the write of the id answers missing (the row is gone): the worker deletes the Kiro session itself", async () => {
        const { scenarios } = await scenariosFor("launch", "b");
        const { w, command } = await setup("launch", scenarios);
        afterRead(w, "session_new", markIt(w));
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            (input.Key as { SK?: string }).SK === "META" &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":kiroSessionId"] ===
              CLOUD &&
            !(":activeTurnId" in (input.ExpressionAttributeValues as Record<string, unknown>)),
          () => b.remove(`SESSION#${w.id}`, "META"),
        );

        const res = await w.send(command);

        expect(res.batchItemFailures).toEqual([]);
        expect(w.said("launch_kiro_id_not_stored")).toEqual([
          expect.objectContaining({ kiroSessionId: CLOUD, answer: "missing" }),
        ]);
        expect(w.said("orphan_kiro_session_deleted")).toEqual([
          expect.objectContaining({ kiroSessionId: CLOUD }),
        ]);
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toEqual([
          expect.objectContaining({ sessionId: CLOUD }),
        ]);
      });

      test("the id is stored: the worker does not delete the Kiro session, the delete command does", async () => {
        const { scenarios } = await scenariosFor("launch", "b");
        const { w, command } = await setup("launch", scenarios);
        afterRead(w, "session_new", markIt(w));

        await w.send(command);

        expect(w.said("launch_kiro_id_kept_for_delete")).toHaveLength(1);
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toEqual([]);
        expect((await b.repo.getSession(w.id))?.kiroSessionId).toBe(CLOUD);
      });

      test("a launch that is taken again after the mark makes no second Kiro session", async () => {
        const { scenarios } = await scenariosFor("launch", "a");
        const { w, command } = await setup("launch", scenarios);
        await b.other.markDeleteRequested(w.id);

        await w.send(command, "m-1");
        await w.send(command, "m-2");

        expect(kiroCalls(w.logLines).filter((c) => c === NEW)).toEqual([]);
        expect((await b.repo.getSession(w.id))?.kiroSessionId).toBeNull();
      });
    });

    /* ------------------------------------- the drains ------------------------------------- */

    describe("the drains treat a marked session as a deleted one (design 5.3)", () => {
      const sentPrompts = (w: World) => w.commands.commands.filter((c) => c.kind === "prompt");
      const metaUpdate = (n: string, input: Record<string, unknown>) =>
        n === "UpdateCommand" && (input.Key as { SK?: string }).SK === "META";

      test("the settle of a turn that ended by itself in the same second fails the queue and drops the wakes", async () => {
        const w = await world([LAUNCH, DELETER]);
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: T,
          prompt: "first",
          sentAs: "launch",
          claimed: true,
        });
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "P2",
          prompt: "next",
          sentAs: "queue",
        });
        await b.repo.putInboxItem(wakeItem(w, "i1"));
        // The mark lands just before the worker writes `idle`: the turn ended by itself.
        b.client.interleave((n, input) => {
          const values = input.ExpressionAttributeValues as Record<string, unknown> | undefined;
          return metaUpdate(n, input) && values?.[":status"] === "idle";
        }, markIt(w));

        await w.send({ ...launch(), turnId: T });

        // The turn stays completed, and the settle started nothing.
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "completed" });
        expect(await w.endings(T)).toEqual([["turn.completed", "session_info_update"]]);
        expect(await b.repo.getQueuedPrompt(w.id, "P2")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect((await b.repo.queryInbox(w.id)).map((i) => [i.status, i.dropReason])).toEqual([
          ["dropped", "session_deleted"],
        ]);
        expect(sentPrompts(w)).toEqual([]);
        expect(kiroCalls(w.logLines)).toEqual([INIT, NEW, PROMPT]);
      });

      test("a queue command for a marked session fails the prompt it stores", async () => {
        const w = await world([FOLLOW_UP, DELETER], { status: "idle", kiroSessionId: CLOUD });
        await b.other.markDeleteRequested(w.id);

        await w.send(prompt("P3", "queue"));

        expect(await b.repo.getQueuedPrompt(w.id, "P3")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(await w.endings("P3")).toEqual(FAILED_PROMPT);
        expect(sentPrompts(w)).toEqual([]);
        expect(kiroCalls(w.logLines)).toEqual([]);
      });

      test("a wake turn that cannot start puts its items back, and the drain behind it drops them", async () => {
        const w = await world([FOLLOW_UP, DELETER], { status: "running", kiroSessionId: CLOUD });
        await b.other.markDeleteRequested(w.id);
        await b.repo.putInboxItem(wakeItem(w, "i1"));
        expect(await b.repo.claimInbox(w.id, ["i1"], T)).toEqual(["i1"]);

        await w.send({
          kind: "prompt",
          sub: SUB,
          sessionId: "",
          commandId: "c-wake",
          turnId: T,
          prompt: "wake",
          whenBusy: "reject",
          trigger: { source: "github", deliveryIds: ["d-i1"], inboxIds: ["i1"] },
        });

        expect((await b.repo.queryInbox(w.id)).map((i) => [i.status, i.dropReason])).toEqual([
          ["dropped", "session_deleted"],
        ]);
        expect(kiroCalls(w.logLines)).toEqual([]);
      });

      test("a wake drain that read the session before the mark: nothing is lost and nothing is left delivered", async () => {
        const w = await world([FOLLOW_UP, DELETER], { status: "idle", kiroSessionId: CLOUD });
        await b.repo.putInboxItem(wakeItem(w, "i1"));
        const versionBefore = (await b.repo.getSession(w.id))?.version;
        // The mark lands after the drain's read, before its bump of the version. The mark does not
        // change the version, so the bump goes through and the drain claims the wake and sends it.
        b.client.interleave(metaUpdate, markIt(w));

        const res = await drainInbox({ repo: b.repo, queue: w.commands, now: b.clock.now }, w.id);

        expect(res.status).toBe("delivered");
        expect((await b.repo.getSession(w.id))?.deleteRequestedAt).toBeDefined();
        expect((await b.repo.getSession(w.id))?.version).toBe((versionBefore ?? 0) + 1);
        expect((await b.repo.queryInbox(w.id)).map((i) => i.status)).toEqual(["delivered"]);
        const sent = sentPrompts(w);
        expect(sent).toHaveLength(1);

        // The command reaches the bridge: the repository refuses the turn, the claim is undone.
        await w.send(sent[0] as Command, "m-wake");
        expect(w.said("turn_not_started_session_deleting")).toEqual([
          expect.objectContaining({ at: "turn_write" }),
        ]);
        expect((await b.repo.queryInbox(w.id)).map((i) => i.status)).toEqual(["pending"]);
        expect(await b.repo.getTurn(w.id, (res as { turnId: string }).turnId)).toBeNull();
        expect(kiroCalls(w.logLines)).toEqual([]);

        // The delete command drops it. Nothing is lost, and nothing stays `delivered`.
        await w.send(del(), "m-delete");
        expect((await b.repo.queryInbox(w.id)).map((i) => [i.status, i.dropReason])).toEqual([
          ["dropped", "session_deleted"],
        ]);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
      });
    });

    /* ------------------------ a wake whose items cannot be put back ------------------------ */

    describe("a stopped wake whose items cannot be put back", () => {
      // A write of an inbox item (the release), not the read of the wake's items before its turn.
      const touchesInbox = (n: string, input: Record<string, unknown>) =>
        !/^(Get|Query)/.test(n) && JSON.stringify(input).includes("INBOX#");
      const refuse = () => {
        throw new Error("the table refused the release");
      };

      test.each([
        ["session_load", "d"],
        ["prompt", "b"],
      ] as const)(
        "at %s the failed release is logged and the turn ends with session_deleted",
        async (step, moment) => {
          const { scenarios, gate } = await scenariosFor("wake", moment);
          const { w, command } = await setup("wake", scenarios);
          b.client.interleave(touchesInbox, refuse);

          await run("wake", moment, w, command, gate);

          expect(w.said("turn_not_started_session_deleting")).toEqual([
            expect.objectContaining({ at: step }),
          ]);
          expect(w.said("wake_release_failed")).toEqual([
            expect.objectContaining({
              sessionId: w.id,
              turnId: T,
              step,
              error: expect.stringContaining("refused the release"),
            }),
          ]);
          expect(w.said("cloud_turn_failed")).toEqual([]);
          expect(await b.repo.getSession(w.id)).toMatchObject({
            status: "running",
            activeTurnId: T,
          });

          await w.send(del(), "m-delete");

          expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
          expect(await b.repo.getTurn(w.id, T)).toMatchObject({
            status: "failed",
            stopReason: "session_deleted",
          });
          expect(await w.endings(T)).toEqual(FAILED_TURN);
          // The turn is recorded: its item stays delivered, which design 5.6 accepts.
          expect((await b.repo.queryInbox(w.id)).map((i) => i.status)).toEqual(["delivered"]);
        },
      );

      test("the message is not reported failed, so the delete behind it is not held", async () => {
        const { scenarios } = await scenariosFor("wake", "b");
        const { w, command } = await setup("wake", scenarios);
        afterRead(w, "session_load", markIt(w));
        b.client.interleave(touchesInbox, refuse);

        const res = await w.send(command);

        expect(res.batchItemFailures).toEqual([]);
        expect(w.said("wake_release_failed")).toHaveLength(1);
      });

      test("at the turn write it still throws, and the redelivery puts the items back", async () => {
        const { scenarios } = await scenariosFor("wake", "a");
        const { w, command } = await setup("wake", scenarios);
        await markIt(w)();
        b.client.interleave(touchesInbox, refuse);

        const first = await w.send(command, "m-wake");

        expect(first.batchItemFailures).toHaveLength(1);
        expect(w.said("wake_release_failed")).toEqual([]);
        expect(await b.repo.getTurn(w.id, T)).toBeNull();

        const second = await w.send(command, "m-wake");

        expect(second.batchItemFailures).toEqual([]);
        expect((await b.repo.queryInbox(w.id)).map((i) => i.status)).toEqual(["pending"]);
        await w.send(del(), "m-delete");
        expect((await b.repo.queryInbox(w.id)).map((i) => [i.status, i.dropReason])).toEqual([
          ["dropped", "session_deleted"],
        ]);
      });
    });

    /* ------------------------------- a read that fails (DL-26) ------------------------------- */

    describe("a read of the mark that fails lets the work go on", () => {
      /** The read before `step` fails: the first read of META that it makes throws. */
      function failRead(w: World, step: "session_new" | "session_load" | "prompt") {
        const target = w.consumer as unknown as {
          markedBefore(rt: unknown, turnId: string, at: string): Promise<boolean>;
        };
        const original = target.markedBefore.bind(target);
        target.markedBefore = async (rt, turnId, at) => {
          if (at === step) {
            b.client.interleave(metaRead, () => {
              throw new Error("the table refused the read");
            });
          }
          return original(rt, turnId, at);
        };
      }

      const cases: Array<[Kind, "session_new" | "session_load" | "prompt", string[]]> = [
        ["launch", "session_new", [INIT, NEW, PROMPT]],
        ["launch", "prompt", [INIT, NEW, PROMPT]],
        ["queued prompt", "session_load", [INIT, LOAD, PROMPT]],
        ["queued prompt", "prompt", [INIT, LOAD, PROMPT]],
        ["wake", "session_load", [INIT, LOAD, PROMPT]],
        ["wake", "prompt", [INIT, LOAD, PROMPT]],
      ];
      test.each(cases)(
        "%s, the read before %s, no mark: the turn runs as without the read",
        async (kind, step, calls) => {
          const { scenarios } = await scenariosFor(kind, "a");
          const { w, command } = await setup(kind, scenarios);
          failRead(w, step);

          const res = await w.send(command);

          expect(res.batchItemFailures).toEqual([]);
          expect(w.said("mark_read_failed")).toEqual([
            expect.objectContaining({ sessionId: w.id, turnId: T, step }),
          ]);
          expect(kiroCalls(w.logLines)).toEqual(calls);
          expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "completed" });
          expect(await w.endings(T)).toEqual([["turn.completed", "session_info_update"]]);
          expect(await b.repo.getSession(w.id)).toMatchObject({
            status: "idle",
            activeTurnId: null,
          });
        },
      );

      /**
       * The mark is there when the read fails. The work goes on, and what stops it is the next
       * thing that looks: the repository's refusal for a launch's write, the read before the prompt,
       * or the race of the followed turn.
       */
      type Arrange = (w: World) => void;
      const turnRowPut = (n: string, input: Record<string, unknown>) =>
        n === "PutCommand" &&
        String((input.Item as { SK?: string } | undefined)?.SK).startsWith("TURN#");
      const withMark: Array<
        [Kind, "session_new" | "session_load" | "prompt", Arrange, Moment, string[], string]
      > = [
        [
          "launch",
          "session_new",
          () => undefined, // marked before the command
          "a",
          [INIT, NEW],
          "session_new_write",
        ],
        [
          "launch",
          "prompt",
          (w) => b.client.interleave(turnRowPut, markIt(w)),
          "e",
          [INIT, NEW, PROMPT],
          "mark",
        ],
        [
          "queued prompt",
          "session_load",
          (w) => b.client.interleave(turnRowPut, markIt(w)),
          "a",
          [INIT, LOAD],
          "prompt",
        ],
        [
          "queued prompt",
          "prompt",
          (w) => afterRead(w, "session_load", markIt(w)),
          "e",
          [INIT, LOAD, PROMPT],
          "mark",
        ],
        [
          "wake",
          "session_load",
          (w) => b.client.interleave(turnRowPut, markIt(w)),
          "a",
          [INIT, LOAD],
          "prompt",
        ],
        [
          "wake",
          "prompt",
          (w) => afterRead(w, "session_load", markIt(w)),
          "e",
          [INIT, LOAD, PROMPT],
          "mark",
        ],
      ];
      test.each(withMark)(
        "%s, the read before %s fails and the mark is there: the work goes on, and the next look stops it",
        async (kind, step, arrange, scenarioMoment, calls, stop) => {
          const { scenarios } = await scenariosFor(kind, scenarioMoment);
          const { w, command } = await setup(kind, scenarios);
          if (kind === "launch" && step === "session_new") {
            await markIt(w)();
          }
          arrange(w);
          failRead(w, step);

          const done = w.send(command);
          if (stop === "mark") {
            await following(w);
            b.clock.advance(MARK_POLL_MS);
          }
          const res = await done;

          expect(res.batchItemFailures).toEqual([]);
          expect(w.said("mark_read_failed")).toEqual([expect.objectContaining({ step })]);
          expect(kiroCalls(w.logLines)).toEqual(calls);
          if (stop === "mark") {
            expect(w.said("worker_stopped_for_delete_mark")).toHaveLength(1);
          } else {
            expect(w.said("turn_not_started_session_deleting")).toEqual([
              expect.objectContaining({ at: stop }),
            ]);
          }
        },
      );
    });
  });
}

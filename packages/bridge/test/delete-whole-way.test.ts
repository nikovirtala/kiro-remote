/**
 * The whole way of an accepted delete (task 1.4, issue 9gb0zaa7, ADR tdqj4fjt, design sections 5.1,
 * 5.2, 5.3, 5.6 and 7): the API's own `deleteSession` (the command, the mark, the failed prompts,
 * on a client of its own: another process) at each moment of a launch, a queued prompt, a wake and a
 * followed turn, then the delete command it sent, carried out by the real consumer with the fake ACP
 * agent as its engine, over the real Repository. Each case runs on the in-memory fake and on the AWS
 * Emulator's DynamoDB (skipped unless KIRO_REMOTE_EMULATOR_TEST=1; see docs/testing.md).
 *
 * Every case ends with `endsAgree`: each turn's row and its log say one end. The moments are those
 * of task 1.3's table (start-nothing.test.ts), with two more that the API makes wide, because it fails
 * the prompts right after it writes the mark:
 *
 *   d  before the turn is stored        the prompt is failed, then the turn's row is written
 *   g  after the turn is stored         the prompt is failed between the turn's row and the call that
 *                                       marks the prompt started (its answer was ignored: issue 9gb0zaa7)
 *
 * and the drain that finds the mark and fails the prompts it holds, the other route to `g`.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Command,
  deleteSession,
  drainQueuedPrompts,
  failQueuedPrompt,
  type InboxItem,
  inboxSk,
  type Principal,
  Repository,
  type ServiceDeps,
  sendPrompt,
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
  eventSeqWrite,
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
const FOLLOW_NEVER_ENDS = {
  initialize: FOLLOW_UP.initialize,
  onLoad: FOLLOW_UP.onLoad,
  onPrompt: LAUNCH_NEVER_ENDS.onPrompt,
};
const CALLER: Principal = { sub: SUB, clientId: "c", scopes: ["sessions:delete"] };
const WRITER: Principal = { sub: SUB, clientId: "c", scopes: ["sessions:write"] };

type Kind = "launch" | "queued prompt" | "wake";
type Moment = "a" | "b" | "c" | "d" | "g" | "e" | "f";
type Marker = "the API's delete" | "a drain that finds the mark";

const MOMENTS: Record<Moment, string> = {
  a: "before the first read",
  b: "right after the first read, before its call",
  c: "during the call (session/new or session/load)",
  d: "before the turn is stored",
  g: "after the turn is stored, before the prompt is marked started",
  e: "right after the last read, before the prompt reaches Kiro",
  f: "after the prompt was sent",
};

const PROMPT = "session/prompt";
const FAILED_PROMPT: Array<[string, string]> = [["turn.failed", "queued_prompt_failed"]];
const FAILED_TURN: Array<[string, string]> = [["turn.failed", "session_deleted"]];

/**
 * What a case ends with, where the answer is not the same as task 1.3's: the moments `d` and `g`
 * of a prompt that the marker failed. The turn's row is `failed` with `session_deleted`, Kiro never
 * has the prompt, and the log holds the prompt's own end and no other: one `turn.failed`.
 */
const WHOLE_ENDS: Partial<Record<Kind, Partial<Record<Moment, Array<[string, string]>>>>> = {
  launch: { d: FAILED_PROMPT, g: FAILED_PROMPT },
  "queued prompt": { d: FAILED_PROMPT, g: FAILED_PROMPT },
};

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(`the whole way of an accepted delete, on the ${name}`, () => {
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
    /** The API: its own client on the table, and the consumer's command queue as its queue. */
    const api = (w: World): ServiceDeps => ({
      repo: b.other,
      queue: w.commands,
      allowedRepos: ["*/*"],
      now: b.clock.now,
      newId: () => `api-${Math.random().toString(36).slice(2, 10)}`,
    });
    const apiDelete = (w: World) => () => deleteSession(api(w), CALLER, w.id, { source: "rest" });
    /** A drain that finds the mark: the mark, then the drain of the prompt queue (task 1.3). */
    const drainAfterMark = (w: World) => async () => {
      await b.other.markDeleteRequested(w.id);
      await drainQueuedPrompts({ ...api(w), queue: w.commands }, w.id);
    };
    /** The delete command the API sent, carried out by the consumer. */
    const carryOut = async (w: World, marker: Marker) => {
      const sent = w.commands.commands
        .filter((c) => c.kind === "delete" && c.sessionId === w.id)
        .at(-1);
      const command: Command =
        sent ??
        (marker === "a drain that finds the mark"
          ? { kind: "delete", sub: SUB, sessionId: w.id, commandId: "c-delete", source: "rest" }
          : (() => {
              throw new Error("the API sent no delete command");
            })());
      const res = await w.send(command, "m-delete");
      expect(res.batchItemFailures).toEqual([]);
    };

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

    /** The write that marks a queued prompt started: the call whose answer the worker used to ignore. */
    const marksStarted = (n: string, input: Record<string, unknown>) =>
      n === "UpdateCommand" &&
      String((input.Key as { SK?: string } | undefined)?.SK).startsWith("QPROMPT#") &&
      (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":status"] ===
        "started";
    const storesTurn = (n: string, input: Record<string, unknown>) =>
      n === "PutCommand" &&
      String((input.Item as { SK?: string } | undefined)?.SK).startsWith("TURN#");

    async function run(
      kind: Kind,
      moment: Moment,
      w: World,
      command: Command,
      gate: string,
      mark: () => Promise<unknown>,
    ) {
      const firstRead = kind === "launch" ? "session_new" : "session_load";
      const firstCall = kind === "launch" ? "session/new" : "session/load";
      switch (moment) {
        case "a":
          await mark();
          await w.send(command);
          return;
        case "b":
          afterRead(w, firstRead, mark);
          await w.send(command);
          return;
        case "c": {
          const done = w.send(command);
          await until(() => kiroCalls(w.logLines).includes(firstCall), `${firstCall} to arrive`);
          await mark();
          await writeFile(gate, "open");
          await done;
          return;
        }
        case "d":
          b.client.interleave(storesTurn, mark);
          await w.send(command);
          return;
        case "g":
          b.client.interleave(marksStarted, mark);
          await w.send(command);
          return;
        case "e": {
          afterRead(w, "prompt", mark);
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
          await mark();
          b.clock.advance(MARK_POLL_MS);
          await done;
          return;
        }
      }
    }

    const MARKERS: Array<[Marker, (w: World) => () => Promise<unknown>]> = [
      ["the API's delete", apiDelete],
      ["a drain that finds the mark", drainAfterMark],
    ];

    for (const [marker, markerFor] of MARKERS) {
      for (const kind of ["launch", "queued prompt", "wake"] as const) {
        describe(`${kind}, ${marker}`, () => {
          // A drain fails the prompts of a queue; a wake has no prompt on it and drains nothing.
          const moments: Moment[] =
            kind === "wake" ? ["a", "b", "c", "d", "e", "f"] : ["a", "b", "c", "d", "g", "e", "f"];
          for (const moment of moments) {
            test(`${moment}: the mark lands ${MOMENTS[moment]}`, async () => {
              const { scenarios, gate } = await scenariosFor(kind, moment);
              const { w, command } = await setup(kind, scenarios);

              await run(kind, moment, w, command, gate, markerFor(w));
              await carryOut(w, marker);

              // The session is deleted, and no turn is left running.
              expect(await b.repo.getSession(w.id)).toMatchObject({
                status: "deleted",
                activeTurnId: null,
              });
              const row = await b.repo.getTurn(w.id, T);
              if (row) {
                expect(row).toMatchObject({ status: "failed", stopReason: "session_deleted" });
              }
              // One end for the turn, and never a completion.
              const ends = await w.endings(T);
              expect(ends.filter(([type]) => type === "turn.completed")).toEqual([]);
              expect(ends.length).toBeLessThanOrEqual(1);
              if (kind !== "wake") {
                expect(ends, "a prompt of the API or of the queue ends once, visibly").toHaveLength(
                  1,
                );
              }
              const expected = WHOLE_ENDS[kind]?.[moment];
              if (expected) {
                expect(ends).toEqual(expected);
                // The prompt never reached Kiro.
                expect(kiroCalls(w.logLines)).not.toContain(PROMPT);
                expect(await b.repo.getQueuedPrompt(w.id, T)).toMatchObject({
                  status: "failed",
                  failReason: "session_deleted",
                });
              }
              // The prompt that reached Kiro was stopped by the delete.
              if (moment === "e" || moment === "f") {
                expect(ends).toEqual(FAILED_TURN);
              }
            });
          }
        });
      }
    }

    describe("a followed turn, a prompt behind it, and the API's delete (design section 7, the first example)", () => {
      test("one turn.failed for the turn, one prompt failure for the prompt, no turn.completed, and the time from the mark to `deleted`", async () => {
        const w = await world([LAUNCH_NEVER_ENDS, DELETER]);
        // The first turn is followed.
        const seen = spyOnReads(w);
        const done = w.send({ ...launch() });
        await following(w);
        await tick(seen);
        const turnId = (await b.repo.getSession(w.id))?.activeTurnId as string;
        expect(turnId).toBeTruthy();
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "P2",
          prompt: "later",
          sentAs: "queue",
          claimed: false,
        });

        await apiDelete(w)();
        const marked = (await b.repo.getSession(w.id))?.deleteRequestedAt as string;
        b.clock.advance(MARK_POLL_MS);
        await done;
        await carryOut(w, "the API's delete");

        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
        expect(await w.endings(turnId)).toEqual(FAILED_TURN);
        expect(await w.endings("P2")).toEqual(FAILED_PROMPT);
        expect(await b.repo.getQueuedPrompt(w.id, "P2")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(await b.repo.getTurn(w.id, turnId)).toMatchObject({
          status: "failed",
          stopReason: "session_deleted",
        });
        // The metric counts from the API's mark: the worker stopped 2 seconds after it.
        const time = w.sink.data.filter((d) => d.name === "TimeToDeleted");
        expect(time).toEqual([
          expect.objectContaining({ value: MARK_POLL_MS, unit: "Milliseconds" }),
        ]);
        expect(marked).toBe((await b.repo.getSession(w.id))?.deleteRequestedAt);
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toHaveLength(1);
      });
    });

    describe("design section 7: the examples that begin with a caller's delete", () => {
      const NEW = "session/new";
      const LOAD = "session/load";

      test("a delete while the sandbox starts: the first turn has no turn record, its prompt failed with session_deleted, and Kiro has no k1", async () => {
        const { scenarios, gate } = await scenariosFor("launch", "c");
        const { w, command } = await setup("launch", scenarios);

        const done = w.send(command);
        await until(() => kiroCalls(w.logLines).includes(NEW), "session/new to arrive");
        await apiDelete(w)();
        await writeFile(gate, "open");
        await done;
        // k1 (CLOUD) was written alone, with no turn.
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "provisioning",
          kiroSessionId: CLOUD,
          activeTurnId: null,
        });
        await carryOut(w, "the API's delete");

        expect(await b.repo.getTurn(w.id, T)).toBeNull();
        expect(await b.repo.getQueuedPrompt(w.id, T)).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toEqual([
          expect.objectContaining({ sessionId: CLOUD }),
        ]);
        expect(await w.endings(T)).toEqual(FAILED_PROMPT);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
      });

      test("a delete while the session is loaded: Kiro never gets the prompt, and the turn is failed with session_deleted", async () => {
        const { scenarios, gate } = await scenariosFor("queued prompt", "c");
        const { w, command } = await setup("queued prompt", scenarios);

        const done = w.send(command);
        await until(() => kiroCalls(w.logLines).includes(LOAD), "session/load to arrive");
        b.clock.advance(5_000);
        await apiDelete(w)(); // accepted at second 5
        b.clock.advance(15_000);
        await writeFile(gate, "open"); // the load answers at second 20
        await done;
        expect(echoed(w.logLines, "fakeAgentPromptCalled")).toEqual([]);
        await carryOut(w, "the API's delete");

        expect(await b.repo.getTurn(w.id, T)).toMatchObject({
          status: "failed",
          stopReason: "session_deleted",
        });
        expect(await w.endings(T)).toEqual(FAILED_TURN);
        expect(echoed(w.logLines, "fakeAgentPromptCalled")).toEqual([]);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
      });

      test("the turn ends by itself in the same second: it stays completed, the session is deleted, and the prompt behind it failed", async () => {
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
        // The delete is accepted just before the worker writes `idle`: the turn ended by itself.
        b.client.interleave((n, input) => {
          const values = input.ExpressionAttributeValues as Record<string, unknown> | undefined;
          return (
            n === "UpdateCommand" &&
            (input.Key as { SK?: string }).SK === "META" &&
            values?.[":status"] === "idle"
          );
        }, apiDelete(w));

        await w.send({ ...launch(), turnId: T });
        await carryOut(w, "the API's delete");

        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "completed" });
        expect(await w.endings(T)).toEqual([["turn.completed", "session_info_update"]]);
        expect(await b.repo.getQueuedPrompt(w.id, "P2")).toMatchObject({
          status: "failed",
          failReason: "session_deleted",
        });
        expect(await w.endings("P2")).toEqual(FAILED_PROMPT);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
      });
    });

    describe("a prompt that read the session just before the mark (what catches it)", () => {
      test.each([["steer"], ["queue"]] as const)(
        "whenBusy %s: the delete command comes first, the prompt is stored and sent after it, and it fails once with session_deleted",
        async (whenBusy) => {
          const w = await world([FOLLOW_UP, DELETER], { status: "idle", kiroSessionId: CLOUD });
          // The prompt call read the session idle, and the delete is accepted before it stores the
          // prompt: the repository of this call is on the table's client, which holds the hook.
          const callRepo = new Repository({
            ddb: b.client as never,
            s3: {} as never,
            tableName: b.table,
            bucketName: "b",
            now: b.clock.now,
          });
          b.client.interleave(
            (n, input) =>
              n === "PutCommand" &&
              String((input.Item as { SK?: string } | undefined)?.SK).startsWith("QPROMPT#"),
            apiDelete(w),
          );

          const turn = await sendPrompt(
            { ...api(w), repo: callRepo },
            WRITER,
            w.id,
            { prompt: "late", whenBusy },
            { source: "rest" },
          );

          // The commands in the order they were sent: the delete, then the prompt.
          const mine = w.commands.commands.filter((c) => c.sessionId === w.id);
          expect(mine.map((c) => c.kind)).toEqual(["delete", "prompt"]);
          for (const c of mine) {
            await w.send(c, `m-${c.commandId}`);
          }

          expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
          expect(await b.repo.getQueuedPrompt(w.id, turn.id)).toMatchObject({
            status: "failed",
            failReason: "session_deleted",
          });
          expect(await w.endings(turn.id)).toEqual(FAILED_PROMPT);
          expect(kiroCalls(w.logLines)).not.toContain(PROMPT);
        },
      );
    });

    /* ------------- one end for a turn when something fails in the window (9gb0zaa7) ------------- */

    describe("the prompt is failed between the turn's row and the call that marks it started, and something fails", () => {
      type Fault =
        | "no fault"
        | "startQueuedPrompt throws"
        | "the read of the mark throws"
        | "finishTurn throws"
        | "the read of the prompt throws"
        | "the worker dies before startQueuedPrompt"
        | "the prompt's event is never written";
      const FAULTS: Fault[] = [
        "no fault",
        "startQueuedPrompt throws",
        "the read of the mark throws",
        "finishTurn throws",
        "the read of the prompt throws",
        "the worker dies before startQueuedPrompt",
        "the prompt's event is never written",
      ];
      const boom = (what: string) => () => {
        throw Object.assign(new Error(`injected: ${what}`), { name: "InternalServerError" });
      };
      const endsTurnRow = (n: string, input: Record<string, unknown>) =>
        n === "UpdateCommand" &&
        String((input.Key as { SK?: string } | undefined)?.SK).startsWith("TURN#") &&
        (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":status"] ===
          "failed";
      const readsPrompt = (n: string, input: Record<string, unknown>) =>
        n === "GetCommand" &&
        String((input.Key as { SK?: string } | undefined)?.SK).startsWith("QPROMPT#");
      /** The API on the table's client, so that a hook can fail one of its writes. */
      const hookedApi = (w: World): ServiceDeps => ({
        ...api(w),
        repo: new Repository({
          ddb: b.client as never,
          s3: {} as never,
          tableName: b.table,
          bucketName: "b",
          now: b.clock.now,
        }),
      });

      for (const kind of ["launch", "queued prompt"] as const) {
        for (const fault of FAULTS) {
          test(`${kind}, ${fault}: one end, and the session is deleted`, async () => {
            const { scenarios, gate } = await scenariosFor(kind, "g");
            const { w, command } = await setup(kind, scenarios);
            void gate;
            const del = () => deleteSession(api(w), CALLER, w.id, { source: "rest" });
            // A worker that dies answers nothing from there on: one failed write alone is a worker
            // that lives, which ends a turn whose prompt Kiro never got itself (ADR 8kq404jn).
            const send = b.client.send.bind(b.client);
            let dead = false;
            if (fault === "the worker dies before startQueuedPrompt") {
              // What a worker that died there leaves: the turn's row, the session running, the
              // prompt still `delivered`. The delete comes any time later.
              b.client.send = (async (cmd: {
                constructor: { name: string };
                input: Record<string, unknown>;
              }) => {
                if (dead || marksStarted(cmd.constructor.name, cmd.input)) {
                  dead = true;
                  throw new Error("the worker died");
                }
                return send(cmd);
              }) as typeof b.client.send;
            } else {
              b.client.interleave(marksStarted, async () => {
                if (fault === "the prompt's event is never written") {
                  // The API's failQueuedPrompt swallows the error of the event's write.
                  b.client.interleave(eventSeqWrite, boom("the prompt's event"));
                  await deleteSession(hookedApi(w), CALLER, w.id, { source: "rest" });
                } else {
                  await del();
                }
                if (fault === "startQueuedPrompt throws") {
                  throw Object.assign(new Error("injected"), { name: "InternalServerError" });
                }
                if (fault === "the read of the mark throws") {
                  b.client.interleave(metaRead, boom("the read of the mark"));
                }
                if (fault === "finishTurn throws") {
                  b.client.interleave(endsTurnRow, boom("finishTurn"));
                }
                if (fault === "the read of the prompt throws") {
                  b.client.interleave(readsPrompt, boom("the read of the prompt"));
                }
              });
            }

            const res = await w.send(command, "m-turn");
            b.client.send = send as typeof b.client.send;
            if (fault === "the worker dies before startQueuedPrompt") {
              expect(res.batchItemFailures).toHaveLength(1);
              await del();
            } else {
              // No message fails, so the delete behind it is not held for the queue's 15 minutes.
              expect(res.batchItemFailures).toEqual([]);
            }
            // Kiro never got the prompt.
            expect(kiroCalls(w.logLines)).not.toContain(PROMPT);

            // The delete command, and its redelivery when it failed.
            const sent = w.commands.commands.filter(
              (c) => c.kind === "delete" && c.sessionId === w.id,
            );
            const command2 = sent.at(-1) as Command;
            let tries = 0;
            for (;;) {
              tries++;
              const r = await w.send(command2, `m-delete-${tries}`);
              if (r.batchItemFailures.length === 0 || tries >= 3) {
                break;
              }
            }

            expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
            expect(await b.repo.getTurn(w.id, T)).toMatchObject({
              status: "failed",
              stopReason: "session_deleted",
            });
            const ends = await w.endings(T);
            expect(ends, JSON.stringify(ends)).toHaveLength(1);
            expect(ends).toEqual(
              fault === "the prompt's event is never written" ? FAILED_TURN : FAILED_PROMPT,
            );
          });
        }
      }

      test.each(["launch", "queued prompt"] as const)(
        "%s: the session is deleted before the call that marks the prompt started, and the turn ends once",
        async (kind) => {
          const { scenarios } = await scenariosFor(kind, "g");
          const { w, command } = await setup(kind, scenarios);
          b.client.interleave(marksStarted, async () => {
            await apiDelete(w)();
            await carryOut(w, "the API's delete");
          });

          const res = await w.send(command, "m-turn");

          expect(res.batchItemFailures).toEqual([]);
          expect(w.said("turn_finished_after_delete")).toHaveLength(1);
          expect(kiroCalls(w.logLines)).not.toContain(PROMPT);
          expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "failed" });
          expect(await w.endings(T)).toHaveLength(1);
        },
      );

      for (const kind of ["launch", "queued prompt"] as const) {
        test(`${kind}: a prompt failed in the window of a session that is not marked does not run, and its turn ends once (w2d84w8s)`, async () => {
          const { scenarios } = await scenariosFor(kind, "g");
          const { w, command } = await setup(kind, scenarios);
          b.client.interleave(marksStarted, async () => {
            await failQueuedPrompt({ repo: b.other, now: b.clock.now }, w.id, T, {
              reason: "not_sent",
              source: "rest",
            });
          });

          const res = await w.send(command, "m-turn");

          expect(res.batchItemFailures).toEqual([]);
          expect(w.said("turn_not_started_session_deleting")).toEqual([]);
          expect(kiroCalls(w.logLines)).not.toContain(PROMPT);
          expect(await b.repo.getSession(w.id)).toMatchObject({
            status: kind === "launch" ? "failed" : "idle",
            activeTurnId: null,
          });
          expect(await b.repo.getTurn(w.id, T)).toMatchObject({
            status: "failed",
            stopReason: "not_sent",
          });
          // The prompt's own failure is the turn's one end.
          expect(await w.endings(T)).toEqual(FAILED_PROMPT);
        });
      }
    });

    describe("what the API leaves when it dies, and the bridge finishes", () => {
      test("a command without the mark (the API died after the command): the bridge writes the mark and the delete happens", async () => {
        const w = await world([LAUNCH, DELETER], { status: "idle", kiroSessionId: CLOUD });
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "P9",
          prompt: "x",
          sentAs: "queue",
          claimed: false,
        });
        await w.commands.enqueue({
          kind: "delete",
          sub: SUB,
          sessionId: w.id,
          commandId: "c-1",
          source: "rest",
        });

        await carryOut(w, "the API's delete");

        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
        expect((await b.repo.getSession(w.id))?.deleteRequestedAt).toBeDefined();
        expect(await w.endings("P9")).toEqual(FAILED_PROMPT);
        // The mark is the bridge's, written when it took the command: the metric counts from there
        // and understates what the caller waited (docs/deploy.md).
        expect(w.sink.data.filter((d) => d.name === "TimeToDeleted")).toEqual([
          expect.objectContaining({ value: 0 }),
        ]);
      });

      test("the mark without the prompts failed (the API died after the mark): the bridge fails them", async () => {
        const w = await world([LAUNCH, DELETER], { status: "idle", kiroSessionId: CLOUD });
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "P9",
          prompt: "x",
          sentAs: "queue",
          claimed: false,
        });
        await w.commands.enqueue({
          kind: "delete",
          sub: SUB,
          sessionId: w.id,
          commandId: "c-1",
          source: "rest",
        });
        await b.other.markDeleteRequested(w.id);

        await carryOut(w, "the API's delete");

        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
        expect(await w.endings("P9")).toEqual(FAILED_PROMPT);
      });
    });
  });
}

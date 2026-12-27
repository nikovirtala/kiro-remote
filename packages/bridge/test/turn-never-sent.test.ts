/**
 * Issues 0yf65jvh and 77fyvpsa: a person never sees the previous answer as the answer to a new
 * prompt. A worker stops, or one write fails, after the session was given a turn and before Kiro got
 * the prompt; the command is delivered again. What the second delivery does depends on what the
 * first one left in the table: no row, or a row that says `not_sent`, is a prompt Kiro never got
 * (the turn ends once, as failed, with `not_sent`); a row that says `sending` may have been sent (a
 * catch-up looks for the turn at its place in Kiro's history); a row without the field is from the
 * version before (caught up as it was).
 *
 * The matrix: four kinds of turn (a queued prompt, a wake, a prompt to an idle session and a launch)
 * at each place the first delivery can stop, once with a worker that dies there (every write from
 * there on fails, and the redelivery goes to a fresh worker) and once with a write that fails there
 * (the worker lives, and the redelivery comes to it). The fake engine holds a previous turn whose
 * answer has a text that is searched for: it must never be found under the new turn's id.
 *
 * It runs on the in-memory fake and on the AWS Emulator's DynamoDB (KIRO_REMOTE_EMULATOR_TEST=1).
 * `PRINT_TABLE=1` prints the matrix as the table of the pull request.
 */

import {
  type Command,
  drainInbox,
  getTurnState,
  getWaitState,
  type InboxItem,
  inboxSk,
  type ServiceDeps,
  sessionPk,
} from "@nikovirtala/kiro-remote-core";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { CATCH_UP_MAX_AGE_MS, type CatchUpMessage } from "../src/catch-up.ts";
import { KasEngine } from "../src/kas-engine.ts";
import { MARK_POLL_MS } from "../src/lambda-consumer.ts";
import {
  type Backend,
  backends,
  clearHooks,
  eventSeqWrite,
  kiroCalls,
  metaRead,
  metaStatusWrite,
  until,
  type World,
  worldOn,
} from "./mark-world.ts";
import { launch, prompt, SUB } from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";
const T = "T1";
const PREVIOUS = "PREVIOUS ANSWER: the build is green";
const NEW_ANSWER = "NEW ANSWER: the deploy is done";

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
const turnOf = (text: string) => [info("turn_start"), chunk(text), completion(), info("turn_end")];

/** Kiro's history before the new prompt: one turn, whose answer must never reach the new turn. */
const previousTurn = turnOf(PREVIOUS);
const newTurn = turnOf(NEW_ANSWER);

/** A follow-up that runs: the load replays the previous turn, the prompt answers with the new one. */
const FOLLOW = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: previousTurn },
  onPrompt: { messages: newTurn, response: { stopReason: "end_turn" } },
};
/** A launch that runs. */
const FIRST = {
  initialize: initResult(),
  newSessionId: CLOUD,
  onPrompt: { messages: newTurn, response: { stopReason: "end_turn" } },
};
/** What a catch-up loads when Kiro never got the prompt, and when it did. */
const HISTORY_WITHOUT_NEW = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: previousTurn },
};
const HISTORY_WITH_NEW = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: [...previousTurn, ...newTurn] },
};
const LAUNCH_HISTORY_WITH_NEW = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: newTurn },
};
/** A follow-up whose prompt Kiro takes and never answers: the worker follows it until it detaches. */
const FOLLOW_NEVER_ENDS = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: previousTurn },
  onPrompt: { messages: [info("turn_start"), chunk("NEW ANSW")], neverRespond: true },
};
/** Kiro cannot load the session. */
const LOAD_ERROR = {
  initialize: initResult(),
  onLoad: { error: { code: -32603, message: "the sandbox cannot load the session" } },
};
const NOTHING = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: [] },
};

type Kind = "queued prompt" | "wake" | "idle prompt" | "launch";
type Stop =
  | "turn_given"
  | "row"
  | "wake_event"
  | "queue_entry"
  | "load"
  | "mark"
  | "before_prompt"
  | "after_prompt";
type Mode = "dies" | "fails";

const STOPS: Record<Stop, string> = {
  turn_given: "before the turn is given (the write that gives the session its turn)",
  row: "at the write of the turn's row",
  wake_event: "at the write of the wake's event, behind the row",
  queue_entry: "at the write of the queue entry, behind the row",
  load: "at the load",
  mark: "at the write that says the prompt is about to be sent",
  before_prompt: "right before the prompt (after the read of the delete mark)",
  after_prompt: "right after the prompt (the first write of the turn's events)",
};

const stopsOf = (kind: Kind): Stop[] =>
  (
    [
      "turn_given",
      "row",
      "wake_event",
      "queue_entry",
      "load",
      "mark",
      "before_prompt",
      "after_prompt",
    ] as Stop[]
  ).filter(
    (s) =>
      (s !== "wake_event" || kind === "wake") &&
      (s !== "queue_entry" || kind === "queued prompt" || kind === "launch") &&
      (s !== "load" || kind !== "launch"),
  );

/** What the second delivery makes of a cell. */
type Outcome =
  /** The first delivery stopped before the turn was given: the turn starts now, once. */
  | "starts"
  /** The turn ended once as failed with `not_sent`, and Kiro never got the prompt. */
  | "ended"
  /** The launch failed and so did its session. */
  | "launch_failed"
  /** The row says `sending`, Kiro never got the prompt, and nothing says so: the catch-up waits. */
  | "waits"
  /** Kiro got the prompt: the turn is caught up (or it ended in the first delivery). */
  | "caught_up"
  /** The read that failed counts as no mark: the prompt is sent and the turn ends in the first delivery. */
  | "ran"
  /** Kiro answered the load with an error: the turn ends once as failed with that error. */
  | "load_error";

function outcomeOf(kind: Kind, stop: Stop, mode: Mode): Outcome {
  if (stop === "turn_given") {
    return kind === "launch" && mode === "fails" ? "launch_failed" : "starts";
  }
  if (stop === "load" && mode === "fails") {
    return "load_error";
  }
  if (stop === "before_prompt") {
    return mode === "dies" ? "waits" : "ran";
  }
  if (stop === "after_prompt") {
    return "caught_up";
  }
  return "ended";
}

const workerDied = () => new Error("the worker died");
const refused = () =>
  Object.assign(new Error("ProvisionedThroughputExceeded"), {
    name: "ProvisionedThroughputExceededException",
  });

type When = (name: string, input: Record<string, unknown>) => boolean;
const skOf = (input: Record<string, unknown>): string =>
  String(((input.Key ?? input.Item) as { SK?: string } | undefined)?.SK);
const WRITES: Partial<Record<Stop, When>> = {
  turn_given: (n, i) =>
    n === "UpdateCommand" &&
    skOf(i) === "META" &&
    (i.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":status"] === "running",
  row: (n, i) => n === "PutCommand" && skOf(i).startsWith("TURN#"),
  wake_event: (n, i) =>
    n === "PutCommand" &&
    skOf(i).startsWith("EVT#") &&
    (i.Item as { rawType?: string }).rawType === "turn_started",
  queue_entry: (n, i) =>
    n === "UpdateCommand" &&
    skOf(i).startsWith("QPROMPT#") &&
    (i.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":status"] === "started",
  mark: (n, i) =>
    n === "UpdateCommand" &&
    skOf(i).startsWith("TURN#") &&
    String(i.UpdateExpression).includes("sendState"),
};

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(`a turn whose prompt Kiro never got, on the ${name}`, () => {
    const b: Backend = make();
    const world = worldOn(b);
    const table: string[] = [];

    beforeAll(async () => {
      await b.setup?.();
    });
    afterAll(async () => {
      await b.teardown?.();
      if (process.env.PRINT_TABLE) {
        console.log(`TABLE ${name}\n${table.join("\n")}`);
      }
    });
    afterEach(async () => {
      clearHooks(b);
      await world.endsAgree();
    });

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

    /** A session about to start T1 as `kind` says, and the command that starts it. */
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
      } else if (kind === "idle prompt") {
        command = prompt(T, "steer");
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

    /** Every command that was sent to the table has been sent by a worker that is dead from `stop` on. */
    function stopAt(w: World, stop: Stop, mode: Mode) {
      let dead = false;
      const send = b.client.send.bind(b.client);
      b.client.send = (async (cmd: {
        constructor: { name: string };
        input: Record<string, unknown>;
      }) => {
        if (dead) {
          throw workerDied();
        }
        return send(cmd);
      }) as typeof b.client.send;
      const fail = (): never => {
        if (mode === "dies") {
          dead = true;
          throw workerDied();
        }
        throw refused();
      };
      // The client's log holds what every test sent: only what this one sent counts.
      const from = b.client.log.length;
      const landed = (when: When) =>
        b.client.log.slice(from).some((c) => when(c.name, c.input as Record<string, unknown>));
      const target = w.consumer as unknown as {
        markedBefore(rt: unknown, turnId: string, step: string): Promise<boolean>;
      };
      const original = target.markedBefore.bind(target);
      switch (stop) {
        case "load":
          if (mode === "fails") {
            // Kiro answers the load with an error: a scenario, not a write of the table.
            break;
          }
          // A worker that dies at the load: the read before it is the last thing it does. (Kiro
          // answering the load with an error is a different thing: the turn fails with that error.)
          target.markedBefore = async (rt, turnId, step) => {
            if (step === "session_load") {
              dead = true;
              throw workerDied();
            }
            return original(rt, turnId, step);
          };
          break;
        case "before_prompt":
          if (mode === "dies") {
            target.markedBefore = async (rt, turnId, step) => {
              if (step === "prompt") {
                dead = true;
                throw workerDied();
              }
              return original(rt, turnId, step);
            };
          } else {
            // A read of the mark that fails counts as no mark (DL-26): the prompt is sent.
            b.client.interleave(
              (n, i) => metaRead(n, i) && landed(WRITES.mark as When),
              () => {
                throw refused();
              },
            );
          }
          break;
        case "after_prompt":
          b.client.interleave((n, i) => landed(WRITES.mark as When) && eventSeqWrite(n, i), fail);
          break;
        default:
          b.client.interleave(WRITES[stop] as When, fail);
      }
      return {
        /** The worker is gone, or the write is over: the table answers again. */
        revive() {
          dead = false;
          b.client.send = send as typeof b.client.send;
          target.markedBefore = original;
        },
      };
    }

    const endsOf = async (w: World) =>
      (await w.events())
        .filter((e) => e.turnId === T && /^turn\.(failed|completed)$/.test(e.type))
        .map((e) => (e.type === "turn.completed" ? e.type : `${e.type}:${e.rawType}`));
    /** The catch-ups and commands that this session's workers sent (the queues are shared by the tests). */
    const scheduledFor = (w: World) => w.scheduler.scheduled.filter((m) => m.sessionId === w.id);
    const commandsFor = (w: World) =>
      w.commands.commands.filter((c) => c.sessionId === w.id && c.kind === "prompt");

    /** Nothing under the new turn's id comes from the previous turn. */
    async function noPreviousAnswer(w: World) {
      const events = await w.events();
      for (const e of events.filter((x) => x.turnId === T)) {
        expect(JSON.stringify(e.payload)).not.toContain(PREVIOUS);
      }
    }

    const promptsSent = (...logs: string[][]) =>
      logs.reduce((n, l) => n + kiroCalls(l).filter((c) => c === "session/prompt").length, 0);

    /** Run the first delivery of `kind` until a worker that dies at `stop` is gone. */
    async function afterDeath(
      kind: Kind,
      stop: Stop,
      scenarios: unknown[] = [kind === "launch" ? FIRST : FOLLOW],
    ) {
      const { w, command } = await setup(kind, scenarios);
      const hook = stopAt(w, stop, "dies");
      const one = await w.send(command, "m-1");
      hook.revive();
      expect(one.batchItemFailures).toHaveLength(1);
      return { w, command };
    }

    describe("the end of an unsent turn", () => {
      test("the write of `sending` is the last thing before the read of the mark, and the read the last before the prompt", async () => {
        const { w, command } = await setup("queued prompt", [FOLLOW]);
        const from = b.client.log.length;
        await w.send(command, "m-1");
        const log = b.client.log.slice(from);
        const at = log.findIndex((c) => WRITES.mark?.(c.name, c.input as Record<string, unknown>));
        expect(at).toBeGreaterThan(0);
        // Right behind the write: the read of the mark (one GetItem of META), and nothing between
        // that read and the first write of the turn's events, which the prompt's answer causes.
        expect(
          metaRead(log[at + 1]?.name ?? "", (log[at + 1]?.input ?? {}) as Record<string, unknown>),
        ).toBe(true);
        expect(
          eventSeqWrite(
            log[at + 2]?.name ?? "",
            (log[at + 2]?.input ?? {}) as Record<string, unknown>,
          ),
        ).toBe(true);
        // And the write is behind everything slow that the start of a turn does.
        const writesBefore = log
          .slice(0, at)
          .map((c) => `${c.name} ${skOf(c.input as Record<string, unknown>).replace(/#.*/, "#")}`);
        expect(writesBefore.filter((x) => x.startsWith("PutCommand TURN"))).toHaveLength(1);
        expect(writesBefore.filter((x) => x.startsWith("UpdateCommand QPROMPT"))).toHaveLength(1);
      });

      for (const kind of ["queued prompt", "wake", "launch"] as const) {
        test(`${kind}: each write of the end can stop, and the next delivery finishes the turn once`, async () => {
          // How many writes the end of the turn makes, counted on a run that nothing stops.
          const count = async () => {
            const { w, command } = await afterDeath(kind, "row");
            const from = b.client.log.length;
            const other = await w.another([kind === "launch" ? FIRST : FOLLOW]);
            await other.send(command, "m-2");
            return b.client.log.slice(from).filter((c) => !/^(Get|Query)/.test(c.name)).length;
          };
          const failedAt: Array<[number, number]> = [];
          const writes = await count();
          expect(writes).toBeGreaterThan(3);
          for (let k = 0; k < writes; k++) {
            const { w, command } = await afterDeath(kind, "row");
            const second = await w.another([kind === "launch" ? FIRST : FOLLOW]);
            let n = 0;
            let cut = false;
            b.client.interleave(
              (name) => {
                if (/^(Get|Query)/.test(name)) {
                  return false;
                }
                return n++ === k;
              },
              () => {
                cut = true;
                throw workerDied();
              },
            );
            const two = await second.send(command, "m-2");
            clearHooks(b);
            expect(cut).toBe(true);
            // A write that failed fails the command, which is delivered again; one that the settle
            // swallows (it never throws) does not, and the command is acked.
            if (two.batchItemFailures.length > 0) {
              const three = await (await w.another([kind === "launch" ? FIRST : FOLLOW])).send(
                command,
                "m-3",
              );
              expect(three.batchItemFailures).toEqual([]);
            }
            failedAt.push([k, two.batchItemFailures.length]);
            expect(await endsOf(w)).toHaveLength(1);
            expect((await endsOf(w))[0]).toMatch(
              /^turn\.failed:(queued_prompt_failed|prompt_not_sent)$/,
            );
            const session = await b.repo.getSession(w.id);
            expect(session).toMatchObject({
              status: kind === "launch" ? "failed" : "idle",
              activeTurnId: null,
            });
            expect(promptsSent(w.logLines, second.logLines)).toBe(0);
            await noPreviousAnswer(w);
            await world.endsAgree();
          }
          // Not every write is one that the command waits for: the settle's are swallowed.
          expect(failedAt.some(([, failures]) => failures > 0)).toBe(true);
        });
      }
    });

    /** Every write of a TURN# row fails for as long as the hook is on: the same write, each time. */
    function refuseTurnRows() {
      const send = b.client.send.bind(b.client);
      b.client.send = (async (cmd: {
        constructor: { name: string };
        input: Record<string, unknown>;
      }) => {
        if (cmd.constructor.name === "PutCommand" && skOf(cmd.input).startsWith("TURN#")) {
          throw refused();
        }
        return send(cmd);
      }) as typeof b.client.send;
      return () => {
        b.client.send = send as typeof b.client.send;
      };
    }

    describe("a first worker that is only slow", () => {
      test("it goes on after a redelivery ended the turn: its write of `sending` is refused and the prompt is not sent", async () => {
        const { w, command } = await setup("queued prompt", [FOLLOW]);
        let entered = false;
        let open: () => void = () => {};
        const gate = new Promise<void>((r) => {
          open = r;
        });
        b.client.interleave(WRITES.mark as When, async () => {
          entered = true;
          await gate;
        });
        const slow = w.send(command, "m-1");
        await until(() => entered, "the slow worker to reach its write of `sending`");

        // The command is delivered again while that worker is alive (what the queue's visibility
        // timeout rules out for 15 minutes; the write does not rely on it).
        const other = await w.another([FOLLOW]);
        expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect(await endsOf(w)).toEqual(["turn.failed:prompt_not_sent"]);

        open();
        expect((await slow).batchItemFailures).toEqual([]);
        expect(w.said("prompt_not_sent_turn_already_ended")).toHaveLength(1);
        // The slow worker forgot the session: nothing in its container acts on it any more.
        expect(w.consumer.runtime(w.id)).toBeUndefined();
        expect(promptsSent(w.logLines, other.logLines)).toBe(0);
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({
          status: "failed",
          stopReason: "not_sent",
        });
        expect(await endsOf(w)).toEqual(["turn.failed:prompt_not_sent"]);
        expect(scheduledFor(w)).toEqual([]);
      });

      test("it writes `sending` first: the redelivery's end is refused, and the turn is caught up at its place", async () => {
        const { w, command } = await setup("queued prompt", [FOLLOW_NEVER_ENDS]);
        let atMark = false;
        let openMark: () => void = () => {};
        const markGate = new Promise<void>((r) => {
          openMark = r;
        });
        b.client.interleave(WRITES.mark as When, async () => {
          atMark = true;
          await markGate;
        });
        const slow = w.send(command, "m-1", { remainingTimeMs: () => 300 });
        await until(() => atMark, "the slow worker to reach its write of `sending`");

        // The redelivery reads the row (`not_sent`) and is held right before its conditional end.
        let atEnd = false;
        let openEnd: () => void = () => {};
        const endGate = new Promise<void>((r) => {
          openEnd = r;
        });
        b.client.interleave(
          (n, i) =>
            n === "UpdateCommand" &&
            skOf(i).startsWith("TURN#") &&
            (i.ExpressionAttributeValues as Record<string, unknown>)?.[":notSent"] === "not_sent",
          async () => {
            atEnd = true;
            await endGate;
          },
        );
        const other = await w.another([FOLLOW]);
        const redelivered = other.send(command, "m-2");
        await until(() => atEnd, "the redelivery to reach its conditional end");

        // The slow worker's write lands, and it sends the prompt.
        openMark();
        await until(() => promptsSent(w.logLines) === 1, "the slow worker to send the prompt");

        // Now the redelivery's write is refused: the row says `sending`, the turn is open.
        openEnd();
        expect((await redelivered).batchItemFailures).toEqual([]);
        expect(other.said("turn_not_sent")).toEqual([]);
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({
          status: "running",
          sendState: "sending",
        });
        expect(await endsOf(w)).toEqual([]);
        // It fell through to a catch-up, with the place the row records.
        expect(scheduledFor(w)).toEqual([expect.objectContaining({ turnId: T, turnOrdinal: 2 })]);

        // The slow worker follows its turn until it detaches.
        b.clock.advance(1_000);
        expect((await slow).batchItemFailures).toEqual([]);
        expect(promptsSent(w.logLines, other.logLines)).toBe(1);
        const msg = scheduledFor(w)[0] as CatchUpMessage;
        const catcher = await w.another([HISTORY_WITH_NEW]);
        expect((await catcher.consumer.catchUpOnce(msg)).state).toBe("completed");
        expect(await endsOf(w)).toEqual(["turn.completed"]);
        await noPreviousAnswer(w);
      });
    });

    describe("a redelivery that comes after the first worker finished the turn", () => {
      test("its end is refused for a row that completed, and it writes nothing and starts nothing", async () => {
        const { w, command } = await setup("queued prompt", [FOLLOW]);
        // The redelivery reads the row while it says `not_sent`, and is held right before its write.
        let atEnd = false;
        let openEnd: () => void = () => {};
        const endGate = new Promise<void>((r) => {
          openEnd = r;
        });
        let atMark = false;
        let openMark: () => void = () => {};
        const markGate = new Promise<void>((r) => {
          openMark = r;
        });
        b.client.interleave(WRITES.mark as When, async () => {
          atMark = true;
          await markGate;
        });
        const slow = w.send(command, "m-1");
        await until(() => atMark, "the first worker to reach its write of `sending`");
        b.client.interleave(
          (n, i) =>
            n === "UpdateCommand" &&
            skOf(i).startsWith("TURN#") &&
            (i.ExpressionAttributeValues as Record<string, unknown>)?.[":notSent"] === "not_sent",
          async () => {
            atEnd = true;
            await endGate;
          },
        );
        const other = await w.another([FOLLOW]);
        const redelivered = other.send(command, "m-2");
        await until(() => atEnd, "the redelivery to reach its conditional end");

        // The first worker sends the prompt and finishes the turn, and only then does the end run.
        openMark();
        expect((await slow).batchItemFailures).toEqual([]);
        expect(await endsOf(w)).toEqual(["turn.completed"]);
        openEnd();
        expect((await redelivered).batchItemFailures).toEqual([]);

        expect(other.said("turn_not_sent")).toEqual([]);
        expect(await endsOf(w)).toEqual(["turn.completed"]);
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "completed" });
        expect(promptsSent(w.logLines, other.logLines)).toBe(1);
        expect(scheduledFor(w)).toEqual([]);
      });
    });

    describe("a launch delivered again when another turn runs", () => {
      test("it does not end or catch up a turn that is not its own", async () => {
        const w = await world([FOLLOW], {
          status: "running",
          activeTurnId: "T2",
          kiroSessionId: CLOUD,
        });
        await b.repo.putTurn({
          PK: sessionPk(w.id),
          SK: `TURN#T2`,
          id: "T2",
          sessionId: w.id,
          prompt: "later",
          status: "running",
          stopReason: null,
          startedAt: new Date(b.clock.now()).toISOString(),
          endedAt: null,
          metering: null,
          trigger: { source: "user", deliveryIds: [] },
          sendState: "not_sent",
        });
        expect((await w.send({ ...launch(), turnId: T }, "m-2")).batchItemFailures).toEqual([]);
        expect(w.said("launch_redelivered_for_another_turn")).toHaveLength(1);
        expect(w.said("turn_not_sent")).toEqual([]);
        expect(scheduledFor(w)).toEqual([]);
        expect(await b.repo.getTurn(w.id, "T2")).toMatchObject({ status: "running" });
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: "T2",
        });
        // T2 is not ended by this test: keep the end of the log honest for the check at the end.
        await b.repo.finishTurn(w.id, "T2", { status: "completed", stopReason: "end_turn" });
        await b.repo.patchSession(w.id, { status: "idle", activeTurnId: null });
      });
    });

    describe("a wake whose turn can never be written", () => {
      /** The delayed drains this session's workers asked for: [delay in seconds]. */
      const drainsFor = (w: World) =>
        w.githubQueue.sent
          .map((m, i) => [m, w.githubQueue.delays[i] ?? 0] as const)
          .filter(([m]) => m.kind === "drain" && m.sessionId === w.id)
          .map(([, d]) => d);
      const drain = (w: World, n: number) =>
        drainInbox(
          { repo: b.repo, queue: w.commands, now: b.clock.now, newId: () => `W${n}` },
          w.id,
        );

      test("the same write fails each time: six tries over 29 minutes, then the item is dropped with not_sent", async () => {
        const { w, command } = await setup("wake", [FOLLOW]);
        const restore = refuseTurnRows();
        const waits = [1, 2, 4, 8, 14];
        try {
          let next: Command = command;
          for (let attempt = 1; attempt <= 6; attempt++) {
            expect((await w.send(next, `m-${attempt}`)).batchItemFailures).toEqual([]);
            const [item] = await b.repo.queryInbox(w.id);
            expect(await b.repo.getSession(w.id)).toMatchObject({
              status: "idle",
              activeTurnId: null,
            });
            if (attempt === 6) {
              expect(item).toMatchObject({
                status: "dropped",
                dropReason: "not_sent",
                unsentAttempts: 6,
              });
              break;
            }
            // Pending again, counted, and not due before its wait.
            const wait = (waits[attempt - 1] ?? 0) * 60_000;
            expect(item).toMatchObject({ status: "pending", unsentAttempts: attempt });
            expect(Date.parse(item?.notBefore ?? "")).toBe(b.clock.now() + wait);
            // The settle's own drain did not take it, and a drain now does not either.
            expect(commandsFor(w)).toHaveLength(attempt - 1);
            expect((await drain(w, 100 + attempt)).status).toBe("not_due");
            // One delayed drain, for its time plus 2 seconds.
            expect(drainsFor(w).at(-1)).toBe(wait / 1000 + 2);
            b.clock.advance(wait + 2_000);
            expect((await drain(w, attempt + 1)).status).toBe("delivered");
            next = commandsFor(w).at(-1) as Command;
          }
        } finally {
          restore();
        }
        // Nothing more: six turns, each failed once, no prompt sent, no drain asked for after the drop.
        const failedTurns = new Set(
          (await w.events()).filter((e) => e.type === "turn.failed").map((e) => e.turnId),
        );
        expect(failedTurns.size).toBe(6);
        expect(drainsFor(w)).toHaveLength(5);
        expect((await drain(w, 99)).status).toBe("empty");
        expect(promptsSent(w.logLines)).toBe(0);
      });

      test("other pending items are taken at once by the settle's drain", async () => {
        const { w, command } = await setup("wake", [FOLLOW]);
        await b.repo.putInboxItem({ ...wakeItem(w, "i2"), key: "octo/repo#8" });
        const restore = refuseTurnRows();
        try {
          expect((await w.send(command, "m-1")).batchItemFailures).toEqual([]);
        } finally {
          restore();
        }
        const items = Object.fromEntries((await b.repo.queryInbox(w.id)).map((i) => [i.id, i]));
        expect(items.i1).toMatchObject({ status: "pending", unsentAttempts: 1 });
        expect(items.i2).toMatchObject({ status: "delivered" });
        // The drain at the end of the settle sent a wake turn for i2 alone.
        expect(commandsFor(w)).toEqual([
          expect.objectContaining({ trigger: expect.objectContaining({ inboxIds: ["i2"] }) }),
        ]);
      });

      test("a delayed drain that cannot be sent brings the command back, and its redelivery sends it", async () => {
        const { w, command } = await setup("wake", [FOLLOW]);
        const restore = refuseTurnRows();
        const send = w.githubQueue.send.bind(w.githubQueue);
        let refuse = true;
        w.githubQueue.send = async (m, d) => {
          if (refuse && m.kind === "drain") {
            refuse = false;
            throw new Error("SQS refused the message");
          }
          return send(m, d);
        };
        try {
          expect((await w.send(command, "m-1")).batchItemFailures).toHaveLength(1);
          // Released already, and the session not given back yet: the turn is still the session's.
          expect((await b.repo.queryInbox(w.id))[0]).toMatchObject({ status: "pending" });
          expect(await b.repo.getSession(w.id)).toMatchObject({
            status: "running",
            activeTurnId: T,
          });
          // The redelivery releases nothing and still asks for the drain, then gives the session back.
          const other = await w.another([FOLLOW]);
          expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
        } finally {
          restore();
        }
        expect(drainsFor(w)).toEqual([62]);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle", activeTurnId: null });
        expect(await endsOf(w)).toEqual(["turn.failed:prompt_not_sent"]);
      });

      test("a wait whose wake is never sent ends: the task fails with not_sent, and the session stays open", async () => {
        const { w } = await setup("wake", [FOLLOW]);
        // The wake of a wait (pr_wait_merged), with autoClose: a merge that would close the session.
        const item: InboxItem = {
          ...wakeItem(w, "iw"),
          kind: "pr_wait_merged",
          key: "octo/repo#9",
          autoClose: true,
        };
        await b.repo.putInboxItem(item);
        const since = new Date(0).toISOString();
        const restore = refuseTurnRows();
        const owner = { sub: "user-sub-1", clientId: "c", scopes: ["sessions:read"] };
        const state = () =>
          getWaitState(
            { repo: b.repo } as unknown as ServiceDeps,
            owner,
            w.id,
            "octo/repo#9",
            since,
          );
        try {
          for (let n = 1; n <= 6; n++) {
            b.clock.advance(15 * 60_000);
            expect((await drain(w, 200 + n)).status).toBe("delivered");
            const cmd = commandsFor(w).at(-1) as Command;
            expect((await w.send(cmd, `m-w${n}`)).batchItemFailures).toEqual([]);
            const wake = (await state())?.wake;
            if (n < 6) {
              expect(wake).toMatchObject({ status: "pending", unsentAttempts: n });
            } else {
              expect(wake).toMatchObject({ status: "dropped", dropReason: "not_sent" });
            }
          }
        } finally {
          restore();
        }
        // The session is open: a dropped wake asks for no close.
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle" });
        expect(
          w.githubQueue.sent.filter((m) => m.kind === "harvest" && m.sessionId === w.id),
        ).toEqual(expect.not.arrayContaining([expect.objectContaining({ autoClose: true })]));
      });
    });

    /** The answer of `cmd`'s write is lost: it lands, and the caller is told it failed. */
    function loseAnswer(when: When) {
      const send = b.client.send.bind(b.client);
      let armed = true;
      b.client.send = (async (cmd: {
        constructor: { name: string };
        input: Record<string, unknown>;
      }) => {
        const out = await send(cmd);
        if (armed && when(cmd.constructor.name, cmd.input)) {
          armed = false;
          throw Object.assign(new Error("socket hang up"), { name: "TimeoutError" });
        }
        return out;
      }) as typeof b.client.send;
      return () => {
        b.client.send = send as typeof b.client.send;
      };
    }

    describe("a launch in a warm container (fix 1)", () => {
      /**
       * Whether `session/new` has answered, known from the call itself: the fake agent's echo of the
       * request on stderr can arrive after its answer on stdout, so the log cannot say it in time.
       */
      const answered = () => {
        const original = KasEngine.prototype.newCloudSession;
        let done = false;
        const spy = vi
          .spyOn(KasEngine.prototype, "newCloudSession")
          .mockImplementation(async function (this: KasEngine, ...a) {
            try {
              return await original.apply(this, a);
            } finally {
              done = true;
              spy.mockRestore();
            }
          });
        return () => done;
      };

      test("the read behind session/new fails: the launch fails once, and the redelivery to the same container changes nothing", async () => {
        const { w, command } = await setup("launch", [FIRST, FIRST]);
        const asked = answered();
        b.client.interleave(
          (n, i) => metaRead(n, i) && asked(),
          () => {
            throw refused();
          },
        );
        expect((await w.send(command, "m-1")).batchItemFailures).toEqual([]);
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "failed",
          activeTurnId: null,
        });
        expect((await b.repo.getQueuedPrompt(w.id, T))?.status).toBe("failed");
        expect((await w.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "failed" });
        expect(await endsOf(w)).toEqual(["turn.failed:queued_prompt_failed"]);
        expect(promptsSent(w.logLines)).toBe(0);
      });

      test("the read at the top of failLaunch fails: the redelivery to the same container launches again, not provisioning for ever", async () => {
        const { w, command } = await setup("launch", [
          { ...FIRST, newSessionError: { code: -32603, message: "the sandbox did not start" } },
          FIRST,
        ]);
        // The read of isDeleted, after Kiro refused session/new.
        const asked = answered();
        b.client.interleave(
          (n, i) => metaRead(n, i) && asked(),
          () => {
            throw refused();
          },
        );
        expect((await w.send(command, "m-1")).batchItemFailures).toHaveLength(1);
        expect((await b.repo.getSession(w.id))?.status).toBe("provisioning");
        expect((await w.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect(w.said("launch_idempotent_skip")).toEqual([]);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle" });
        expect(await endsOf(w)).toEqual(["turn.completed"]);
      });
    });

    describe("a turn that has ended stays ended (fix 3)", () => {
      for (const kind of ["wake", "idle prompt"] as const) {
        test(`${kind} delivered again after its turn completed, to another worker and to the same one: Kiro gets the prompt once (gacbsfvb)`, async () => {
          const { w, command } = await setup(kind, [FOLLOW]);
          expect((await w.send(command, "m-1")).batchItemFailures).toEqual([]);
          expect(await endsOf(w)).toEqual(["turn.completed"]);
          const other = await w.another([FOLLOW]);
          expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
          expect((await w.send(command, "m-3")).batchItemFailures).toEqual([]);
          expect(promptsSent(w.logLines, other.logLines)).toBe(1);
          expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "completed" });
          expect(await endsOf(w)).toEqual(["turn.completed"]);
          expect(other.said("turn_already_recorded")).toHaveLength(1);
        });
      }

      test("the answer of the put is lost and the SDK sends it again: the row is the worker's own, and the turn runs once", async () => {
        const { w, command } = await setup("queued prompt", [FOLLOW]);
        const send = b.client.send.bind(b.client);
        let again = true;
        b.client.send = (async (cmd: {
          constructor: { name: string };
          input: Record<string, unknown>;
        }) => {
          if (again && WRITES.row?.(cmd.constructor.name, cmd.input)) {
            again = false;
            await send(cmd);
          }
          return send(cmd);
        }) as typeof b.client.send;
        try {
          expect((await w.send(command, "m-1")).batchItemFailures).toEqual([]);
        } finally {
          b.client.send = send as typeof b.client.send;
        }
        expect(again).toBe(false);
        expect(promptsSent(w.logLines)).toBe(1);
        expect(await endsOf(w)).toEqual(["turn.completed"]);
      });

      test("an unsent wake whose last write's answer is lost: the redelivery does not run it while a drain claims its items for another turn", async () => {
        const { w, command } = await setup("wake", [FOLLOW, FOLLOW]);
        const restoreRows = refuseTurnRows();
        const restore = loseAnswer(metaStatusWrite("idle"));
        try {
          expect((await w.send(command, "m-1")).batchItemFailures).toHaveLength(1);
        } finally {
          restore();
          restoreRows();
        }
        // The give-back landed; the items are pending, and when due a drain claims them for W2.
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle" });
        b.clock.advance(62_000);
        expect(
          (
            await drainInbox(
              { repo: b.repo, queue: w.commands, now: b.clock.now, newId: () => "W2" },
              w.id,
            )
          ).status,
        ).toBe("delivered");
        const other = await w.another([FOLLOW]);
        expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect(promptsSent(w.logLines, other.logLines)).toBe(0);
        // The wake runs once, as W2.
        const w2 = commandsFor(w).at(-1) as Command;
        expect((await other.send(w2, "m-3")).batchItemFailures).toEqual([]);
        expect(promptsSent(w.logLines, other.logLines)).toBe(1);
        expect(await endsOf(w)).toEqual(["turn.failed:prompt_not_sent"]);
      });

      test("a turn with no row ended by a redelivery gets a failed row with its prompt; a write of that row that fails is logged and the end goes on", async () => {
        const { w, command } = await afterDeath("idle prompt", "row");
        const other = await w.another([FOLLOW]);
        expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({
          status: "failed",
          stopReason: "not_sent",
          prompt: "prompt T1",
        });

        const second = await afterDeath("queued prompt", "row");
        const restore = refuseTurnRows();
        try {
          const o2 = await second.w.another([FOLLOW]);
          expect((await o2.send(second.command, "m-2")).batchItemFailures).toEqual([]);
          expect(o2.said("unsent_turn_row_not_written")).toHaveLength(1);
        } finally {
          restore();
        }
        expect(await b.repo.getTurn(second.w.id, T)).toBeNull();
        expect(await b.repo.getSession(second.w.id)).toMatchObject({
          status: "idle",
          activeTurnId: null,
        });
        expect(await endsOf(second.w)).toEqual(["turn.failed:queued_prompt_failed"]);
      });

      test("an open row whose worker gave the session back and died before its settle: the redelivery ends it as its log says", async () => {
        const { w, command } = await setup("idle prompt", [FOLLOW]);
        // The worker dies at the settle's end of the row, after it gave the session back.
        b.client.interleave(
          (n, i) =>
            n === "UpdateCommand" &&
            skOf(i).startsWith("TURN#") &&
            (i.ExpressionAttributeValues as Record<string, unknown>)?.[":status"] === "completed",
          () => {
            throw workerDied();
          },
        );
        await w.send(command, "m-1");
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "running" });
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle" });
        const other = await w.another([FOLLOW]);
        expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "completed" });
        expect(promptsSent(w.logLines, other.logLines)).toBe(1);
        expect(other.said("turn_finished_by_redelivery")).toHaveLength(1);
        expect(await endsOf(w)).toEqual(["turn.completed"]);
      });

      test("a turn whose row failed while the session still runs it is finished at once, not after a catch-up's 6 hours", async () => {
        const { w, command } = await setup("idle prompt", [FOLLOW]);
        const spy = vi
          .spyOn(KasEngine.prototype, "prompt")
          .mockRejectedValueOnce(new Error("Kiro refused the prompt"));
        // The worker dies at the write of the turn.failed event, after failTurn ended the row.
        b.client.interleave(
          (n, i) =>
            n === "PutCommand" && (i.Item as { type?: string } | undefined)?.type === "turn.failed",
          () => {
            throw workerDied();
          },
        );
        try {
          expect((await w.send(command, "m-1")).batchItemFailures).toHaveLength(1);
        } finally {
          spy.mockRestore();
        }
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "failed" });
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "running", activeTurnId: T });
        const other = await w.another([FOLLOW]);
        expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect(scheduledFor(w)).toEqual([]);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle", activeTurnId: null });
        expect(await endsOf(w)).toEqual(["turn.failed:turn_failed"]);
      });
    });

    describe("a row that another delivery wrote between the read and the put", () => {
      /** At the worker's put of T1's row, another delivery's row for T1 lands first. */
      function rowLandsFirst(
        w: World,
        over: Record<string, unknown>,
        then?: () => Promise<unknown>,
      ) {
        b.client.interleave(WRITES.row as When, async () => {
          await b.put({
            PK: sessionPk(w.id),
            SK: `TURN#${T}`,
            id: T,
            sessionId: w.id,
            prompt: "later",
            stopReason: null,
            startedAt: new Date(b.clock.now()).toISOString(),
            endedAt: null,
            metering: null,
            trigger: { source: "user", deliveryIds: [] },
            ...over,
          });
          await then?.();
        });
      }

      test("a row that has ended is not this worker's: the prompt is not sent, and the turn is finished", async () => {
        const { w, command } = await setup("queued prompt", [FOLLOW]);
        rowLandsFirst(
          w,
          { status: "completed", stopReason: "end_turn", sendState: "sending" },
          () =>
            b.other.appendEvent(w.id, {
              turnId: T,
              ts: new Date(b.clock.now()).toISOString(),
              type: "turn.completed",
              rawType: "turn_completion",
              replay: false,
              payload: {},
            }),
        );
        expect((await w.send(command, "m-1")).batchItemFailures).toEqual([]);
        expect(promptsSent(w.logLines)).toBe(0);
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "idle", activeTurnId: null });
        expect(await endsOf(w)).toEqual(["turn.completed"]);
      });

      test("an open row that says sending is another worker's: no prompt, and a catch-up follows it at its place", async () => {
        const { w, command } = await setup("queued prompt", [FOLLOW]);
        rowLandsFirst(w, { status: "running", sendState: "sending", turnOrdinal: 2 });
        expect((await w.send(command, "m-1")).batchItemFailures).toEqual([]);
        expect(promptsSent(w.logLines)).toBe(0);
        expect(scheduledFor(w)).toEqual([expect.objectContaining({ turnId: T, turnOrdinal: 2 })]);
        const msg = scheduledFor(w)[0] as CatchUpMessage;
        expect((await (await w.another([HISTORY_WITH_NEW])).consumer.catchUpOnce(msg)).state).toBe(
          "completed",
        );
        expect(await endsOf(w)).toEqual(["turn.completed"]);
      });

      // With a queue entry, the entry is still `delivered` beside the open row when the mark lands:
      // the delete fails the prompt, and that failure is the turn's one end (#93's order in
      // endTurnOfDeleted). Without one, the delete ends the turn itself.
      for (const kind of ["queued prompt", "idle prompt"] as const) {
        test(`${kind}: the mark lands with it: the turn is left to the delete, which ends it once`, async () => {
          const { w, command } = await setup(kind, [FOLLOW, { initialize: initResult() }]);
          rowLandsFirst(w, { status: "running", sendState: "sending", turnOrdinal: 2 }, () =>
            b.other.markDeleteRequested(w.id),
          );
          expect((await w.send(command, "m-1")).batchItemFailures).toEqual([]);
          expect(promptsSent(w.logLines)).toBe(0);
          expect(scheduledFor(w)).toEqual([]);
          expect(await endsOf(w)).toEqual([]);
          if (kind === "queued prompt") {
            expect((await b.repo.getQueuedPrompt(w.id, T))?.status).toBe("delivered");
          }
          expect(
            (await w.send({ kind: "delete", sub: SUB, sessionId: "", commandId: "c-del" }, "m-del"))
              .batchItemFailures,
          ).toEqual([]);
          expect(await b.repo.getTurn(w.id, T)).toMatchObject({
            status: "failed",
            stopReason: "session_deleted",
          });
          expect(await endsOf(w)).toEqual([
            kind === "queued prompt"
              ? "turn.failed:queued_prompt_failed"
              : "turn.failed:session_deleted",
          ]);
        });
      }
    });

    describe("an open not_sent row met by a later delivery", () => {
      test("a worker that takes the turn and writes `sending` first keeps it: the later delivery's end is conditional", async () => {
        const w = await world([FOLLOW], { status: "idle", kiroSessionId: CLOUD });
        await b.repo.putTurn({
          PK: sessionPk(w.id),
          SK: `TURN#${T}`,
          id: T,
          sessionId: w.id,
          prompt: "prompt T1",
          status: "running",
          stopReason: null,
          startedAt: new Date(b.clock.now()).toISOString(),
          endedAt: null,
          metering: null,
          trigger: { source: "user", deliveryIds: [] },
          sendState: "not_sent",
        });
        // Right before the later delivery's end, the worker that owns the turn holds the session
        // and writes `sending`.
        b.client.interleave(
          (n, i) =>
            n === "UpdateCommand" &&
            skOf(i).startsWith("TURN#") &&
            (i.ExpressionAttributeValues as Record<string, unknown>)?.[":status"] === "failed",
          async () => {
            await b.other.patchSession(w.id, { status: "running", activeTurnId: T });
            await b.other.markPromptSending(w.id, T, 2);
          },
        );
        expect((await w.send(prompt(T, "steer"), "m-2")).batchItemFailures).toEqual([]);
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({
          status: "running",
          sendState: "sending",
        });
        expect(w.said("turn_not_sent")).toEqual([]);
        expect(scheduledFor(w)).toEqual([expect.objectContaining({ turnId: T, turnOrdinal: 2 })]);
        // The test's stand-in for the owner ends the turn, so that the check at the end reads it ended.
        await b.repo.finishTurn(w.id, T, { status: "failed", stopReason: "test" });
        await b.repo.appendEvent(w.id, {
          turnId: T,
          ts: new Date(b.clock.now()).toISOString(),
          type: "turn.failed",
          rawType: "test",
          replay: false,
          payload: {},
        });
        await b.repo.patchSession(w.id, { status: "idle", activeTurnId: null });
      });
    });

    describe("a marked session whose turn's end stopped after it was given back", () => {
      test("the row ends as its log says, the delete does the rest, and no row reads running", async () => {
        const { w, command } = await setup("queued prompt", [FOLLOW, { initialize: initResult() }]);
        // The worker dies at the settle's end of the row, after it gave the session back.
        b.client.interleave(
          (n, i) =>
            n === "UpdateCommand" &&
            skOf(i).startsWith("TURN#") &&
            (i.ExpressionAttributeValues as Record<string, unknown>)?.[":status"] === "completed",
          () => {
            throw workerDied();
          },
        );
        await w.send(command, "m-1");
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "running" });
        await b.other.markDeleteRequested(w.id);
        const other = await w.another([{ initialize: initResult() }]);
        expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "completed" });
        expect(other.said("turn_not_started_session_deleting")).toEqual([
          expect.objectContaining({ at: "turn_recorded" }),
        ]);
        await other.send({ kind: "delete", sub: SUB, sessionId: "", commandId: "c-del" }, "m-del");
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
        expect(await endsOf(w)).toEqual(["turn.completed"]);
      });
    });

    describe("rules that a test now notices", () => {
      test("the end of an unsent turn settles: the next queued prompt starts", async () => {
        const { w, command } = await setup("queued prompt", [FOLLOW]);
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "T2",
          prompt: "next",
          sentAs: "queue",
        });
        b.client.interleave(WRITES.row as When, () => {
          throw refused();
        });
        expect((await w.send(command, "m-1")).batchItemFailures).toEqual([]);
        expect(commandsFor(w)).toEqual([expect.objectContaining({ turnId: "T2", queued: true })]);
      });

      test("a later delivery that finishes an unsent end leaves a session that runs another turn as it is", async () => {
        const { w, command } = await setup("idle prompt", [FOLLOW]);
        b.client.interleave(WRITES.row as When, () => {
          throw refused();
        });
        await w.send(command, "m-1");
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ stopReason: "not_sent" });
        // The command comes again; as it reads T1's row, another turn starts.
        b.client.interleave(
          (n, i) => n === "GetCommand" && skOf(i) === `TURN#${T}`,
          async () => {
            await b.other.patchSession(w.id, { status: "running", activeTurnId: "T2" });
          },
        );
        const other = await w.another([FOLLOW]);
        expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "running",
          activeTurnId: "T2",
        });
        // T2 is not this test's: end it so the check at the end reads it as ended.
        await b.repo.patchSession(w.id, { status: "idle", activeTurnId: null });
        w.exempt = {
          reason: "T2 is a stand-in that has no row",
          ends: { [T]: [["turn.failed", "prompt_not_sent"]] },
        };
      });

      test("the cause is in turn_not_sent", async () => {
        const { w, command } = await setup("idle prompt", [FOLLOW]);
        b.client.interleave(WRITES.row as When, () => {
          throw refused();
        });
        await w.send(command, "m-1");
        expect(w.said("turn_not_sent")).toEqual([
          expect.objectContaining({
            error: expect.stringContaining("ProvisionedThroughputExceeded"),
          }),
        ]);
      });

      test("a row that is gone at the write of `sending` ends the turn unsent, with a failed row", async () => {
        const { w, command } = await setup("idle prompt", [FOLLOW]);
        b.client.interleave(WRITES.mark as When, () => b.remove(sessionPk(w.id), `TURN#${T}`));
        expect((await w.send(command, "m-1")).batchItemFailures).toEqual([]);
        expect(promptsSent(w.logLines)).toBe(0);
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({
          status: "failed",
          stopReason: "not_sent",
        });
        expect(await endsOf(w)).toEqual(["turn.failed:prompt_not_sent"]);
      });

      test("a row that a delete ended is the delete's: the redelivery writes nothing", async () => {
        const w = await world([FOLLOW], {
          status: "running",
          activeTurnId: T,
          kiroSessionId: CLOUD,
        });
        w.exempt = {
          reason: "a state that only a delete leaves, before its own end of the session",
          ends: { [T]: [] },
        };
        await b.put({
          PK: sessionPk(w.id),
          SK: `TURN#${T}`,
          id: T,
          sessionId: w.id,
          prompt: "x",
          status: "failed",
          stopReason: "session_deleted",
          startedAt: new Date(b.clock.now()).toISOString(),
          endedAt: new Date(b.clock.now()).toISOString(),
          metering: null,
          sendState: "sending",
        });
        expect((await w.send(prompt(T, "steer"), "m-2")).batchItemFailures).toEqual([]);
        expect(await endsOf(w)).toEqual([]);
        expect(w.said("turn_not_sent")).toEqual([]);
        expect(scheduledFor(w)).toEqual([]);
      });

      test("a turn with no row whose log has its turn.completed gets no turn.failed from a delete", async () => {
        const w = await world([FOLLOW, { initialize: initResult() }], {
          status: "running",
          activeTurnId: "T-done",
          kiroSessionId: CLOUD,
        });
        await b.repo.appendEvent(w.id, {
          turnId: "T-done",
          ts: new Date(b.clock.now()).toISOString(),
          type: "turn.completed",
          rawType: "turn_completion",
          replay: false,
          payload: {},
        });
        await w.send({ kind: "delete", sub: SUB, sessionId: "", commandId: "c-del" }, "m-del");
        expect(await w.endings("T-done")).toEqual([["turn.completed", "turn_completion"]]);
      });
    });

    describe("an end that stopped after the session was given back, with P2 on the queue", () => {
      const p2Table: string[] = [];
      afterAll(() => {
        if (process.env.PRINT_TABLE) {
          console.log(`P2TABLE ${name}\n${p2Table.join("\n")}`);
        }
      });
      /** From the write that gives the session back on, the table answers nothing to this worker. */
      function dieAfterGiveBack(status: "idle" | "failed") {
        const send = b.client.send.bind(b.client);
        let dead = false;
        b.client.send = (async (cmd: {
          constructor: { name: string };
          input: Record<string, unknown>;
        }) => {
          if (dead) {
            throw workerDied();
          }
          const out = await send(cmd);
          if (metaStatusWrite(status)(cmd.constructor.name, cmd.input)) {
            dead = true;
            throw workerDied();
          }
          return out;
        }) as typeof b.client.send;
        return () => {
          b.client.send = send as typeof b.client.send;
        };
      }
      const p2Commands = (w: World) =>
        commandsFor(w).filter((c) => "turnId" in c && c.turnId === "P2");

      for (const where of ["the same container", "another container"] as const) {
        test(`a launch that failed before its turn had a row, delivered again to ${where}: P2 is failed`, async () => {
          const broken = {
            ...FIRST,
            newSessionError: { code: -32603, message: "the sandbox did not start" },
          };
          const { w, command } = await setup("launch", [broken, broken]);
          await b.repo.putQueuedPrompt({
            sessionId: w.id,
            id: "P2",
            prompt: "next",
            sentAs: "queue",
          });
          const restore = dieAfterGiveBack("failed");
          try {
            expect((await w.send(command, "m-1")).batchItemFailures).toHaveLength(1);
          } finally {
            restore();
          }
          expect(await b.repo.getSession(w.id)).toMatchObject({ status: "failed" });
          expect((await b.repo.getQueuedPrompt(w.id, "P2"))?.status).toBe("queued");
          const second = where === "the same container" ? w : await w.another([broken]);
          expect((await second.send(command, "m-2")).batchItemFailures).toEqual([]);
          expect(await b.repo.getQueuedPrompt(w.id, "P2")).toMatchObject({
            status: "failed",
            failReason: "session_failed",
          });
          p2Table.push(
            `| launch | failed before its row (\`failLaunch\`) | ${where} | none | ${(await endsOf(w)).join(", ")} | failed (session_failed) | 0 | no |`,
          );
        });
      }

      for (const kind of ["queued prompt", "wake", "idle prompt", "launch"] as const) {
        for (const turn of ["completed", "unsent"] as const) {
          for (const where of ["the same container", "another container"] as const) {
            test(`${kind}, ${turn}, delivered again to ${where}: the turn ends once and P2 is ${kind === "launch" && turn === "unsent" ? "failed" : "sent"}, once`, async () => {
              const first = kind === "launch" ? FIRST : FOLLOW;
              const { w, command } = await setup(kind, [first, first]);
              // A person's next prompt arrives while T1 runs: at the write of T1's row.
              b.client.interleave(WRITES.row as When, async () => {
                await b.other.putQueuedPrompt({
                  sessionId: w.id,
                  id: "P2",
                  prompt: "next",
                  sentAs: "queue",
                });
                if (turn === "unsent") {
                  throw refused();
                }
              });
              const restore = dieAfterGiveBack(
                kind === "launch" && turn === "unsent" ? "failed" : "idle",
              );
              try {
                expect((await w.send(command, "m-1")).batchItemFailures).toHaveLength(1);
              } finally {
                restore();
                clearHooks(b);
              }
              // The session is given back; the settle did not run: P2 waits, nothing was sent for it.
              const before = await b.repo.getSession(w.id);
              expect(before?.activeTurnId).toBeNull();
              expect((await b.repo.getQueuedPrompt(w.id, "P2"))?.status).toBe("queued");
              expect(p2Commands(w)).toEqual([]);

              const second = where === "the same container" ? w : await w.another([first]);
              expect((await second.send(command, "m-2")).batchItemFailures).toEqual([]);
              // The settle runs twice: a third delivery changes nothing.
              expect((await second.send(command, "m-3")).batchItemFailures).toEqual([]);

              const row = await b.repo.getTurn(w.id, T);
              const p2 = await b.repo.getQueuedPrompt(w.id, "P2");
              if (turn === "completed") {
                expect(row?.status).toBe("completed");
                expect(await endsOf(w)).toEqual(["turn.completed"]);
              } else {
                expect(row).toMatchObject({ status: "failed", stopReason: "not_sent" });
                expect(await endsOf(w)).toHaveLength(1);
              }
              if (kind === "launch" && turn === "unsent") {
                expect(p2).toMatchObject({ status: "failed", failReason: "session_failed" });
                expect(p2Commands(w)).toEqual([]);
              } else {
                expect(p2?.status).toBe("delivered");
                expect(p2Commands(w)).toHaveLength(1);
              }
              const sent = promptsSent(w.logLines, ...(second === w ? [] : [second.logLines]));
              expect(sent).toBe(turn === "completed" ? 1 : 0);
              await noPreviousAnswer(w);
              p2Table.push(
                `| ${kind} | ${turn} | ${where} | ${row?.status}${row?.stopReason === "not_sent" ? " (not_sent)" : ""} | ${(await endsOf(w)).join(", ")} | ${p2?.status}${p2?.failReason ? ` (${p2.failReason})` : ""} | ${p2Commands(w).length} | ${sent > 0 ? "yes, once" : "no"} |`,
              );
            });
          }
        }
      }
    });

    describe("a row from the version before the mark", () => {
      test("an open row without the field is caught up as it was: the replay's last turn, no place", async () => {
        const w = await world([HISTORY_WITH_NEW], {
          status: "running",
          activeTurnId: T,
          kiroSessionId: CLOUD,
        });
        await b.put({
          PK: sessionPk(w.id),
          SK: `TURN#${T}`,
          id: T,
          sessionId: w.id,
          prompt: "x",
          status: "running",
          stopReason: null,
          startedAt: new Date(b.clock.now()).toISOString(),
          endedAt: null,
          metering: null,
          trigger: { source: "user", deliveryIds: [] },
        });
        expect((await w.send(prompt(T, "steer"), "m-2")).batchItemFailures).toEqual([]);
        expect(scheduledFor(w)).toEqual([
          {
            kind: "catchUp",
            sessionId: w.id,
            kiroSessionId: CLOUD,
            turnId: T,
            afterSeq: 0,
            attempt: 1,
            detachedAt: expect.any(Number),
          },
        ]);
        expect(w.said("turn_redelivered")).toEqual([expect.objectContaining({ send: "unknown" })]);
        // Nothing was ended: the turn is the catch-up's.
        expect(await b.repo.getTurn(w.id, T)).toMatchObject({ status: "running" });
        const msg = scheduledFor(w)[0] as CatchUpMessage;
        expect((await (await w.another([HISTORY_WITH_NEW])).consumer.catchUpOnce(msg)).state).toBe(
          "completed",
        );
        expect(await endsOf(w)).toEqual(["turn.completed"]);
      });
    });

    describe("a marked or deleted session keeps its own way of ending a turn", () => {
      const del = (): Command => ({
        kind: "delete",
        sub: SUB,
        sessionId: "",
        commandId: "c-delete",
      });
      const DELETER = { initialize: initResult() };
      for (const kind of ["queued prompt", "wake", "idle prompt"] as const) {
        test(`${kind}: marked while the worker is gone: the redelivery starts no catch-up and ends nothing, the delete ends the turn once`, async () => {
          const { w, command } = await afterDeath(kind, "row", [FOLLOW, DELETER]);
          await b.other.markDeleteRequested(w.id);
          const other = await w.another([DELETER]);
          expect((await other.send(command, "m-2")).batchItemFailures).toEqual([]);
          expect(scheduledFor(w)).toEqual([]);
          expect(other.said("turn_not_sent")).toEqual([]);
          expect(await endsOf(w)).toEqual([]);

          expect((await other.send(del(), "m-delete")).batchItemFailures).toEqual([]);
          expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
          expect(await endsOf(w)).toEqual([
            kind === "queued prompt"
              ? "turn.failed:queued_prompt_failed"
              : "turn.failed:session_deleted",
          ]);
          expect(promptsSent(w.logLines, other.logLines)).toBe(0);
        });
      }

      // Where #93's end and the end of an unsent turn both apply: the mark lands at a write before
      // the prompt, and that write fails. The worker stops and ends nothing; the delete ends the
      // turn once, whatever the write was.
      for (const kind of ["queued prompt", "wake", "idle prompt", "launch"] as const) {
        for (const stop of stopsOf(kind).filter((x) =>
          ["row", "wake_event", "queue_entry", "mark"].includes(x),
        )) {
          test(`${kind}: marked at ${STOPS[stop]}, and the write fails: it stops, ends nothing, and the delete ends the turn once`, async () => {
            const { w, command } = await setup(kind, [kind === "launch" ? FIRST : FOLLOW, DELETER]);
            b.client.interleave(WRITES[stop] as When, async () => {
              await b.other.markDeleteRequested(w.id);
              throw refused();
            });
            const one = await w.send(command, "m-1");
            expect(one.batchItemFailures).toEqual([]);
            expect(w.said("turn_not_sent")).toEqual([]);
            expect(w.said("turn_not_started_session_deleting")).toEqual([
              expect.objectContaining({
                at: stop === "queue_entry" ? "prompt_start" : "turn_not_sent",
              }),
            ]);
            expect(await endsOf(w)).toEqual([]);
            if (kind === "wake") {
              // Nobody got the items: they are pending for the delete to drop.
              expect((await b.repo.queryInbox(w.id)).map((i) => i.status)).toEqual(["pending"]);
            }

            expect((await w.send(del(), "m-delete")).batchItemFailures).toEqual([]);
            expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
            expect(await endsOf(w)).toHaveLength(1);
            expect(promptsSent(w.logLines)).toBe(0);
          });
        }
      }

      test("a deleted session: the worker that finds it deleted ends the turn as the delete does, and writes no `not_sent`", async () => {
        const { w, command } = await setup("idle prompt", [FOLLOW, DELETER]);
        b.client.interleave(WRITES.row as When, async () => {
          await w.send(del(), "m-delete");
          throw refused();
        });
        await w.send(command, "m-1");
        expect(await b.repo.getSession(w.id)).toMatchObject({ status: "deleted" });
        expect(w.said("turn_not_sent")).toEqual([]);
        expect(await endsOf(w)).toHaveLength(1);
        expect((await endsOf(w))[0]).toBe("turn.failed:session_deleted");
      });
    });

    describe("a launch that cannot even say it failed", () => {
      test("the first write fails and so does the write of `failed`: the redelivery launches again, and the session is not left provisioning", async () => {
        const w = await world([FIRST, FIRST]);
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: T,
          prompt: "first",
          sentAs: "launch",
          claimed: true,
        });
        const command: Command = { ...launch(), turnId: T };
        b.client.interleave(WRITES.turn_given as When, () => {
          throw refused();
        });
        b.client.interleave(metaStatusWrite("failed"), () => {
          throw refused();
        });
        expect((await w.send(command, "m-1")).batchItemFailures).toHaveLength(1);
        expect((await b.repo.getSession(w.id))?.status).toBe("provisioning");
        // Same container: the runtime does not take the launch for one that ran.
        expect((await w.send(command, "m-2")).batchItemFailures).toEqual([]);
        expect((await b.repo.getSession(w.id))?.status).toBe("idle");
        expect(await endsOf(w)).toEqual(["turn.completed"]);
        // The first session/new made a Kiro session that nothing names: issue k55r702j.
        expect(kiroCalls(w.logLines).filter((c) => c === "session/new")).toHaveLength(2);
      });
    });

    describe("a worker that is cut off and is delivered the command again in the same container", () => {
      for (const kind of ["queued prompt", "wake", "idle prompt", "launch"] as const) {
        for (const stop of ["row", "mark"] as const) {
          test(`${kind}, at ${stop}: the turn ends once and the previous answer is not its answer`, async () => {
            const { w, command } = await afterDeath(kind, stop, [
              kind === "launch" ? FIRST : FOLLOW,
            ]);
            // The runtime of the first delivery is still here.
            expect(await b.repo.getSession(w.id)).toMatchObject({
              status: "running",
              activeTurnId: T,
            });
            expect((await w.send(command, "m-2")).batchItemFailures).toEqual([]);
            expect(await endsOf(w)).toHaveLength(1);
            expect((await endsOf(w))[0]).toMatch(
              /^turn\.failed:(queued_prompt_failed|prompt_not_sent)$/,
            );
            expect(await b.repo.getSession(w.id)).toMatchObject({
              status: kind === "launch" ? "failed" : "idle",
              activeTurnId: null,
            });
            expect(promptsSent(w.logLines)).toBe(0);
            await noPreviousAnswer(w);
          });
        }
      }
    });

    for (const kind of ["queued prompt", "wake", "idle prompt", "launch"] as const) {
      describe(`a ${kind}`, () => {
        for (const stop of stopsOf(kind)) {
          for (const mode of ["dies", "fails"] as const) {
            const outcome = outcomeOf(kind, stop, mode);
            test(`${mode} ${STOPS[stop]}: ${outcome}`, async () => {
              const first = kind === "launch" ? FIRST : FOLLOW;
              const { w, command } = await setup(kind, [
                outcome === "load_error" ? LOAD_ERROR : first,
                first,
              ]);
              const hook = stopAt(w, stop, mode);

              const one = await w.send(command, "m-1");
              hook.revive();
              const firstFailures = one.batchItemFailures.length;
              const firstCalls = kiroCalls(w.logLines);

              // The second delivery: a fresh worker after a death, the same worker after a failure.
              const second = mode === "dies" ? await w.another([first]) : w;
              const sentBefore = kiroCalls(w.logLines).length;
              let secondFailures = 0;
              if ((outcome === "ended" || outcome === "load_error") && mode === "fails") {
                // The worker ended the turn itself: nothing is delivered again.
                expect(firstFailures).toBe(0);
              } else if (outcome !== "ran" && !(outcome === "launch_failed")) {
                secondFailures = (await second.send(command, "m-2")).batchItemFailures.length;
              } else if (outcome === "ran") {
                expect(firstFailures).toBe(0);
              }
              const secondCalls =
                second === w ? kiroCalls(w.logLines).slice(sentBefore) : kiroCalls(second.logLines);

              const session = await b.repo.getSession(w.id);
              const row = await b.repo.getTurn(w.id, T);
              const entry =
                kind === "wake"
                  ? (await b.repo.queryInbox(w.id))[0]?.status
                  : (await b.repo.getQueuedPrompt(w.id, T))?.status;

              await noPreviousAnswer(w);
              const sent = promptsSent(w.logLines, ...(second === w ? [] : [second.logLines]));

              switch (outcome) {
                case "starts":
                  expect(sent).toBe(1);
                  expect(secondFailures).toBe(0);
                  expect(row?.status).toBe("completed");
                  expect(await endsOf(w)).toEqual(["turn.completed"]);
                  expect(session?.status).toBe("idle");
                  break;
                case "launch_failed":
                  expect(sent).toBe(0);
                  expect(session?.status).toBe("failed");
                  expect(session?.activeTurnId).toBeNull();
                  expect(await endsOf(w)).toEqual(["turn.failed:queued_prompt_failed"]);
                  break;
                case "ended": {
                  expect(sent).toBe(0);
                  expect(secondFailures).toBe(0);
                  expect(session?.activeTurnId).toBeNull();
                  expect(session?.status).toBe(kind === "launch" ? "failed" : "idle");
                  if (kind === "queued prompt" || kind === "launch") {
                    // What a wait on the turn reads (the task of the MCP server polls this): it ends.
                    expect(
                      await getTurnState(
                        { repo: b.repo } as unknown as ServiceDeps,
                        { sub: "user-sub-1", clientId: "c", scopes: ["sessions:read"] },
                        w.id,
                        T,
                      ),
                    ).toMatchObject({ id: T, status: "failed", stopReason: "not_sent" });
                  }
                  if (row !== null) {
                    expect(row).toMatchObject({ status: "failed", stopReason: "not_sent" });
                  }
                  // A prompt still `delivered` is failed on the queue, and that failure is the
                  // turn's one end. One that had `started` cannot be failed there: the turn ends it.
                  const onQueue =
                    (kind === "queued prompt" || kind === "launch") &&
                    (stop === "row" || stop === "queue_entry");
                  expect(await endsOf(w)).toEqual([
                    onQueue ? "turn.failed:queued_prompt_failed" : "turn.failed:prompt_not_sent",
                  ]);
                  if (kind === "wake") {
                    expect(
                      (await b.repo.queryInbox(w.id)).map((i) => [i.status, i.deliveredTurnId]),
                    ).toEqual([["pending", null]]);
                    // Nobody got the items, and nothing drains them at once.
                    expect(commandsFor(w)).toEqual([]);
                  } else if (kind !== "idle prompt") {
                    const q = await b.repo.getQueuedPrompt(w.id, T);
                    if (onQueue) {
                      expect(q).toMatchObject({ status: "failed", failReason: "not_sent" });
                    } else {
                      expect(q?.status).toBe("started");
                    }
                  }
                  expect(
                    w.said("turn_not_sent").length +
                      (second === w ? 0 : second.said("turn_not_sent").length),
                  ).toBe(1);
                  expect(scheduledFor(w)).toEqual([]);
                  if (kind !== "launch") {
                    // The session takes the next prompt, and its answer is its own.
                    const next = await second.send({ ...prompt("T2", "steer") }, "m-next");
                    expect(next.batchItemFailures).toEqual([]);
                    expect((await b.repo.getTurn(w.id, "T2"))?.status).toBe("completed");
                    expect(
                      (await w.events())
                        .filter((e) => e.turnId === "T2" && e.type === "message.chunk")
                        .map((e) => JSON.stringify(e.payload))
                        .join(""),
                    ).toContain(NEW_ANSWER);
                    expect((await b.repo.getSession(w.id))?.status).toBe("idle");
                  }
                  break;
                }
                case "waits": {
                  // Kiro never got the prompt, but the row says it was about to be sent: the
                  // catch-up looks for the turn at its place and does not find it.
                  expect(sent).toBe(0);
                  expect(row).toMatchObject({ status: "running", sendState: "sending" });
                  const msg = scheduledFor(w)[0];
                  expect(msg).toMatchObject({
                    turnId: T,
                    turnOrdinal: kind === "launch" ? 1 : 2,
                  });
                  const catcher = await w.another([
                    kind === "launch" ? NOTHING : HISTORY_WITHOUT_NEW,
                  ]);
                  const round = await catcher.consumer.catchUpOnce(msg as CatchUpMessage);
                  expect(round).toEqual({ state: "pending", eventsWritten: 0 });
                  await noPreviousAnswer(w);
                  expect(await endsOf(w)).toEqual([]);
                  // It ends at the age limit of a catch-up, as failed, once.
                  b.clock.advance(CATCH_UP_MAX_AGE_MS + MARK_POLL_MS);
                  const late = await catcher.consumer.catchUpOnce(msg as CatchUpMessage);
                  expect(late.state).toBe("expired");
                  expect(await endsOf(w)).toEqual(["turn.failed:catch_up_expired"]);
                  expect((await b.repo.getSession(w.id))?.status).toBe("idle");
                  break;
                }
                case "caught_up": {
                  expect(sent).toBe(1);
                  expect(row?.sendState).toBe("sending");
                  const msg = scheduledFor(w)[0];
                  expect(msg).toMatchObject({
                    turnId: T,
                    turnOrdinal: kind === "launch" ? 1 : 2,
                    afterSeq: 0,
                  });
                  const catcher = await w.another([
                    kind === "launch" ? LAUNCH_HISTORY_WITH_NEW : HISTORY_WITH_NEW,
                  ]);
                  expect((await catcher.consumer.catchUpOnce(msg as CatchUpMessage)).state).toBe(
                    "completed",
                  );
                  expect(await endsOf(w)).toEqual(["turn.completed"]);
                  const texts = (await w.events())
                    .filter((e) => e.turnId === T && e.type === "message.chunk")
                    .map((e) => JSON.stringify(e.payload));
                  expect(texts.join("")).toContain(NEW_ANSWER);
                  await noPreviousAnswer(w);
                  expect((await b.repo.getSession(w.id))?.status).toBe("idle");
                  break;
                }
                case "load_error":
                  expect(sent).toBe(0);
                  expect(await endsOf(w)).toEqual(["turn.failed:turn_failed"]);
                  expect(session).toMatchObject({ status: "idle", activeTurnId: null });
                  expect(row?.status).toBe("failed");
                  break;
                case "ran":
                  expect(sent).toBe(1);
                  expect(await endsOf(w)).toEqual(["turn.completed"]);
                  expect(row?.status).toBe("completed");
                  break;
              }

              const secondDelivery: Record<Outcome, string> = {
                starts:
                  kind === "launch" && mode === "dies"
                    ? "starts the launch again (a second `session/new`, issue k55r702j)"
                    : "starts the turn: nothing was stored",
                launch_failed: "none: the worker failed the launch and the session itself",
                ended:
                  mode === "fails"
                    ? "none: the worker ended the turn itself"
                    : "ends the turn once, failed `not_sent`",
                waits: "catch-up at its place: pending; at 6 h `catch_up_expired`",
                caught_up: "catch-up at its place finds the turn and completes it",
                ran: "none: the prompt was sent and the turn completed",
                load_error: "none: Kiro refused the load, the turn failed with that error",
              };
              const sessionAfter = await b.repo.getSession(w.id);
              table.push(
                `| ${kind} | ${mode} ${STOPS[stop]} | ${secondDelivery[outcome]} | ${(await endsOf(w)).join(", ") || "none"} | ${sent > 0 ? "yes" : "no"} | ${entry ?? "no entry"} / ${sessionAfter?.status} |`,
              );
              void firstCalls;
              void secondCalls;
              void session;
            });
          }
        }
      });
    }
  });
}

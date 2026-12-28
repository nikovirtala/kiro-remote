/**
 * Shared setup for the tests of a session that is marked as being deleted (task 1.2): the real
 * consumer with the fake ACP agent as its engine, over the real Repository, on the in-memory fake
 * or on the AWS Emulator's DynamoDB (skipped unless KIRO_REMOTE_EMULATOR_TEST=1, and refused unless
 * AWS_ENDPOINT_URL is a loopback address; see docs/testing.md).
 *
 * Time is a {@link ManualClock}: it is the clock of the repository and of the consumer, and its
 * `after` is the consumer's `timers`, so the 2 seconds between two reads of the mark and the detach
 * timer pass when a test says so and no test waits for them.
 */

import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { type Command, Repository } from "@nikovirtala/kiro-remote-core";
import { emulatorEnabled } from "@nikovirtala/kiro-remote-core/suites";
import {
  InterleavingClient,
  MemoryDdb,
  MemoryS3,
  sessionItem,
} from "@nikovirtala/kiro-remote-core/testing";
import type { KiroKeys } from "../src/kiro-keys.ts";
import {
  LambdaConsumer,
  MARK_POLL_MS,
  type SQSEvent,
  type TurnTimers,
} from "../src/lambda-consumer.ts";
import { createLogger } from "../src/logger.ts";
import { CollectingMetricSink } from "../src/metrics.ts";
import type { MessageVisibility } from "../src/visibility.ts";
import { fakeAgentSpawner } from "./fake-agent-spawn.ts";
import { testKiroKeys } from "./fakes.ts";
import { Commands, ev, GithubQ, Scheduler } from "./queue-harness.ts";

/** The record as the queue hands it over: with the receipt handle that the visibility timeout is set by. */
const withHandle = (event: SQSEvent): SQSEvent => ({
  Records: event.Records.map((r) => ({ ...r, receiptHandle: `handle-${r.messageId}` })),
});

export const EMULATOR = emulatorEnabled();

/** A clock that only moves when a test moves it, and the timers that run on it. */
export class ManualClock implements TurnTimers {
  /** Milliseconds since the epoch. Starts at a fixed instant, so stored times are the same on each run. */
  t = Date.parse("2026-12-26T12:00:00.000Z");
  private seq = 0;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  /** Every delay `after` was asked for, in order. */
  readonly asked: number[] = [];

  readonly now = (): number => this.t;

  after(ms: number, fn: () => void): () => void {
    const timer = { id: ++this.seq, at: this.t + ms, fn };
    this.asked.push(ms);
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((x) => x.id !== timer.id);
    };
  }

  /** Timers that have not run and were not cancelled. */
  get pending(): number {
    return this.timers.length;
  }

  /** The milliseconds until each pending timer is due, soonest first. */
  dueIn(): number[] {
    return this.timers.map((x) => x.at - this.t).sort((a, b) => a - b);
  }

  /**
   * Move the clock by `ms` and run each timer that falls due on the way, soonest first, at its own
   * instant. A timer's work is asynchronous: wait for it with {@link until}.
   */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id);
      const next = due[0];
      if (!next) {
        break;
      }
      this.timers = this.timers.filter((x) => x.id !== next.id);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
  }
}

/**
 * Let the work of the process go on until `cond` holds: for the engine's output and the table's
 * answers, not for time. Fails with `what` when it does not hold within ten seconds.
 */
export async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await cond())) {
    if (Date.now() > deadline) {
      throw new Error(`gave up waiting for: ${what}`);
    }
    await new Promise((r) => setTimeout(r, 1));
  }
}

/** What a turn's log holds as its ends: `[type, rawType]`, as {@link worldOn}'s `endings` reads them. */
export type LogEnds = Array<[string, string]>;

/**
 * A test that pins a known fault, or an answer that Kiro does not send, is let off the check that a
 * turn's row and its log say the same end, and says instead what the log holds for each turn that
 * the test is about: `ends[turnId]` is compared with what the log has, so that the exemption
 * covers the one thing the test pins and nothing else.
 */
export interface Exemption {
  reason: string;
  ends: Record<string, LogEnds>;
}

export interface Backend {
  name: string;
  table: string;
  client: InterleavingClient;
  repo: Repository;
  clock: ManualClock;
  /** A client of its own on the same table: another process, as the API is. */
  other: Repository;
  put(item: Record<string, unknown>): Promise<void>;
  /** Remove an item: a row that is gone. */
  remove(pk: string, sk: string): Promise<void>;
  setup?(): Promise<void>;
  teardown?(): Promise<void>;
}

function memoryBackend(): Backend {
  const ddb = new MemoryDdb();
  const clock = new ManualClock();
  const client = new InterleavingClient(ddb);
  const repoOn = (c: unknown) =>
    new Repository({
      ddb: c as never,
      s3: new MemoryS3() as never,
      tableName: "t",
      bucketName: "b",
      now: clock.now,
    });
  return {
    name: "in-memory fake",
    table: "t",
    client,
    repo: repoOn(client),
    other: repoOn(ddb),
    clock,
    async put(item) {
      ddb.put(item);
    },
    async remove(pk, sk) {
      ddb.store.delete(`${pk}\u0000${sk}`);
    },
  };
}

function emulatorBackend(): Backend {
  const table = `kr-follow-mark-${randomBytes(4).toString("hex")}`;
  const raw = new DynamoDBClient({});
  const doc = DynamoDBDocumentClient.from(raw);
  const client = new InterleavingClient(doc);
  const clock = new ManualClock();
  const repoOn = (c: unknown) =>
    new Repository({
      ddb: c as never,
      s3: new MemoryS3() as never,
      tableName: table,
      bucketName: "b",
      now: clock.now,
    });
  return {
    name: "AWS Emulator",
    table,
    client,
    repo: repoOn(client),
    // Its own SDK client, as the API Lambda is a process of its own.
    other: repoOn(DynamoDBDocumentClient.from(new DynamoDBClient({}))),
    clock,
    async put(item) {
      await doc.send(new PutCommand({ TableName: table, Item: item }));
    },
    async remove(pk, sk) {
      await doc.send(new DeleteCommand({ TableName: table, Key: { PK: pk, SK: sk } }));
    },
    async setup() {
      const endpoint = process.env.AWS_ENDPOINT_URL ?? "";
      if (!/^https:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(endpoint)) {
        throw new Error(`refusing to run: AWS_ENDPOINT_URL=${endpoint} is not a loopback emulator`);
      }
      await raw.send(
        new CreateTableCommand({
          TableName: table,
          BillingMode: "PAY_PER_REQUEST",
          AttributeDefinitions: [
            { AttributeName: "PK", AttributeType: "S" },
            { AttributeName: "SK", AttributeType: "S" },
            { AttributeName: "GSI1PK", AttributeType: "S" },
            { AttributeName: "GSI1SK", AttributeType: "S" },
          ],
          KeySchema: [
            { AttributeName: "PK", KeyType: "HASH" },
            { AttributeName: "SK", KeyType: "RANGE" },
          ],
          GlobalSecondaryIndexes: [
            {
              IndexName: "GSI1",
              KeySchema: [
                { AttributeName: "GSI1PK", KeyType: "HASH" },
                { AttributeName: "GSI1SK", KeyType: "RANGE" },
              ],
              Projection: { ProjectionType: "ALL" },
            },
          ],
        }),
      );
      for (let i = 0; i < 30; i++) {
        const d = await raw.send(new DescribeTableCommand({ TableName: table }));
        if (d.Table?.TableStatus === "ACTIVE") {
          return;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    },
    async teardown() {
      await raw.send(new DeleteTableCommand({ TableName: table })).catch(() => undefined);
    },
  };
}

export const backends: Array<[string, () => Backend, boolean]> = [
  ["in-memory fake", memoryBackend, true],
  ["AWS Emulator", emulatorBackend, EMULATOR],
];

/** A command on the session's META that sets `status`, as the repository writes it. */
export const metaStatusWrite = (status: string) => (name: string, input: Record<string, unknown>) =>
  name === "UpdateCommand" &&
  (input.Key as { SK?: string }).SK === "META" &&
  (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":status"] === status;

/** A read of the session's META. */
export const metaRead = (name: string, input: Record<string, unknown>) =>
  name === "GetCommand" && (input.Key as { SK?: string }).SK === "META";

/** The write of one event: the sequence number's increment on META. */
export const eventSeqWrite = (name: string, input: Record<string, unknown>) =>
  name === "UpdateCommand" && input.UpdateExpression === "SET eventSeq = eventSeq + :one";

/** What a test needs to drive a session on `b`. */
export function worldOn(b: Backend) {
  /** The worlds this backend made since the last {@link endsAgree}. */
  const made: Array<{ w: { id: string; exempt: Exemption | null } }> = [];
  const commands = new Commands();
  const githubQueue = new GithubQ();
  const scheduler = new Scheduler();
  let n = 0;

  /** A session as the API leaves it before a launch, under an id of its own, and a worker for it. */
  const make = async function world(
    scenarios: unknown[],
    over: Record<string, unknown> = {},
    opts: { kiroKeys?: KiroKeys; timers?: TurnTimers; visibility?: MessageVisibility } = {},
  ) {
    const id = `SFM${++n}`;
    await b.put(
      sessionItem(id, {
        status: "provisioning",
        kiroSessionId: null,
        repos: ["octo/repo"],
        ...over,
      }),
    );
    /** A worker on this session's table: its own runtimes, engine, log and metrics, as a container has. */
    const build = async (workerScenarios: unknown[]) => {
      const logLines: string[] = [];
      const spawner = fakeAgentSpawner(workerScenarios);
      const sink = new CollectingMetricSink();
      const consumer = await LambdaConsumer.create({
        config: {
          tableName: b.table,
          bucketName: "b",
          workspaceRoot: await mkdtemp(join(tmpdir(), "kiro-remote-follow-")),
          region: "us-east-1",
        },
        ddb: b.client as never,
        s3: new MemoryS3() as never,
        spawnFn: spawner.spawnFn,
        catchUpScheduler: scheduler,
        commandQueue: commands,
        githubQueue,
        detachMarginMs: 100,
        logger: createLogger({ level: "debug", sink: (l) => logLines.push(l) }),
        metricSink: sink,
        env: {},
        ...(opts.visibility ? { visibility: opts.visibility } : {}),
        kiroKeys: opts.kiroKeys ?? testKiroKeys,
        now: b.clock.now,
        timers: opts.timers ?? b.clock,
      });
      return { consumer, logLines, spawner, sink };
    };
    const { consumer, logLines, spawner, sink } = await build(scenarios);
    const cmd = <C extends Command>(c: C): C => ({ ...c, sessionId: id });
    const send = (c: Command, mid = "m", options = {}) =>
      consumer.handleEvent(withHandle(ev(cmd(c), mid)), options);
    const logs = () =>
      logLines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.message);
    const said = (message: string) => logs().filter((l) => l.message === message);
    const events = () => b.repo.queryEvents(id, 0, { limit: 500 });
    const exempt: { value: Exemption | null } = { value: null };
    const endings = async (turnId: string) =>
      (await events())
        .filter((e) => e.turnId === turnId && /^turn\.(failed|completed)$/.test(e.type))
        .map((e) => [e.type, e.rawType]);
    const world = {
      id,
      /** Set by a test that pins a known fault or an answer that Kiro does not send: see {@link Exemption}. */
      get exempt() {
        return exempt.value;
      },
      set exempt(value: Exemption | null) {
        exempt.value = value;
      },
      consumer,
      logLines,
      logs,
      said,
      cmd,
      send,
      spawner,
      sink,
      events,
      endings,
      commands,
      githubQueue,
      scheduler,
      /**
       * Another worker on the same table, queues and clock, as a second container or the next
       * invocation after a worker died would be: no runtime, an engine and a log of its own.
       */
      async another(otherScenarios: unknown[]) {
        const o = await build(otherScenarios);
        const oLogs = () =>
          o.logLines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.message);
        return {
          consumer: o.consumer,
          logLines: o.logLines,
          spawner: o.spawner,
          sink: o.sink,
          logs: oLogs,
          said: (message: string) => oLogs().filter((l) => l.message === message),
          send: (c: Command, mid = "m", options = {}) =>
            o.consumer.handleEvent(withHandle(ev(cmd(c), mid)), options),
        };
      },
    };
    made.push({ w: world });
    return world;
  };
  /**
   * What every turn that a test started shows when the test is over: the turn's row and its log
   * agree, and say one end. The turns are those the log names and those the session's row names
   * (`lastTurnId`, `activeTurnId`, `deletedTurnId`), so that a turn that completed and left no event
   * at all is seen. A turn that runs (its worker stopped for the mark and no delete has come) has no
   * end in the log; a completed one has one `turn.completed` and no `turn.failed`; a failed one has
   * one `turn.failed` and no `turn.completed`; a turn with no row has at most one end. A
   * `turn.failed` that is a refused command (`operation_rejected`) ends nothing. A deleted session
   * has no turn that has not ended: its rows say `completed` or `failed`.
   *
   * A test that pins a known fault, or an answer that Kiro does not send, sets `exempt` with the
   * reason and what the log holds for its turns. That test is let off the agreement of row and log,
   * and not off the rest: the log must hold exactly what the test says, and a deleted session still
   * has no turn that has not ended.
   */
  const endsAgree = async (): Promise<void> => {
    const worlds = made.splice(0);
    for (const { w } of worlds) {
      const events = await b.repo.queryEvents(w.id, 0, { limit: 1000 });
      const session = await b.repo.getSession(w.id);
      const turnIds = [
        ...new Set(
          [
            ...events.map((e) => e.turnId),
            session?.lastTurnId,
            session?.activeTurnId,
            session?.deletedTurnId,
          ].filter((t): t is string => typeof t === "string" && t.length > 0),
        ),
      ];
      const endsOf = (turnId: string) =>
        events
          .filter((e) => e.turnId === turnId)
          .filter((e) => e.replay !== true)
          .filter(
            (e) =>
              e.type === "turn.completed" ||
              (e.type === "turn.failed" && e.rawType !== "operation_rejected"),
          );
      if (w.exempt !== null) {
        const asked = Object.entries(w.exempt.ends);
        if (asked.length === 0) {
          throw new Error(`${w.id} is exempt (${w.exempt.reason}) and says nothing about its log`);
        }
        for (const [turnId, expected] of asked) {
          const held = events
            .filter((e) => e.turnId === turnId && /^turn\.(failed|completed)$/.test(e.type))
            .map((e) => [e.type, e.rawType]);
          if (JSON.stringify(held) !== JSON.stringify(expected)) {
            throw new Error(
              `turn ${turnId} of ${w.id} is exempt (${w.exempt.reason}): its log holds ${JSON.stringify(held)}, the test says ${JSON.stringify(expected)}`,
            );
          }
        }
      }
      for (const turnId of turnIds) {
        const row = await b.repo.getTurn(w.id, turnId);
        if (
          session?.status === "deleted" &&
          (row?.status === "queued" || row?.status === "running")
        ) {
          throw new Error(
            `turn ${turnId} of ${w.id}: the session is deleted and its row says ${row.status}`,
          );
        }
        if (w.exempt !== null) {
          continue;
        }
        const ends = endsOf(turnId).map((e) => e.type);
        const expected =
          row === null
            ? ends.length <= 1
              ? ends
              : ["at most one end"]
            : row.status === "completed"
              ? ["turn.completed"]
              : row.status === "failed"
                ? ["turn.failed"]
                : [];
        if (JSON.stringify(ends) !== JSON.stringify(expected)) {
          throw new Error(
            `turn ${turnId} of ${w.id}: its row says ${row?.status ?? "none"} and its log has ${JSON.stringify(ends)}`,
          );
        }
      }
    }
  };
  return Object.assign(make, { endsAgree });
}
export type World = Awaited<ReturnType<ReturnType<typeof worldOn>>>;

/** What a worker asked of the table when it looked for the mark, and what came of it. */
export interface ReadSpy {
  /** Reads of the follower of a turn (the race's third contender, every 2 seconds). */
  started: number;
  finished: number;
  inFlight: number;
  maxInFlight: number;
  /** Reads before `session/new`, before `session/load` and before the prompt (task 1.3), by step. */
  before: Array<"session_new" | "session_load" | "prompt">;
}

/**
 * Count the reads of the mark that a consumer makes (it still makes them). The three reads before a
 * call to Kiro are counted apart, in `before`, so that the numbers of the follower stay what they
 * are and a test says how many of each it expects.
 */
export function spyOnReads(w: { consumer: LambdaConsumer }): ReadSpy {
  const target = w.consumer as unknown as {
    readMark(id: string, onFailure?: (err: unknown) => void): Promise<string | null>;
    markedBefore(
      rt: unknown,
      turnId: string,
      step: "session_new" | "session_load" | "prompt",
    ): Promise<boolean>;
  };
  const original = target.readMark.bind(target);
  const originalBefore = target.markedBefore.bind(target);
  const seen: ReadSpy = { started: 0, finished: 0, inFlight: 0, maxInFlight: 0, before: [] };
  let inBefore = 0;
  target.markedBefore = async (rt, turnId, step) => {
    seen.before.push(step);
    inBefore++;
    try {
      return await originalBefore(rt, turnId, step);
    } finally {
      inBefore--;
    }
  };
  target.readMark = async (id, onFailure) => {
    if (inBefore > 0) {
      return original(id, onFailure);
    }
    seen.started++;
    seen.inFlight++;
    seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
    try {
      return await original(id, onFailure);
    } finally {
      seen.inFlight--;
      seen.finished++;
    }
  };
  return seen;
}

/**
 * Let `then` run right after the worker's read before `step` has answered, and before it acts on
 * the answer: the mark that lands just after the read. The read's own answer is not changed. Once.
 */
export function afterRead(
  w: { consumer: LambdaConsumer },
  step: "session_new" | "session_load" | "prompt",
  then: () => Promise<unknown>,
): void {
  const target = w.consumer as unknown as {
    markedBefore(rt: unknown, turnId: string, at: string): Promise<boolean>;
  };
  const original = target.markedBefore.bind(target);
  let armed = true;
  target.markedBefore = async (rt, turnId, at) => {
    const answer = await original(rt, turnId, at);
    if (armed && at === step) {
      armed = false;
      await then();
    }
    return answer;
  };
}

/**
 * Make each read of the follower wait for the test, and let the reads before a call to Kiro through:
 * `found(at)` answers the one that waits. For a test that needs the mark and the answer to the prompt
 * in the same step.
 */
export function holdFollowerReads(w: { consumer: LambdaConsumer }): {
  found(at: string | null): void;
} {
  const target = w.consumer as unknown as {
    readMark(id: string, onFailure?: (err: unknown) => void): Promise<string | null>;
    markedBefore(
      rt: unknown,
      turnId: string,
      step: "session_new" | "session_load" | "prompt",
    ): Promise<boolean>;
  };
  const original = target.readMark.bind(target);
  const originalBefore = target.markedBefore.bind(target);
  let inBefore = 0;
  let answer: (at: string | null) => void = () => {};
  target.markedBefore = async (rt, turnId, step) => {
    inBefore++;
    try {
      return await originalBefore(rt, turnId, step);
    } finally {
      inBefore--;
    }
  };
  target.readMark = (id, onFailure) =>
    inBefore > 0
      ? original(id, onFailure)
      : new Promise<string | null>((r) => {
          answer = r;
        });
  return { found: (at) => answer(at) };
}

/** One 2-second step of a follower: the timer runs, the read is made, the next timer is set. */
export async function tick(b: Backend, seen: ReadSpy, expectPending = 1): Promise<void> {
  const before = seen.finished;
  b.clock.advance(MARK_POLL_MS);
  await until(() => seen.finished === before + 1, "a read of the mark");
  await until(() => b.clock.pending === expectPending, "the next read to be scheduled");
}

/** Forget the hooks a test put on the table. */
export function clearHooks(b: Backend): void {
  (b.client as unknown as { hooks: unknown[] }).hooks.length = 0;
}

/** What the fake agent was asked, in order, from what it echoed to stderr. */
const ASKED: Record<string, string> = {
  fakeAgentInitializeParams: "initialize",
  fakeAgentNewSessionParams: "session/new",
  fakeAgentLoadParams: "session/load",
  fakeAgentPromptCalled: "session/prompt",
  fakeAgentDeleteParams: "session/delete",
};
export function kiroCalls(logLines: string[]): string[] {
  const calls: string[] = [];
  for (const raw of logLines) {
    let record: { message?: string; line?: string };
    try {
      record = JSON.parse(raw);
    } catch {
      continue;
    }
    if (record.message !== "acp_stderr" || typeof record.line !== "string") {
      continue;
    }
    for (const line of record.line.split("\n")) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        for (const [key, call] of Object.entries(ASKED)) {
          if (key in parsed) {
            calls.push(call);
          }
        }
      } catch {
        // Not one of the fake agent's JSON echo lines.
      }
    }
  }
  return calls;
}

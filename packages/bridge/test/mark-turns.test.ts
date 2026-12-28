/**
 * A turn that is about to start in a marked session (issue z3gtkdsy, ADR tdqj4fjt), and the last
 * turn of a session. The worker is the real consumer with the fake ACP agent as its engine, over
 * the real Repository. Each case runs twice, on the in-memory fake and on the AWS Emulator's
 * DynamoDB (skipped unless KIRO_REMOTE_EMULATOR_TEST=1, and refused unless AWS_ENDPOINT_URL is a
 * loopback address; see docs/testing.md).
 *
 * Nothing writes the mark in production yet: the tests write it with `markDeleteRequested`, as the
 * API and the bridge will in tasks 1.2 and 1.4. What a worker does when its turn is refused is the
 * smallest right thing: it stops as it does for `deleted`, and closes or fails nothing that the
 * delete command does.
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
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  type Command,
  type InboxItem,
  inboxSk,
  Repository,
  sessionPk,
} from "@nikovirtala/kiro-remote-core";
import { emulatorEnabled } from "@nikovirtala/kiro-remote-core/suites";
import {
  InterleavingClient,
  MemoryDdb,
  MemoryS3,
  sessionItem,
} from "@nikovirtala/kiro-remote-core/testing";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { LambdaConsumer } from "../src/lambda-consumer.ts";
import { createLogger } from "../src/logger.ts";
import { CollectingMetricSink } from "../src/metrics.ts";
import { echoed, fakeAgentSpawner } from "./fake-agent-spawn.ts";
import { testKiroKeys } from "./fakes.ts";
import {
  Commands,
  DETACHED_DONE,
  ev,
  FOLLOW_UP,
  GithubQ,
  LAUNCH,
  LAUNCH_NEVER_ENDS,
  launch,
  prompt,
  Scheduler,
  SUB,
} from "./queue-harness.ts";

const EMULATOR = emulatorEnabled();

interface Backend {
  name: string;
  table: string;
  client: InterleavingClient;
  repo: Repository;
  /** Store a session row as the API leaves it (any fields, also ones only the repository writes). */
  put(item: Record<string, unknown>): Promise<void>;
  setup?(): Promise<void>;
  teardown?(): Promise<void>;
}

function memoryBackend(): Backend {
  const ddb = new MemoryDdb();
  const client = new InterleavingClient(ddb);
  return {
    name: "in-memory fake",
    table: "t",
    client,
    repo: new Repository({
      ddb: client as never,
      s3: new MemoryS3() as never,
      tableName: "t",
      bucketName: "b",
    }),
    async put(item) {
      ddb.put(item);
    },
  };
}

function emulatorBackend(): Backend {
  const table = `kr-mark-turns-${randomBytes(4).toString("hex")}`;
  const raw = new DynamoDBClient({});
  const doc = DynamoDBDocumentClient.from(raw);
  const client = new InterleavingClient(doc);
  return {
    name: "AWS Emulator",
    table,
    client,
    repo: new Repository({
      ddb: client as never,
      s3: new MemoryS3() as never,
      tableName: table,
      bucketName: "b",
    }),
    async put(item) {
      await doc.send(new PutCommand({ TableName: table, Item: item }));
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

const backends: Array<[string, () => Backend, boolean]> = [
  ["in-memory fake", memoryBackend, true],
  ["AWS Emulator", emulatorBackend, EMULATOR],
];

/** The write of META that sets the session's status to `status`. */
const metaStatusWrite = (status: string) => (name: string, input: Record<string, unknown>) =>
  name === "UpdateCommand" &&
  (input.Key as { SK?: string }).SK === "META" &&
  (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":status"] === status;

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(`a turn and a marked session, on the ${name}`, () => {
    const b = make();
    const commands = new Commands();
    const githubQueue = new GithubQ();
    const scheduler = new Scheduler();
    let n = 0;

    beforeAll(async () => {
      await b.setup?.();
    });
    afterAll(async () => {
      await b.teardown?.();
    });

    /** A session as the API leaves it before a launch, under an id of its own, and a worker for it. */
    async function world(scenarios: unknown[], over: Record<string, unknown> = {}) {
      const id = `SMT${++n}`;
      await b.put(
        sessionItem(id, {
          status: "provisioning",
          kiroSessionId: null,
          repos: ["octo/repo"],
          ...over,
        }),
      );
      const logLines: string[] = [];
      const spawner = fakeAgentSpawner(scenarios);
      const consumer = await LambdaConsumer.create({
        config: {
          tableName: b.table,
          bucketName: "b",
          workspaceRoot: await mkdtemp(join(tmpdir(), "kiro-remote-mark-")),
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
        metricSink: new CollectingMetricSink(),
        env: {},
        kiroKeys: testKiroKeys,
      });
      const cmd = <C extends Command>(c: C): C => ({ ...c, sessionId: id });
      const send = (c: Command, mid = "m") => consumer.handleEvent(ev(cmd(c), mid));
      const logs = () =>
        logLines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.message);
      return { id, consumer, logLines, logs, cmd, send, spawner };
    }
    type World = Awaited<ReturnType<typeof world>>;

    const addInbox = async (w: World, itemId: string) => {
      const item: InboxItem = {
        PK: sessionPk(w.id),
        SK: inboxSk(itemId),
        id: itemId,
        sessionId: w.id,
        source: "github",
        deliveryId: `d-${itemId}`,
        deliveryIds: [`d-${itemId}`],
        kind: "pr_merged",
        key: "octo/repo#7",
        prompt: `[GitHub webhook] wake ${itemId}`,
        data: null,
        createdAt: new Date(0).toISOString(),
        notBefore: new Date(0).toISOString(),
        status: "pending",
        dropReason: null,
        deliveredTurnId: null,
        autoClose: false,
        ttl: 9_999_999_999,
      };
      await b.repo.putInboxItem(item);
    };

    const wakeCommand = (turnId: string, inboxIds: string[]): Command => ({
      kind: "prompt",
      sub: SUB,
      sessionId: "",
      commandId: `c-${turnId}`,
      turnId,
      prompt: "[GitHub webhook] PR merged",
      whenBusy: "reject",
      trigger: { source: "github", deliveryIds: ["d-1"], inboxIds },
    });

    /** What a worker that was stopped by the mark leaves: quiet, with nothing sent or failed. */
    function expectStoppedQuietly(w: World, sent: { commands: number; github: number }) {
      expect(w.logs().map((l) => l.message)).toContain("turn_not_started_session_deleting");
      expect(w.logs().map((l) => l.message)).not.toContain("turn_finished_after_delete");
      expect(w.logs().map((l) => l.message)).not.toContain("cloud_turn_failed");
      expect(w.logs().map((l) => l.message)).not.toContain("cloud_launch_failed");
      expect(
        w
          .logs()
          .filter(
            (l) => String(l.level).toUpperCase() === "ERROR" && l.message !== "acp_child_exit",
          ),
      ).toEqual([]);
      expect(commands.commands.length).toBe(sent.commands);
      expect(githubQueue.sent.length).toBe(sent.github);
      // Its runtime is forgotten: the delete command reads the row afresh.
      expect(w.consumer.runtime(w.id)).toBeUndefined();
    }
    const sentSoFar = () => ({
      commands: commands.commands.length,
      github: githubQueue.sent.length,
    });

    /* ------------------------------ the last turn ------------------------------ */

    describe("lastTurnId", () => {
      test("after a launch's turn, a prompt's and a wake's, and when each turn ended", async () => {
        const w = await world([LAUNCH, FOLLOW_UP, FOLLOW_UP]);

        await w.send(launch());
        const afterLaunch = await b.repo.getSession(w.id);
        expect(afterLaunch).toMatchObject({ status: "idle", activeTurnId: null });
        const launchTurn = afterLaunch?.lastTurnId;
        expect(launchTurn).toBeTruthy();
        expect(await b.repo.getTurn(w.id, launchTurn as string)).toMatchObject({
          status: "completed",
          trigger: { source: "user" },
        });

        await w.send(prompt("t-prompt", "steer"));
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "idle",
          activeTurnId: null,
          lastTurnId: "t-prompt",
        });
        expect(await b.repo.getTurn(w.id, "t-prompt")).toMatchObject({ status: "completed" });

        await addInbox(w, "i-1");
        expect(await b.repo.claimInbox(w.id, ["i-1"], "t-wake")).toEqual(["i-1"]);
        await w.send(wakeCommand("t-wake", ["i-1"]));
        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "idle",
          activeTurnId: null,
          lastTurnId: "t-wake",
        });
        expect(await b.repo.getTurn(w.id, "t-wake")).toMatchObject({
          status: "completed",
          trigger: { source: "github" },
        });
        expect((await b.repo.getSession(w.id))?.deleteRequestedAt).toBeUndefined();
      });

      test("is the active turn while it runs and stays when a catch-up ends it", async () => {
        const w = await world([LAUNCH_NEVER_ENDS, DETACHED_DONE]);
        await w.consumer.handleEvent(ev(w.cmd(launch())), { remainingTimeMs: () => 300 });
        const msg = scheduler.scheduled.findLast((m) => m.sessionId === w.id);
        if (!msg) {
          throw new Error("the launch turn did not detach");
        }

        const running = await b.repo.getSession(w.id);
        expect(running).toMatchObject({ status: "running", activeTurnId: msg.turnId });
        expect(running?.lastTurnId).toBe(msg.turnId);

        await w.consumer.catchUpOnce(msg);

        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "idle",
          activeTurnId: null,
          lastTurnId: msg.turnId,
        });
      });
    });

    /* --------------------------- a launch, refused --------------------------- */

    describe("a launch whose turn is refused because a delete was accepted", () => {
      test("the mark lands while the sandbox starts: no turn starts, and nothing is closed or failed", async () => {
        const w = await world([LAUNCH]);
        b.client.interleave(metaStatusWrite("running"), async () => {
          await b.repo.markDeleteRequested(w.id);
        });
        const sent = sentSoFar();

        const res = await w.send(launch());

        expect(res.batchItemFailures).toEqual([]);
        const s = await b.repo.getSession(w.id);
        // Not running, not failed, not deleted: the delete command ends the session.
        expect(s).toMatchObject({ status: "provisioning", activeTurnId: null });
        expect(s?.deleteRequestedAt).toBeDefined();
        expect(s?.lastTurnId).toBeUndefined();
        const events = await b.repo.queryEvents(w.id, 0, { limit: 100 });
        expect(
          events.filter((e) => e.type === "turn.completed" || e.type === "turn.failed"),
        ).toEqual([]);
        // The Kiro session is named by the row (the id is written alone, task 1.3), and not deleted
        // here: the delete command behind this one does that.
        expect(s?.kiroSessionId).toBeTruthy();
        expect(echoed(w.logLines, "fakeAgentDeleteParams")).toHaveLength(0);
        expectStoppedQuietly(w, sent);
      });

      test("a session marked before the launch gets no turn either", async () => {
        const w = await world([LAUNCH]);
        await b.repo.markDeleteRequested(w.id);
        const sent = sentSoFar();

        await w.send(launch());

        expect(await b.repo.getSession(w.id)).toMatchObject({
          status: "provisioning",
          activeTurnId: null,
        });
        expectStoppedQuietly(w, sent);
      });
    });

    /* --------------------------- a prompt, refused --------------------------- */

    describe("a prompt whose turn is refused because a delete was accepted", () => {
      test("the mark lands as the turn starts: no turn row, the session stays idle, nothing is failed", async () => {
        const w = await world([LAUNCH, FOLLOW_UP]);
        await w.send(launch());
        const idle = await b.repo.getSession(w.id);
        b.client.interleave(metaStatusWrite("running"), async () => {
          await b.repo.markDeleteRequested(w.id);
        });
        const sent = sentSoFar();

        const res = await w.send(prompt("t-late", "steer"));

        expect(res.batchItemFailures).toEqual([]);
        const s = await b.repo.getSession(w.id);
        expect(s).toMatchObject({
          status: "idle",
          activeTurnId: null,
          lastTurnId: idle?.lastTurnId,
        });
        expect(s?.deleteRequestedAt).toBeDefined();
        expect(await b.repo.getTurn(w.id, "t-late")).toBeNull();
        expectStoppedQuietly(w, sent);
      });

      test("a session that was marked before the prompt arrived starts nothing", async () => {
        const w = await world([LAUNCH, FOLLOW_UP]);
        await w.send(launch());
        await b.repo.markDeleteRequested(w.id);
        const sent = sentSoFar();

        await w.send(prompt("t-late", "steer"));

        expect(await b.repo.getTurn(w.id, "t-late")).toBeNull();
        expect((await b.repo.getSession(w.id))?.status).toBe("idle");
        expectStoppedQuietly(w, sent);
      });

      test("a queued prompt that was claimed for it is left for the delete command to fail", async () => {
        const w = await world([LAUNCH, FOLLOW_UP]);
        await w.send(launch());
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "t-queued",
          prompt: "later",
          sentAs: "queue",
          claimed: true,
        });
        await b.repo.markDeleteRequested(w.id);
        const sent = sentSoFar();

        await w.send({ ...prompt("t-queued", "queue"), queued: true });

        expect((await b.repo.getQueuedPrompt(w.id, "t-queued"))?.status).toBe("delivered");
        expect(await b.repo.getTurn(w.id, "t-queued")).toBeNull();
        expectStoppedQuietly(w, sent);
      });
    });

    /* ----------------------------- a wake, refused ----------------------------- */

    describe("a wake whose turn is refused because a delete was accepted", () => {
      test("its items go back to pending, where the delete drops them, and no drain is asked for", async () => {
        const w = await world([LAUNCH, FOLLOW_UP]);
        await w.send(launch());
        await addInbox(w, "i-wake");
        expect(await b.repo.claimInbox(w.id, ["i-wake"], "t-wake")).toEqual(["i-wake"]);
        b.client.interleave(metaStatusWrite("running"), async () => {
          await b.repo.markDeleteRequested(w.id);
        });
        const sent = sentSoFar();

        await w.send(wakeCommand("t-wake", ["i-wake"]));

        expect((await b.repo.queryInbox(w.id)).map((i) => [i.id, i.status])).toEqual([
          ["i-wake", "pending"],
        ]);
        expect(await b.repo.getTurn(w.id, "t-wake")).toBeNull();
        expect((await b.repo.getSession(w.id))?.status).toBe("idle");
        expectStoppedQuietly(w, sent);
      });
    });

    /* ------------------------ the end of a turn, not refused ------------------------ */

    describe("a turn that was running when the mark landed", () => {
      test("ends as it would when it ends by itself: the write that clears activeTurnId passes", async () => {
        const w = await world([LAUNCH]);
        // The mark lands just before the worker writes `idle`. Since task 1.2 a worker that looks for
        // the mark every 2 seconds, and a catch-up round, stop for it: the turn that ends by itself
        // before they look is the one that is left to end.
        b.client.interleave(metaStatusWrite("idle"), async () => {
          await b.repo.markDeleteRequested(w.id);
        });

        await w.send(launch());

        const s = await b.repo.getSession(w.id);
        expect(s).toMatchObject({ status: "idle", activeTurnId: null });
        expect(s?.lastTurnId).toBeTruthy();
        expect(s?.deleteRequestedAt).toBeDefined();
        expect(await b.repo.getTurn(w.id, s?.lastTurnId as string)).toMatchObject({
          status: "completed",
        });
      });
    });
  });
}

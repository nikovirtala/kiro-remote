/**
 * A deleted session stays deleted, on the AWS Emulator's DynamoDB (issue kc7awnne): the same late
 * finishes as deleted-stays-deleted.test.ts, with the real Repository on a real table, so the
 * status condition on the session's META, the one-time ending of a turn row and the transaction
 * that starts a turn are the real conditional-write behavior. A delete from a second worker lands
 * between the late worker's read and its write (the client wrapper runs it just before the write).
 *
 * Skipped unless KIRO_REMOTE_EMULATOR_TEST=1, and refuses to run against anything but a loopback
 * endpoint. See docs/testing.md. The emulator does not evaluate IAM: this proves the DynamoDB
 * behaviour only, never permissions.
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
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { type Command, Repository, type SessionMetaItem } from "@nikovirtala/kiro-remote-core";
import { emulatorEnabled } from "@nikovirtala/kiro-remote-core/suites";
import { InterleavingClient, sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { LambdaConsumer } from "../src/lambda-consumer.ts";
import { createLogger } from "../src/logger.ts";
import { CollectingMetricSink } from "../src/metrics.ts";
import { fakeAgentSpawner } from "./fake-agent-spawn.ts";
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
import { initResult } from "./scenarios.ts";

const ENABLED = emulatorEnabled();
const deleteCmd = (sessionId: string): Command => ({
  kind: "delete",
  sub: SUB,
  sessionId,
  commandId: `c-delete-${sessionId}`,
  source: "rest",
});
const launchCmd = (sessionId: string): Command => ({ ...launch(), sessionId });
const promptCmd = (sessionId: string, turnId: string): Command => ({
  ...prompt(turnId, "steer"),
  sessionId,
});
const ACTIVE = new Set(["provisioning", "running", "idle", "awaiting_permission"]);

describe.skipIf(!ENABLED)("a deleted session stays deleted, on the AWS Emulator", () => {
  const table = `kr-deleted-${randomBytes(4).toString("hex")}`;
  const raw = new DynamoDBClient({});
  const client = new InterleavingClient(DynamoDBDocumentClient.from(raw));
  const repo = new Repository({
    ddb: client as never,
    s3: {} as never,
    tableName: table,
    bucketName: "b",
  });
  const commands = new Commands();
  const githubQueue = new GithubQ();
  const scheduler = new Scheduler();
  const logLines: string[] = [];
  let n = 0;

  beforeAll(async () => {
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
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  });

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: table })).catch(() => undefined);
  });

  /** A worker on the emulator's table, its own runtimes, with the fake agent as its engine. */
  async function worker(scenarios: unknown[]) {
    return await LambdaConsumer.create({
      config: {
        tableName: table,
        bucketName: "b",
        workspaceRoot: await mkdtemp(join(tmpdir(), "kiro-remote-deleted-emu-")),
        region: "us-east-1",
      },
      ddb: client as never,
      s3: {} as never,
      spawnFn: fakeAgentSpawner(scenarios).spawnFn,
      catchUpScheduler: scheduler,
      commandQueue: commands,
      githubQueue,
      detachMarginMs: 100,
      logger: createLogger({ level: "debug", sink: (l) => logLines.push(l) }),
      metricSink: new CollectingMetricSink(),
      env: {},
      kiroKeys: testKiroKeys,
    });
  }

  /** A session row as the API leaves it before a launch, under an id of its own. */
  async function seed(): Promise<string> {
    const id = `SDEL${++n}`;
    await repo.putSession(
      sessionItem(id, {
        status: "provisioning",
        kiroSessionId: null,
        repos: ["octo/repo"],
      }) as unknown as SessionMetaItem,
    );
    return id;
  }

  /** The delete is another worker's, run just before the late worker's next write `when` accepts. */
  async function deleteBefore(
    id: string,
    when: (name: string, input: Record<string, unknown>) => boolean,
  ) {
    const deleter = await worker([{ initialize: initResult() }]);
    client.interleave(when, async () => {
      await deleter.handleEvent(ev(deleteCmd(id), `m-delete-${id}`));
    });
  }

  const metaWrite = (status: string) => (name: string, input: Record<string, unknown>) =>
    name === "UpdateCommand" &&
    (input.Key as { SK?: string }).SK === "META" &&
    (input.ExpressionAttributeValues as Record<string, unknown>)[":status"] === status;

  const mark = () => ({
    commands: commands.commands.length,
    github: githubQueue.sent.length,
    logs: logLines.length,
  });

  async function expectStillDeleted(id: string, m: ReturnType<typeof mark>) {
    const s = await repo.getSession(id);
    expect(s?.status).toBe("deleted");
    expect(s?.activeTurnId).toBeNull();
    const listed = await repo.listSessionsByUser(SUB, { limit: 100 });
    expect(listed.items.filter((i) => i.id === id && ACTIVE.has(i.status))).toEqual([]);
    expect(commands.commands.length).toBe(m.commands);
    expect(githubQueue.sent.length).toBe(m.github);
    const lines = logLines.slice(m.logs).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.filter((l) => l.message === "turn_finished_after_delete")).toHaveLength(1);
    expect(
      lines.filter(
        (l) => String(l.level).toUpperCase() === "ERROR" && l.message !== "acp_child_exit",
      ),
    ).toEqual([]);
  }

  test("a catch-up round that loaded the session before the delete and finishes after it", async () => {
    const id = await seed();
    const first = await worker([LAUNCH_NEVER_ENDS, DETACHED_DONE]);
    await first.handleEvent(ev(launchCmd(id)), { remainingTimeMs: () => 300 });
    const msg = scheduler.scheduled.at(-1);
    if (!msg || msg.sessionId !== id || (await repo.getSession(id))?.status !== "running") {
      throw new Error("the launch turn did not detach");
    }
    // The delete lands as the round goes to write `idle`, after its events are in the log.
    await deleteBefore(id, metaWrite("idle"));
    const m = mark();

    const result = await first.catchUpOnce(msg);

    expect(result.state).toBe("stale");
    await expectStillDeleted(id, m);
    expect(await repo.getTurn(id, msg.turnId)).toMatchObject({
      status: "failed",
      stopReason: "session_deleted",
    });
  });

  test("a catch-up round whose session was deleted while it loaded writes nothing after the delete", async () => {
    const id = await seed();
    const first = await worker([LAUNCH_NEVER_ENDS, DETACHED_DONE]);
    await first.handleEvent(ev(launchCmd(id)), { remainingTimeMs: () => 300 });
    const msg = scheduler.scheduled.at(-1);
    if (!msg || msg.sessionId !== id) {
      throw new Error("the launch turn did not detach");
    }
    await deleteBefore(id, (name) => name === "QueryCommand");
    const m = mark();

    const result = await first.catchUpOnce(msg);

    expect(result.state).toBe("stale");
    await expectStillDeleted(id, m);
    const events = await repo.queryEvents(id, 0, { limit: 200 });
    const endings = events.filter(
      (e) => e.turnId === msg.turnId && (e.type === "turn.failed" || e.type === "turn.completed"),
    );
    expect(endings.map((e) => [e.type, e.rawType])).toEqual([["turn.failed", "session_deleted"]]);
  });

  test("a followed turn whose session another worker deleted", async () => {
    const id = await seed();
    const w = await worker([LAUNCH, FOLLOW_UP]);
    await w.handleEvent(ev(launchCmd(id)));
    expect((await repo.getSession(id))?.status).toBe("idle");
    await deleteBefore(id, metaWrite("idle"));
    const m = mark();

    await w.handleEvent(ev(promptCmd(id, "t-late"), "m-late"));

    await expectStillDeleted(id, m);
    expect(await repo.getTurn(id, "t-late")).toMatchObject({
      status: "failed",
      stopReason: "session_deleted",
    });
  });

  test("a launch whose session is deleted while the sandbox starts", async () => {
    const id = await seed();
    const w = await worker([LAUNCH]);
    await deleteBefore(id, metaWrite("running"));
    const m = mark();

    await w.handleEvent(ev(launchCmd(id)));

    await expectStillDeleted(id, m);
    const rows = await repo.queryEvents(id, 0, { limit: 50 });
    expect(rows.filter((e) => e.type === "turn.completed" || e.type === "turn.failed")).toEqual([]);
  });

  test("a launch that fails after the delete", async () => {
    const id = await seed();
    const w = await worker([
      { initialize: initResult(), newSessionError: { code: -32603, message: "no sandbox" } },
    ]);
    await deleteBefore(id, metaWrite("failed"));
    const m = mark();

    await w.handleEvent(ev(launchCmd(id)));

    await expectStillDeleted(id, m);
  });

  test("a delete whose end of the turn fails is finished by its redelivery and by the catch-up", async () => {
    const id = await seed();
    const first = await worker([LAUNCH_NEVER_ENDS, DETACHED_DONE]);
    await first.handleEvent(ev(launchCmd(id)), { remainingTimeMs: () => 300 });
    const msg = scheduler.scheduled.at(-1);
    if (!msg || msg.sessionId !== id) {
      throw new Error("the launch turn did not detach");
    }
    const deleter = await worker([{ initialize: initResult() }]);
    client.interleave(
      (name, input) =>
        name === "UpdateCommand" && String((input.Key as { SK?: string }).SK).startsWith("TURN#"),
      () => {
        throw Object.assign(new Error("slow down"), { name: "ThrottlingException" });
      },
    );

    const failed = await deleter.handleEvent(ev(deleteCmd(id), "m-del-1"));
    expect(failed.batchItemFailures).toHaveLength(1);
    expect((await repo.getSession(id))?.status).toBe("deleted");
    expect((await repo.getTurn(id, msg.turnId))?.status).toBe("running");

    await deleter.handleEvent(ev(deleteCmd(id), "m-del-2"));
    await first.catchUpOnce(msg);

    expect(await repo.getTurn(id, msg.turnId)).toMatchObject({
      status: "failed",
      stopReason: "session_deleted",
    });
    const events = await repo.queryEvents(id, 0, { limit: 200 });
    expect(events.filter((e) => e.turnId === msg.turnId && e.type === "turn.failed")).toHaveLength(
      1,
    );
    expect((await repo.getSession(id))?.activeTurnId).toBeNull();
  });
});

/**
 * `deleted` is final where it is written (issue kc7awnne): the repository refuses every write of a
 * deleted session's META, ends a turn only once, and starts a turn only on a session that is not
 * deleted. Each case runs twice, on the in-memory fake and on the AWS Emulator's DynamoDB (skipped
 * unless KIRO_REMOTE_EMULATOR_TEST=1, and refused unless AWS_ENDPOINT_URL is a loopback address;
 * see docs/testing.md), so the conditions are proven by the real conditional-write behavior and the
 * fake is only a convenience.
 */

import { randomBytes } from "node:crypto";
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  ConcurrentModificationError,
  isLockedStatus,
  LOCKED_SESSION_STATUSES,
  lockedAgainst,
  OPEN_TURN_STATUSES,
  Repository,
  SESSION_STATUSES,
  type SessionMetaItem,
  sessionPk,
  TURN_STATUSES,
  type TurnItem,
  turnSk,
} from "../src/index.ts";
import { InterleavingClient, MemoryDdb, MemoryS3, sessionItem } from "../src/testing/memory-ddb.ts";
import { emulatorEnabled } from "../src/testing/suites.ts";

const EMULATOR = emulatorEnabled();

interface Backend {
  name: string;
  client: InterleavingClient;
  repo: Repository;
  /** Store a session META as it is (any status). */
  seed(id: string, over?: Record<string, unknown>): Promise<void>;
  /** How many UpdateCommands the client sent so far. */
  updates(): number;
  setup?(): Promise<void>;
  teardown?(): Promise<void>;
}

function memoryBackend(): Backend {
  const ddb = new MemoryDdb();
  const client = new InterleavingClient(ddb);
  let n = 0;
  const repo = new Repository({
    ddb: client as never,
    s3: new MemoryS3() as never,
    tableName: "t",
    bucketName: "b",
    now: () => Date.parse("2026-12-25T10:00:00Z") + n++,
  });
  return {
    name: "in-memory fake",
    client,
    repo,
    async seed(id, over = {}) {
      ddb.put(sessionItem(id, over));
    },
    updates: () => client.log.filter((c) => c.name === "UpdateCommand").length,
  };
}

function emulatorBackend(): Backend {
  const table = `kr-deleted-${randomBytes(4).toString("hex")}`;
  const raw = new DynamoDBClient({});
  const doc = DynamoDBDocumentClient.from(raw);
  const client = new InterleavingClient(doc);
  const repo = new Repository({
    ddb: client as never,
    s3: {} as never,
    tableName: table,
    bucketName: "b",
  });
  return {
    name: "AWS Emulator",
    client,
    repo,
    async seed(id, over = {}) {
      await repo.putSession(sessionItem(id, over) as unknown as SessionMetaItem);
    },
    updates: () => client.log.filter((c) => c.name === "UpdateCommand").length,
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
          ],
          KeySchema: [
            { AttributeName: "PK", KeyType: "HASH" },
            { AttributeName: "SK", KeyType: "RANGE" },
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

const turnRow = (sessionId: string, id: string, over: Partial<TurnItem> = {}) => ({
  PK: sessionPk(sessionId),
  SK: turnSk(id),
  id,
  sessionId,
  prompt: "do it",
  status: "running" as const,
  stopReason: null,
  startedAt: "2026-12-25T10:00:00.000Z",
  endedAt: null,
  metering: null,
  ...over,
});

const backends: Array<[string, () => Backend, boolean]> = [
  ["in-memory fake", memoryBackend, true],
  ["AWS Emulator", emulatorBackend, EMULATOR],
];

describe("the rule, as data", () => {
  test("deleted is locked and nothing is an exit from it", () => {
    expect(LOCKED_SESSION_STATUSES.deleted).toEqual([]);
    expect(isLockedStatus("deleted")).toBe(true);
    for (const status of SESSION_STATUSES.filter((s) => s !== "deleted")) {
      expect(isLockedStatus(status)).toBe(false);
    }
  });

  test("a write is refused from deleted whatever it sets, or sets nothing", () => {
    for (const next of [...SESSION_STATUSES, undefined]) {
      expect(lockedAgainst(next)).toEqual(["deleted"]);
    }
  });

  test("a turn is open while queued or running", () => {
    expect(OPEN_TURN_STATUSES).toEqual(["queued", "running"]);
  });
});

for (const [label, make, enabled] of backends) {
  describe.skipIf(!enabled)(`deleted is final: ${label}`, () => {
    const b = make();
    beforeAll(async () => {
      await b.setup?.();
    });
    afterAll(async () => {
      await b.teardown?.();
    });
    const { repo, client } = b;

    const stored = async (id: string) => (await repo.getSession(id)) as SessionMetaItem;

    describe("a write of a session's META says what it did", () => {
      test("written, no such session, already deleted: three answers, no throw", async () => {
        await b.seed("w-live", { status: "idle" });
        await b.seed("w-gone", { status: "deleted", deletedReason: "external", version: 3 });

        expect(await repo.updateSession("w-live", 0, { status: "running" })).toBe("written");
        expect(await repo.updateSession("w-none", 0, { status: "running" })).toBe("missing");
        expect(await repo.updateSession("w-gone", 3, { status: "idle" })).toBe("deleted");
        expect((await repo.patchSession("w-live", { status: "idle" })).result).toBe("written");
        expect(await repo.patchSession("w-none", { status: "idle" })).toEqual({
          result: "missing",
          before: null,
        });
        const refused = await repo.patchSession("w-gone", { status: "idle" });
        expect(refused.result).toBe("deleted");
        expect(refused.before?.id).toBe("w-gone");
      });

      test("a version that moved is still a conflict, not a deleted session", async () => {
        await b.seed("w-conflict", { status: "idle", version: 2 });
        await expect(repo.updateSession("w-conflict", 1, { status: "running" })).rejects.toThrow(
          ConcurrentModificationError,
        );
      });

      test("a refused write is not tried again", async () => {
        await b.seed("w-once", { status: "deleted" });
        const before = b.updates();
        await repo.patchSession("w-once", { status: "idle" });
        await repo.updateSession("w-once", 0, { status: "idle" });
        // patchSession knows from its read; updateSession asks the table once, and does not retry.
        expect(b.updates() - before).toBe(1);
      });
    });

    describe("from deleted, no write changes anything", () => {
      test.each(SESSION_STATUSES.map((s) => [s]))("a patch to %s", async (status) => {
        const id = `s-${status}`;
        await b.seed(id, { status: "deleted", deletedReason: "external", version: 4 });
        const before = await stored(id);

        const viaPatch = await repo.patchSession(id, { status, activeTurnId: "t-x" });
        const viaUpdate = await repo.updateSession(id, 4, { status, activeTurnId: "t-x" });

        expect(viaPatch.result).toBe("deleted");
        expect(viaUpdate).toBe("deleted");
        expect(await stored(id)).toEqual(before);
      });

      test("a patch with no status (closeAfterQueue, a version bump)", async () => {
        await b.seed("s-nostatus", { status: "deleted", deletedReason: "external", version: 4 });
        const before = await stored("s-nostatus");

        expect((await repo.patchSession("s-nostatus", { closeAfterQueue: true })).result).toBe(
          "deleted",
        );
        expect(await repo.updateSession("s-nostatus", 4, {})).toBe("deleted");

        expect(await stored("s-nostatus")).toEqual(before);
      });

      test("deleted over deleted is harmless and keeps the first reason and time", async () => {
        await b.seed("s-twice", { status: "deleted", deletedReason: "external", version: 4 });
        const before = await stored("s-twice");

        const again = await repo.patchSession("s-twice", { status: "deleted", activeTurnId: null });

        expect(again.result).toBe("deleted");
        expect(await stored("s-twice")).toEqual(before);
        expect((await stored("s-twice")).deletedReason).toBe("external");
      });
    });

    describe("the delete lands between the worker's read and its write", () => {
      test("before the read: the worker finds it deleted and writes nothing", async () => {
        await b.seed("r-before", { status: "running", activeTurnId: "t1" });
        await repo.patchSession("r-before", { status: "deleted", activeTurnId: null });
        const sent = b.updates();

        const late = await repo.patchSession("r-before", { status: "idle", activeTurnId: null });

        expect(late.result).toBe("deleted");
        expect(b.updates()).toBe(sent);
        expect((await stored("r-before")).status).toBe("deleted");
      });

      test("after the read, before the write: the condition refuses the write", async () => {
        await b.seed("r-between", { status: "running", activeTurnId: "t1" });
        // The worker's read is done; the delete is written just before the worker's own update.
        client.interleave(
          (name, input) =>
            name === "UpdateCommand" &&
            (input.Key as { PK?: string }).PK === sessionPk("r-between") &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":status"] === "idle",
          async () => {
            await repo.patchSession("r-between", {
              status: "deleted",
              activeTurnId: null,
              deletedReason: "external",
            });
          },
        );

        const late = await repo.patchSession("r-between", { status: "idle", activeTurnId: null });

        expect(late.result).toBe("deleted");
        const s = await stored("r-between");
        expect(s.status).toBe("deleted");
        expect(s.deletedReason).toBe("external");
        expect(s.activeTurnId).toBeNull();
      });

      test("the same through updateSession: no throw, no retry", async () => {
        await b.seed("r-update", { status: "running", version: 0 });
        client.interleave(
          (name, input) =>
            name === "UpdateCommand" &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":expected"] === 0,
          async () => {
            await repo.updateSession("r-update", 0, { status: "deleted" });
          },
        );

        // The delete took version 0, so a write at 0 loses on the version and on the status; it is
        // told it is deleted, not that it conflicted.
        expect(await repo.updateSession("r-update", 0, { status: "idle" })).toBe("deleted");
        expect((await stored("r-update")).status).toBe("deleted");
      });

      test("two writers at once: whichever lands first, the session ends deleted", async () => {
        for (let i = 0; i < 10; i++) {
          const id = `r-race-${i}`;
          await b.seed(id, { status: "running", activeTurnId: "t1" });
          await Promise.all([
            repo.patchSession(id, { status: "idle", activeTurnId: null }),
            repo.patchSession(id, { status: "deleted", activeTurnId: null }),
            repo.patchSession(id, { status: "running", activeTurnId: "t2" }),
          ]);
          expect((await stored(id)).status).toBe("deleted");
        }
      });
    });

    describe("the delete records the turn it interrupted", () => {
      test("a patch made from the item is made from the version the write checks", async () => {
        await b.seed("i-fn", { status: "running", activeTurnId: "t-run" });
        const res = await repo.patchSession("i-fn", (item) => ({
          status: "deleted",
          activeTurnId: null,
          ...(item.activeTurnId ? { deletedTurnId: item.activeTurnId } : {}),
        }));
        expect(res.result).toBe("written");
        const s = await stored("i-fn");
        expect(s).toMatchObject({ status: "deleted", activeTurnId: null, deletedTurnId: "t-run" });
      });

      test("a second delete, a repeated write, keeps it", async () => {
        await b.seed("i-twice", { status: "running", activeTurnId: "t-run" });
        const del = (item: SessionMetaItem) => ({
          status: "deleted" as const,
          activeTurnId: null,
          ...(item.activeTurnId ? { deletedTurnId: item.activeTurnId } : {}),
        });
        await repo.patchSession("i-twice", del);
        const first = await stored("i-twice");

        expect((await repo.patchSession("i-twice", del)).result).toBe("deleted");

        expect(await stored("i-twice")).toEqual(first);
        expect((await stored("i-twice")).deletedTurnId).toBe("t-run");
      });
    });

    describe("a turn ends once", () => {
      test("the first ending stands: status, reason and time", async () => {
        await b.seed("t-once");
        await repo.putTurn(turnRow("t-once", "a"));

        expect(await repo.finishTurn("t-once", "a", { status: "failed", stopReason: "x" })).toBe(
          "ended",
        );
        const first = await repo.getTurn("t-once", "a");
        expect(first).toMatchObject({ status: "failed", stopReason: "x" });
        expect(first?.endedAt).not.toBeNull();

        expect(
          await repo.finishTurn("t-once", "a", { status: "completed", stopReason: "end_turn" }),
        ).toBe("already_ended");
        expect(await repo.getTurn("t-once", "a")).toEqual(first);
      });

      test.each(TURN_STATUSES.filter((s) => !OPEN_TURN_STATUSES.includes(s)).map((s) => [s]))(
        "a turn that ended %s is not ended again",
        async (status) => {
          await b.seed(`t-${status}`);
          await repo.putTurn(
            turnRow(`t-${status}`, "a", {
              status,
              stopReason: "first",
              endedAt: "2026-12-25T11:00:00.000Z",
            }),
          );

          const res = await repo.finishTurn(`t-${status}`, "a", {
            status: "completed",
            stopReason: "second",
          });

          expect(res).toBe("already_ended");
          expect(await repo.getTurn(`t-${status}`, "a")).toMatchObject({
            status,
            stopReason: "first",
            endedAt: "2026-12-25T11:00:00.000Z",
          });
        },
      );

      test("a queued turn can end, a missing one says so", async () => {
        await b.seed("t-queued");
        await repo.putTurn(turnRow("t-queued", "q", { status: "queued" }));
        expect(await repo.finishTurn("t-queued", "q", { status: "failed", stopReason: null })).toBe(
          "ended",
        );
        expect(
          await repo.finishTurn("t-queued", "nope", { status: "failed", stopReason: null }),
        ).toBe("missing");
      });

      test("two endings at once: one wins and the row keeps it", async () => {
        await b.seed("t-race");
        await repo.putTurn(turnRow("t-race", "a"));

        const [x, y] = await Promise.all([
          repo.finishTurn("t-race", "a", { status: "failed", stopReason: "session_deleted" }),
          repo.finishTurn("t-race", "a", { status: "completed", stopReason: "end_turn" }),
        ]);

        expect([x, y].sort()).toEqual(["already_ended", "ended"]);
        const row = await repo.getTurn("t-race", "a");
        expect(row?.status).toBe(x === "ended" ? "failed" : "completed");
      });
    });

    describe("a turn starts only on a session that is not deleted", () => {
      test("a live session takes the row", async () => {
        await b.seed("p-live", { status: "idle" });
        expect(await repo.putTurn(turnRow("p-live", "a"))).toBe("written");
        expect((await repo.getTurn("p-live", "a"))?.status).toBe("running");
      });

      test("a deleted session says so, and the row it was given never reads running", async () => {
        await b.seed("p-gone", { status: "deleted" });
        expect(await repo.putTurn(turnRow("p-gone", "a"))).toBe("deleted");
        expect(await repo.getTurn("p-gone", "a")).toMatchObject({
          status: "failed",
          stopReason: "session_deleted",
        });
      });

      test("a session deleted outside kiro-remote says why", async () => {
        await b.seed("p-ext", { status: "deleted", deletedReason: "external" });
        expect(await repo.putTurn(turnRow("p-ext", "a"))).toBe("deleted");
        expect((await repo.getTurn("p-ext", "a"))?.stopReason).toBe("session_deleted_externally");
      });

      test("the delete lands between the row and the check of the session: the row is ended", async () => {
        await b.seed("p-race", { status: "idle" });
        client.interleave(
          (name, input) =>
            name === "GetCommand" && (input.Key as { PK?: string }).PK === sessionPk("p-race"),
          async () => {
            await repo.patchSession("p-race", { status: "deleted", activeTurnId: null });
          },
        );
        expect(await repo.putTurn(turnRow("p-race", "a"))).toBe("deleted");
        expect((await repo.getTurn("p-race", "a"))?.status).toBe("failed");
      });

      test("a turn row without a session META is written as before", async () => {
        expect(await repo.putTurn(turnRow("p-orphan", "a"))).toBe("written");
        expect((await repo.getTurn("p-orphan", "a"))?.status).toBe("running");
      });
    });
  });
}

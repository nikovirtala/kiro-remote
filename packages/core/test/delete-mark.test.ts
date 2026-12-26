/**
 * The mark of an accepted delete, and the last turn (issue z3gtkdsy, ADR tdqj4fjt): the repository
 * writes `deleteRequestedAt` once and never changes it, refuses a write that gives a marked session
 * an `activeTurnId` (`deleting`), and writes `lastTurnId` with every `activeTurnId` that has a
 * value. Each case runs twice, on the in-memory fake and on the AWS Emulator's DynamoDB (skipped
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
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { LOCKED_SESSION_STATUSES, Repository, type SessionMetaItem } from "../src/index.ts";
import { InterleavingClient, MemoryDdb, MemoryS3, sessionItem } from "../src/testing/memory-ddb.ts";

const EMULATOR = process.env.KIRO_REMOTE_EMULATOR_TEST === "1";
/** The clock of the repository under test: one tick of a second for each call that reads it. */
const T0 = Date.parse("2026-12-26T10:00:00Z");
const iso = (n: number) => new Date(T0 + n * 1000).toISOString();

interface Backend {
  name: string;
  client: InterleavingClient;
  repo: Repository;
  /** Store a session META as it is (an id of its own, any status). */
  seed(id: string, over?: Record<string, unknown>): Promise<void>;
  /** The UpdateCommands the client sent so far. */
  updates(): Array<Record<string, unknown>>;
  setup?(): Promise<void>;
  teardown?(): Promise<void>;
}

function memoryBackend(): Backend {
  const ddb = new MemoryDdb();
  const client = new InterleavingClient(ddb);
  let tick = 0;
  const repo = new Repository({
    ddb: client as never,
    s3: new MemoryS3() as never,
    tableName: "t",
    bucketName: "b",
    now: () => T0 + tick++ * 1000,
  });
  return {
    name: "in-memory fake",
    client,
    repo,
    async seed(id, over = {}) {
      ddb.put(sessionItem(id, over));
    },
    updates: () => client.log.filter((c) => c.name === "UpdateCommand").map((c) => c.input),
  };
}

function emulatorBackend(): Backend {
  const table = `kr-mark-${randomBytes(4).toString("hex")}`;
  const raw = new DynamoDBClient({});
  const doc = DynamoDBDocumentClient.from(raw);
  const client = new InterleavingClient(doc);
  let tick = 0;
  const repo = new Repository({
    ddb: client as never,
    s3: {} as never,
    tableName: table,
    bucketName: "b",
    now: () => T0 + tick++ * 1000,
  });
  return {
    name: "AWS Emulator",
    client,
    repo,
    async seed(id, over = {}) {
      // As it is, also with fields that only the repository writes: a record from before, or marked.
      await doc.send(new PutCommand({ TableName: table, Item: sessionItem(id, over) }));
    },
    updates: () => client.log.filter((c) => c.name === "UpdateCommand").map((c) => c.input),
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

const backends: Array<[string, () => Backend, boolean]> = [
  ["in-memory fake", memoryBackend, true],
  ["AWS Emulator", emulatorBackend, EMULATOR],
];

/** The META write of a patch that starts a turn (the UpdateItem that sets `:activeTurnId`). */
const startsTurn = (name: string, input: Record<string, unknown>) =>
  name === "UpdateCommand" &&
  (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":activeTurnId"] !==
    undefined &&
  (input.ExpressionAttributeValues as Record<string, unknown>)[":activeTurnId"] !== null;

describe("the mark is part of the session's own rules", () => {
  test("it is a time beside the status: no status is added and `deleted` stays the one lock", () => {
    expect(Object.keys(LOCKED_SESSION_STATUSES)).toEqual(["deleted"]);
  });
});

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(`the mark and the last turn, on the ${name}`, () => {
    const b = make();
    let n = 0;
    const fresh = async (over: Record<string, unknown> = {}) => {
      const id = `SMARK${++n}`;
      await b.seed(id, over);
      return id;
    };

    beforeAll(async () => {
      await b.setup?.();
    });
    afterAll(async () => {
      await b.teardown?.();
    });

    /* ------------------------------ the mark ------------------------------ */

    describe("markDeleteRequested", () => {
      test("writes the time once, says so, and leaves the version and the rest alone", async () => {
        const id = await fresh({ version: 4 });
        const before = await b.repo.getSession(id);
        expect(before?.deleteRequestedAt).toBeUndefined();

        const mark = await b.repo.markDeleteRequested(id);

        expect(mark.result).toBe("written");
        expect(mark.deleteRequestedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
        const after = await b.repo.getSession(id);
        expect(after?.deleteRequestedAt).toBe(mark.deleteRequestedAt);
        // Nothing else changed: not the status, the version, nor the time of the last update.
        expect({ ...after, deleteRequestedAt: undefined }).toEqual({
          ...before,
          deleteRequestedAt: undefined,
        });
      });

      test("a second mark leaves the first time and answers it", async () => {
        const id = await fresh();
        const first = await b.repo.markDeleteRequested(id);
        const second = await b.repo.markDeleteRequested(id);
        const third = await b.repo.markDeleteRequested(id);

        expect(first.result).toBe("written");
        expect(second).toEqual({ result: "already", deleteRequestedAt: first.deleteRequestedAt });
        expect(third).toEqual({ result: "already", deleteRequestedAt: first.deleteRequestedAt });
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBe(first.deleteRequestedAt);
      });

      test("marks a session in every status that is not locked", async () => {
        for (const status of ["provisioning", "running", "idle", "awaiting_permission", "failed"]) {
          const id = await fresh({ status });
          expect((await b.repo.markDeleteRequested(id)).result).toBe("written");
          expect((await b.repo.getSession(id))?.status).toBe(status);
        }
      });

      test("a deleted session refuses it and is not changed", async () => {
        const id = await fresh({ status: "deleted" });
        const before = await b.repo.getSession(id);

        const mark = await b.repo.markDeleteRequested(id);

        expect(mark).toEqual({ result: "deleted", deleteRequestedAt: null });
        expect(await b.repo.getSession(id)).toEqual(before);
      });

      test("a session that was marked and is deleted now says deleted, with the time it holds", async () => {
        const id = await fresh();
        const first = await b.repo.markDeleteRequested(id);
        await b.repo.patchSession(id, { status: "deleted", activeTurnId: null });

        const again = await b.repo.markDeleteRequested(id);

        expect(again).toEqual({ result: "deleted", deleteRequestedAt: first.deleteRequestedAt });
      });

      test("a session that is not there answers missing and is not created", async () => {
        const mark = await b.repo.markDeleteRequested("SNOSUCH");

        expect(mark).toEqual({ result: "missing", deleteRequestedAt: null });
        expect(await b.repo.getSession("SNOSUCH")).toBeNull();
      });

      test("is read with the session, in one consistent read", async () => {
        const id = await fresh();
        const { deleteRequestedAt } = await b.repo.markDeleteRequested(id);

        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBe(deleteRequestedAt);
      });
    });

    describe("no write changes or clears the mark", () => {
      test("a patch that carries it throws, whoever builds it, and writes nothing", async () => {
        const id = await fresh();
        const { deleteRequestedAt } = await b.repo.markDeleteRequested(id);
        const before = await b.repo.getSession(id);
        const sent = b.updates().length;
        const carrying = { deleteRequestedAt: "2030-01-01T00:00:00.000Z" };

        // @ts-expect-error a patch cannot carry the mark: by type
        await expect(b.repo.updateSession(id, 0, carrying)).rejects.toThrow(/deleteRequestedAt/);
        // @ts-expect-error by type
        await expect(b.repo.patchSession(id, carrying)).rejects.toThrow(/deleteRequestedAt/);
        // @ts-expect-error by type, also when it comes from the item the patch is based on
        await expect(b.repo.patchSession(id, () => carrying)).rejects.toThrow(/deleteRequestedAt/);
        // @ts-expect-error by type, also when it is a clear
        await expect(b.repo.patchSession(id, { deleteRequestedAt: undefined })).rejects.toThrow(
          /deleteRequestedAt/,
        );

        expect(b.updates().length).toBe(sent);
        expect(await b.repo.getSession(id)).toEqual(before);
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBe(deleteRequestedAt);
      });

      test("a patch cannot carry lastTurnId either: only the repository writes it", async () => {
        const id = await fresh();
        // @ts-expect-error by type
        await expect(b.repo.patchSession(id, { lastTurnId: "t-x" })).rejects.toThrow(/lastTurnId/);
        expect((await b.repo.getSession(id))?.lastTurnId).toBeUndefined();
      });

      test("a new session cannot be created with either field", async () => {
        const item = sessionItem("SNEW1") as unknown as SessionMetaItem;
        await expect(
          b.repo.putSession({ ...item, deleteRequestedAt: iso(0) } as never),
        ).rejects.toThrow(/deleteRequestedAt/);
        await expect(b.repo.putSession({ ...item, lastTurnId: "t-0" } as never)).rejects.toThrow(
          /lastTurnId/,
        );
        expect(await b.repo.getSession("SNEW1")).toBeNull();
      });

      test("every other write of a marked session leaves it as it is", async () => {
        const id = await fresh({ status: "idle" });
        const { deleteRequestedAt } = await b.repo.markDeleteRequested(id);

        await b.repo.patchSession(id, { status: "running", activeTurnId: null });
        await b.repo.patchSession(id, { closeAfterQueue: true });
        await b.repo.patchSession(id, { title: "renamed" });
        await b.repo.patchSession(id, { status: "deleted", activeTurnId: null });

        const after = await b.repo.getSession(id);
        expect(after).toMatchObject({ status: "deleted", title: "renamed" });
        expect(after?.deleteRequestedAt).toBe(deleteRequestedAt);
      });
    });

    /* --------------------------- no turn starts --------------------------- */

    describe("a write that gives a marked session an active turn", () => {
      test("through updateSession answers `deleting`, throws nothing and writes nothing", async () => {
        const id = await fresh({ status: "idle", version: 3 });
        await b.repo.markDeleteRequested(id);
        const before = await b.repo.getSession(id);

        const write = await b.repo.updateSession(id, 3, { status: "running", activeTurnId: "t-1" });

        expect(write).toBe("deleting");
        expect(await b.repo.getSession(id)).toEqual(before);
      });

      test("is refused whatever else the patch holds, with or without the status", async () => {
        const id = await fresh({ status: "idle", version: 0 });
        await b.repo.markDeleteRequested(id);
        const before = await b.repo.getSession(id);

        expect(await b.repo.updateSession(id, 0, { activeTurnId: "t-1" })).toBe("deleting");
        expect(
          await b.repo.updateSession(id, 0, { activeTurnId: "t-1", kiroSessionId: "k-2" }),
        ).toBe("deleting");
        expect(await b.repo.getSession(id)).toEqual(before);
      });

      test("is refused for the mark though the version it holds is stale", async () => {
        const id = await fresh({ status: "idle", version: 5 });
        await b.repo.markDeleteRequested(id);

        expect(await b.repo.updateSession(id, 1, { activeTurnId: "t-1" })).toBe("deleting");
      });

      test("through patchSession answers `deleting` with the item it read, and writes nothing", async () => {
        const id = await fresh({ status: "idle" });
        await b.repo.markDeleteRequested(id);
        const before = await b.repo.getSession(id);
        const sent = b.updates().length;

        const patch = await b.repo.patchSession(id, { status: "running", activeTurnId: "t-1" });

        expect(patch.result).toBe("deleting");
        expect(patch.before).toEqual(before);
        expect(await b.repo.getSession(id)).toEqual(before);
        // Read before the write: no attempt is made, and none is retried.
        expect(b.updates().length).toBe(sent);
      });

      test("through patchSession, when the mark lands between its read and its write", async () => {
        const id = await fresh({ status: "idle" });
        // The mark of another writer lands just before this write: the read saw no mark.
        b.client.interleave(startsTurn, async () => {
          await b.repo.markDeleteRequested(id);
        });
        const sent = b.updates().length;

        const patch = await b.repo.patchSession(id, { status: "running", activeTurnId: "t-1" });

        expect(patch.result).toBe("deleting");
        expect(patch.before?.deleteRequestedAt).toBeUndefined();
        const after = await b.repo.getSession(id);
        expect(after).toMatchObject({ status: "idle", activeTurnId: null });
        expect(after?.lastTurnId).toBeUndefined();
        expect(after?.deleteRequestedAt).toBeDefined();
        // The mark's write and the one refused write: no retry of a refusal.
        expect(b.updates().length).toBe(sent + 2);
      });

      test("through updateSession, when the mark lands after the caller's read", async () => {
        const id = await fresh({ status: "idle", version: 0 });
        b.client.interleave(startsTurn, async () => {
          await b.repo.markDeleteRequested(id);
        });

        const write = await b.repo.updateSession(id, 0, { status: "running", activeTurnId: "t-1" });

        expect(write).toBe("deleting");
        expect(await b.repo.getSession(id)).toMatchObject({ status: "idle", activeTurnId: null });
      });

      test("on a deleted session answers `deleted`, which wins over `deleting`", async () => {
        const id = await fresh({ status: "idle" });
        await b.repo.markDeleteRequested(id);
        await b.repo.patchSession(id, { status: "deleted", activeTurnId: null });

        expect((await b.repo.patchSession(id, { activeTurnId: "t-1" })).result).toBe("deleted");
        expect(await b.repo.updateSession(id, 1, { activeTurnId: "t-1" })).toBe("deleted");
      });

      test("is refused once and says so to the caller that races the mark, never as a conflict", async () => {
        const id = await fresh({ status: "idle" });
        b.client.interleave(startsTurn, async () => {
          // A writer of another field bumps the version and the mark lands, both before the write.
          await b.repo.patchSession(id, { closeAfterQueue: true });
          await b.repo.markDeleteRequested(id);
        });

        const patch = await b.repo.patchSession(id, { status: "running", activeTurnId: "t-1" });

        expect(patch.result).toBe("deleting");
        expect((await b.repo.getSession(id))?.closeAfterQueue).toBe(true);
      });
    });

    describe("a write that does not start a turn passes on a marked session", () => {
      test("one that clears activeTurnId writes, and lastTurnId stays", async () => {
        const id = await fresh({ status: "idle" });
        expect(
          (await b.repo.patchSession(id, { status: "running", activeTurnId: "t-1" })).result,
        ).toBe("written");
        await b.repo.markDeleteRequested(id);

        const patch = await b.repo.patchSession(id, { status: "idle", activeTurnId: null });

        expect(patch.result).toBe("written");
        expect(await b.repo.getSession(id)).toMatchObject({
          status: "idle",
          activeTurnId: null,
          lastTurnId: "t-1",
        });
      });

      test("updateSession with a clear passes with the version it holds", async () => {
        const id = await fresh({ status: "running", activeTurnId: "t-1", version: 2 });
        await b.repo.markDeleteRequested(id);

        expect(await b.repo.updateSession(id, 2, { status: "idle", activeTurnId: null })).toBe(
          "written",
        );
        expect((await b.repo.getSession(id))?.version).toBe(3);
      });

      test("the Kiro session's id alone is stored, as a launch whose turn was refused does", async () => {
        const id = await fresh({ status: "provisioning", kiroSessionId: null });
        await b.repo.markDeleteRequested(id);

        const patch = await b.repo.patchSession(id, { kiroSessionId: "k-new" });

        expect(patch.result).toBe("written");
        expect(await b.repo.getSession(id)).toMatchObject({
          kiroSessionId: "k-new",
          status: "provisioning",
          activeTurnId: null,
        });
      });

      test("a status write and a version bump pass", async () => {
        const id = await fresh({ status: "idle", version: 0 });
        await b.repo.markDeleteRequested(id);

        expect(await b.repo.updateSession(id, 0, { status: "failed" })).toBe("written");
        expect(await b.repo.updateSession(id, 1, {})).toBe("written");
      });
    });

    describe("the mark and a write of another field at the same time", () => {
      test("the mark first, then a status write: neither is lost", async () => {
        const id = await fresh({ status: "idle" });
        const mark = await b.repo.markDeleteRequested(id);

        const patch = await b.repo.patchSession(id, { status: "running", activeTurnId: null });

        expect(patch.result).toBe("written");
        const after = await b.repo.getSession(id);
        expect(after?.status).toBe("running");
        expect(after?.deleteRequestedAt).toBe(mark.deleteRequestedAt);
      });

      test("a status write first, then the mark: neither is lost", async () => {
        const id = await fresh({ status: "idle" });
        await b.repo.patchSession(id, { status: "running", activeTurnId: null });

        const mark = await b.repo.markDeleteRequested(id);

        expect(mark.result).toBe("written");
        expect(await b.repo.getSession(id)).toMatchObject({
          status: "running",
          deleteRequestedAt: mark.deleteRequestedAt,
        });
      });

      test("a status write lands between the mark's start and its write: the mark is not lost to the version", async () => {
        const id = await fresh({ status: "idle" });
        let landed = 0;
        b.client.interleave(
          (cmd, input) =>
            cmd === "UpdateCommand" &&
            String(input.UpdateExpression).startsWith("SET #deleteRequestedAt"),
          async () => {
            landed = b.updates().length;
            await b.repo.patchSession(id, { status: "running", activeTurnId: null });
          },
        );

        const mark = await b.repo.markDeleteRequested(id);

        expect(mark.result).toBe("written");
        expect(landed).toBeGreaterThan(0);
        expect(await b.repo.getSession(id)).toMatchObject({
          status: "running",
          deleteRequestedAt: mark.deleteRequestedAt,
        });
      });

      test("the mark lands between a worker's read and its status write: the worker's write is not lost and does not retry", async () => {
        const id = await fresh({ status: "running", activeTurnId: "t-1" });
        b.client.interleave(
          (cmd, input) =>
            cmd === "UpdateCommand" &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":status"] === "idle",
          async () => {
            await b.repo.markDeleteRequested(id);
          },
        );
        const sent = b.updates().length;

        const patch = await b.repo.patchSession(id, { status: "idle", activeTurnId: null });

        expect(patch.result).toBe("written");
        expect(await b.repo.getSession(id)).toMatchObject({ status: "idle", activeTurnId: null });
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeDefined();
        // The mark's write and the worker's one write: the mark moves no version.
        expect(b.updates().length).toBe(sent + 2);
      });
    });

    /* ---------------------------- the last turn ---------------------------- */

    describe("lastTurnId", () => {
      test("is written in the write that gives activeTurnId a value, and stays when the turn ends", async () => {
        const id = await fresh({ status: "idle" });

        await b.repo.patchSession(id, { status: "running", activeTurnId: "t-1" });
        expect(await b.repo.getSession(id)).toMatchObject({
          activeTurnId: "t-1",
          lastTurnId: "t-1",
        });

        await b.repo.patchSession(id, { status: "idle", activeTurnId: null });
        expect(await b.repo.getSession(id)).toMatchObject({
          activeTurnId: null,
          lastTurnId: "t-1",
        });

        await b.repo.patchSession(id, { status: "running", activeTurnId: "t-2" });
        expect(await b.repo.getSession(id)).toMatchObject({
          activeTurnId: "t-2",
          lastTurnId: "t-2",
        });
      });

      test("is written by updateSession too, in the same UpdateItem", async () => {
        const id = await fresh({ status: "idle", version: 0 });
        const sent = b.updates().length;

        expect(await b.repo.updateSession(id, 0, { status: "running", activeTurnId: "t-1" })).toBe(
          "written",
        );

        expect(b.updates().length).toBe(sent + 1);
        expect((await b.repo.getSession(id))?.lastTurnId).toBe("t-1");
      });

      test("a write that does not give activeTurnId a value leaves it as it is", async () => {
        const id = await fresh({ status: "running", activeTurnId: "t-9", lastTurnId: "t-9" });

        await b.repo.patchSession(id, { status: "awaiting_permission" });
        await b.repo.patchSession(id, { closeAfterQueue: true });
        await b.repo.patchSession(id, { status: "failed", activeTurnId: null });

        expect((await b.repo.getSession(id))?.lastTurnId).toBe("t-9");
      });

      test("a record from before it has none, until a turn starts", async () => {
        const id = await fresh({ status: "idle" });
        expect((await b.repo.getSession(id))?.lastTurnId).toBeUndefined();

        await b.repo.patchSession(id, { status: "idle", activeTurnId: null });
        expect((await b.repo.getSession(id))?.lastTurnId).toBeUndefined();

        await b.repo.patchSession(id, { status: "running", activeTurnId: "t-1" });
        expect((await b.repo.getSession(id))?.lastTurnId).toBe("t-1");
      });

      test("a session created with an active turn has it as its last", async () => {
        const item = sessionItem("SNEW2", { status: "running", activeTurnId: "t-0" });
        await b.repo.putSession(item as unknown as SessionMetaItem);

        expect(await b.repo.getSession("SNEW2")).toMatchObject({
          activeTurnId: "t-0",
          lastTurnId: "t-0",
        });
      });
    });

    describe("a session without a mark behaves as before", () => {
      test("a turn starts, and ends, and the write is one UpdateItem each", async () => {
        const id = await fresh({ status: "idle", version: 0 });
        const sent = b.updates().length;

        expect(await b.repo.updateSession(id, 0, { status: "running", activeTurnId: "t-1" })).toBe(
          "written",
        );
        expect(await b.repo.updateSession(id, 1, { status: "idle", activeTurnId: null })).toBe(
          "written",
        );

        expect(b.updates().length).toBe(sent + 2);
        expect(await b.repo.getSession(id)).toMatchObject({
          status: "idle",
          activeTurnId: null,
          version: 2,
        });
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeUndefined();
      });

      test("a stale version is still a conflict", async () => {
        const id = await fresh({ status: "idle", version: 4 });

        await expect(b.repo.updateSession(id, 1, { activeTurnId: "t-1" })).rejects.toThrow(
          /concurrent modification/,
        );
      });
    });
  });
}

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
import { emulatorEnabled } from "../src/testing/suites.ts";

const EMULATOR = emulatorEnabled();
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

      test("a session that was marked and is deleted now says already, with the time it holds", async () => {
        const id = await fresh();
        const first = await b.repo.markDeleteRequested(id);
        await b.repo.patchSession(id, { status: "deleted", activeTurnId: null });

        const again = await b.repo.markDeleteRequested(id);

        // A marked session is closed whatever else is true of it (task 1.5): the mark is told first.
        expect(again).toEqual({ result: "already", deleteRequestedAt: first.deleteRequestedAt });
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

    describe("markDeleteRequested for an automatic close (task 1.5)", () => {
      const close = (afterTurnId?: string) => ({ afterTurnId });

      test("an idle session whose last turn is the one named is marked", async () => {
        const id = await fresh({ status: "idle", lastTurnId: "T5" });

        const mark = await b.repo.markDeleteRequested(id, close("T5"));

        expect(mark.result).toBe("written");
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBe(mark.deleteRequestedAt);
      });

      test("the conditions are part of the write, not a read before it", async () => {
        const id = await fresh({ status: "idle", lastTurnId: "T5" });
        const sent = b.updates().length;

        await b.repo.markDeleteRequested(id, close("T5"));

        const [update, ...more] = b.updates().slice(sent);
        expect(more).toEqual([]);
        expect(String(update?.ConditionExpression)).toMatch(/#status IN \(/);
        expect(String(update?.ConditionExpression)).toMatch(
          /\(attribute_not_exists\(#lastTurnId\) OR #lastTurnId = :afterTurnId\)/,
        );
        expect(String(update?.ConditionExpression)).toMatch(
          /attribute_not_exists\(#deleteRequestedAt\)/,
        );
      });

      test("a session that is not idle is refused as not_idle, with its status, and not marked", async () => {
        for (const status of ["running", "provisioning", "awaiting_permission"] as const) {
          const id = await fresh({ status, activeTurnId: "T5", lastTurnId: "T5" });

          const mark = await b.repo.markDeleteRequested(id, close("T5"));

          expect(mark).toEqual({ result: "not_idle", deleteRequestedAt: null, status });
          expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeUndefined();
        }
      });

      test("a session that failed (no turn can run in it) may be closed", async () => {
        const id = await fresh({ status: "failed", lastTurnId: "T5" });

        expect((await b.repo.markDeleteRequested(id, close("T5"))).result).toBe("written");
      });

      test("a later turn is refused as later_turn, with the last turn, and not marked", async () => {
        const id = await fresh({ status: "idle", lastTurnId: "T6" });

        const mark = await b.repo.markDeleteRequested(id, close("T5"));

        expect(mark).toEqual({ result: "later_turn", deleteRequestedAt: null, lastTurnId: "T6" });
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeUndefined();
      });

      test("a close that names no turn matches whatever the last turn is", async () => {
        const withTurn = await fresh({ status: "idle", lastTurnId: "T6" });
        const without = await fresh({ status: "idle" });

        expect((await b.repo.markDeleteRequested(withTurn, close())).result).toBe("written");
        expect((await b.repo.markDeleteRequested(without, close())).result).toBe("written");
      });

      test("a record without lastTurnId matches a close that names a turn, until a turn starts", async () => {
        const id = await fresh({ status: "idle" });
        const later = await fresh({ status: "idle" });

        // It has not recorded a turn that began since: design 5.4.
        expect((await b.repo.markDeleteRequested(id, close("T5"))).result).toBe("written");
        // A turn that starts after the decision writes lastTurnId, and then it must be the named one.
        await b.repo.patchSession(later, { status: "running", activeTurnId: "T6" });
        await b.repo.patchSession(later, { status: "idle", activeTurnId: null });
        expect(await b.repo.markDeleteRequested(later, close("T5"))).toEqual({
          result: "later_turn",
          deleteRequestedAt: null,
          lastTurnId: "T6",
        });
      });

      test("the reasons are told in order: marked, deleted, not idle, later turn", async () => {
        // Marked and running and a later turn: marked.
        const a = await fresh({ status: "running", lastTurnId: "T9" });
        const first = await b.repo.markDeleteRequested(a);
        expect(await b.repo.markDeleteRequested(a, close("T5"))).toEqual({
          result: "already",
          deleteRequestedAt: first.deleteRequestedAt,
        });
        // Deleted (not marked), and a later turn: deleted.
        const d = await fresh({ status: "deleted", lastTurnId: "T9" });
        expect((await b.repo.markDeleteRequested(d, close("T5"))).result).toBe("deleted");
        // Running, and a later turn: not idle.
        const r = await fresh({ status: "running", lastTurnId: "T9" });
        expect((await b.repo.markDeleteRequested(r, close("T5"))).result).toBe("not_idle");
        // Idle and a later turn: later turn.
        const l = await fresh({ status: "idle", lastTurnId: "T9" });
        expect((await b.repo.markDeleteRequested(l, close("T5"))).result).toBe("later_turn");
        // A session that is not there.
        expect((await b.repo.markDeleteRequested("SNOSUCH", close("T5"))).result).toBe("missing");
      });

      test("a call without conditions marks a running session, as before", async () => {
        const id = await fresh({ status: "running", activeTurnId: "T5", lastTurnId: "T5" });

        expect((await b.repo.markDeleteRequested(id)).result).toBe("written");
      });

      test("a turn that starts just before the write is seen by it, and one after it is refused", async () => {
        const id = await fresh({ status: "idle", lastTurnId: "T5" });
        // A prompt starts T6 between the caller's look and the mark's write.
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":at"] !== undefined,
          async () => {
            await b.repo.patchSession(id, { status: "running", activeTurnId: "T6" });
          },
        );

        const mark = await b.repo.markDeleteRequested(id, close("T5"));

        expect(mark.result).toBe("not_idle");
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeUndefined();
        // And once marked, no turn starts.
        const marked = await fresh({ status: "idle", lastTurnId: "T5" });
        await b.repo.markDeleteRequested(marked, close("T5"));
        expect(
          (await b.repo.patchSession(marked, { status: "running", activeTurnId: "T6" })).result,
        ).toBe("deleting");
      });

      test("a refusal whose reason is gone when it is looked for is written again", async () => {
        const id = await fresh({ status: "running", activeTurnId: "T5", lastTurnId: "T5" });
        // The turn ends between the refused write and the read that tells why.
        let reads = 0;
        b.client.interleave(
          (n, input) =>
            n === "GetCommand" && (input.Key as { SK?: string }).SK === "META" && ++reads === 1,
          async () => {
            await b.repo.patchSession(id, { status: "idle", activeTurnId: null });
          },
        );

        const mark = await b.repo.markDeleteRequested(id, close("T5"));

        expect(mark.result).toBe("written");
      });

      test("a refusal whose reason is gone is written again also for a record without lastTurnId", async () => {
        const id = await fresh({ status: "running", activeTurnId: "T5" });
        let reads = 0;
        b.client.interleave(
          (n, input) =>
            n === "GetCommand" && (input.Key as { SK?: string }).SK === "META" && ++reads === 1,
          async () => {
            await b.repo.patchSession(id, { status: "idle", activeTurnId: null });
          },
        );

        // `lastTurnId` is not on the record, so it matches whatever turn is named.
        expect((await b.repo.markDeleteRequested(id, close("T5"))).result).toBe("written");
      });

      test("an error is thrown, not answered as a refusal, and the session is not marked", async () => {
        const id = await fresh({ status: "idle", lastTurnId: "T5" });
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":at"] !== undefined,
          () => {
            throw new Error("the table is not answering");
          },
        );

        await expect(b.repo.markDeleteRequested(id, close("T5"))).rejects.toThrow("not answering");
        expect((await b.repo.getSession(id))?.deleteRequestedAt).toBeUndefined();
      });
    });

    describe("markCloseOwed (task 1.5)", () => {
      test("sets the flag on the item, without a version check and without touching the version", async () => {
        const id = await fresh({ status: "running", activeTurnId: "T5", version: 7 });

        const owed = await b.repo.markCloseOwed(id, { whileStatus: "running" });

        expect(owed).toBe("written");
        expect(await b.repo.getSession(id)).toMatchObject({ closeAfterQueue: true, version: 7 });
      });

      test("a marked session is told, and nothing is written", async () => {
        const id = await fresh({ status: "running", activeTurnId: "T5" });
        await b.repo.markDeleteRequested(id);

        expect(await b.repo.markCloseOwed(id, { whileStatus: "running" })).toBe("marked");
        expect(await b.repo.markCloseOwed(id)).toBe("marked");
        expect((await b.repo.getSession(id))?.closeAfterQueue).toBeUndefined();
      });

      test("the mark is seen when it lands after the caller's look, because it is a condition", async () => {
        const id = await fresh({ status: "running", activeTurnId: "T5" });
        b.client.interleave(
          (n, input) =>
            n === "UpdateCommand" &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[":owed"] === true,
          async () => {
            await b.repo.markDeleteRequested(id);
          },
        );

        expect(await b.repo.markCloseOwed(id, { whileStatus: "running" })).toBe("marked");
        expect((await b.repo.getSession(id))?.closeAfterQueue).toBeUndefined();
      });

      test("a session that is no longer in the status the caller saw is told as moved", async () => {
        const id = await fresh({ status: "idle", lastTurnId: "T5" });

        expect(await b.repo.markCloseOwed(id, { whileStatus: "running" })).toBe("moved");
        expect((await b.repo.getSession(id))?.closeAfterQueue).toBeUndefined();
      });

      test("the turn the close was decided after is written with the flag, and a second close keeps the first", async () => {
        const id = await fresh({ status: "running", activeTurnId: "T7" });
        const sent = b.updates().length;

        expect(await b.repo.markCloseOwed(id, { whileStatus: "running", sinceTurnId: "T5" })).toBe(
          "written",
        );
        // One write holds both.
        expect(b.updates().slice(sent)).toHaveLength(1);
        expect(await b.repo.getSession(id)).toMatchObject({
          closeAfterQueue: true,
          closeAfterTurnId: "T5",
        });

        expect(await b.repo.markCloseOwed(id, { whileStatus: "running", sinceTurnId: "T6" })).toBe(
          "written",
        );
        expect((await b.repo.getSession(id))?.closeAfterTurnId).toBe("T5");
      });

      test("a flag without a turn (from before) gets the turn of the next close", async () => {
        const id = await fresh({ status: "running", activeTurnId: "T7", closeAfterQueue: true });

        await b.repo.markCloseOwed(id, { sinceTurnId: "T6" });

        expect((await b.repo.getSession(id))?.closeAfterTurnId).toBe("T6");
      });

      test("takeOwedClose clears the flag and the turn together, and says what they held", async () => {
        const id = await fresh({
          status: "idle",
          closeAfterQueue: true,
          closeAfterTurnId: "T5",
          version: 3,
        });

        expect(await b.repo.takeOwedClose(id)).toEqual({
          result: "written",
          wasOwed: true,
          sinceTurnId: "T5",
        });
        const after = await b.repo.getSession(id);
        expect(after?.closeAfterQueue).toBe(false);
        expect(after).not.toHaveProperty("closeAfterTurnId");
        expect(after?.version).toBe(3);
        // Taken once: the second finds nothing owed.
        expect(await b.repo.takeOwedClose(id)).toEqual({ result: "written", wasOwed: false });
      });

      test("takeOwedClose of a flag from before has no turn, of a deleted session and of a missing one refuses", async () => {
        const old = await fresh({ status: "idle", closeAfterQueue: true });
        const deleted = await fresh({ status: "deleted", closeAfterQueue: true });

        expect(await b.repo.takeOwedClose(old)).toEqual({ result: "written", wasOwed: true });
        expect(await b.repo.takeOwedClose(deleted)).toEqual({ result: "deleted", wasOwed: false });
        expect((await b.repo.getSession(deleted))?.closeAfterQueue).toBe(true);
        expect(await b.repo.takeOwedClose("SNOSUCH")).toEqual({
          result: "missing",
          wasOwed: false,
        });
        expect(await b.repo.getSession("SNOSUCH")).toBeNull();
      });

      test("no patch carries the turn: the repository writes it itself", async () => {
        const id = await fresh({ status: "idle" });

        // @ts-expect-error by type
        await expect(b.repo.patchSession(id, { closeAfterTurnId: "T5" })).rejects.toThrow(
          /closeAfterTurnId/,
        );
      });

      test("a deleted session and a missing one take nothing", async () => {
        const id = await fresh({ status: "deleted" });

        expect(await b.repo.markCloseOwed(id)).toBe("deleted");
        expect(await b.repo.markCloseOwed("SNOSUCH")).toBe("missing");
        expect(await b.repo.getSession("SNOSUCH")).toBeNull();
      });

      test("without a status to wait for, a session in any status takes it", async () => {
        const id = await fresh({ status: "idle" });

        expect(await b.repo.markCloseOwed(id)).toBe("written");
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

/**
 * What a turn's row says about its prompt (issues 0yf65jvh and 77fyvpsa). A turn row is written
 * `not_sent`; the worker writes `sending`, with the turn's place in Kiro's history, right before it
 * sends the prompt. The two writes that decide whether the prompt may still be sent are conditions
 * of the repository's own writes, so that of a worker that marks the row and a worker that ends it
 * as never sent, the one whose write comes first stands: `markPromptSending` is refused for a row
 * that has ended, and `endUnsentTurn` is refused for a row that does not say `not_sent`.
 *
 * Each case runs on the in-memory fake and on the AWS Emulator's DynamoDB (skipped unless
 * KIRO_REMOTE_EMULATOR_TEST=1, and refused unless AWS_ENDPOINT_URL is a loopback address; see
 * docs/testing.md), so the conditions are proven by the real conditional-write behavior.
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
import { Repository, sessionPk, type TurnItem, turnSk } from "../src/index.ts";
import { InterleavingClient, MemoryDdb, MemoryS3, sessionItem } from "../src/testing/memory-ddb.ts";
import { emulatorEnabled } from "../src/testing/suites.ts";

const EMULATOR = emulatorEnabled();

interface Backend {
  name: string;
  client: InterleavingClient;
  repo: Repository;
  setup?(): Promise<void>;
  teardown?(): Promise<void>;
}

function memoryBackend(): Backend {
  const client = new InterleavingClient(new MemoryDdb());
  let n = 0;
  return {
    name: "in-memory fake",
    client,
    repo: new Repository({
      ddb: client as never,
      s3: new MemoryS3() as never,
      tableName: "t",
      bucketName: "b",
      now: () => Date.parse("2026-12-26T10:00:00Z") + n++,
    }),
  };
}

function emulatorBackend(): Backend {
  const table = `kr-turn-send-${randomBytes(4).toString("hex")}`;
  const raw = new DynamoDBClient({});
  const client = new InterleavingClient(DynamoDBDocumentClient.from(raw));
  return {
    name: "AWS Emulator",
    client,
    repo: new Repository({
      ddb: client as never,
      s3: {} as never,
      tableName: table,
      bucketName: "b",
    }),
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

const turn = (sessionId: string, id: string, over: Partial<TurnItem> = {}) => ({
  PK: sessionPk(sessionId),
  SK: turnSk(id),
  id,
  sessionId,
  prompt: "do it",
  status: "running" as const,
  stopReason: null,
  startedAt: "2026-12-26T10:00:00.000Z",
  endedAt: null,
  metering: null,
  ...over,
});

const NOT_SENT = { status: "failed", stopReason: "not_sent" } as const;

for (const [name, make, enabled] of [
  ["in-memory fake", memoryBackend, true],
  ["AWS Emulator", emulatorBackend, EMULATOR],
] as Array<[string, () => Backend, boolean]>) {
  describe.skipIf(!enabled)(`what a turn row says about its prompt, on the ${name}`, () => {
    const b = make();
    let n = 0;
    const id = () => `S${++n}`;

    beforeAll(async () => {
      await b.setup?.();
    });
    afterAll(async () => {
      await b.teardown?.();
    });

    test("a turn row is written once: a second put says exists and changes nothing", async () => {
      const s = id();
      expect(await b.repo.putTurn(turn(s, "T1", { sendState: "not_sent" }))).toBe("written");
      await b.repo.finishTurn(s, "T1", { status: "completed", stopReason: "end_turn" });
      expect(
        await b.repo.putTurn(turn(s, "T1", { sendState: "not_sent", prompt: "something else" })),
      ).toBe("exists");
      expect(await b.repo.getTurn(s, "T1")).toMatchObject({
        status: "completed",
        stopReason: "end_turn",
        prompt: "do it",
      });
    });

    test("a row that is there when the session is deleted is ended by the put that finds it (ADR sfnv3ncg)", async () => {
      const s = id();
      await b.repo.putTurn(turn(s, "T1", { sendState: "not_sent" }));
      await b.repo.putSession(
        sessionItem(s, { status: "deleted", deletedReason: "caller" }) as never,
      );
      expect(await b.repo.putTurn(turn(s, "T1", { sendState: "not_sent" }))).toBe("deleted");
      expect(await b.repo.getTurnSend(s, "T1")).toMatchObject({
        status: "failed",
        stopReason: "session_deleted",
      });
    });

    test("a wake item is dropped at the sixth unsent turn only while it is still claimed for that turn", async () => {
      const s = id();
      await b.repo.putSession(sessionItem(s, { status: "idle" }) as never);
      await b.repo.putInboxItem({
        PK: sessionPk(s),
        SK: `INBOX#i1`,
        id: "i1",
        sessionId: s,
        source: "github",
        deliveryId: "d-i1",
        deliveryIds: ["d-i1"],
        kind: "pr_merged",
        key: "octo/repo#7",
        prompt: "[GitHub webhook] wake",
        data: null,
        createdAt: new Date(0).toISOString(),
        notBefore: new Date(0).toISOString(),
        status: "pending",
        dropReason: null,
        deliveredTurnId: null,
        autoClose: false,
        ttl: 9_999_999_999,
      });
      for (let k = 1; k <= 5; k++) {
        expect(await b.repo.claimInbox(s, ["i1"], `T${k}`)).toEqual(["i1"]);
        expect((await b.repo.releaseUnsentWake(s, ["i1"], `T${k}`)).released).toBe(1);
      }
      expect(await b.repo.claimInbox(s, ["i1"], "T6")).toEqual(["i1"]);
      // Between the read of the item and the write that drops it, a drain takes it for W7.
      b.client.interleave(
        (n, i) => n === "TransactWriteCommand" && JSON.stringify(i).includes("INBOX#i1"),
        async () => {
          await b.repo.releaseInbox(s, ["i1"], "T6");
          await b.repo.claimInbox(s, ["i1"], "W7");
        },
      );
      expect(await b.repo.releaseUnsentWake(s, ["i1"], "T6")).toMatchObject({ dropped: 0 });
      expect(await b.repo.getInboxItem(s, "i1")).toMatchObject({
        status: "delivered",
        deliveredTurnId: "W7",
        unsentAttempts: 5,
      });
    });

    test("a row of the version before says nothing about its prompt", async () => {
      const s = id();
      await b.repo.putTurn(turn(s, "T1"));
      expect(await b.repo.getTurnSend(s, "T1")).toEqual({
        status: "running",
        stopReason: null,
      });
      expect(await b.repo.getTurnSend(s, "nope")).toBeNull();
    });

    test("a row that is written not_sent is marked sending with the turn's place, once or twice", async () => {
      const s = id();
      await b.repo.putTurn(turn(s, "T1", { sendState: "not_sent" }));
      expect(await b.repo.getTurnSend(s, "T1")).toMatchObject({ sendState: "not_sent" });

      expect(await b.repo.markPromptSending(s, "T1", 3)).toBe("marked");
      expect(await b.repo.getTurnSend(s, "T1")).toMatchObject({
        status: "running",
        sendState: "sending",
        turnOrdinal: 3,
        sendingAt: expect.any(String),
      });
      // A write whose answer was lost and is sent again.
      expect(await b.repo.markPromptSending(s, "T1", 3)).toBe("marked");
      // The prompt of the row is untouched.
      expect((await b.repo.getTurn(s, "T1"))?.prompt).toBe("do it");
    });

    test("a row that has ended is not marked: no prompt is sent for a turn that was ended", async () => {
      for (const ended of ["completed", "failed", "refused", "cancelled"] as const) {
        const s = id();
        await b.repo.putTurn(turn(s, "T1", { status: ended, sendState: "not_sent" }));
        expect(await b.repo.markPromptSending(s, "T1", 2)).toBe("ended");
        expect((await b.repo.getTurnSend(s, "T1"))?.sendState).toBe("not_sent");
      }
      expect(await b.repo.markPromptSending(id(), "T1", 2)).toBe("missing");
      // A queued turn is open.
      const q = id();
      await b.repo.putTurn(turn(q, "T1", { status: "queued", sendState: "not_sent" }));
      expect(await b.repo.markPromptSending(q, "T1", 2)).toBe("marked");
    });

    test("endUnsentTurn ends a row that says not_sent, once", async () => {
      const s = id();
      await b.repo.putTurn(turn(s, "T1", { sendState: "not_sent" }));
      expect(await b.repo.endUnsentTurn(s, "T1", NOT_SENT)).toBe("ended");
      expect(await b.repo.getTurnSend(s, "T1")).toMatchObject({
        status: "failed",
        stopReason: "not_sent",
      });
      // The first ending stands.
      expect(await b.repo.endUnsentTurn(s, "T1", { status: "failed", stopReason: "other" })).toBe(
        "already_ended",
      );
      expect((await b.repo.getTurnSend(s, "T1"))?.stopReason).toBe("not_sent");
      expect(await b.repo.endUnsentTurn(id(), "T1", NOT_SENT)).toBe("missing");
    });

    test("endUnsentTurn leaves a row that says sending, and a row of the version before: the prompt may have been sent", async () => {
      const marked = id();
      await b.repo.putTurn(turn(marked, "T1", { sendState: "not_sent" }));
      await b.repo.markPromptSending(marked, "T1", 2);
      expect(await b.repo.endUnsentTurn(marked, "T1", NOT_SENT)).toBe("sent");
      expect(await b.repo.getTurnSend(marked, "T1")).toMatchObject({
        status: "running",
        sendState: "sending",
      });

      const legacy = id();
      await b.repo.putTurn(turn(legacy, "T1"));
      expect(await b.repo.endUnsentTurn(legacy, "T1", NOT_SENT)).toBe("sent");
      expect((await b.repo.getTurnSend(legacy, "T1"))?.status).toBe("running");
    });

    test("of a worker that marks the row and one that ends it, the first write stands", async () => {
      // The mark first: the end is refused.
      const a = id();
      await b.repo.putTurn(turn(a, "T1", { sendState: "not_sent" }));
      await Promise.all([b.repo.markPromptSending(a, "T1", 2)]);
      expect(await b.repo.endUnsentTurn(a, "T1", NOT_SENT)).toBe("sent");

      // The end first: the mark is refused.
      const c = id();
      await b.repo.putTurn(turn(c, "T1", { sendState: "not_sent" }));
      expect(await b.repo.endUnsentTurn(c, "T1", NOT_SENT)).toBe("ended");
      expect(await b.repo.markPromptSending(c, "T1", 2)).toBe("ended");

      // Both at once, many times: exactly one of them stands, and the row agrees with it.
      for (let i = 0; i < 20; i++) {
        const r = id();
        await b.repo.putTurn(turn(r, "T1", { sendState: "not_sent" }));
        const [mark, end] = await Promise.all([
          b.repo.markPromptSending(r, "T1", 2),
          b.repo.endUnsentTurn(r, "T1", NOT_SENT),
        ]);
        expect([mark, end]).toSatisfy(
          (x: string[]) =>
            (x[0] === "marked" && x[1] === "sent") || (x[0] === "ended" && x[1] === "ended"),
        );
        const row = await b.repo.getTurnSend(r, "T1");
        expect(row?.status === "failed").toBe(end === "ended");
        expect(row?.sendState === "sending").toBe(mark === "marked");
      }
    });
  });
}

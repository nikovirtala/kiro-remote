/**
 * readActivity on the AWS Emulator's DynamoDB and S3 (docs/design/session-views.md, section 5.3):
 * the real Query with `Limit` and `LastEvaluatedKey` (also when a page stops at 1 MB before 200
 * events), the start of a prompt kept on its row instead of read from S3, and the ranged read of
 * that start for a row written before it was kept. The reads of one call are counted.
 *
 * Skipped unless KIRO_REMOTE_EMULATOR_TEST=1, and refuses to run against anything but a loopback
 * endpoint. See docs/testing.md. The emulator does not evaluate IAM: this proves the DynamoDB and
 * S3 behaviour only, never permissions.
 */

import { randomBytes } from "node:crypto";
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type Principal,
  Repository,
  readActivity,
  readEvents,
  type ServiceDeps,
  sessionPk,
  turnSk,
  type ViewActivity,
} from "../src/index.ts";
import { sessionItem } from "../src/testing/memory-ddb.ts";
import { emulatorEnabled } from "../src/testing/suites.ts";
import { loadFixture } from "./helpers.ts";

const ENABLED = emulatorEnabled();
const OWNER: Principal = { sub: "u1", clientId: "c", scopes: ["sessions:read"] };

/** Counts what one call sends, by command name. */
class Counting {
  sent: string[] = [];
  /** Hold the next event put until the promise it gives is released. */
  holdEventPut: { release: () => void; armed: boolean } | null = null;
  constructor(private readonly inner: { send(cmd: unknown): Promise<unknown> }) {}
  async send(cmd: {
    constructor: { name: string };
    input?: { Item?: { SK?: unknown } };
  }): Promise<unknown> {
    this.sent.push(cmd.constructor.name);
    const hold = this.holdEventPut;
    if (
      hold?.armed &&
      cmd.constructor.name === "PutCommand" &&
      String(cmd.input?.Item?.SK).startsWith("EVT#")
    ) {
      hold.armed = false;
      await new Promise<void>((r) => {
        hold.release = r;
      });
    }
    return this.inner.send(cmd);
  }
  take(): string[] {
    const out = this.sent;
    this.sent = [];
    return out;
  }
}

describe.skipIf(!ENABLED)("readActivity on the AWS Emulator", () => {
  const suffix = randomBytes(4).toString("hex");
  const table = `kr-activity-${suffix}`;
  const bucket = `kr-activity-${suffix}`;
  const raw = new DynamoDBClient({});
  const doc = DynamoDBDocumentClient.from(raw);
  const ddb = new Counting(doc as never);
  const s3 = new Counting(new S3Client({ forcePathStyle: true }) as never);
  const repo = new Repository({
    ddb: ddb as never,
    s3: s3 as never,
    tableName: table,
    bucketName: bucket,
  });
  const deps = { repo, queue: { enqueue: async () => {} }, allowedRepos: [] } as ServiceDeps;

  const putSession = (id: string, over: Record<string, unknown> = {}) =>
    doc.send(
      new PutCommand({
        TableName: table,
        Item: sessionItem(id, { createdBy: "u1", status: "idle", ...over }),
      }),
    );
  const chunk = (id: string, turnId: string, text: string) =>
    repo.appendEvent(id, {
      turnId,
      ts: new Date().toISOString(),
      type: "message.chunk",
      rawType: "agent_message_chunk",
      replay: false,
      payload: { type: "message.chunk", content: { type: "text", text } },
    });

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
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    await (s3 as unknown as { send(c: unknown): Promise<unknown> }).send(
      new CreateBucketCommand({ Bucket: bucket }),
    );
  });

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: table })).catch(() => undefined);
  });

  test("the measured session: six rows, nextCursor 47, nothing more, in four reads", async () => {
    await putSession("M1");
    const fx = loadFixture<{ events: Array<Record<string, unknown>> }>(
      "measured-session.synthetic.json",
    );
    for (const ev of fx.events) {
      await repo.appendEvent("M1", {
        turnId: ev.turnId as string | null,
        ts: ev.ts as string,
        type: ev.type as string,
        rawType: ev.rawType as string,
        replay: false,
        payload: ev.payload,
      });
    }
    await repo.putTurn({
      PK: sessionPk("M1"),
      SK: turnSk("T1"),
      id: "T1",
      sessionId: "M1",
      prompt: "Read the notes and fix what they list.",
      status: "completed",
      stopReason: null,
      startedAt: "2026-11-26T12:00:01.000Z",
      endedAt: "2026-11-26T12:00:08.000Z",
      metering: null,
    });
    ddb.take();
    s3.take();
    const a = await readActivity(deps, OWNER, "M1");
    expect(a.rows).toHaveLength(6);
    expect(a).toMatchObject({ nextCursor: 47, more: false, earlier: false });
    expect(ddb.take().sort()).toEqual(["GetCommand", "GetCommand", "QueryCommand", "QueryCommand"]);
    expect(s3.take()).toEqual([]);
    const again = await readActivity(deps, OWNER, "M1", { after: 47 });
    expect(again).toMatchObject({ rows: [], nextCursor: 47, more: false });
    expect(ddb.take().sort()).toEqual(["GetCommand", "QueryCommand"]);
  });

  test("a page of 200 says there is more from DynamoDB's marker, and reads on to the end", async () => {
    await putSession("P1");
    for (let i = 1; i <= 230; i++) {
      await chunk("P1", "T1", `t${i}`);
    }
    const first = await readActivity(deps, OWNER, "P1", { after: 0 });
    expect(first.rows).toHaveLength(200);
    expect(first).toMatchObject({ nextCursor: 200, more: true });
    const second = await readActivity(deps, OWNER, "P1", { after: 200 });
    expect(second.rows).toHaveLength(30);
    expect(second).toMatchObject({ nextCursor: 230, more: false });
    const latest = await readActivity(deps, OWNER, "P1");
    expect(latest).toMatchObject({ nextCursor: 230, more: false, earlier: true });
  });

  test("a page that stops at 1 MB before 200 events says there is more, and loses no text", async () => {
    await putSession("B1");
    // 40 events of about 30 KB each, kept inline (under 64 KB): 1.2 MB, two DynamoDB pages.
    const texts = Array.from({ length: 40 }, (_, i) => `${i}:${"x".repeat(30_000)}`);
    for (const t of texts) {
      await chunk("B1", "T1", t);
    }
    ddb.take();
    const query = await repo.queryEventsPage("B1", 0, 200);
    expect(query.items.length).toBeLessThan(40);
    console.log(`a 1 MB page held ${query.items.length} of 40 events`);
    expect(query.more).toBe(true);

    const seen: string[] = [];
    let cursor = 0;
    const answers: ViewActivity[] = [];
    for (let i = 0; i < 100; i++) {
      const a = await readActivity(deps, OWNER, "B1", { after: cursor });
      answers.push(a);
      for (const r of a.rows) if (r.kind === "said") seen.push(r.text);
      if (!a.more) break;
      cursor = a.nextCursor;
    }
    expect(seen.length).toBe(texts.length);
    expect(seen.every((t, i) => t === texts[i])).toBe(true);
    for (const a of answers) {
      const json = JSON.stringify(a);
      expect(json.length + JSON.stringify(json).length).toBeLessThanOrEqual(120_000);
    }
  });

  test("an event stored after a later one is waited for, not skipped", async () => {
    await putSession("G1", { status: "running" });
    const hold = { release: () => {}, armed: true };
    ddb.holdEventPut = hold;
    const slow = chunk("G1", "T1", "first ");
    await new Promise((r) => setTimeout(r, 50));
    await chunk("G1", "T1", "second");
    const a = await readActivity(deps, OWNER, "G1", { after: 0 });
    expect(a).toMatchObject({ rows: [], nextCursor: 0, more: false });
    hold.release();
    await slow;
    ddb.holdEventPut = null;
    const b = await readActivity(deps, OWNER, "G1", { after: a.nextCursor });
    expect(b.rows.map((r) => (r.kind === "said" ? r.text : ""))).toEqual(["first ", "second"]);
    expect(b).toMatchObject({ nextCursor: 2, more: false });
  });

  describe("the events long poll", () => {
    const event = (id: string, type: string, text: string) =>
      repo.appendEvent(id, {
        turnId: "T1",
        ts: new Date().toISOString(),
        type,
        rawType: "x",
        replay: false,
        payload: { type, content: { type: "text", text } },
      });
    /** The first of two event puts is held until released; the second is stored. */
    const gap = async (id: string) => {
      await putSession(id, { status: "running" });
      const hold = { release: () => {}, armed: true };
      ddb.holdEventPut = hold;
      const slow = event(id, "message.chunk", "first");
      await new Promise((r) => setTimeout(r, 50));
      await event(id, "turn.completed", "second");
      return {
        release: async () => {
          hold.release();
          await slow;
          ddb.holdEventPut = null;
        },
      };
    };
    // Looks at the pace of the real loop without waiting for it: 20 seconds of sleeps, none slept.
    const fast: ServiceDeps = { ...deps, sleep: async () => {} };

    test.each([
      { name: "without a filter", types: undefined, wanted: [1, 2] },
      {
        name: "with a filter that matches the later event",
        types: ["turn.completed"],
        wanted: [2],
      },
      { name: "with a filter that matches the held event", types: ["message.chunk"], wanted: [1] },
    ])("an event stored after a later one is not skipped, $name", async ({ types, wanted }) => {
      const id = `E${wanted.join("")}${types ? "f" : "n"}`;
      const held = await gap(id);
      const args = { wait: 0, ...(types ? { types } : {}) };
      const a = await readEvents(deps, OWNER, id, { after: 0, ...args });
      expect(a).toMatchObject({ events: [], nextCursor: 0, held: true });
      await held.release();
      const b = await readEvents(deps, OWNER, id, { after: a.nextCursor, ...args });
      expect(b.events.map((e) => e.seq)).toEqual(wanted);
      expect(b.held).toBeUndefined();
    });

    test("a 20 second poll behind a gap reads as often as one with nothing new", async () => {
      const held = await gap("EQ1");
      await putSession("EQ2", { status: "running" });
      await event("EQ2", "message.chunk", "only");
      ddb.take();
      const behind = await readEvents(fast, OWNER, "EQ1", { after: 0, wait: 20 });
      const heldReads = ddb.take();
      expect(behind).toMatchObject({ events: [], nextCursor: 0, held: true });
      const nothing = await readEvents(fast, OWNER, "EQ2", { after: 1, wait: 20 });
      const idleReads = ddb.take();
      expect(nothing).toMatchObject({ events: [], nextCursor: 1 });
      expect(heldReads.sort()).toEqual(idleReads.sort());
      expect(heldReads.filter((n) => n === "QueryCommand")).toHaveLength(21);
      console.log(`a 20 second poll behind a gap: ${heldReads.length} reads, as with nothing new`);
      await held.release();
    });
  });

  test("what a turn was asked comes from its row, and from a ranged read only for an old row", async () => {
    await putSession("S1", { status: "running", activeTurnId: "T1" });
    const long = `${"é".repeat(250)}${"y".repeat(40_000)}`;
    await repo.putTurn({
      PK: sessionPk("S1"),
      SK: turnSk("T1"),
      id: "T1",
      sessionId: "S1",
      prompt: long,
      status: "running",
      stopReason: null,
      startedAt: "2026-11-26T12:00:01.000Z",
      endedAt: null,
      metering: null,
    });
    await repo.putQueuedPrompt({ sessionId: "S1", id: "Q1", prompt: long });
    ddb.take();
    s3.take();
    const a = await readActivity(deps, OWNER, "S1");
    expect(a.turns[0]?.asked).toBe("é".repeat(200));
    expect(a.queue.items[0]?.asked).toBe("é".repeat(200));
    expect(s3.take()).toEqual([]);

    // The same row as it was written before its start was kept.
    const row = (await repo.getTurn("S1", "T1")) as unknown as Record<string, unknown>;
    expect(row).toBeTruthy();
    const stored = await doc.send(
      new (await import("@aws-sdk/lib-dynamodb")).GetCommand({
        TableName: table,
        Key: { PK: sessionPk("S1"), SK: turnSk("T1") },
      }),
    );
    const { promptHead, ...old } = stored.Item as Record<string, unknown>;
    expect(promptHead).toBe("é".repeat(200));
    await doc.send(new PutCommand({ TableName: table, Item: old }));
    s3.take();
    const b = await readActivity(deps, OWNER, "S1");
    // 800 bytes cut "é" (2 bytes each) at a character: 200 of them whole.
    expect(b.turns[0]?.asked).toBe("é".repeat(200));
    expect(s3.take()).toEqual(["GetObjectCommand"]);
  });
});

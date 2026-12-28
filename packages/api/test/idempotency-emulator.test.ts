/**
 * The idempotency store against the AWS Emulator (a real DynamoDB API): the
 * create-once conditional put, the stored fingerprint and 24h ttl, replays,
 * refusals, entries without a fingerprint, and a lost race. The reservation a
 * call takes before it runs: the conditional write that takes the key (also over
 * one that ran out, keeping its ids), the owner's token on the transaction that
 * stores the result, two calls that overlap, two retries that take over at once,
 * and a late owner. The REST launch and prompt routes run end to end on the real
 * Repository.
 *
 * Skipped unless KIRO_REMOTE_EMULATOR_TEST=1, and refuses to run against
 * anything but a loopback endpoint. See docs/testing.md. The emulator does not
 * evaluate IAM, so this proves the DynamoDB behaviour only, never permissions.
 */

import { randomBytes } from "node:crypto";
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  IDEMPOTENCY_RESERVATION_MS,
  IDEMPOTENCY_TTL_MS,
  Repository,
} from "@nikovirtala/kiro-remote-core";
import { emulatorEnabled } from "@nikovirtala/kiro-remote-core/suites";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { HttpRequest, HttpResponse } from "../src/http.ts";
import {
  fingerprintRequest,
  IdempotencyKeyReuseError,
  withIdempotency,
  withIdempotentResult,
} from "../src/idempotency.ts";
import { route } from "../src/router.ts";
import { authHeader, buildHarness, mintToken } from "./helpers.ts";

const ENABLED = emulatorEnabled();
const T0 = 1_700_000_000_000;
/** The clock the repository reads; a test moves it to run a reservation out. */
let clock = T0;

const ok = (body: string): HttpResponse => ({ status: 202, headers: {}, body });

describe.skipIf(!ENABLED)("idempotency store against the AWS Emulator", () => {
  const table = `kr-idem-${randomBytes(4).toString("hex")}`;
  const raw = new DynamoDBClient({});
  const ddb = DynamoDBDocumentClient.from(raw);
  let repo: Repository;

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
    repo = new Repository({
      ddb,
      s3: {} as never,
      tableName: table,
      bucketName: "unused",
      now: () => clock,
    });
  });

  afterAll(async () => {
    if (ENABLED) {
      await raw.send(new DeleteTableCommand({ TableName: table }));
    }
  });

  const rawItem = async (sub: string, key: string) =>
    (
      await ddb.send(
        new GetCommand({ TableName: table, Key: { PK: `IDEMP#${sub}#${key}`, SK: "A" } }),
      )
    ).Item;

  test("stores the response with its fingerprint and a 24h ttl", async () => {
    await withIdempotency(repo, "u", "store-1", "fp-1", async () => ok("first"));
    const item = await rawItem("u", "store-1");
    expect(item?.fingerprint).toBe("fp-1");
    expect(item?.ttl).toBe(Math.floor((T0 + IDEMPOTENCY_TTL_MS) / 1000));
    expect(item?.response).toMatchObject({ body: "first" });
  });

  test("a replay with the same fingerprint returns the stored result without running fn", async () => {
    let runs = 0;
    const fn = async () => ok(`run-${++runs}`);
    const a = await withIdempotency(repo, "u", "replay-1", "fp", fn);
    const b = await withIdempotency(repo, "u", "replay-1", "fp", fn);
    expect([a.body, b.body, runs]).toEqual(["run-1", "run-1", 1]);
  });

  test("a replay with a different fingerprint is refused and the stored entry is untouched", async () => {
    await withIdempotency(repo, "u", "mismatch-1", "fp-a", async () => ok("a"));
    await expect(
      withIdempotency(repo, "u", "mismatch-1", "fp-b", async () => ok("b")),
    ).rejects.toBeInstanceOf(IdempotencyKeyReuseError);
    const item = await rawItem("u", "mismatch-1");
    expect(item?.fingerprint).toBe("fp-a");
  });

  test("an entry stored without a fingerprint stays valid for any replay", async () => {
    await repo.putIdempotency("u", "legacy-1", { status: 202, headers: {}, body: "legacy" });
    expect((await rawItem("u", "legacy-1"))?.fingerprint).toBeUndefined();
    let runs = 0;
    const res = await withIdempotency(repo, "u", "legacy-1", "whatever", async () => {
      runs++;
      return ok("new");
    });
    expect([res.body, runs]).toEqual(["legacy", 0]);
  });

  test("the create-once put rejects a second write of the same key", async () => {
    await repo.putIdempotency("u", "once-1", { n: 1 }, "fp");
    await expect(repo.putIdempotency("u", "once-1", { n: 2 }, "fp")).rejects.toMatchObject({
      name: "ConditionalCheckFailedException",
    });
    expect((await repo.getIdempotency("u", "once-1"))?.response).toEqual({ n: 1 });
  });

  test("two concurrent first calls with one key both observe the winner's result", async () => {
    let runs = 0;
    const fn = async () => {
      const n = ++runs;
      await new Promise((r) => setTimeout(r, 20));
      return ok(`run-${n}`);
    };
    const [a, b] = await Promise.all([
      withIdempotency(repo, "u", "race-1", "fp", fn),
      withIdempotency(repo, "u", "race-1", "fp", fn),
    ]);
    expect(a.body).toBe(b.body);
    expect((await repo.getIdempotency("u", "race-1"))?.response).toMatchObject({ body: a.body });
  });

  test("an error is not stored: a retry with the same key runs again", async () => {
    let runs = 0;
    const fn = async () => {
      if (++runs === 1) {
        throw new Error("transient");
      }
      return ok("fine");
    };
    await expect(withIdempotency(repo, "u", "err-1", "fp", fn)).rejects.toThrow("transient");
    expect(await rawItem("u", "err-1")).toBeUndefined();
    expect((await withIdempotency(repo, "u", "err-1", "fp", fn)).body).toBe("fine");
  });

  test("withIdempotentResult (the in-process MCP wrapper) stores and replays a JSON value", async () => {
    const fp = fingerprintRequest("MCP", "launchSession", { prompt: "x" });
    let runs = 0;
    const run = () => withIdempotentResult(repo, "u", "mcp-1", fp, async () => ({ n: ++runs }));
    expect(await run()).toEqual({ n: 1 });
    expect(await run()).toEqual({ n: 1 });
    expect(runs).toBe(1);
    await expect(
      withIdempotentResult(repo, "u", "mcp-1", fingerprintRequest("MCP", "launchSession", {}), run),
    ).rejects.toBeInstanceOf(IdempotencyKeyReuseError);
  });

  describe("REST launch on the real Repository", () => {
    const launch = (
      ctx: ReturnType<typeof buildHarness>["ctx"],
      key: string,
      prompt: string,
    ): Promise<HttpResponse> => {
      const req: HttpRequest = {
        method: "POST",
        path: "/v1/sessions",
        query: {},
        params: {},
        host: "kiro.example.com",
        body: JSON.stringify({ prompt, repos: ["acme/app"] }),
        headers: { ...authHeader(mintToken({})), "idempotency-key": key },
      };
      return route(ctx, req);
    };

    test("one launch per key, and a 422 for the same key with another body", async () => {
      const h = buildHarness({ ids: ["sess-1", "cmd-1", "turn-1", "sess-2", "cmd-2", "turn-2"] });
      const ctx = { ...h.ctx, repo, service: { ...h.ctx.service, repo } };

      const first = await launch(ctx, "rest-launch", "hi");
      const again = await launch(ctx, "rest-launch", "hi");
      expect(first.status).toBe(202);
      expect(again.body).toBe(first.body);
      expect(h.queue.commands).toHaveLength(1);

      const refused = await launch(ctx, "rest-launch", "something else");
      expect(refused.status).toBe(422);
      expect(JSON.parse(refused.body).type).toContain("idempotency-key-reused");
      expect(h.queue.commands).toHaveLength(1);
    });
  });

  describe("the reservation", () => {
    const own = (owner: string, fingerprint = "fp", ids: string[] = []) => ({
      owner,
      fingerprint,
      ids,
    });
    const rawReservation = async (sub: string, key: string) =>
      (
        await ddb.send(
          new GetCommand({
            TableName: table,
            Key: { PK: `IDEMP#${sub}#${key}`, SK: "R" },
            ConsistentRead: true,
          }),
        )
      ).Item;

    test("takes a free key, refuses an open one, and takes one that ran out with its ids", async () => {
      clock = T0;
      expect(await repo.reserveIdempotency("r", "own-1", own("a", "fp", ["i1", "i2"]))).toEqual({
        outcome: "reserved",
        ids: ["i1", "i2"],
        recovered: false,
      });
      const item = await rawReservation("r", "own-1");
      expect(item).toMatchObject({
        owner: "a",
        fingerprint: "fp",
        ids: ["i1", "i2"],
        expiresAt: T0 + IDEMPOTENCY_RESERVATION_MS,
      });
      // As long as a result: a retry of a dead call must find its ids for the 24 hours.
      expect(item?.ttl).toBe(Math.floor((T0 + IDEMPOTENCY_TTL_MS) / 1000));
      // A stored result is a different item: what a version without reservations reads.
      expect(await rawItem("r", "own-1")).toBeUndefined();

      expect(await repo.reserveIdempotency("r", "own-1", own("b", "fp", ["x"]))).toEqual({
        outcome: "held",
      });
      expect(await repo.reserveIdempotency("r", "own-1", own("b", "other"))).toEqual({
        outcome: "mismatch",
      });

      clock = T0 + IDEMPOTENCY_RESERVATION_MS;
      expect(await repo.reserveIdempotency("r", "own-1", own("b", "other"))).toEqual({
        outcome: "mismatch",
      });
      expect(await repo.reserveIdempotency("r", "own-1", own("b", "fp", ["x"]))).toEqual({
        outcome: "reserved",
        ids: ["i1", "i2"],
        recovered: true,
      });
      expect((await rawReservation("r", "own-1"))?.owner).toBe("b");
      clock = T0;
    });

    test("the transaction that stores the result needs the owner's token", async () => {
      clock = T0;
      await repo.reserveIdempotency("r", "own-2", own("mine"));
      expect(await repo.completeIdempotency("r", "own-2", "not-mine", { n: 1 }, "fp")).toBe(false);
      expect(await rawItem("r", "own-2")).toBeUndefined();
      expect(await repo.releaseIdempotency("r", "own-2", "not-mine")).toBe(false);
      expect(await rawReservation("r", "own-2")).toBeDefined();

      expect(await repo.completeIdempotency("r", "own-2", "mine", { n: 2 }, "fp")).toBe(true);
      expect(await rawReservation("r", "own-2")).toBeUndefined();
      expect((await repo.getIdempotency("r", "own-2"))?.response).toEqual({ n: 2 });
      // Released, and then free again for anyone.
      await repo.reserveIdempotency("r", "own-3", own("mine"));
      expect(await repo.releaseIdempotency("r", "own-3", "mine")).toBe(true);
      expect(await rawReservation("r", "own-3")).toBeUndefined();
    });

    test("a reservation written twice by the same call is still its own", async () => {
      clock = T0;
      expect(await repo.reserveIdempotency("r", "twice-1", own("a", "fp", ["i1"]))).toMatchObject({
        outcome: "reserved",
      });
      // What the SDK's second send finds: its own item, from the first.
      expect(await repo.reserveIdempotency("r", "twice-1", own("a", "fp", ["i1"]))).toEqual({
        outcome: "reserved",
        ids: ["i1"],
        recovered: false,
      });
      expect(await repo.reserveIdempotency("r", "twice-1", own("b", "fp", ["i2"]))).toEqual({
        outcome: "held",
      });
    });

    test("two calls that overlap run the call once and both get its result", async () => {
      clock = T0;
      let runs = 0;
      const fn = async () => {
        const n = ++runs;
        await new Promise((r) => setTimeout(r, 400));
        return ok(`run-${n}`);
      };
      const [a, b] = await Promise.all([
        withIdempotency(repo, "r", "overlap-1", "fp", fn),
        withIdempotency(repo, "r", "overlap-1", "fp", fn),
      ]);
      expect([a.body, b.body, runs]).toEqual(["run-1", "run-1", 1]);
      expect(await rawReservation("r", "overlap-1")).toBeUndefined();
    });

    test("a second caller that waits too long is told the first is still running", async () => {
      clock = T0;
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const first = withIdempotency(repo, "r", "slow-1", "fp", async () => {
        await gate;
        return ok("slow");
      });
      await new Promise((r) => setTimeout(r, 100));
      await expect(
        withIdempotency(repo, "r", "slow-1", "fp", async () => ok("never"), { waitMs: 300 }),
      ).rejects.toMatchObject({ name: "IdempotencyKeyInProgressError" });
      release();
      expect((await first).body).toBe("slow");
      expect((await withIdempotency(repo, "r", "slow-1", "fp", async () => ok("never"))).body).toBe(
        "slow",
      );
    });

    test("two retries find the reservation run out and one gets it", async () => {
      clock = T0;
      await repo.reserveIdempotency("r", "take-1", own("dead", "fp", ["keep-1", "keep-2"]));
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      const got = await Promise.all(
        ["x", "y", "z"].map((o) => repo.reserveIdempotency("r", "take-1", own(o, "fp", ["new"]))),
      );
      expect(got.filter((g) => g.outcome === "reserved")).toHaveLength(1);
      expect(got.filter((g) => g.outcome === "held")).toHaveLength(2);
      expect(got.find((g) => g.outcome === "reserved")).toMatchObject({
        ids: ["keep-1", "keep-2"],
        recovered: true,
      });
      clock = T0;
    });

    test("a call that died is run again once, under its ids, by two concurrent retries", async () => {
      clock = T0;
      await repo.reserveIdempotency("r", "take-2", own("dead", "fp", ["id-a"]));
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      const seen: unknown[] = [];
      const fn = async (run: { ids: readonly string[]; recovered: boolean }) => {
        seen.push(run);
        await new Promise((r) => setTimeout(r, 300));
        return ok(`done-${run.ids[0]}`);
      };
      const [a, b] = await Promise.all([
        withIdempotency(repo, "r", "take-2", "fp", fn),
        withIdempotency(repo, "r", "take-2", "fp", fn),
      ]);
      expect([a.body, b.body]).toEqual(["done-id-a", "done-id-a"]);
      expect(seen).toEqual([expect.objectContaining({ ids: ["id-a"], recovered: true })]);
      clock = T0;
    });

    test("the late owner does not replace the result of the call that took over", async () => {
      clock = T0;
      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const late = withIdempotency(repo, "r", "late-1", "fp", async () => {
        await gate;
        return ok("late");
      });
      await new Promise((r) => setTimeout(r, 100));
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      const second = await withIdempotency(repo, "r", "late-1", "fp", async () => ok("second"));
      expect(second.body).toBe("second");
      releaseFirst();
      const lateAnswer = await late;
      // The result that stands is the second's, and the late call answers with it.
      expect(lateAnswer.body).toBe("second");
      expect((await repo.getIdempotency("r", "late-1"))?.response).toMatchObject({
        body: "second",
      });
      expect(await rawReservation("r", "late-1")).toBeUndefined();
      clock = T0;
    });

    test("a result stored before reservations existed is replayed, and a call that fails releases the key", async () => {
      clock = T0;
      await repo.putIdempotency("r", "before-1", { status: 202, headers: {}, body: "old" });
      expect(
        (await withIdempotency(repo, "r", "before-1", "anything", async () => ok("new"))).body,
      ).toBe("old");
      await expect(
        withIdempotency(repo, "r", "fail-1", "fp", async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await rawReservation("r", "fail-1")).toBeUndefined();
      expect((await withIdempotency(repo, "r", "fail-1", "fp", async () => ok("again"))).body).toBe(
        "again",
      );
    });
  });

  describe("REST on the real Repository", () => {
    test("two overlapping prompts with one key put one command on the queue and one row in the table", async () => {
      clock = T0;
      const h = buildHarness({ ids: [] });
      const ctx = { ...h.ctx, repo, service: { ...h.ctx.service, repo, now: () => clock } };
      const sessionId = "emu-sess-1";
      const ts = new Date(T0).toISOString();
      await repo.putSession({
        PK: `SESSION#${sessionId}`,
        SK: "META",
        id: sessionId,
        kiroSessionId: null,
        title: null,
        repos: ["acme/app"],
        agent: null,
        mode: null,
        model: null,
        effort: null,
        status: "idle",
        activeTurnId: null,
        eventSeq: 0,
        createdBy: "user-1",
        createdAt: ts,
        updatedAt: ts,
        version: 0,
        GSI1PK: "USER#user-1",
        GSI1SK: ts,
      });
      const send = (): Promise<HttpResponse> =>
        route(ctx, {
          method: "POST",
          path: `/v1/sessions/${sessionId}/turns`,
          query: {},
          params: {},
          host: "kiro.example.com",
          body: JSON.stringify({ prompt: "hi", whenBusy: "steer" }),
          headers: { ...authHeader(mintToken({})), "idempotency-key": "emu-prompt" },
        });
      const [a, b] = await Promise.all([send(), send()]);
      expect([a.status, b.status]).toEqual([202, 202]);
      expect(b.body).toBe(a.body);
      expect(h.queue.commands.filter((c) => c.kind === "prompt")).toHaveLength(1);
      expect(await repo.listQueuedPrompts(sessionId)).toHaveLength(1);
    });
  });
});

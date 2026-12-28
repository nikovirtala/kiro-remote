/**
 * A takeover whose own answer was lost, and a wait whose check cannot be asked for, against the AWS
 * Emulator (a real DynamoDB API).
 *
 *  - The reservation write is one `UpdateItem` that sets `takenFrom` from the item as it was
 *    (`if_not_exists(#owner, :fresh)` beside `SET #owner = :owner`): DynamoDB reads every right-hand
 *    side from the item before the update. The SDK sends the write again when an answer is lost, and
 *    the second fails its condition against the call's own item, which then says whether the first
 *    was a takeover. Link, unlink, wait and stop waiting mint no ids, so only the item can say.
 *  - The REST routes answer a retry whose reservation answer was lost as the first call did.
 *  - Reads that decide a cursor or a task (`ConsistentRead` on a Query and a Get: a turn row, the
 *    events, the inbox) are accepted and see the row just written.
 *
 * Skipped unless KIRO_REMOTE_EMULATOR_TEST=1, and refuses to run against anything but a loopback
 * endpoint. See docs/testing.md. The emulator does not evaluate IAM, so this proves the DynamoDB
 * behaviour only, never permissions.
 */

import { randomBytes } from "node:crypto";
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import {
  FRESH_KEY,
  IDEMPOTENCY_RESERVATION_MS,
  Repository,
  sessionPk,
  turnSk,
} from "@nikovirtala/kiro-remote-core";
import { emulatorEnabled } from "@nikovirtala/kiro-remote-core/suites";
import { sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { HttpResponse } from "../src/http.ts";
import { fingerprintRequest } from "../src/idempotency.ts";
import { route } from "../src/router.ts";
import { authHeader, buildHarness, mintToken } from "./helpers.ts";

const ENABLED = emulatorEnabled();
const T0 = 1_700_000_000_000;
let clock = T0;
const SUB = "user-1";
const PR = "acme/app#7";

describe.skipIf(!ENABLED)("a lost answer and a refused check, against the AWS Emulator", () => {
  const table = `kr-lost-${randomBytes(4).toString("hex")}`;
  const raw = new DynamoDBClient({});
  const real = DynamoDBDocumentClient.from(raw);
  /** Every reservation write is sent twice, as the SDK sends a request again after a lost answer. */
  let sendTwice = false;
  const ddb = {
    send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (
        sendTwice &&
        cmd.constructor.name === "UpdateCommand" &&
        JSON.stringify(cmd.input).includes("IDEMP#")
      ) {
        await (real.send as (c: unknown) => Promise<unknown>)(cmd).catch(() => undefined);
      }
      return (real.send as (c: unknown) => Promise<unknown>)(cmd);
    },
  };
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
          { AttributeName: "GSI2PK", AttributeType: "S" },
          { AttributeName: "GSI2SK", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "PK", KeyType: "HASH" },
          { AttributeName: "SK", KeyType: "RANGE" },
        ],
        GlobalSecondaryIndexes: ["GSI1", "GSI2"].map((IndexName) => ({
          IndexName,
          KeySchema: [
            { AttributeName: `${IndexName}PK`, KeyType: "HASH" as const },
            { AttributeName: `${IndexName}SK`, KeyType: "RANGE" as const },
          ],
          Projection: { ProjectionType: "ALL" as const },
        })),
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
      ddb: ddb as never,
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

  const get = async (pk: string, sk: string) =>
    (
      await real.send(
        new GetCommand({ TableName: table, Key: { PK: pk, SK: sk }, ConsistentRead: true }),
      )
    ).Item;
  const scan = async (): Promise<Array<Record<string, unknown>>> =>
    ((await real.send(new ScanCommand({ TableName: table, ConsistentRead: true }))).Items ??
      []) as Array<Record<string, unknown>>;
  const feed = async (type: string, sessionId: string): Promise<number> =>
    (await scan()).filter(
      (i) => String(i.PK).startsWith("FEED#") && i.type === type && i.sessionId === sessionId,
    ).length;
  const waits = async (sessionId: string): Promise<number> =>
    (await scan()).filter((i) => i.PK === sessionPk(sessionId) && String(i.SK).startsWith("WAIT#"))
      .length;
  const putSession = async (id: string) => {
    await real.send(
      new PutCommand({
        TableName: table,
        Item: sessionItem(id, { repos: ["acme/app"], createdBy: SUB, status: "idle" }),
      }),
    );
  };
  const hold = (key: string, owner: string) => ({ sub: SUB, key, owner });
  const reserve = (key: string, owner: string, ids: string[] = []) =>
    repo.reserveIdempotency(SUB, key, { owner, fingerprint: "fp", ids });

  /** What a call that died leaves: its reservation, made for the request the retry repeats. */
  const die = async (key: string, method: string, path: string, input: unknown = null) => {
    clock = T0;
    await repo.reserveIdempotency(SUB, key, {
      owner: "dead",
      fingerprint: fingerprintRequest(method, path, input),
      ids: [],
    });
  };

  const rest = (githubFails = false) => {
    const h = buildHarness({ now: () => clock, github: { autoCloseOnMerge: "off" } });
    const github: unknown[] = [];
    const service = {
      ...h.ctx.service,
      repo,
      now: () => clock,
      githubQueue: {
        send: async (m: unknown) => {
          if (githubFails) {
            throw new Error("the GitHub queue refuses the message");
          }
          github.push(m);
        },
      },
    };
    const ctx = { ...h.ctx, repo, service };
    const call = (method: string, path: string, key: string, body?: unknown) =>
      route(ctx, {
        method,
        path,
        query: {},
        params: {},
        host: "kiro.example.com",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: { ...authHeader(mintToken({})), "idempotency-key": key },
      }) as Promise<HttpResponse>;
    return { call, github };
  };

  describe("the reservation write", () => {
    test("records who the key was taken from, from the item as it was before the update", async () => {
      clock = T0;
      sendTwice = false;
      await reserve("la-take", "dead", ["c1"]);
      expect((await get(`IDEMP#${SUB}#la-take`, "R"))?.takenFrom).toBe(FRESH_KEY);

      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      expect(await reserve("la-take", "retry", ["new"])).toMatchObject({
        outcome: "reserved",
        recovered: true,
        ids: ["c1"],
      });
      const item = await get(`IDEMP#${SUB}#la-take`, "R");
      expect(item).toMatchObject({ owner: "retry", takenFrom: "dead", ids: ["c1"] });
    });

    test("a fresh key whose answer was lost is not a takeover", async () => {
      clock = T0;
      sendTwice = true;
      try {
        expect(await reserve("la-fresh", "a")).toEqual({
          outcome: "reserved",
          ids: [],
          recovered: false,
        });
      } finally {
        sendTwice = false;
      }
    });

    test("a takeover whose answer was lost is one, for a call with no ids and no effect", async () => {
      await reserve("la-noeffect", "dead");
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      sendTwice = true;
      try {
        expect(await reserve("la-noeffect", "retry")).toEqual({
          outcome: "reserved",
          ids: [],
          recovered: true,
        });
      } finally {
        sendTwice = false;
      }
    });

    test("a takeover whose answer was lost hands the retry the effect the dead call recorded", async () => {
      clock = T0;
      await putSession("la-effect");
      await reserve("la-effect", "dead");
      await repo.createWait({
        sessionId: "la-effect",
        pr: "acme/app#2",
        source: "rest",
        mark: { hold: hold("la-effect", "dead"), effect: { kind: "wait", wait: { pr: "x" } } },
      });
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      sendTwice = true;
      try {
        expect(await reserve("la-effect", "retry")).toMatchObject({
          recovered: true,
          effect: { kind: "wait", wait: { pr: "x" } },
        });
      } finally {
        sendTwice = false;
      }
      // The condition still refuses a call that is not the owner and a key that is still held.
      expect(await reserve("la-effect", "third")).toEqual({ outcome: "held" });
    });
  });

  describe("REST: the retry of a call that died, with the answer to its reservation lost", () => {
    test("link: 201, one link", async () => {
      await putSession("la-link");
      const path = "/v1/sessions/la-link/links";
      await die("la-k-link", "POST", path, { pr: PR });
      await repo.createLink({
        repo: "acme/app",
        number: 7,
        sessionId: "la-link",
        linkedBy: "manual",
        prState: "unknown",
        headSha: null,
        mark: {
          hold: hold("la-k-link", "dead"),
          effect: (l) => ({
            kind: "link",
            link: {
              pr: l.pr,
              repo: l.repo,
              number: l.number,
              linkedBy: l.linkedBy,
              linkedAt: l.linkedAt,
              prState: l.prState,
              headSha: l.headSha,
            },
          }),
        },
      });
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      sendTwice = true;
      try {
        const res = await rest().call("POST", path, "la-k-link", { pr: PR });
        expect(res.status).toBe(201);
      } finally {
        sendTwice = false;
      }
      expect(await feed("link.added", "la-link")).toBe(1);
    });

    test("unlink: 204", async () => {
      await putSession("la-unlink");
      const linked = await rest().call("POST", "/v1/sessions/la-unlink/links", "la-k-setup", {
        pr: "acme/app#8",
      });
      expect(linked.status).toBe(201);
      const path = "/v1/sessions/la-unlink/links/acme/app/8";
      await die("la-k-unlink", "DELETE", path);
      expect(
        await repo.deleteLink("acme/app#8", "la-unlink", {
          mark: { hold: hold("la-k-unlink", "dead"), effect: { kind: "unlink" } },
        }),
      ).toBeTruthy();
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      sendTwice = true;
      try {
        expect((await rest().call("DELETE", path, "la-k-unlink")).status).toBe(204);
      } finally {
        sendTwice = false;
      }
      expect(await feed("link.removed", "la-unlink")).toBe(1);
    });

    test("wait that fired: 201, no second wait", async () => {
      await putSession("la-wait");
      const path = "/v1/sessions/la-wait/waits";
      await die("la-k-wait", "POST", path, { pr: PR });
      await repo.createWait({
        sessionId: "la-wait",
        pr: "acme/app#7",
        source: "rest",
        mark: {
          hold: hold("la-k-wait", "dead"),
          effect: {
            kind: "wait",
            wait: { pr: "acme/app#7", source: "rest", createdAt: new Date(T0).toISOString() },
          },
        },
      });
      // It fired: the row is gone.
      expect(await repo.deleteWait("la-wait", "acme/app#7", { reason: "stopped" })).toBe(true);
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      sendTwice = true;
      try {
        expect((await rest().call("POST", path, "la-k-wait", { pr: PR })).status).toBe(201);
      } finally {
        sendTwice = false;
      }
      expect(await waits("la-wait")).toBe(0);
      expect(await feed("wait.registered", "la-wait")).toBe(1);
    });

    test("stop waiting: 204", async () => {
      await putSession("la-stop");
      expect(
        (await rest().call("POST", "/v1/sessions/la-stop/waits", "la-k-setup-w", { pr: PR }))
          .status,
      ).toBe(201);
      const path = "/v1/sessions/la-stop/waits/acme/app/7";
      await die("la-k-stop", "DELETE", path);
      await repo.deleteWait("la-stop", "acme/app#7", {
        mark: { hold: hold("la-k-stop", "dead"), effect: { kind: "stopWait" } },
      });
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      sendTwice = true;
      try {
        expect((await rest().call("DELETE", path, "la-k-stop")).status).toBe(204);
      } finally {
        sendTwice = false;
      }
      expect(await feed("wait.removed", "la-stop")).toBe(1);
    });
  });

  describe("a wait whose check cannot be asked for", () => {
    beforeAll(() => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterAll(() => {
      vi.restoreAllMocks();
    });

    test("a first run keeps its wait and its record: 201, stored, and the same key replays it", async () => {
      clock = T0;
      await putSession("la-refused");
      const path = "/v1/sessions/la-refused/waits";
      const res = await rest(true).call("POST", path, "la-k-refused", { pr: PR });
      expect(res.status).toBe(201);
      expect(await waits("la-refused")).toBe(1);
      expect(await get(`IDEMP#${SUB}#la-k-refused`, "A")).toBeDefined();
      expect(await get(`IDEMP#${SUB}#la-k-refused`, "R")).toBeUndefined();
      const again = await rest(true).call("POST", path, "la-k-refused", { pr: PR });
      expect(again).toEqual(res);
      expect(await feed("wait.registered", "la-refused")).toBe(1);
    });

    test("a recovered run does not delete a wait that another call registered", async () => {
      clock = T0;
      await putSession("la-other");
      const path = "/v1/sessions/la-other/waits";
      await die("la-k-other", "POST", path, { pr: PR });
      await repo.createWait({
        sessionId: "la-other",
        pr: "acme/app#7",
        source: "rest",
        mark: {
          hold: hold("la-k-other", "dead"),
          effect: (w) => ({
            kind: "wait",
            wait: { pr: w.pr, source: w.source, createdAt: w.createdAt },
          }),
        },
      });
      // The first wait fired; another call registered a new one and was answered 201.
      await repo.deleteWait("la-other", "acme/app#7", { reason: "stopped" });
      expect((await rest().call("POST", path, "la-k-someone-else", { pr: PR })).status).toBe(201);
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;

      const res = await rest(true).call("POST", path, "la-k-other", { pr: PR });

      expect(res.status).toBe(201);
      expect(await waits("la-other")).toBe(1);
    });
  });

  describe("reads that decide a cursor", () => {
    test("a turn's row and the events are read strongly consistent, and are there at once", async () => {
      clock = T0;
      await putSession("la-read");
      await real.send(
        new PutCommand({
          TableName: table,
          Item: {
            PK: sessionPk("la-read"),
            SK: turnSk("T1"),
            id: "T1",
            sessionId: "la-read",
            prompt: "hello",
            promptHead: "hello",
            status: "running",
            stopReason: null,
            startedAt: new Date(T0).toISOString(),
            endedAt: null,
            metering: null,
          },
        }),
      );
      await repo.appendEvent("la-read", {
        turnId: "T1",
        ts: new Date(T0).toISOString(),
        type: "message.chunk",
        rawType: "agent_message_chunk",
        replay: false,
        payload: { content: { type: "text", text: "a" } },
      });
      expect((await repo.getTurnHead("la-read", "T1"))?.id).toBe("T1");
      expect((await repo.getTurn("la-read", "T1"))?.id).toBe("T1");
      expect((await repo.queryEventsPage("la-read", 0)).items.map((e) => e.seq)).toEqual([1]);
      expect((await repo.queryEvents("la-read", 0)).map((e) => e.seq)).toEqual([1]);
      // The inbox: a wake written with the removal of its wait (a wait that fired) is read at once.
      await repo.createWait({ sessionId: "la-read", pr: "acme/app#9", source: "rest" });
      expect(
        await repo.fireWait({
          sessionId: "la-read",
          pr: "acme/app#9",
          reason: "merged",
          source: "webhook",
          item: {
            PK: sessionPk("la-read"),
            SK: "INBOX#W1",
            id: "W1",
            sessionId: "la-read",
            source: "github",
            deliveryId: "d1",
            deliveryIds: ["d1"],
            kind: "pr_wait_merged",
            key: "acme/app#9",
            prompt: "merged",
            data: null,
            createdAt: new Date(T0).toISOString(),
            notBefore: new Date(T0).toISOString(),
            status: "pending",
            dropReason: null,
            deliveredTurnId: null,
            autoClose: false,
            ttl: 9_999_999_999,
          },
        }),
      ).toBe(true);
      expect(await repo.getWait("la-read", "acme/app#9")).toBeNull();
      expect((await repo.queryInbox("la-read")).map((i) => i.id)).toEqual(["W1"]);
    });
  });
});

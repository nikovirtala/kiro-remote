/**
 * The record a link, an unlink, a wait and a stop waiting make on their reservation, against the AWS
 * Emulator (a real DynamoDB API): the write, its feed event and the record on the reservation are
 * one transaction conditional on the owner's token; the record survives a takeover (`ALL_OLD` hands
 * it to the retry); a call whose key was taken over writes nothing; and the REST routes finish a
 * call that died after its write with one effect and the answer of the first call. Also the command
 * ids a retry of set config, cancel and answer permission reuses, and the record that the bridge
 * handled a command.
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
import { IDEMPOTENCY_RESERVATION_MS, Repository, sessionPk } from "@nikovirtala/kiro-remote-core";
import { emulatorEnabled } from "@nikovirtala/kiro-remote-core/suites";
import { sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { HttpResponse } from "../src/http.ts";
import { fingerprintRequest } from "../src/idempotency.ts";
import { route } from "../src/router.ts";
import { authHeader, buildHarness, mintToken } from "./helpers.ts";

const ENABLED = emulatorEnabled();
const T0 = 1_700_000_000_000;
let clock = T0;
const SUB = "user-1";

describe.skipIf(!ENABLED)("a call's effect on its reservation, against the AWS Emulator", () => {
  const table = `kr-effect-${randomBytes(4).toString("hex")}`;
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

  const get = async (pk: string, sk: string) =>
    (
      await ddb.send(
        new GetCommand({ TableName: table, Key: { PK: pk, SK: sk }, ConsistentRead: true }),
      )
    ).Item;
  const scan = async (): Promise<Array<Record<string, unknown>>> =>
    ((await ddb.send(new ScanCommand({ TableName: table, ConsistentRead: true }))).Items ??
      []) as Array<Record<string, unknown>>;
  const feed = async (type: string, sessionId: string): Promise<number> =>
    (await scan()).filter(
      (i) => String(i.PK).startsWith("FEED#") && i.type === type && i.sessionId === sessionId,
    ).length;
  const putSession = async (id: string) => {
    const item = sessionItem(id, { repos: ["acme/app"], createdBy: SUB });
    await ddb.send(new PutCommand({ TableName: table, Item: item }));
  };
  const hold = (sub: string, key: string, owner: string) => ({ sub, key, owner });
  const reserve = (key: string, owner: string, ids: string[] = []) =>
    repo.reserveIdempotency(SUB, key, { owner, fingerprint: "fp", ids });

  /** The REST routes over the emulator's table, with commands and GitHub messages that record. */
  const rest = (ids: string[] = []) => {
    let n = 0;
    const h = buildHarness({ now: () => clock, github: { autoCloseOnMerge: "off" } });
    const github: unknown[] = [];
    const service = {
      ...h.ctx.service,
      repo,
      now: () => clock,
      newId: () => ids[n++] ?? `gen-${n}`,
      githubQueue: { send: async (m: unknown) => void github.push(m) },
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
    return { call, github, queue: h.queue };
  };

  test("a link, its event and the record on the reservation are one transaction on the owner's token", async () => {
    clock = T0;
    await putSession("e-link");
    await reserve("fx-link", "mine");
    await expect(
      repo.createLink({
        repo: "acme/app",
        number: 1,
        sessionId: "e-link",
        linkedBy: "manual",
        prState: "unknown",
        headSha: null,
        mark: { hold: hold(SUB, "fx-link", "someone-else"), effect: { kind: "link" } },
      }),
    ).rejects.toMatchObject({ name: "IdempotencyKeyLostError" });
    expect(await get("GHPR#acme/app#1", "LINK")).toBeUndefined();
    expect(await feed("link.added", "e-link")).toBe(0);
    // Nothing was written to the reservation either.
    expect((await get(`IDEMP#${SUB}#fx-link`, "R"))?.effect).toBeUndefined();

    const made = await repo.createLink({
      repo: "acme/app",
      number: 1,
      sessionId: "e-link",
      linkedBy: "manual",
      prState: "unknown",
      headSha: null,
      mark: {
        hold: hold(SUB, "fx-link", "mine"),
        effect: (link) => ({ kind: "link", link: { pr: link.pr, linkedAt: link.linkedAt } }),
      },
    });
    expect(made.created).toBe(true);
    expect(await get("GHPR#acme/app#1", "LINK")).toBeDefined();
    expect(await feed("link.added", "e-link")).toBe(1);
    expect((await get(`IDEMP#${SUB}#fx-link`, "R"))?.effect).toMatchObject({ kind: "link" });
  });

  test("a link that exists already writes no record and no second event", async () => {
    clock = T0;
    await reserve("fx-link-2", "mine");
    const again = await repo.createLink({
      repo: "acme/app",
      number: 1,
      sessionId: "e-link",
      linkedBy: "manual",
      prState: "unknown",
      headSha: null,
      mark: { hold: hold(SUB, "fx-link-2", "mine"), effect: { kind: "link" } },
    });
    expect(again.created).toBe(false);
    expect((await get(`IDEMP#${SUB}#fx-link-2`, "R"))?.effect).toBeUndefined();
    expect(await feed("link.added", "e-link")).toBe(1);
  });

  test("the retry that takes the reservation over is handed the record, and a takeover does not erase it", async () => {
    clock = T0;
    await reserve("fx-take", "dead", ["c1"]);
    await repo.createWait({
      sessionId: "e-link",
      pr: "acme/app#2",
      source: "rest",
      mark: { hold: hold(SUB, "fx-take", "dead"), effect: { kind: "wait", wait: { pr: "x" } } },
    });
    clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
    const taken = await reserve("fx-take", "retry", ["new"]);
    expect(taken).toMatchObject({
      outcome: "reserved",
      recovered: true,
      ids: ["c1"],
      effect: { kind: "wait", wait: { pr: "x" } },
    });
    // A second takeover (the retry died too) still finds it.
    clock += IDEMPOTENCY_RESERVATION_MS + 1;
    expect(await reserve("fx-take", "retry-2", ["new"])).toMatchObject({
      effect: { kind: "wait" },
    });
    // The dead call's token no longer writes.
    await expect(
      repo.deleteWait("e-link", "acme/app#2", {
        mark: { hold: hold(SUB, "fx-take", "dead"), effect: { kind: "stopWait" } },
      }),
    ).rejects.toMatchObject({ name: "IdempotencyKeyLostError" });
    expect(await get(sessionPk("e-link"), "WAIT#acme/app#2")).toBeDefined();
  });

  describe("REST: a call that died after its write", () => {
    /** What a call that died leaves: its reservation, made for the request the retry repeats. */
    const die = async (key: string, method: string, path: string, input: unknown = null) => {
      clock = T0;
      await repo.reserveIdempotency(SUB, key, {
        owner: "dead",
        fingerprint: fingerprintRequest(method, path, input),
        ids: [],
      });
    };

    test("link: the retry answers 201 with the link as made and writes nothing more", async () => {
      await putSession("e-rest-link");
      await die("fx-rest-link", "POST", "/v1/sessions/e-rest-link/links", { pr: "acme/app#20" });
      const first = await repo.createLink({
        repo: "acme/app",
        number: 20,
        sessionId: "e-rest-link",
        linkedBy: "manual",
        prState: "unknown",
        headSha: null,
        mark: {
          hold: hold(SUB, "fx-rest-link", "dead"),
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
      // A webhook updates the link before the retry comes.
      await repo.updateLinkState("acme/app#20", { prState: "merged" });
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      const r = rest();
      const retry = await r.call("POST", "/v1/sessions/e-rest-link/links", "fx-rest-link", {
        pr: "acme/app#20",
      });
      expect(retry.status).toBe(201);
      expect(JSON.parse(retry.body)).toMatchObject({
        pr: "acme/app#20",
        prState: "unknown",
        linkedAt: first.created ? first.link.linkedAt : "",
      });
      expect(await feed("link.added", "e-rest-link")).toBe(1);
      expect(await get(`IDEMP#${SUB}#fx-rest-link`, "R")).toBeUndefined();
    });

    test("unlink: the retry answers 204; a link made again meanwhile stays", async () => {
      await putSession("e-rest-unlink");
      clock = T0;
      await repo.createLink({
        repo: "acme/app",
        number: 21,
        sessionId: "e-rest-unlink",
        linkedBy: "manual",
        prState: "unknown",
        headSha: null,
      });
      await die("fx-rest-unlink", "DELETE", "/v1/sessions/e-rest-unlink/links/acme/app/21");
      await repo.deleteLink("acme/app#21", "e-rest-unlink", {
        source: "rest",
        mark: { hold: hold(SUB, "fx-rest-unlink", "dead"), effect: { kind: "unlink" } },
      });
      await repo.createLink({
        repo: "acme/app",
        number: 21,
        sessionId: "e-rest-unlink",
        linkedBy: "manual",
        prState: "unknown",
        headSha: null,
      });
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      const retry = await rest().call(
        "DELETE",
        "/v1/sessions/e-rest-unlink/links/acme/app/21",
        "fx-rest-unlink",
      );
      expect(retry.status).toBe(204);
      expect(await get("GHPR#acme/app#21", "LINK")).toBeDefined();
      expect(await feed("link.removed", "e-rest-unlink")).toBe(1);
    });

    test("wait: the retry answers 201 and asks for the check again; no second wait after it fired", async () => {
      await putSession("e-rest-wait");
      await die("fx-rest-wait", "POST", "/v1/sessions/e-rest-wait/waits", { pr: "acme/app#22" });
      await repo.createWait({
        sessionId: "e-rest-wait",
        pr: "acme/app#22",
        source: "rest",
        mark: {
          hold: hold(SUB, "fx-rest-wait", "dead"),
          effect: (w) => ({
            kind: "wait",
            wait: {
              pr: w.pr,
              repo: w.repo,
              number: w.number,
              source: w.source,
              createdAt: w.createdAt,
            },
          }),
        },
      });
      // The PR merged and the wait fired: the row is gone.
      await repo.deleteWait("e-rest-wait", "acme/app#22", { reason: "stopped", source: "webhook" });
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      const r = rest();
      const retry = await r.call("POST", "/v1/sessions/e-rest-wait/waits", "fx-rest-wait", {
        pr: "acme/app#22",
      });
      expect(retry.status).toBe(201);
      expect(await get(sessionPk("e-rest-wait"), "WAIT#acme/app#22")).toBeUndefined();
      expect(await feed("wait.registered", "e-rest-wait")).toBe(1);
      expect(r.github).toEqual([
        { kind: "wait_check", sessionId: "e-rest-wait", pr: "acme/app#22" },
      ]);
    });

    test("stop waiting: the retry answers 204 and the wait registered again stays", async () => {
      await putSession("e-rest-stop");
      clock = T0;
      await repo.createWait({ sessionId: "e-rest-stop", pr: "acme/app#23", source: "rest" });
      await die("fx-rest-stop", "DELETE", "/v1/sessions/e-rest-stop/waits/acme/app/23");
      await repo.deleteWait("e-rest-stop", "acme/app#23", {
        mark: { hold: hold(SUB, "fx-rest-stop", "dead"), effect: { kind: "stopWait" } },
      });
      await repo.createWait({ sessionId: "e-rest-stop", pr: "acme/app#23", source: "rest" });
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      const retry = await rest().call(
        "DELETE",
        "/v1/sessions/e-rest-stop/waits/acme/app/23",
        "fx-rest-stop",
      );
      expect(retry.status).toBe(204);
      expect(await get(sessionPk("e-rest-stop"), "WAIT#acme/app#23")).toBeDefined();
      expect(await feed("wait.removed", "e-rest-stop")).toBe(1);
    });

    test("an unlink whose first run never wrote says not linked, as an undisturbed call does", async () => {
      await putSession("e-rest-none");
      clock = T0;
      await die("fx-rest-none", "DELETE", "/v1/sessions/e-rest-none/links/acme/app/24");
      clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
      const retry = await rest().call(
        "DELETE",
        "/v1/sessions/e-rest-none/links/acme/app/24",
        "fx-rest-none",
      );
      expect(retry.status).toBe(409);
    });

    test.each([
      ["cancel", "POST", "/v1/sessions/e-rest-cmd/cancel", undefined, null],
      ["set config", "PATCH", "/v1/sessions/e-rest-cmd/config", { mode: "plan" }, { mode: "plan" }],
      [
        "answer permission",
        "POST",
        "/v1/sessions/e-rest-cmd/permissions/r1",
        { optionId: "allow" },
        { optionId: "allow" },
      ],
    ] as const)(
      "%s: the retry sends the command under the id the dead call kept",
      async (_name, method, path, body, input) => {
        await putSession("e-rest-cmd");
        await ddb.send(
          new PutCommand({
            TableName: table,
            Item: {
              PK: sessionPk("e-rest-cmd"),
              SK: "PERM#r1",
              requestId: "r1",
              toolCallId: "tc",
              toolCall: {},
              options: [{ optionId: "allow" }],
              consent: null,
              status: "pending",
              answer: null,
              ttl: 9_999_999_999,
            },
          }),
        );
        const key = `fx-cmd-${randomBytes(3).toString("hex")}`;
        clock = T0;
        // What the dead call left: its reservation, with the command id it kept.
        expect(
          await repo.reserveIdempotency(SUB, key, {
            owner: "dead",
            fingerprint: fingerprintRequest(method, path, input),
            ids: ["cmd-kept"],
          }),
        ).toMatchObject({ outcome: "reserved" });
        clock = T0 + IDEMPOTENCY_RESERVATION_MS + 1;
        const r = rest(["not-used"]);
        const retry = await r.call(method, path, key, body);
        expect(retry.status).toBe(202);
        expect(r.queue.commands.map((c) => c.commandId)).toEqual(["cmd-kept"]);
        expect(await get(`IDEMP#${SUB}#${key}`, "R")).toBeUndefined();
      },
    );
  });

  test("the record that the bridge handled a command", async () => {
    clock = T0;
    expect(await repo.commandHandled("cmd-xyz")).toBe(false);
    await repo.markCommandHandled("cmd-xyz", "e-link");
    expect(await repo.commandHandled("cmd-xyz")).toBe(true);
    const item = await get("CMD#cmd-xyz", "A");
    expect(item?.ttl).toBeGreaterThan(T0 / 1000);
    // Marking again is not an error (a redelivery that finds no record yet).
    await repo.markCommandHandled("cmd-xyz", "e-link");
  });
});

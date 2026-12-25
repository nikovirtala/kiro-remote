/**
 * A retry after the function died, over /mcp (the in-process client on the real Repository over
 * the in-memory DynamoDB), for link, unlink, wait, stop waiting, set config, cancel and answer
 * permission. The first call ends (a) before anything is written or (c) after everything and
 * before its result is stored; the reservation runs out and the same call comes again with the
 * same key. What it answers and leaves behind is compared with an undisturbed call. The REST
 * routes and the points in between are covered in api/test/idempotency-retry-after-death.test.ts.
 */

import { IDEMPOTENCY_RESERVATION_MS, Repository, sessionPk } from "@nikovirtala/kiro-remote-core";
import {
  DedupQueue,
  HoldableDdb,
  MemoryDdb,
  MemoryS3,
  notIdempotency,
  sessionItem,
} from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, it } from "vitest";
import { InProcessClient } from "../src/client.ts";
import { principal } from "./helpers.ts";

const P = principal();
const PR = "acme/app#7";
const atCompletion = (name: string, input: Record<string, unknown>): boolean =>
  name === "TransactWriteCommand" && JSON.stringify(input).includes('"SK":"A"');

function build() {
  const clock = { t: Date.now() };
  const now = () => clock.t;
  const mem = new MemoryDdb();
  const ddb = new HoldableDdb(mem);
  const repo = new Repository({
    ddb: ddb as never,
    s3: new MemoryS3() as never,
    tableName: "t",
    bucketName: "b",
    now,
  });
  const queue = new DedupQueue(now, 0);
  const github: unknown[] = [];
  let n = 0;
  const client = new InProcessClient({
    service: {
      repo,
      queue,
      allowedRepos: ["*/*"],
      now,
      newId: () => `id-${++n}`,
      githubQueue: { send: async (m) => void github.push(m) },
      sleep: async () => {},
    },
    repo,
    kiroCliVersion: async () => "1.2.3",
  });
  mem.put(sessionItem("s1", { status: "idle", repos: ["acme/app"], createdBy: "user-1" }));
  mem.put({
    PK: sessionPk("s1"),
    SK: "PERM#r1",
    requestId: "r1",
    toolCallId: "tc",
    toolCall: {},
    options: [{ optionId: "allow" }],
    consent: null,
    status: "pending",
    answer: null,
    ttl: 9_999_999_999,
  });
  const rows = (sk: string): number =>
    mem.items().filter((i) => String(i.SK).startsWith(sk) && String(i.PK) === "SESSION#s1").length;
  const tally = () => ({
    links: rows("LINK#"),
    waits: rows("WAIT#"),
    feed: mem
      .items()
      .filter((i) => String(i.PK).startsWith("FEED#") && i.type)
      .map((i) => i.type)
      .sort(),
    commands: [...new Map(queue.sent.map((c) => [c.commandId, c.kind])).values()].sort(),
    github: [...new Set(github.map((m) => JSON.stringify(m)))],
    reservations: mem.items().filter((i) => i.SK === "R").length,
  });
  return { clock, mem, ddb, client, queue, tally };
}
type Built = ReturnType<typeof build>;

const key = (k: string) => ({ idempotencyKey: k });

interface Case {
  name: string;
  setup?: (t: Built) => Promise<unknown>;
  run: (t: Built, k: string) => Promise<unknown>;
}

const CASES: Case[] = [
  { name: "link", run: (t, k) => t.client.linkPullRequest(P, "s1", { pr: PR }, key(k)) },
  {
    name: "unlink",
    setup: (t) => t.client.linkPullRequest(P, "s1", { pr: PR }),
    run: (t, k) => t.client.unlinkPullRequest(P, "s1", { pr: PR }, key(k)),
  },
  { name: "wait", run: (t, k) => t.client.waitForPullRequest(P, "s1", { pr: PR }, key(k)) },
  {
    name: "stop waiting",
    setup: (t) => t.client.waitForPullRequest(P, "s1", { pr: PR }),
    run: (t, k) => t.client.stopWaitingForPullRequest(P, "s1", { pr: PR }, key(k)),
  },
  { name: "set config", run: (t, k) => t.client.setConfig(P, "s1", { mode: "plan" }, key(k)) },
  { name: "cancel", run: (t, k) => t.client.cancelTurn(P, "s1", key(k)) },
  {
    name: "answer permission",
    run: (t, k) => t.client.answerPermission(P, "s1", "r1", { optionId: "allow" }, key(k)),
  },
];

describe.each(CASES)("$name over /mcp: the retry of a call that died", (c) => {
  it.each(["(a) before the write", "(c) after all"])(
    "%s: one effect, and the answer of an undisturbed call",
    async (point) => {
      const t = build();
      await c.setup?.(t);
      const hold = t.ddb.holdNext(
        point.startsWith("(a)")
          ? (() => {
              let reserved = false;
              return (name, input) => {
                reserved ||= name === "UpdateCommand" && JSON.stringify(input).includes("IDEMP#");
                return reserved && notIdempotency(name, input);
              };
            })()
          : atCompletion,
      );
      void c.run(t, "k-died");
      await hold.entered;
      t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;

      const retry = await c.run(t, "k-died");
      const u = build();
      await c.setup?.(u);
      const undisturbed = await c.run(u, "k-undisturbed");

      const strip = (v: unknown) =>
        JSON.stringify(v ?? null).replace(/"(linkedAt|createdAt)":"[^"]*"/g, "");
      expect(strip(retry)).toBe(strip(undisturbed));
      expect(t.tally()).toEqual(u.tally());
    },
  );
});

describe("the same calls without a key behave as before (/mcp)", () => {
  it("unlink and stop waiting twice: the second fails, as it did", async () => {
    const t = build();
    await t.client.linkPullRequest(P, "s1", { pr: PR });
    await t.client.unlinkPullRequest(P, "s1", { pr: PR });
    await expect(t.client.unlinkPullRequest(P, "s1", { pr: PR })).rejects.toThrow(/not linked/);
    await t.client.waitForPullRequest(P, "s1", { pr: PR });
    await t.client.stopWaitingForPullRequest(P, "s1", { pr: PR });
    await expect(t.client.stopWaitingForPullRequest(P, "s1", { pr: PR })).rejects.toThrow(
      /not waiting/,
    );
    expect(t.tally().reservations).toBe(0);
  });

  it("cancel twice: two commands", async () => {
    const t = build();
    await t.client.cancelTurn(P, "s1");
    await t.client.cancelTurn(P, "s1");
    expect(new Set(t.queue.sent.map((c) => c.commandId)).size).toBe(2);
  });
});

describe("a call that lost its key to a retry over /mcp", () => {
  it("is told idempotency-key-in-progress and writes nothing", async () => {
    const t = build();
    // The first call is held at the transaction of its write; its reservation runs out, and a
    // retry takes the key and is held at its own write.
    const firstHold = t.ddb.holdNext((name) => name === "TransactWriteCommand");
    const late = t.client.linkPullRequest(P, "s1", { pr: PR }, key("k-late"));
    const settled = late.then(
      () => "answered",
      (err: Error) => err.message,
    );
    await firstHold.entered;
    t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
    const retryHold = t.ddb.holdNext((name) => name === "TransactWriteCommand");
    const retry = t.client.linkPullRequest(P, "s1", { pr: PR }, key("k-late"));
    await retryHold.entered;

    firstHold.release();
    expect(await settled).toMatch(/^idempotency-key-in-progress:/);
    expect(t.tally().links).toBe(0);

    retryHold.release();
    await retry;
    expect(t.tally().links).toBe(1);
    expect(t.tally().feed).toEqual(["link.added"]);
  });
});

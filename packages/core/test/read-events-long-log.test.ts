/**
 * readEvents with `types` over a log longer than one DynamoDB page (1 MB), issue n76qs6m8.
 *
 * The same tests run on the real Repository over the in-memory DynamoDB (which cuts a Query at
 * 1 MB like DynamoDB) and, with KIRO_REMOTE_EMULATOR_TEST=1, on the AWS Emulator, whose Query has
 * DynamoDB's own limit. The emulator run refuses anything but a loopback endpoint and proves the
 * paging only, never permissions (see docs/testing.md).
 *
 * Events are put by hand (their seq, type, ts and size are the test's own), about 30 KB each, so a
 * page holds a few dozen. Where a test needs the edge of a page it asks the repository for it.
 */

import { randomBytes } from "node:crypto";
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  EVENT_GAP_WAIT_MS,
  EVENTS_MAX_PAGES_PER_POLL,
  EVENTS_MAX_WAIT_SECONDS,
  EVENTS_POLL_INTERVAL_MS,
  type EventsPage,
  type Principal,
  Repository,
  readEvents,
  type ServiceDeps,
  SessionNotFoundError,
  sessionPk,
} from "../src/index.ts";
import { MemoryDdb, MemoryS3, sessionItem } from "../src/testing/memory-ddb.ts";
import { emulatorEnabled } from "../src/testing/suites.ts";

const EMULATOR = emulatorEnabled();
const OWNER: Principal = { sub: "u1", clientId: "c", scopes: ["sessions:read"] };
const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const ENDS = ["turn.completed", "turn.failed"];
/** The text of a filler event: about 30 KB, so a 1 MB page holds some 34 and stays under the 64 KB inline limit. */
const FILLER = "x".repeat(30_000);

type Send = (cmd: unknown) => Promise<unknown>;

interface Backend {
  name: string;
  /** The client the Repository uses, counting its event Queries. */
  ddb: { send: Send };
  put(item: Record<string, unknown>): Promise<void>;
  remove(pk: string, sk: string): Promise<void>;
  repo: Repository;
  /** The `after` of every event Query since the last reset. */
  froms: number[];
  table: string;
}

function backends(): Array<{ name: string; skip: boolean; make: () => Promise<Backend> }> {
  return [
    {
      name: "the in-memory DynamoDB",
      skip: false,
      make: async () => {
        const mem = new MemoryDdb();
        return wrap("memory", mem as unknown as { send: Send }, "t", async () => {});
      },
    },
    {
      name: "the AWS Emulator",
      skip: !EMULATOR,
      make: async () => {
        const endpoint = process.env.AWS_ENDPOINT_URL ?? "";
        if (!/^https:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(endpoint)) {
          throw new Error(
            `refusing to run: AWS_ENDPOINT_URL=${endpoint} is not a loopback emulator`,
          );
        }
        const table = `kr-long-log-${randomBytes(4).toString("hex")}`;
        const raw = new DynamoDBClient({});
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
        const b = wrap(
          "emulator",
          DynamoDBDocumentClient.from(raw) as unknown as { send: Send },
          table,
          async () => {
            await raw.send(new DeleteTableCommand({ TableName: table })).catch(() => undefined);
          },
        );
        return b;
      },
    },
  ];
}

const cleanups: Array<() => Promise<void>> = [];

function wrap(
  name: string,
  inner: { send: Send },
  table: string,
  cleanup: () => Promise<void>,
): Backend {
  cleanups.push(cleanup);
  const froms: number[] = [];
  const ddb = {
    send: async (cmd: {
      constructor: { name: string };
      input: {
        KeyConditionExpression?: string;
        ExpressionAttributeValues?: Record<string, unknown>;
      };
    }) => {
      if (
        cmd.constructor.name === "QueryCommand" &&
        cmd.input.KeyConditionExpression?.includes("BETWEEN")
      ) {
        const from = String(cmd.input.ExpressionAttributeValues?.[":from"]);
        froms.push(Number(from.slice("EVT#".length)) - 1);
      }
      return inner.send(cmd);
    },
  };
  const repo = new Repository({
    ddb: ddb as never,
    s3: new MemoryS3() as never,
    tableName: table,
    bucketName: "b",
    now: () => NOW,
  });
  return {
    name,
    ddb,
    repo,
    froms,
    table,
    put: async (item) => {
      await ddb.send(new PutCommand({ TableName: table, Item: item }) as never);
    },
    remove: async (pk, sk) => {
      await ddb.send(new DeleteCommand({ TableName: table, Key: { PK: pk, SK: sk } }) as never);
    },
  };
}

interface Log {
  b: Backend;
  id: string;
  deps: ServiceDeps;
  sleeps: number[];
  setClock(t: number): void;
  onSleep(fn: (n: number) => void | Promise<void>): void;
  /** Event Queries since the last reset. */
  queries(): number;
  reset(): void;
  /** Put events `from..to` with the type of `typeAt(seq)`; `ts` defaults to the clock. */
  fill(
    from: number,
    to: number,
    typeAt?: (seq: number) => string,
    opts?: { ts?: number },
  ): Promise<void>;
  /** The last seq of every page of the log after `after`, as the repository cuts it. */
  edges(after?: number): Promise<number[]>;
  /** Set the session's status. */
  setStatus(status: string): Promise<void>;
}

async function openLog(b: Backend, id: string): Promise<Log> {
  await b.put(sessionItem(id, { createdBy: "u1", status: "running" }));
  let clock = NOW;
  const sleeps: number[] = [];
  let hook: ((n: number) => void | Promise<void>) | undefined;
  const deps = {
    repo: b.repo,
    queue: { enqueue: async () => {} },
    allowedRepos: [],
    now: () => clock,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
      await hook?.(sleeps.length);
    },
  } as ServiceDeps;
  return {
    b,
    id,
    deps,
    sleeps,
    setClock: (t) => {
      clock = t;
    },
    onSleep: (fn) => {
      hook = fn;
    },
    queries: () => b.froms.length,
    reset: () => {
      b.froms.length = 0;
      sleeps.length = 0;
    },
    fill: async (from, to, typeAt = () => "message.chunk", opts = {}) => {
      const seqs = Array.from({ length: to - from + 1 }, (_, i) => from + i);
      for (let i = 0; i < seqs.length; i += 25) {
        await Promise.all(
          seqs.slice(i, i + 25).map((seq) => {
            const type = typeAt(seq);
            return b.put({
              PK: sessionPk(id),
              SK: `EVT#${String(seq).padStart(12, "0")}`,
              seq,
              turnId: "T1",
              ts: new Date(opts.ts ?? clock).toISOString(),
              type,
              rawType: type === "message.chunk" ? "agent_message_chunk" : "turn_end",
              replay: false,
              payload: { type, content: { type: "text", text: FILLER } },
              ttl: 9_999_999_999,
            });
          }),
        );
      }
    },
    edges: async (after = 0) => {
      const out: number[] = [];
      let cursor = after;
      for (;;) {
        const page = await b.repo.queryEventsPage(id, cursor);
        const last = page.items[page.items.length - 1];
        if (!last) {
          return out;
        }
        out.push(last.seq);
        cursor = last.seq;
      }
    },
    setStatus: async (status) => {
      await b.put(sessionItem(id, { createdBy: "u1", status }));
    },
  };
}

const seqs = (p: EventsPage): number[] => p.events.map((e) => e.seq);
const poll = (l: Log, after: number, args: { wait?: number; types?: string[] } = {}) =>
  readEvents(l.deps, OWNER, l.id, {
    after,
    wait: args.wait ?? 0,
    ...(args.types ? { types: args.types } : {}),
  });

for (const backend of backends()) {
  describe.skipIf(backend.skip)(
    `a filtered events poll over a log longer than 1 MB, on ${backend.name}`,
    () => {
      let b: Backend;
      let n = 0;
      const open = () => openLog(b, `L${++n}`);

      beforeAll(async () => {
        b = await backend.make();
      });
      afterAll(async () => {
        for (const c of cleanups.splice(0)) {
          await c();
        }
      });

      test("the log really is cut at 1 MB: a Query of 40 events of 30 KB answers with more behind it", async () => {
        const l = await open();
        await l.fill(1, 40);
        const page = await b.repo.queryEventsPage(l.id, 0);
        expect(page.more).toBe(true);
        expect(page.items.length).toBeLessThan(40);
        expect((await l.edges()).length).toBe(2);
      });

      test("more than 1 MB of events that do not match, then one that does: the poll gives it", async () => {
        const l = await open();
        await l.fill(1, 40);
        await l.fill(41, 41, () => "turn.completed");
        l.reset();
        const page = await poll(l, 0, { types: ENDS });
        expect(seqs(page)).toEqual([41]);
        expect(page.nextCursor).toBe(41);
        expect(page.held).toBeUndefined();
        expect(l.sleeps).toEqual([]);
        // Two pages, read one after the other from where the first ended.
        expect(l.queries()).toBe(2);
        expect(l.b.froms[0]).toBe(0);
        expect(l.b.froms[1]).toBe((await l.edges())[0]);
      });

      test("more than two pages of events that do not match, then one that does", async () => {
        const l = await open();
        await l.fill(1, 140);
        await l.fill(141, 141, () => "turn.failed");
        const pages = (await l.edges()).length;
        expect(pages).toBeGreaterThan(3);
        l.reset();
        const page = await poll(l, 0, { types: ENDS });
        expect(seqs(page)).toEqual([141]);
        expect(l.queries()).toBe(pages);
      });

      test("a match in the first page and one in the second: the first page only is given, the next poll gives the other", async () => {
        const l = await open();
        await l.fill(1, 70, (s) => (s === 5 || s === 60 ? "turn.completed" : "message.chunk"));
        const [firstEdge] = await l.edges();
        expect(firstEdge).toBeLessThan(60);
        l.reset();
        const first = await poll(l, 0, { types: ENDS });
        expect(seqs(first)).toEqual([5]);
        expect(first.nextCursor).toBe(5);
        expect(l.queries()).toBe(1);
        const second = await poll(l, first.nextCursor, { types: ENDS });
        expect(seqs(second)).toEqual([60]);
        expect(second.nextCursor).toBe(60);
        const third = await poll(l, second.nextCursor, { types: ENDS });
        expect(third).toMatchObject({ events: [], nextCursor: 60 });
      });

      test("without types the read stays one Query: the first page is what it gives", async () => {
        const l = await open();
        await l.fill(1, 80);
        const [edge] = await l.edges();
        l.reset();
        const page = await poll(l, 0);
        expect(page.events.at(-1)?.seq).toBe(edge);
        expect(page.nextCursor).toBe(edge);
        expect(l.queries()).toBe(1);
      });

      test("a young gap at a page's edge holds everything behind it; nothing after the next page is read", async () => {
        const l = await open();
        await l.fill(1, 100);
        const [edge] = await l.edges();
        await l.fill(101, 101, () => "turn.completed");
        await b.remove(sessionPk(l.id), `EVT#${String((edge as number) + 1).padStart(12, "0")}`);
        l.reset();

        // The first event of page two is edge + 2, and it is as old as the clock: young.
        const held = await poll(l, 0, { types: ENDS });
        expect(held).toMatchObject({ events: [], nextCursor: 0, held: true });
        expect(l.queries()).toBe(2);

        // The missing event is stored (it ends a turn). Everything before it is passed once, in order.
        await l.fill((edge as number) + 1, (edge as number) + 1, () => "turn.completed");
        const next = await poll(l, 0, { types: ENDS });
        expect(seqs(next)).toEqual([(edge as number) + 1]);
        expect(next.held).toBeUndefined();
        const last = await poll(l, next.nextCursor, { types: ENDS });
        expect(seqs(last)).toEqual([101]);
      });

      test("a young gap inside a page, with more pages behind it, holds the poll at once: the page is read once", async () => {
        const l = await open();
        await l.fill(1, 100);
        await l.fill(101, 101, () => "turn.completed");
        await b.remove(sessionPk(l.id), `EVT#${String(10).padStart(12, "0")}`);
        l.reset();
        const held = await poll(l, 0, { types: ENDS });
        expect(held).toMatchObject({ events: [], nextCursor: 0, held: true });
        expect(l.queries()).toBe(1);
      });

      test("an old gap at a page's edge is passed, and the match behind it is given", async () => {
        const l = await open();
        await l.fill(1, 100, undefined, { ts: NOW - EVENT_GAP_WAIT_MS - 5_000 });
        const [edge] = await l.edges();
        await l.fill(101, 101, () => "turn.completed", { ts: NOW - EVENT_GAP_WAIT_MS - 5_000 });
        await b.remove(sessionPk(l.id), `EVT#${String((edge as number) + 1).padStart(12, "0")}`);
        const page = await poll(l, 0, { types: ENDS });
        expect(seqs(page)).toEqual([101]);
        expect(page.held).toBeUndefined();
      });

      test("a gap that is young by a second and old after it: the poll waits for it to run out, and does not read the pages before it again", async () => {
        const l = await open();
        const age = EVENT_GAP_WAIT_MS - 3_500;
        await l.fill(1, 100, undefined, { ts: NOW - age });
        const [edge] = await l.edges();
        await l.fill(101, 101, () => "turn.completed", { ts: NOW - age });
        await b.remove(sessionPk(l.id), `EVT#${String((edge as number) + 1).padStart(12, "0")}`);
        l.reset();
        const page = await poll(l, 0, { types: ENDS, wait: EVENTS_MAX_WAIT_SECONDS });
        expect(seqs(page)).toEqual([101]);
        expect(l.sleeps).toHaveLength(4);
        // The first look read pages one and two; each look after it starts at the place reached.
        expect(l.b.froms.slice(0, 2)).toEqual([0, edge]);
        expect(l.b.froms.slice(2, 5)).toEqual([edge, edge, edge]);
        expect(l.b.froms.filter((f) => f === 0)).toHaveLength(1);
      });

      test("a missing event stored while the poll waits is given, behind a long log: the place never passes a gap that can still be filled", async () => {
        const l = await open();
        await l.fill(1, 100);
        const [edge] = await l.edges();
        await l.fill(101, 101, () => "message.chunk");
        await b.remove(sessionPk(l.id), `EVT#${String((edge as number) + 1).padStart(12, "0")}`);
        l.onSleep(async (count) => {
          if (count === 3) {
            await l.fill((edge as number) + 1, (edge as number) + 1, () => "turn.completed", {
              ts: NOW,
            });
          }
        });
        l.reset();
        const page = await poll(l, 0, { types: ENDS, wait: EVENTS_MAX_WAIT_SECONDS });
        expect(seqs(page)).toEqual([(edge as number) + 1]);
        expect(l.sleeps).toHaveLength(3);
        // What a read from the start would give now is what the poll gave.
        l.onSleep(() => {});
        expect(seqs(await poll(l, 0, { types: ENDS }))).toEqual(seqs(page));
      });

      test("an event stored while the poll waits, behind a long log, is given by the look that finds it", async () => {
        const l = await open();
        await l.fill(1, 90);
        const pages = (await l.edges()).length;
        l.onSleep(async (count) => {
          if (count === 4) {
            await l.fill(91, 91, () => "turn.completed");
          }
        });
        l.reset();
        const page = await poll(l, 0, { types: ENDS, wait: EVENTS_MAX_WAIT_SECONDS });
        expect(seqs(page)).toEqual([91]);
        expect(l.sleeps).toHaveLength(4);
        // The pages once, then one Query after each sleep from the last event it had looked at.
        expect(l.queries()).toBe(pages + 4);
        expect(l.b.froms.slice(pages)).toEqual(Array(4).fill(90));
      });

      test("a log under 1 MB with nothing new for 20 seconds costs what it cost on main: one Query a second", async () => {
        const l = await open();
        await l.fill(1, 10);
        for (const types of [undefined, ENDS]) {
          l.reset();
          const page = await poll(l, 10, {
            wait: EVENTS_MAX_WAIT_SECONDS,
            ...(types ? { types } : {}),
          });
          expect(page).toMatchObject({ events: [], nextCursor: 10 });
          expect(l.sleeps).toEqual(Array(20).fill(EVENTS_POLL_INTERVAL_MS));
          expect(l.queries()).toBe(21);
        }
        // After a cursor behind the log, a filtered look reads the log once and then only what is new.
        l.reset();
        await poll(l, 0, { wait: EVENTS_MAX_WAIT_SECONDS, types: ENDS });
        expect(l.queries()).toBe(21);
      });

      test("a long log with nothing new for 20 seconds reads its pages once and then one Query a second", async () => {
        const l = await open();
        await l.fill(1, 90);
        const pages = (await l.edges()).length;
        expect(pages).toBeGreaterThan(2);
        l.reset();
        const page = await poll(l, 0, { wait: EVENTS_MAX_WAIT_SECONDS, types: ENDS });
        // Nothing was found and nothing bounded the poll: the cursor stays where it was.
        expect(page).toMatchObject({ events: [], nextCursor: 0, turnStatus: "running" });
        expect(page.held).toBeUndefined();
        expect(l.sleeps).toHaveLength(20);
        expect(l.queries()).toBe(pages + 20);
      });

      test("the bound: after EVENTS_MAX_PAGES_PER_POLL pages without a match the poll answers at once, with the cursor at the last event it looked at; the next poll goes on from there", async () => {
        const l = await open();
        // Page after page of 60 KB events: more than the bound, then one that matches.
        const total = EVENTS_MAX_PAGES_PER_POLL * 20 + 20;
        await fillBig(l, 1, total);
        await l.fill(total + 1, total + 1, () => "turn.completed");
        const edges = await l.edges();
        expect(edges.length).toBeGreaterThan(EVENTS_MAX_PAGES_PER_POLL);
        l.reset();

        const first = await poll(l, 0, { types: ENDS, wait: EVENTS_MAX_WAIT_SECONDS });
        expect(first.events).toEqual([]);
        expect(first.held).toBeUndefined();
        expect(first.nextCursor).toBe(edges[EVENTS_MAX_PAGES_PER_POLL - 1]);
        expect(l.queries()).toBe(EVENTS_MAX_PAGES_PER_POLL);
        expect(l.sleeps).toEqual([]);

        l.reset();
        const second = await poll(l, first.nextCursor, {
          types: ENDS,
          wait: EVENTS_MAX_WAIT_SECONDS,
        });
        expect(seqs(second)).toEqual([total + 1]);
        expect(l.queries()).toBe(edges.length - EVENTS_MAX_PAGES_PER_POLL);
        expect(l.b.froms[0]).toBe(first.nextCursor);
      }, 120_000);

      test("the bound counts every Query of the poll, the quiet looks too, not those of one look", async () => {
        const l = await open();
        const per = 17 * 10;
        await fillBig(l, 1, per);
        expect((await l.edges()).length).toBeGreaterThanOrEqual(9);
        l.onSleep(async (count) => {
          if (count === 1) {
            await fillBig(l, per + 1, 3 * per);
          }
        });
        l.reset();
        const page = await poll(l, 0, { types: ENDS, wait: EVENTS_MAX_WAIT_SECONDS });
        expect(page.events).toEqual([]);
        expect(l.sleeps).toHaveLength(1);
        expect(l.queries()).toBe(EVENTS_MAX_PAGES_PER_POLL);
        // The last event of the 16th page the poll read (the pages after the first look start where
        // the log ended then, not at the edges of the whole log).
        const sixteenth = await b.repo.queryEventsPage(
          l.id,
          l.b.froms[EVENTS_MAX_PAGES_PER_POLL - 1] as number,
        );
        expect(page.nextCursor).toBe(sixteenth.items.at(-1)?.seq);
      }, 120_000);

      test("a walk with nextCursor over a long log gives every event once and in order, with and without types", async () => {
        const l = await open();
        const ends = new Set([5, 33, 34, 35, 70, 71, 140, 150, 151]);
        await l.fill(1, 151, (s) =>
          ends.has(s) ? (s % 2 ? "turn.completed" : "turn.failed") : "message.chunk",
        );
        const all = Array.from({ length: 151 }, (_, i) => i + 1);

        for (const [types, wanted] of [
          [undefined, all],
          [ENDS, [...ends].sort((x, y) => x - y)],
          [["turn.completed"], [...ends].filter((s) => s % 2).sort((x, y) => x - y)],
        ] as const) {
          const got: number[] = [];
          let cursor = 0;
          for (let i = 0; i < 50; i++) {
            const page = await poll(l, cursor, types ? { types: [...types] } : {});
            got.push(...seqs(page));
            if (page.nextCursor === cursor && page.events.length === 0) {
              break;
            }
            cursor = page.nextCursor;
          }
          expect(got).toEqual(wanted);
        }
      });

      test("a walk over a log of more pages than the bound gives every match once and in order", async () => {
        const l = await open();
        const total = EVENTS_MAX_PAGES_PER_POLL * 20 + 60;
        const ends = new Set([3, 120, 121, total - 1, total]);
        await fillBig(l, 1, total, (s) => (ends.has(s) ? "turn.completed" : "message.chunk"));
        const got: number[] = [];
        let cursor = 0;
        let polls = 0;
        for (; polls < 50; polls++) {
          const page = await poll(l, cursor, { types: ENDS });
          got.push(...seqs(page));
          if (page.nextCursor === cursor && page.events.length === 0) {
            break;
          }
          cursor = page.nextCursor;
        }
        expect(got).toEqual([...ends].sort((x, y) => x - y));
        expect(polls).toBeGreaterThan(2);
      }, 120_000);

      test("a session deleted during the poll still surfaces, behind a long log", async () => {
        const l = await open();
        await l.fill(1, 90);
        l.onSleep(async (count) => {
          if (count === 2) {
            await l.setStatus("deleted");
          }
        });
        await expect(
          poll(l, 0, { types: ENDS, wait: EVENTS_MAX_WAIT_SECONDS }),
        ).rejects.toBeInstanceOf(SessionNotFoundError);
        expect(l.sleeps).toHaveLength(2);
      });

      test("turnStatus is the session's status at the last look", async () => {
        const l = await open();
        await l.fill(1, 90);
        l.onSleep(async (count) => {
          if (count === 2) {
            await l.setStatus("idle");
          }
        });
        const page = await poll(l, 0, { types: ENDS, wait: 3 });
        expect(page).toMatchObject({ events: [], nextCursor: 0, turnStatus: "idle" });
      });

      test("queryEvents with types goes on to the next page while a page has no match", async () => {
        const l = await open();
        await l.fill(1, 80);
        await l.fill(81, 81, () => "turn.completed");
        const got = await b.repo.queryEvents(l.id, 0, { types: ENDS });
        expect(got.map((e) => e.seq)).toEqual([81]);
        expect((await b.repo.queryEvents(l.id, 0, { types: ["tool.call"] })).length).toBe(0);
      });
    },
  );
}

/** Events of about 60 KB (under the 64 KB inline limit), so a page holds only 17. */
async function fillBig(
  l: Log,
  from: number,
  to: number,
  typeAt: (s: number) => string = () => "message.chunk",
): Promise<void> {
  const big = "y".repeat(60_000);
  for (let s = from; s <= to; s += 25) {
    await Promise.all(
      Array.from({ length: Math.min(25, to - s + 1) }, (_, i) => {
        const seq = s + i;
        const type = typeAt(seq);
        return l.b.put({
          PK: sessionPk(l.id),
          SK: `EVT#${String(seq).padStart(12, "0")}`,
          seq,
          turnId: "T1",
          ts: new Date(NOW).toISOString(),
          type,
          rawType: "x",
          replay: false,
          payload: { type, content: { type: "text", text: big } },
          ttl: 9_999_999_999,
        });
      }),
    );
  }
}

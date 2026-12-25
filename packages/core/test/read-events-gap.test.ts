/**
 * readEvents (the events long poll) and an event that is stored after a later one: on the real
 * Repository over the in-memory DynamoDB, with the first of two event puts held. The in-process
 * client and REST run the same service call; their own tests are in packages/mcp and packages/api.
 */

import { describe, expect, it } from "vitest";
import {
  EVENT_GAP_WAIT_MS,
  EVENTS_MAX_WAIT_SECONDS,
  EVENTS_POLL_INTERVAL_MS,
  type Principal,
  Repository,
  readEvents,
  type ServiceDeps,
  sessionPk,
} from "../src/index.ts";
import { MemoryDdb, MemoryS3, sessionItem } from "../src/testing/memory-ddb.ts";

const OWNER: Principal = { sub: "u1", clientId: "c", scopes: ["sessions:read"] };
const NOW = Date.parse("2026-11-26T12:00:00.000Z");

function setup(session: Record<string, unknown> = {}) {
  const mem = new MemoryDdb();
  let release: () => void = () => {};
  let armed = false;
  let queries = 0;
  const ddb = {
    send: async (c: {
      constructor: { name: string };
      input: { Item?: { SK?: string }; KeyConditionExpression?: string };
    }) => {
      if (
        armed &&
        c.constructor.name === "PutCommand" &&
        String(c.input.Item?.SK).startsWith("EVT#")
      ) {
        armed = false;
        await new Promise<void>((r) => {
          release = r;
        });
      }
      if (
        c.constructor.name === "QueryCommand" &&
        c.input.KeyConditionExpression?.includes("BETWEEN")
      ) {
        queries++;
      }
      return mem.send(c as never);
    },
  };
  const repo = new Repository({
    ddb: ddb as never,
    s3: new MemoryS3() as never,
    tableName: "t",
    bucketName: "b",
    now: () => NOW,
  });
  mem.put(sessionItem("S1", { createdBy: "u1", status: "running", ...session }));
  let clock = NOW;
  const sleeps: number[] = [];
  const deps = {
    repo,
    queue: { enqueue: async () => {} },
    allowedRepos: [],
    now: () => clock,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
      await onSleep?.(sleeps.length);
    },
  } as ServiceDeps;
  let onSleep: ((n: number) => void | Promise<void>) | undefined;
  return {
    mem,
    repo,
    deps,
    sleeps,
    queries: () => queries,
    resetQueries: () => {
      queries = 0;
    },
    /** The next event put waits until `release()`. */
    hold: () => {
      armed = true;
    },
    release: () => release(),
    setClock: (t: number) => {
      clock = t;
    },
    clock: () => clock,
    onSleep: (fn: (n: number) => void | Promise<void>) => {
      onSleep = fn;
    },
  };
}

const write = (
  repo: Repository,
  type: string,
  text: string,
  ts = new Date(NOW).toISOString(),
): Promise<number> =>
  repo.appendEvent("S1", {
    turnId: "T1",
    ts,
    type,
    rawType: type === "message.chunk" ? "agent_message_chunk" : "turn_end",
    replay: false,
    payload: { type, content: { type: "text", text } },
  });

/** An event row put by hand, with the seq and ts a writer gave it (no META number is taken). */
function putEvent(mem: MemoryDdb, seq: number, ts: number, type = "message.chunk"): void {
  mem.put({
    PK: sessionPk("S1"),
    SK: `EVT#${String(seq).padStart(12, "0")}`,
    seq,
    turnId: "T1",
    ts: new Date(ts).toISOString(),
    type,
    rawType: "x",
    replay: false,
    payload: { seq },
    ttl: 9_999_999_999,
  });
}

const tick = () => new Promise((r) => setTimeout(r, 5));

/** Two events: 1 is stored after 2. Event 1 is a message.chunk, event 2 a turn.completed. */
const FILTERS: Array<{ name: string; types?: string[]; wanted: number[] }> = [
  { name: "no filter", wanted: [1, 2] },
  {
    name: "a filter that matches both",
    types: ["message.chunk", "turn.completed"],
    wanted: [1, 2],
  },
  { name: "a filter that matches the held one", types: ["message.chunk"], wanted: [1] },
  { name: "a filter that matches the later one", types: ["turn.completed"], wanted: [2] },
  { name: "a filter that matches none", types: ["tool.call"], wanted: [] },
];

describe("an event stored after a later one", () => {
  it.each(FILTERS)("is not skipped: $name", async ({ types, wanted }) => {
    const t = setup();
    t.hold();
    const slow = write(t.repo, "message.chunk", "first");
    await tick();
    await write(t.repo, "turn.completed", "second");
    const args = { wait: 0, ...(types ? { types } : {}) };

    const a = await readEvents(t.deps, OWNER, "S1", { after: 0, ...args });
    t.release();
    await slow;
    const b = await readEvents(t.deps, OWNER, "S1", { after: a.nextCursor, ...args });
    // The events given by the two polls, which pass each nextCursor on: each once.
    expect([...a.events, ...b.events].map((e) => e.seq)).toEqual(wanted);

    // Event 2 is stored and event 1 is not: nothing is given, and the cursor stays.
    expect(a.events).toEqual([]);
    expect(a.nextCursor).toBe(0);
    expect(a.held).toBe(true);
    expect(b.events.map((e) => e.seq)).toEqual(wanted);
    expect(b.held).toBeUndefined();
    expect(b.nextCursor).toBe(wanted.at(-1) ?? 0);
    // Nothing is given twice.
    const c = await readEvents(t.deps, OWNER, "S1", { after: b.nextCursor, ...args });
    expect(c.events).toEqual([]);
  });

  it("is given as it comes when the poll waits for it", async () => {
    const t = setup();
    t.hold();
    const slow = write(t.repo, "message.chunk", "first");
    await tick();
    await write(t.repo, "message.chunk", "second");
    t.onSleep(async (n) => {
      if (n === 5) {
        t.release();
        await slow;
      }
    });
    const page = await readEvents(t.deps, OWNER, "S1", { after: 0, wait: 20 });
    expect(page.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(page.nextCursor).toBe(2);
    expect(t.sleeps).toHaveLength(5);
  });

  it("with wait 0 answers what comes before the gap", async () => {
    const t = setup({ eventSeq: 4 });
    putEvent(t.mem, 1, NOW);
    putEvent(t.mem, 2, NOW);
    putEvent(t.mem, 4, NOW);
    const page = await readEvents(t.deps, OWNER, "S1", { after: 0, wait: 0 });
    expect(page.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(page).toMatchObject({ nextCursor: 2, held: true });
    expect(t.sleeps).toEqual([]);
  });

  it("a poll behind a gap waits like a poll with nothing new, and answers nothing at its deadline", async () => {
    const t = setup({ eventSeq: 3 });
    putEvent(t.mem, 1, NOW);
    putEvent(t.mem, 3, NOW);
    // Held: event 2 is missing, event 3 is young.
    const behind = await readEvents(t.deps, OWNER, "S1", { after: 1, wait: 20 });
    expect(behind).toMatchObject({ events: [], nextCursor: 1, held: true });
    expect(t.sleeps).toEqual(Array(20).fill(EVENTS_POLL_INTERVAL_MS));
    const heldQueries = t.queries();

    const nothing = setup({ eventSeq: 1 });
    putEvent(nothing.mem, 1, NOW);
    const idle = await readEvents(nothing.deps, OWNER, "S1", { after: 1, wait: 20 });
    expect(idle).toEqual({ events: [], nextCursor: 1, turnStatus: "running" });
    expect(nothing.sleeps).toEqual(t.sleeps);
    // One query per look: the first, and one after each of the 20 sleeps.
    expect(heldQueries).toBe(21);
    expect(nothing.queries()).toBe(heldQueries);
  });

  it("answers when the gap closes during the wait", async () => {
    const t = setup({ eventSeq: 3 });
    putEvent(t.mem, 3, NOW);
    t.onSleep((n) => {
      if (n === 4) {
        putEvent(t.mem, 1, NOW);
        putEvent(t.mem, 2, NOW);
      }
    });
    const page = await readEvents(t.deps, OWNER, "S1", { after: 0, wait: 20 });
    expect(page.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(t.sleeps).toHaveLength(4);
  });

  it("answers when the gap runs out during the wait", async () => {
    const t = setup({ eventSeq: 2 });
    // Event 1 never comes; event 2 is 15 seconds old, so it is old enough after 6 more seconds.
    putEvent(t.mem, 2, NOW - 15_000);
    const page = await readEvents(t.deps, OWNER, "S1", { after: 0, wait: 20 });
    expect(page.events.map((e) => e.seq)).toEqual([2]);
    expect(page.nextCursor).toBe(2);
    expect(page.held).toBeUndefined();
    expect(t.sleeps).toHaveLength(6);
  });

  it("a gap that never closes holds the cursor for at most EVENT_GAP_WAIT_MS", async () => {
    const t = setup({ eventSeq: 3 });
    putEvent(t.mem, 1, NOW);
    putEvent(t.mem, 3, NOW);
    let cursor = 1;
    let heldFor = -1;
    // One poll with wait 0 each second, as a client that does not wait would.
    for (let s = 0; s <= 40; s++) {
      t.setClock(NOW + s * 1000);
      const page = await readEvents(t.deps, OWNER, "S1", { after: cursor, wait: 0 });
      if (page.events.length > 0) {
        heldFor = s * 1000;
        expect(page.events.map((e) => e.seq)).toEqual([3]);
        cursor = page.nextCursor;
        break;
      }
      expect(page).toMatchObject({ nextCursor: 1, held: true });
    }
    expect(heldFor).toBe(EVENT_GAP_WAIT_MS + 1000);
    expect(cursor).toBe(3);
  });

  it("a long poll held for as long as it may wait gives the event once the gap has run out", async () => {
    const t = setup({ eventSeq: 3 });
    putEvent(t.mem, 3, NOW - 5_000);
    const first = await readEvents(t.deps, OWNER, "S1", {
      after: 0,
      wait: EVENTS_MAX_WAIT_SECONDS,
    });
    // Event 3 was 5 s old at the call, and is older than 20 s after 16 s of waiting.
    expect(first.events.map((e) => e.seq)).toEqual([3]);
    expect(t.sleeps).toHaveLength(16);
  });

  it.each([{ name: "no filter" }, { name: "a filter", types: ["message.chunk"] }])(
    "a first read from 0 on a log whose oldest events expired does not wait: $name",
    async ({ types }) => {
      const t = setup({ eventSeq: 42 });
      // Events 1 to 39 are gone (their ttl passed); 40 on are old.
      for (let seq = 40; seq <= 42; seq++) putEvent(t.mem, seq, NOW - 60_000);
      const page = await readEvents(t.deps, OWNER, "S1", {
        after: 0,
        wait: 20,
        ...(types ? { types } : {}),
      });
      expect(page.events.map((e) => e.seq)).toEqual([40, 41, 42]);
      expect(page.held).toBeUndefined();
      expect(t.sleeps).toEqual([]);
    },
  );

  it("a payload kept in S3 is read for the events given, not for those held back", async () => {
    const t = setup();
    const big = "x".repeat(70_000);
    await write(t.repo, "message.chunk", big);
    const page = await readEvents(t.deps, OWNER, "S1", { after: 0, wait: 0 });
    expect(page.events).toHaveLength(1);
    expect(JSON.stringify(page.events[0]?.payload)).toContain(big);
  });
});

/** A small seeded generator, so a failing seed can be run again. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("a client that stops when the session is idle and it has seen turn.completed", () => {
  // The skill's rule: the work is finished when turnStatus is idle and a turn.completed or
  // turn.failed event was seen. The session reads idle from the start here, the worst case. Events
  // take their numbers one second apart, most are stored at once, some up to 19 seconds late, some
  // never (the writer died); the last, turn.completed, is stored at once or late.
  it.each(Array.from({ length: 40 }, (_, i) => i + 1))(
    "seed %i: has every event before turn.completed when it stops",
    async (seed) => {
      const r = rng(seed);
      const t = setup({ status: "idle" });
      const count = 5 + Math.floor(r() * 30);
      const plan = Array.from({ length: count }, (_, i) => {
        const last = i === count - 1;
        const roll = r();
        const delay = last
          ? roll < 0.5
            ? 0
            : Math.floor(r() * 19_000)
          : roll < 0.7
            ? 0
            : roll < 0.9
              ? Math.floor(r() * 19_000)
              : null;
        const at = NOW + i * 1000;
        return {
          seq: i + 1,
          at,
          writeAt: delay === null ? null : at + delay,
          type: last ? "turn.completed" : "message.chunk",
          done: false,
        };
      });
      const seen: number[] = [];
      let cursor = 0;
      let stoppedAt: number | null = null;
      for (
        let clock = NOW;
        clock <= NOW + (count + 45) * 1000 && stoppedAt === null;
        clock += 1000
      ) {
        for (const p of plan) {
          if (!p.done && p.writeAt !== null && p.writeAt <= clock) {
            putEvent(t.mem, p.seq, p.at, p.type);
            p.done = true;
          }
        }
        t.setClock(clock);
        const page = await readEvents(t.deps, OWNER, "S1", { after: cursor, wait: 0 });
        seen.push(...page.events.map((e) => e.seq));
        cursor = page.nextCursor;
        if (page.turnStatus === "idle" && page.events.some((e) => e.type === "turn.completed")) {
          stoppedAt = clock;
        }
      }
      expect(stoppedAt, "the client stops").not.toBeNull();
      const wanted = plan.filter((p) => p.writeAt !== null && p.seq < count).map((p) => p.seq);
      expect(seen.filter((s) => s < count)).toEqual(wanted);
      expect(new Set(seen).size).toBe(seen.length);
    },
  );
});

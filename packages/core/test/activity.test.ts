/**
 * readActivity: what the session view reads (docs/design/session-views.md, section 5.3, SV-8 to
 * SV-17 and SV-44), on the real Repository over the in-memory DynamoDB and S3.
 */

import { describe, expect, it } from "vitest";
import {
  ACTIVITY_LIMITS,
  type ActivityLimits,
  activityWireSize,
  EVENT_GAP_WAIT_MS,
  type Principal,
  Repository,
  readActivity,
  type ServiceDeps,
  SessionNotFoundError,
  sessionPk,
  turnSk,
  type ViewActivity,
  type ViewSaid,
  type ViewStep,
} from "../src/index.ts";
import { MemoryDdb, MemoryS3, sessionItem } from "../src/testing/memory-ddb.ts";
import { loadFixture } from "./helpers.ts";

const OWNER: Principal = { sub: "u1", clientId: "c", scopes: ["sessions:read"] };
const OTHER: Principal = { ...OWNER, sub: "u2" };
const NOW = Date.parse("2026-11-26T12:00:00.000Z");

interface FixtureEvent {
  seq: number;
  turnId: string | null;
  ts: string;
  type: string;
  rawType: string;
  replay: boolean;
  payload: Record<string, unknown>;
}

/** S3 that counts its reads (and whether each was a range). */
class CountingS3 extends MemoryS3 {
  gets: Array<{ key: string; range?: string }> = [];
  override async send(cmd: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }): Promise<unknown> {
    if (cmd.constructor.name === "GetObjectCommand") {
      this.gets.push({
        key: String(cmd.input.Key),
        ...(cmd.input.Range ? { range: String(cmd.input.Range) } : {}),
      });
    }
    return super.send(cmd);
  }
}

function setup(session: Record<string, unknown> = {}) {
  const ddb = new MemoryDdb();
  const s3 = new CountingS3();
  const repo = new Repository({
    ddb: ddb as never,
    s3: s3 as never,
    tableName: "t",
    bucketName: "b",
    now: () => NOW,
  });
  ddb.put(sessionItem("S1", { createdBy: "u1", status: "idle", ...session }));
  const deps = { repo, queue: { enqueue: async () => {} }, allowedRepos: [] } as ServiceDeps;
  const append = (ev: Omit<FixtureEvent, "seq" | "ts" | "replay"> & { ts?: string }) =>
    repo.appendEvent("S1", {
      turnId: ev.turnId,
      ts: ev.ts ?? new Date(NOW).toISOString(),
      type: ev.type,
      rawType: ev.rawType,
      replay: false,
      payload: ev.payload,
    });
  const turn = (
    id: string,
    status: "queued" | "running" | "completed" | "failed" | "refused" | "cancelled",
    over: { prompt?: string; stopReason?: string | null; github?: boolean } = {},
  ) =>
    repo.putTurn({
      PK: sessionPk("S1"),
      SK: turnSk(id),
      id,
      sessionId: "S1",
      prompt: over.prompt ?? `prompt of ${id}`,
      status,
      stopReason: over.stopReason ?? null,
      startedAt: "2026-11-26T12:00:01.000Z",
      endedAt: status === "running" || status === "queued" ? null : "2026-11-26T12:00:08.000Z",
      metering: null,
      ...(over.github ? { trigger: { source: "github" as const, deliveryIds: ["d1"] } } : {}),
    });
  const patch = (fields: Record<string, unknown>) => {
    const key = `${sessionPk("S1")}\u0000META`;
    const row = ddb.store.get(key) as Record<string, unknown>;
    ddb.store.set(key, { ...row, ...fields });
  };
  const reads = () => {
    const names = ddb.sent.filter((n) => n === "GetCommand" || n === "QueryCommand");
    ddb.sent.length = 0;
    const s3Reads = s3.gets.length;
    s3.gets = [];
    return { ddb: names.length, gets: names.filter((n) => n === "GetCommand").length, s3: s3Reads };
  };
  return { ddb, s3, repo, deps, append, turn, patch, reads };
}

const chunk = (turnId: string | null, text: string) => ({
  turnId,
  type: "message.chunk",
  rawType: "agent_message_chunk",
  payload: { type: "message.chunk", content: { type: "text", text } },
});
const toolCall = (turnId: string | null, id: string, title: string, command?: string) => ({
  turnId,
  type: "tool.call",
  rawType: "tool_call",
  payload: {
    type: "tool.call",
    toolCallId: id,
    title,
    status: "pending",
    payload: {
      sessionUpdate: "tool_call",
      toolCallId: id,
      title,
      ...(command ? { rawInput: { command } } : {}),
    },
  },
});
const toolUpdate = (turnId: string | null, id: string, status: string, raw = {}) => ({
  turnId,
  type: "tool.update",
  rawType: "tool_call_update",
  payload: {
    type: "tool.update",
    toolCallId: id,
    status,
    payload: { sessionUpdate: "tool_call_update", toolCallId: id, status, ...raw },
  },
});
const turnFailed = (turnId: string, inner: Record<string, unknown>) => ({
  turnId,
  type: "turn.failed",
  rawType: "turn_failed",
  payload: { type: "turn.failed", failureReason: "error", payload: inner },
});
const other = (turnId: string | null, n = 0) => ({
  turnId,
  type: "session.info",
  rawType: "session_info_update",
  payload: { type: "session.info", kind: "context_usage", payload: { used: n } },
});

const saids = (a: ViewActivity) => a.rows.filter((r): r is ViewSaid => r.kind === "said");
const steps = (a: ViewActivity) => a.rows.filter((r): r is ViewStep => r.kind === "step");

/* ---------------------------- the measured session ---------------------------- */

describe("the measured session (47 events)", () => {
  async function measured() {
    const t = setup({ status: "idle" });
    const fx = loadFixture<{ events: FixtureEvent[] }>("measured-session.synthetic.json");
    for (const ev of fx.events) {
      await t.append(ev);
    }
    await t.turn("T1", "completed", { prompt: "Read the notes and fix what they list." });
    t.reads();
    return t;
  }

  it("gives six rows, nextCursor 47 and nothing more to read", async () => {
    const t = await measured();
    const a = await readActivity(t.deps, OWNER, "S1");
    expect(a.rows).toHaveLength(6);
    expect(steps(a).map((s) => [s.id, s.title, s.status])).toEqual([
      ["fetch_01", "Fetch", "completed"],
      ["fetch_02", "Fetch", "completed"],
      ["run_command_01", "Run Command", "failed"],
      ["run_command_02", "Run Command", "completed"],
      ["run_command_03", "Run Command", "completed"],
    ]);
    expect(steps(a)[2]?.command).toBe("cd /projects/sandbox/app && git status --short");
    expect(saids(a)).toHaveLength(1);
    expect(a.nextCursor).toBe(47);
    expect(a.more).toBe(false);
    expect(a.earlier).toBe(false);
    expect(a.session).toEqual({ status: "idle", deleting: false });
    expect(a.turns).toEqual([
      {
        id: "T1",
        status: "completed",
        startedBy: "person",
        asked: "Read the notes and fix what they list.",
        reason: null,
        startedAt: "2026-11-26T12:00:01.000Z",
        endedAt: "2026-11-26T12:00:08.000Z",
      },
    ]);
    expect(a.queue).toEqual({ items: [], omitted: 0 });
    const size = activityWireSize(a);
    console.log(`measured session: ${JSON.stringify(a).length} characters, ${size} as sent`);
    expect(size).toBeLessThan(5_000);
  });

  it("costs four DynamoDB reads and no S3 read, and three once it is current", async () => {
    const t = await measured();
    await readActivity(t.deps, OWNER, "S1");
    // The session, the events, the queue, the one turn.
    expect(t.reads()).toEqual({ ddb: 4, gets: 2, s3: 0 });
    const again = await readActivity(t.deps, OWNER, "S1", { after: 47 });
    expect(again.rows).toEqual([]);
    expect(again.nextCursor).toBe(47);
    // No event query at the last seq; the session and the queue only (no turn is active).
    expect(t.reads()).toEqual({ ddb: 2, gets: 1, s3: 0 });
  });

  it("read page by page from any cursor, gives the text once and every step's last state", async () => {
    const t = await measured();
    const full = await readActivity(t.deps, OWNER, "S1", { after: 0 });
    for (const pageSize of [1, 2, 3, 5, 7, 13, 47]) {
      for (const start of [0, 9, 17, 34, 35, 46]) {
        const got = await readAll(t.deps, start, { ...ACTIVITY_LIMITS, events: pageSize });
        const want = full.rows.filter((r) => r.kind === "said");
        const expected = start < 35 ? want.map((r) => (r as ViewSaid).text) : [];
        expect(got.texts).toEqual(expected);
      }
    }
  });
});

/* ------------------------------ helpers for paging ------------------------------ */

async function readAll(
  deps: ServiceDeps,
  after: number,
  limits: ActivityLimits,
): Promise<{
  texts: string[];
  cut: boolean[];
  steps: Map<string, string>;
  answers: ViewActivity[];
}> {
  const texts: string[] = [];
  const cut: boolean[] = [];
  const stepState = new Map<string, string>();
  const answers: ViewActivity[] = [];
  let cursor = after;
  for (let i = 0; i < 10_000; i++) {
    const a = await readActivity(deps, OWNER, "S1", { after: cursor }, limits);
    answers.push(a);
    for (const r of a.rows) {
      if (r.kind === "said") {
        texts.push(r.text);
        cut.push(r.cut === true);
      } else if (r.status !== "") {
        // As the view merges a step: a status not said here keeps the one it had.
        stepState.set(r.id, r.status);
      }
    }
    expect(a.nextCursor).toBeGreaterThanOrEqual(cursor);
    if (!a.more) break;
    expect(a.nextCursor, "a page with more must move on").toBeGreaterThan(cursor);
    cursor = a.nextCursor;
  }
  return { texts, cut, steps: stepState, answers };
}

/* -------------------------------- property tests -------------------------------- */

/** A small seeded generator, so a failure names the seed that made it. */
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x1_0000_0000;
  };
}

describe("random logs", () => {
  const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);

  it.each(SEEDS)(
    "seed %i: every later text once, steps at their last state, no limit passed",
    async (seed) => {
      const r = rng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
      const t = setup({ status: "running" });
      const turns = ["A", "B", "C", "D", "E", "F"];
      const log: Array<{
        type: string;
        turnId: string | null;
        text?: string;
        id?: string;
        status?: string;
      }> = [];
      const open: string[] = [];
      const count = 20 + Math.floor(r() * 140);
      let stepCount = 0;
      for (let i = 0; i < count; i++) {
        const turnId = r() < 0.05 ? null : pick(turns);
        const roll = r();
        if (roll < 0.35) {
          // Quotes, line breaks and characters outside the BMP grow when sent as JSON text.
          const len = r() < 0.08 ? 4_000 + Math.floor(r() * 12_000) : 1 + Math.floor(r() * 300);
          const alphabet = ["a", "b", " ", '"', "\n", "\\", "é", "😀", "<", "\t"];
          let text = "";
          while (text.length < len) text += pick(alphabet);
          log.push({ type: "message.chunk", turnId, text });
          await t.append(chunk(turnId, text));
        } else if (roll < 0.55 || open.length === 0) {
          const id = `tc${++stepCount}`;
          open.push(id);
          log.push({ type: "tool.call", turnId, id, status: "pending" });
          await t.append(
            toolCall(
              turnId,
              id,
              r() < 0.5 ? "Run Command" : "x".repeat(300),
              'echo "hi"\n'.repeat(30),
            ),
          );
        } else if (roll < 0.85) {
          const id = pick(open);
          const status = pick(["in_progress", "completed", "failed", ""]);
          log.push({ type: "tool.update", turnId, id, status });
          await t.append(toolUpdate(turnId, id, status, r() < 0.3 ? { title: "Renamed" } : {}));
        } else {
          log.push({ type: "other", turnId });
          await t.append(other(turnId, i));
        }
      }
      for (const id of turns) {
        await t.turn(id, pick(["running", "completed", "failed"]), {
          prompt: `"${id}"\n`.repeat(100),
        });
      }

      const limits: ActivityLimits = {
        ...ACTIVITY_LIMITS,
        events: 1 + Math.floor(r() * 60),
        turns: 2 + Math.floor(r() * 5),
        chars: 4_000 + Math.floor(r() * 40_000),
      };
      const start = Math.floor(r() * count);
      const got = await readAll(t.deps, start, limits);

      // Every text after the cursor, once, in order: whole, or (alone over the limit) its start.
      const want = log.filter((e, i) => i + 1 > start && e.type === "message.chunk" && e.text);
      expect(got.texts).toHaveLength(want.length);
      want.forEach((e, i) => {
        if (got.cut[i]) {
          expect(e.text?.startsWith(got.texts[i] ?? "\u0000")).toBe(true);
        } else {
          expect(got.texts[i]).toBe(e.text);
        }
      });
      // A step that changes is sent again under its id: the last answer naming it has its last state.
      const last = new Map<string, string>();
      for (const e of log.slice(start)) {
        if (e.id && e.status) last.set(e.id, e.status);
      }
      expect(Object.fromEntries(got.steps)).toEqual(Object.fromEntries(last));
      for (const a of got.answers) {
        expect(activityWireSize(a)).toBeLessThanOrEqual(limits.chars);
        expect(a.turns.length).toBeLessThanOrEqual(limits.turns);
        expect(a.queue.items.length).toBeLessThanOrEqual(limits.queue);
        for (const s of steps(a)) {
          expect([...s.title].length).toBeLessThanOrEqual(200);
          expect([...(s.command ?? "")].length).toBeLessThanOrEqual(200);
        }
        for (const turn of a.turns) expect([...turn.asked].length).toBeLessThanOrEqual(200);
      }
    },
  );

  it("no answer passes the real limits on a long, wide log, and none reads over 200 events", async () => {
    const t = setup({ status: "running", activeTurnId: "T0" });
    for (let i = 0; i < 500; i++) {
      await t.append(
        i % 3 === 0 ? chunk(`T${i % 70}`, `"line ${i}"\n`.repeat(400)) : other(`T${i % 70}`),
      );
    }
    for (let i = 0; i < 70; i++) await t.turn(`T${i}`, "completed");
    const queries: number[] = [];
    const ddb = t.ddb;
    const send = ddb.send.bind(ddb);
    ddb.send = (async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (
        cmd.constructor.name === "QueryCommand" &&
        String(cmd.input.KeyConditionExpression).includes("BETWEEN")
      ) {
        queries.push(Number(cmd.input.Limit));
      }
      return send(cmd as never);
    }) as typeof ddb.send;
    const got = await readAll(t.deps, 0, ACTIVITY_LIMITS);
    expect(got.texts).toHaveLength(167);
    for (const a of got.answers) {
      expect(activityWireSize(a)).toBeLessThanOrEqual(120_000);
      expect(a.turns.length).toBeLessThanOrEqual(50);
    }
    expect(queries.every((l) => l === 200)).toBe(true);
  });
});

/* ------------------------------ gaps in the numbers ------------------------------ */

/** An event row put by hand, with the seq and ts a writer gave it (no META number is taken). */
function putEvent(
  ddb: MemoryDdb,
  seq: number,
  ts: number,
  ev: { turnId: string | null; type: string; rawType: string; payload: unknown },
) {
  ddb.put({
    PK: sessionPk("S1"),
    SK: `EVT#${String(seq).padStart(12, "0")}`,
    seq,
    ts: new Date(ts).toISOString(),
    replay: false,
    ttl: 9_999_999_999,
    ...ev,
  });
}

describe("an event written after a later one", () => {
  it("is not skipped: the cursor waits before it", async () => {
    const mem = new MemoryDdb();
    let release: () => void = () => {};
    let armed = true;
    const ddb = {
      send: async (c: { constructor: { name: string }; input: { Item?: { SK?: string } } }) => {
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
    mem.put(sessionItem("S1", { createdBy: "u1", status: "running" }));
    const deps = {
      repo,
      queue: { enqueue: async () => {} },
      allowedRepos: [],
      now: () => NOW,
    } as ServiceDeps;
    const write = (text: string) =>
      repo.appendEvent("S1", {
        ...chunk("T1", text),
        ts: new Date(NOW).toISOString(),
        replay: false,
      });
    const slow = write("first ");
    await new Promise((r) => setTimeout(r, 5));
    await write("second");
    const a = await readActivity(deps, OWNER, "S1", { after: 0 });
    expect(a).toMatchObject({ rows: [], nextCursor: 0, more: false });
    release();
    await slow;
    const b = await readActivity(deps, OWNER, "S1", { after: a.nextCursor });
    expect([...a.rows, ...b.rows].map((r) => (r as ViewSaid).text)).toEqual(["first ", "second"]);
    expect(b).toMatchObject({ nextCursor: 2, more: false });
  });

  it("waits at most EVENT_GAP_WAIT_MS for an event that never comes", async () => {
    let clock = NOW;
    const t = setup({ status: "running", eventSeq: 3 });
    const deps = { ...t.deps, now: () => clock };
    putEvent(t.ddb, 1, NOW, chunk("T1", "one"));
    putEvent(t.ddb, 3, NOW, chunk("T1", "three"));
    const a = await readActivity(deps, OWNER, "S1", { after: 0 });
    expect(saids(a).map((r) => r.text)).toEqual(["one"]);
    expect(a).toMatchObject({ nextCursor: 1, more: false });
    clock = NOW + EVENT_GAP_WAIT_MS;
    expect(await readActivity(deps, OWNER, "S1", { after: 1 })).toMatchObject({
      rows: [],
      nextCursor: 1,
    });
    clock = NOW + EVENT_GAP_WAIT_MS + 1;
    const b = await readActivity(deps, OWNER, "S1", { after: 1 });
    expect(saids(b).map((r) => r.text)).toEqual(["three"]);
    expect(b).toMatchObject({ nextCursor: 3, more: false });
  });

  it("a gap right after the cursor counts; an old log whose start expired is read", async () => {
    const t = setup({ status: "idle", eventSeq: 6 });
    putEvent(t.ddb, 5, NOW, chunk(null, "five"));
    putEvent(t.ddb, 6, NOW, chunk(null, "six"));
    const young = await readActivity({ ...t.deps, now: () => NOW }, OWNER, "S1", { after: 0 });
    expect(young).toMatchObject({ rows: [], nextCursor: 0, more: false });
    const old = await readActivity({ ...t.deps, now: () => NOW + 60_000 }, OWNER, "S1", {
      after: 0,
    });
    expect(saids(old).map((r) => r.text)).toEqual(["five", "six"]);
  });

  it("a card opened without a cursor does not wait for a gap before its first event", async () => {
    const t = setup({ status: "running", eventSeq: 300 });
    // 200 before the last is 100: event 101 is missing, 102 on are there, all just written.
    for (let seq = 102; seq <= 300; seq++) putEvent(t.ddb, seq, NOW, chunk(null, `t${seq}`));
    const a = await readActivity({ ...t.deps, now: () => NOW }, OWNER, "S1");
    expect(saids(a)[0]?.text).toBe("t102");
    expect(a).toMatchObject({ nextCursor: 300, more: false, earlier: true });
  });

  it("a page cut by the turn limit before a gap still says there is more", async () => {
    const t = setup({ status: "running", eventSeq: 4 });
    putEvent(t.ddb, 1, NOW, chunk("A", "a"));
    putEvent(t.ddb, 2, NOW, chunk("B", "b"));
    putEvent(t.ddb, 4, NOW, chunk("C", "c"));
    const limits = { ...ACTIVITY_LIMITS, turns: 1 };
    const a = await readActivity({ ...t.deps, now: () => NOW }, OWNER, "S1", { after: 0 }, limits);
    expect(a).toMatchObject({ nextCursor: 1, more: true });
    const b = await readActivity({ ...t.deps, now: () => NOW }, OWNER, "S1", { after: 1 }, limits);
    expect(b).toMatchObject({ nextCursor: 2, more: false });
  });

  const SEEDS = Array.from({ length: 30 }, (_, i) => i + 100);
  it.each(SEEDS)(
    "seed %i: with late and missing events, each text written in time once, and the cursor gets to the end",
    async (seed) => {
      const r = rng(seed);
      const t = setup({ status: "running", eventSeq: 0 });
      const count = 20 + Math.floor(r() * 100);
      // Each event takes its number at its own ts, one to three seconds apart; most are written at
      // once, some a little later (two writers), some never (a writer that died between the writes).
      const plan = Array.from({ length: count }, (_, i) => {
        const roll = r();
        const at = NOW + i * 1_000 + Math.floor(r() * 2_000);
        const delay =
          roll < 0.75 ? 0 : roll < 0.92 ? Math.floor(r() * (EVENT_GAP_WAIT_MS - 1)) : null;
        return {
          seq: i + 1,
          at,
          writeAt: delay === null ? null : at + delay,
          text: `e${i + 1}"\n`,
          written: false,
        };
      });
      const limits = { ...ACTIVITY_LIMITS, events: 1 + Math.floor(r() * 15) };
      const texts: string[] = [];
      const from = r() < 0.3 ? 0 : Math.floor(r() * 5);
      let cursor = from;
      const end = plan.at(-1)?.at ?? NOW;
      for (let clock = NOW; clock <= end + EVENT_GAP_WAIT_MS * 2; clock += 3_000) {
        for (const p of plan) {
          if (!p.written && p.writeAt !== null && p.writeAt <= clock) {
            putEvent(t.ddb, p.seq, p.at, chunk("T1", p.text));
            p.written = true;
          }
        }
        t.patch({ eventSeq: plan.filter((p) => p.at <= clock).length });
        // Read while there is more, as the view does; it must stop at once when it has to wait.
        for (let reads = 0; ; reads++) {
          expect(reads, "more must not loop").toBeLessThan(count + 2);
          const a = await readActivity(
            { ...t.deps, now: () => clock },
            OWNER,
            "S1",
            { after: cursor },
            limits,
          );
          texts.push(...saids(a).map((s) => s.text));
          expect(a.nextCursor).toBeGreaterThanOrEqual(cursor);
          cursor = a.nextCursor;
          if (!a.more) break;
        }
      }
      const wanted = plan.filter((p) => p.writeAt !== null && p.seq > from);
      expect(texts).toEqual(wanted.map((p) => p.text));
      // To the last event written: one that never comes at the very end has no later one to show it.
      expect(cursor).toBe(Math.max(from, ...wanted.map((p) => p.seq)));
    },
  );
});

/* --------------------------------- by name --------------------------------- */

describe("by name", () => {
  it("a refused cancel: the turn.failed it writes does not end the running turn (SV-15)", async () => {
    const t = setup({ status: "running", activeTurnId: "T1" });
    await t.turn("T1", "running");
    await t.append(toolCall("T1", "tc1", "Run Command", "make"));
    await t.append(turnFailed("T1", { source: "kas-engine", error: "cancel refused" }));
    const a = await readActivity(t.deps, OWNER, "S1");
    expect(a.turns).toMatchObject([{ id: "T1", status: "running", reason: null }]);
    expect(a.rows).toHaveLength(1);
  });

  it("a turn that failed before its first step, started by GitHub: no rows, its reason (SV-17)", async () => {
    const t = setup({ status: "idle" });
    await t.turn("T2", "failed", { github: true });
    await t.append({
      turnId: "T2",
      type: "session.info",
      rawType: "turn_started",
      payload: {
        type: "session.info",
        kind: "turn_started",
        payload: { trigger: { source: "github", deliveryIds: ["d1"] } },
      },
    });
    await t.append(turnFailed("T2", { source: "kas-engine", error: "kiro_key_unavailable" }));
    const a = await readActivity(t.deps, OWNER, "S1");
    expect(a.rows).toEqual([]);
    expect(a.turns).toMatchObject([
      { id: "T2", status: "failed", startedBy: "github", reason: "kiro_key_unavailable" },
    ]);
  });

  it("a turn that began and ended between two reads is in the next one, with or without rows (SV-16)", async () => {
    const t = setup({ status: "idle" });
    const first = await readActivity(t.deps, OWNER, "S1");
    expect(first).toMatchObject({ rows: [], turns: [], nextCursor: 0, more: false });

    await t.turn("T3", "completed", { github: true });
    await t.append(toolCall("T3", "tc1", "Run Command", "npm test"));
    await t.append(toolUpdate("T3", "tc1", "completed"));
    await t.append(chunk("T3", "All green."));
    await t.turn("T4", "completed");
    await t.append({
      turnId: "T4",
      type: "turn.completed",
      rawType: "session_info_update",
      payload: { type: "turn.completed" },
    });

    const next = await readActivity(t.deps, OWNER, "S1", { after: first.nextCursor });
    expect(next.turns.map((x) => [x.id, x.status, x.startedBy])).toEqual([
      ["T3", "completed", "github"],
      ["T4", "completed", "person"],
    ]);
    expect(next.rows.map((r) => r.kind)).toEqual(["step", "said"]);
    expect(next.nextCursor).toBe(4);
  });

  it("a turn the view still shows as running is answered from its record without a new event", async () => {
    const t = setup({ status: "idle" });
    await t.append(chunk("T1", "working"));
    await t.turn("T1", "completed");
    const a = await readActivity(t.deps, OWNER, "S1", { after: 1, turns: ["T1"] });
    expect(a.rows).toEqual([]);
    expect(a.turns).toMatchObject([{ id: "T1", status: "completed" }]);
  });

  it("lists queued and failed prompts oldest first, says how many it left out (SV-44)", async () => {
    let clock = NOW;
    const t = setup({ status: "running", activeTurnId: "T0" });
    const repo = new Repository({
      ddb: t.ddb as never,
      s3: t.s3 as never,
      tableName: "t",
      bucketName: "b",
      now: () => clock,
    });
    for (let i = 0; i < 70; i++) {
      clock += 1000;
      const id = `Q${String(i).padStart(2, "0")}`;
      await repo.putQueuedPrompt({ sessionId: "S1", id, prompt: `"ask" ${i}\n`.repeat(50) });
      if (i % 3 === 0) {
        await repo.failQueuedPrompt("S1", id, { reason: "not_sent", source: "rest" });
      }
    }
    const a = await readActivity({ ...t.deps, repo }, OWNER, "S1");
    expect(a.queue.items).toHaveLength(50);
    expect(a.queue.omitted).toBe(20);
    const ids = a.queue.items.map((q) => q.turnId);
    expect([...ids].sort()).toEqual(ids);
    // Every open prompt is in it; the failed ones that fit are the latest.
    const open = Array.from({ length: 70 }, (_, i) => i).filter((i) => i % 3 !== 0);
    expect(a.queue.items.filter((q) => q.status === "queued")).toHaveLength(open.length);
    expect(a.queue.items.find((q) => q.status === "failed")).toMatchObject({ reason: "not_sent" });
    expect(a.queue.items.every((q) => [...q.asked].length <= 200)).toBe(true);
  });

  it("a queued prompt that a view asks for, and one that failed in the queue, are turns too", async () => {
    const t = setup({ status: "idle" });
    await t.repo.putQueuedPrompt({ sessionId: "S1", id: "Q1", prompt: "later" });
    await t.repo.putQueuedPrompt({ sessionId: "S1", id: "Q2", prompt: "dropped" });
    await t.repo.failQueuedPrompt("S1", "Q2", { reason: "session_failed", source: "rest" });
    await t.append(turnFailed("Q2", { source: "kiro-remote", reason: "session_failed" }));
    const a = await readActivity(t.deps, OWNER, "S1", { turns: ["Q1"] });
    expect(a.turns).toMatchObject([
      { id: "Q1", status: "queued", startedBy: "person", asked: "later", reason: null },
      { id: "Q2", status: "failed", asked: "dropped", reason: "session_failed" },
    ]);
    expect(a.queue.items.map((q) => [q.turnId, q.status])).toEqual([
      ["Q1", "queued"],
      ["Q2", "failed"],
    ]);
  });

  it("the owner of a deleted session is told, and gets no rows (SV-9)", async () => {
    const t = setup({ status: "running", activeTurnId: "T1" });
    await t.turn("T1", "running");
    await t.turn("T0", "cancelled", { stopReason: "cancelled" });
    await t.append(chunk("T1", "secret work"));
    t.patch({ status: "deleted", activeTurnId: null });
    const a = await readActivity(t.deps, OWNER, "S1", { after: 0, turns: ["T1", "T0"] });
    expect(a.session).toEqual({ status: "deleted", deleting: false });
    expect(a.rows).toEqual([]);
    expect(a.more).toBe(false);
    expect(a.nextCursor).toBe(0);
    expect(a.turns).toMatchObject([
      { id: "T1", status: "failed", reason: "session_deleted" },
      { id: "T0", status: "cancelled", reason: "cancelled" },
    ]);
  });

  it("a session deleted as unconfirmed or as external says why; a plain delete says nothing (zxknrn7e)", async () => {
    for (const deletedReason of ["unconfirmed", "external"] as const) {
      const t = setup({ status: "running", activeTurnId: null });
      t.patch({ status: "deleted", deletedReason });
      const a = await readActivity(t.deps, OWNER, "S1", {});
      expect(a.session).toEqual({ status: "deleted", deleting: false, deletedReason });
    }
    // A reason on a session that is not deleted is not carried.
    const live = setup({ status: "idle" });
    live.patch({ deletedReason: "unconfirmed" });
    expect((await readActivity(live.deps, OWNER, "S1", {})).session).toEqual({
      status: "idle",
      deleting: false,
    });
  });

  it("another login and a session that does not exist get the same answer (SV-8)", async () => {
    const t = setup({ status: "idle" });
    await t.append(chunk(null, "x"));
    const errOf = (p: Principal, id: string) =>
      readActivity(t.deps, p, id).then(
        () => null,
        (e: Error) => e,
      );
    const foreign = await errOf(OTHER, "S1");
    const missing = await errOf(OWNER, "S1-missing");
    expect(foreign).toBeInstanceOf(SessionNotFoundError);
    expect(missing).toBeInstanceOf(SessionNotFoundError);
    expect(foreign?.message.replace("S1", "<id>")).toBe(
      missing?.message.replace("S1-missing", "<id>"),
    );
    t.patch({ status: "deleted" });
    expect(await errOf(OTHER, "S1")).toBeInstanceOf(SessionNotFoundError);
  });

  it("a text over the limit alone is cut and marked, and the read goes on after it", async () => {
    const t = setup({ status: "idle" });
    await t.append(chunk("T1", "before"));
    await t.append(chunk("T1", '"\n'.repeat(80_000)));
    await t.append(chunk("T1", "after"));
    await t.turn("T1", "completed");
    const first = await readActivity(t.deps, OWNER, "S1");
    expect(saids(first).map((s) => s.text)).toEqual(["before"]);
    expect(first.more).toBe(true);
    const second = await readActivity(t.deps, OWNER, "S1", { after: first.nextCursor });
    expect(second.rows).toHaveLength(1);
    expect(saids(second)[0]?.cut).toBe(true);
    expect(activityWireSize(second)).toBeLessThanOrEqual(120_000);
    expect(activityWireSize(second)).toBeGreaterThan(110_000);
    expect(second.nextCursor).toBe(2);
    const third = await readActivity(t.deps, OWNER, "S1", { after: second.nextCursor });
    expect(saids(third).map((s) => s.text)).toEqual(["after"]);
    expect(third.more).toBe(false);
  });

  it("without a cursor it starts 200 events before the last, and says that more came earlier", async () => {
    const t = setup({ status: "idle" });
    for (let i = 1; i <= 250; i++) await t.append(chunk(null, `t${i}`));
    const a = await readActivity(t.deps, OWNER, "S1");
    expect(saids(a)[0]?.text).toBe("t51");
    expect(a).toMatchObject({ nextCursor: 250, more: false, earlier: true });
    const b = await readActivity(t.deps, OWNER, "S1", { after: 10 });
    expect(saids(b)[0]?.text).toBe("t11");
    expect(b).toMatchObject({ nextCursor: 210, more: true, earlier: false });
  });

  it("a step's title missing from its updates is kept, and its command comes from the raw input", async () => {
    const t = setup({ status: "idle" });
    await t.append(toolUpdate("T1", "tc9", "in_progress", { rawInput: { command: "ls" } }));
    await t.append(toolUpdate("T1", "tc9", "", { title: "List" }));
    await t.append(toolUpdate("T1", "tc9", "completed"));
    const a = await readActivity(t.deps, OWNER, "S1");
    expect(a.rows).toEqual([
      { kind: "step", id: "tc9", turnId: "T1", title: "List", status: "completed", command: "ls" },
    ]);
  });

  it("does not read a prompt kept in S3 to say what a turn was asked", async () => {
    const t = setup({ status: "running", activeTurnId: "T1" });
    const long = `${"é".repeat(250)}${"x".repeat(40_000)}`;
    await t.turn("T1", "running", { prompt: long });
    await t.repo.putQueuedPrompt({ sessionId: "S1", id: "Q1", prompt: long });
    t.reads();
    const a = await readActivity(t.deps, OWNER, "S1");
    expect(a.turns[0]?.asked).toBe("é".repeat(200));
    expect(a.queue.items[0]?.asked).toBe("é".repeat(200));
    expect(t.reads().s3).toBe(0);

    // A row written before the start was kept: one ranged read of its start.
    const key = `${sessionPk("S1")}\u0000${turnSk("T1")}`;
    const { promptHead: _h, ...row } = t.ddb.store.get(key) as Record<string, unknown>;
    t.ddb.store.set(key, row);
    const b = await readActivity(t.deps, OWNER, "S1");
    expect(b.turns[0]?.asked).toBe("é".repeat(200));
    expect(t.s3.gets).toEqual([{ key: expect.any(String), range: "bytes=0-799" }]);
  });

  it("a view that asks for more turns than fit still moves on through events of new turns", async () => {
    const t = setup({ status: "running", activeTurnId: "T0" });
    for (let i = 0; i < 60; i++) await t.turn(`A${i}`, "running");
    for (let i = 0; i < 5; i++) await t.append(chunk(`N${i}`, `n${i}`));
    const asked = Array.from({ length: 60 }, (_, i) => `A${i}`);
    let cursor = 0;
    const texts: string[] = [];
    for (let i = 0; i < 10; i++) {
      const a = await readActivity(t.deps, OWNER, "S1", { after: cursor, turns: asked });
      expect(a.turns.length).toBeLessThanOrEqual(50);
      texts.push(...saids(a).map((s) => s.text));
      if (!a.more) break;
      cursor = a.nextCursor;
    }
    expect(texts).toEqual(["n0", "n1", "n2", "n3", "n4"]);
  });

  it("turns that alone pass the limit, with no events, are answered with shorter texts", async () => {
    const t = setup({ status: "idle" });
    // Control characters are six characters each in JSON, and twice escaped on the wire.
    const control = "\u0001".repeat(200);
    const ids = Array.from({ length: 50 }, (_, i) => `C${i}`);
    for (const id of ids) {
      await t.turn(id, "failed", { prompt: control, stopReason: control });
    }

    const answer = await readActivity(t.deps, OWNER, "S1", { after: 0, turns: ids });

    expect(activityWireSize(answer)).toBeLessThanOrEqual(ACTIVITY_LIMITS.chars);
    // One place stays free for a turn the events name.
    expect(answer.turns.map((x) => x.id)).toEqual(ids.slice(0, ACTIVITY_LIMITS.turns - 1));
    expect(answer.rows).toEqual([]);
    for (const turn of answer.turns) {
      // What is left of a text is its start, never anything else.
      expect(control.startsWith(turn.asked)).toBe(true);
      expect(control.startsWith(turn.reason ?? "")).toBe(true);
    }
    expect(answer.turns.some((x) => x.asked.length > 0)).toBe(true);
  });

  it("needs sessions:read", async () => {
    const t = setup();
    await expect(
      readActivity(t.deps, { ...OWNER, scopes: ["sessions:write"] }, "S1"),
    ).rejects.toThrow();
  });
});

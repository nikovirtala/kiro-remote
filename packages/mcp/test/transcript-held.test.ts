/**
 * What the transcript and the tasks built on it answer when events behind a gap in the event
 * numbers are still held back after the transcript's wait budget (TRANSCRIPT_WAIT_BUDGET_MS): the
 * tool says `held`, and a task whose turn has ended is not completed yet, so a result is never
 * cut short for good. The clock is Date, faked; the held page is played over a real log.
 */

import { resultFromTaskOutcome, withTasks } from "@modelcontextprotocol/ext-tasks/client";
import { DetailedTaskV2Schema } from "@modelcontextprotocol/ext-tasks/core/v2";
import { EVENT_GAP_WAIT_MS } from "@nikovirtala/kiro-remote-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readTranscript,
  TRANSCRIPT_ENDING_WAIT_MS,
  TRANSCRIPT_HELD_MESSAGE,
  TRANSCRIPT_INCOMPLETE_NOTE,
  TRANSCRIPT_UNCONFIRMED_MESSAGE,
  TRANSCRIPT_WAIT_BUDGET_MS,
} from "../src/events.ts";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { callTool } from "../src/server.ts";
import { TurnTaskStore, WaitTaskStore } from "../src/tasks/index.ts";
import { buildInProcess, type InProcHarness, modernCall, TASKS_CAPABILITY } from "./helpers.ts";
import { NOW, P, putTurn, seedCompletion, taskIdFor } from "./tasks-fixtures.ts";
import { httpPort } from "./tasks-port.ts";

/** The harness's client, with every events read that finds nothing new answering `held` while `gap.open`. */
function withGap(h: InProcHarness) {
  const gap = { open: true, waited: 0, reads: 0 };
  const client = new Proxy(h.client, {
    get(target, key) {
      if (key === "getEvents") {
        return async (...a: Parameters<typeof h.client.getEvents>) => {
          gap.reads++;
          const [principal, id, args] = a;
          const page = await target.getEvents(principal, id, { ...args, wait: 0 });
          if (!gap.open) return page;
          // A long poll that finds nothing behind the gap takes all of its wait.
          if (page.events.length === 0) {
            gap.waited += args.wait;
            vi.setSystemTime(Date.now() + args.wait * 1000);
          }
          return { ...page, held: true as const };
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as typeof h.client;
  return { client, gap };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const say = (h: InProcHarness, s: string, seq: number, turnId: string, text: string) =>
  h.seedEvent(s, seq, { turnId, payload: { content: { type: "text", text } } });

describe("kiro_get_transcript behind a gap that outlives the budget", () => {
  it("answers the text it has, says held, and waits no longer than the budget", async () => {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    say(h, s, 1, "t1", "so far ");
    const { client, gap } = withGap(h);
    const out = await callTool(client, P, "kiro_get_transcript", { sessionId: s });
    expect(out.structuredContent).toMatchObject({ held: true, turns: [{ text: "so far " }] });
    expect(gap.waited * 1000).toBeLessThanOrEqual(TRANSCRIPT_WAIT_BUDGET_MS);
    expect(Date.now() - NOW).toBeLessThanOrEqual(TRANSCRIPT_WAIT_BUDGET_MS);
  });

  it("says nothing of a gap when there is none, and does not wait", async () => {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    say(h, s, 1, "t1", "all of it");
    const { client, gap } = withGap(h);
    gap.open = false;
    const out = await callTool(client, P, "kiro_get_transcript", { sessionId: s });
    expect(out.structuredContent).toEqual({
      sessionId: s,
      turns: [{ turnId: "t1", text: "all of it", trigger: { source: "user", deliveryIds: [] } }],
    });
    expect(gap.waited).toBe(0);
  });
});

describe("a task whose turn has ended, behind a gap that outlives the budget", () => {
  it("is working, not completed with a cut text, until the gap is gone", async () => {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed", { endedAt: "2026-11-26T12:00:09.000Z" });
    say(h, s, 1, "t1", "Done: ");
    const { client, gap } = withGap(h);
    const store = new TurnTaskStore({ client, principal: () => P, now: () => NOW });

    const early = await store.get(taskIdFor(s, "t1"));
    expect(early).toMatchObject({ status: "working", statusMessage: TRANSCRIPT_HELD_MESSAGE });
    expect(early).not.toHaveProperty("result");
    expect(DetailedTaskV2Schema.safeParse(early).success).toBe(true);
    expect(Date.now() - NOW).toBeLessThanOrEqual(TRANSCRIPT_WAIT_BUDGET_MS);

    // The missing event is stored: the next poll completes with the whole text.
    gap.open = false;
    say(h, s, 2, "t1", "all green.");
    seedCompletion(h, s, 3, "t1");
    const done = await store.get(taskIdFor(s, "t1"));
    expect(done).toMatchObject({
      status: "completed",
      result: { content: [{ type: "text", text: "Done: all green." }] },
    });
    expect(done).not.toHaveProperty("statusMessage");
  });
});

const SESSION = "01KB0SESSION00000000WAIT01";
const PR = "octo/repo#7";
const WAKE_TURN = "01KB0TURN000000000000WAKE1";
const WAKE_TURN_ENDED = Date.parse("2026-11-29T21:00:09.000Z");
const key = (sk: string) => `SESSION#${SESSION}\u0000${sk}`;

/** A wait task whose PR merged and whose wake turn has ended, over `client`; its events are the caller's. */
async function endedWait(h: InProcHarness, client: InProcHarness["client"]) {
  h.seedSession({ id: SESSION, status: "idle" });
  const handler = createHttpTransportHandler({ client, tasks: { defaultPollIntervalMs: 10 } });
  const session = withTasks(httpPort(handler, P));
  const execution = await session.callTool("kiro_wait_for_pull_request", {
    sessionId: SESSION,
    pr: PR,
  });
  if (execution.kind !== "task") throw new Error("expected a task");
  const snapshot = () => session.task(execution.handle.taskId).snapshot();
  h.ddb.items.delete(key(`WAIT#${PR}`));
  h.ddb.put({
    PK: `SESSION#${SESSION}`,
    SK: "INBOX#wake-1",
    id: "wake-1",
    sessionId: SESSION,
    source: "github",
    deliveryId: "",
    deliveryIds: [],
    kind: "pr_wait_merged",
    key: PR,
    prompt: "[GitHub webhook] the PR merged",
    data: null,
    createdAt: new Date(NOW + 1000).toISOString(),
    notBefore: new Date(NOW).toISOString(),
    status: "delivered",
    dropReason: null,
    deliveredTurnId: WAKE_TURN,
    autoClose: false,
    ttl: 9_999_999_999,
  });
  await h.repo.putTurn({
    PK: `SESSION#${SESSION}`,
    SK: `TURN#${WAKE_TURN}`,
    id: WAKE_TURN,
    sessionId: SESSION,
    prompt: "[GitHub webhook] the PR merged",
    status: "completed",
    stopReason: null,
    startedAt: "2026-11-29T21:00:01.000Z",
    endedAt: "2026-11-29T21:00:09.000Z",
    metering: null,
    trigger: { source: "github", deliveryIds: [] },
  });
  return { session, execution, snapshot };
}

describe("a wait task whose wake turn has ended, behind a gap that outlives the budget", () => {
  it("is working until the gap is gone, then completed with the text", async () => {
    const h = buildInProcess();
    const { client, gap } = withGap(h);
    const { session, execution, snapshot } = await endedWait(h, client);
    say(h, SESSION, 1, WAKE_TURN, "Rebased. ");

    expect(await snapshot()).toMatchObject({
      status: "working",
      statusMessage: TRANSCRIPT_HELD_MESSAGE,
    });
    expect(Date.now() - NOW).toBeLessThanOrEqual(TRANSCRIPT_WAIT_BUDGET_MS * 2);

    gap.open = false;
    say(h, SESSION, 2, WAKE_TURN, "Done.");
    seedCompletion(h, SESSION, 3, WAKE_TURN);
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("completed");
    expect(resultFromTaskOutcome(outcome)).toMatchObject({
      structuredContent: { text: "Rebased. Done." },
    });
    await session.close();
  });
});

/** A harness whose long poll sleeps on the fake clock. */
const sleeping = () =>
  buildInProcess({
    sleep: async (ms) => {
      vi.setSystemTime(Date.now() + ms);
    },
  });

/** A young event of another writer, and the gap before it: seq 3 is missing, seq 4 is stored. */
const openGapAfter = (h: InProcHarness, s: string) =>
  h.seedEvent(s, 4, {
    turnId: "t2",
    type: "session.info",
    rawType: "pr_linked",
    payload: {},
    ts: new Date().toISOString(),
  });
const young = () => new Date().toISOString();

describe("a task that is completed stays completed when a gap opens later in the log", () => {
  it("the turn's task: its ending event is read, so a gap after it holds nothing", async () => {
    const h = sleeping();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed", { endedAt: "2026-11-26T12:00:09.000Z" });
    h.seedEvent(s, 1, {
      turnId: "t1",
      ts: young(),
      payload: { content: { type: "text", text: "Done." } },
    });
    h.seedEvent(s, 2, {
      turnId: "t1",
      ts: young(),
      type: "turn.completed",
      rawType: "turn_completion",
      payload: {},
    });
    const store = new TurnTaskStore({ client: h.client, principal: () => P, now: () => NOW });
    const first = await store.get(taskIdFor(s, "t1"));
    expect(first).toMatchObject({ status: "completed" });

    openGapAfter(h, s);
    const again = await store.get(taskIdFor(s, "t1"));
    expect(again).toMatchObject({
      status: "completed",
      result: { content: [{ type: "text", text: "Done." }] },
    });
    // Nothing waited for it, and kiro_get_transcript still says the answer is held.
    expect(Date.now() - NOW).toBe(0);
    const out = await callTool(h.client, P, "kiro_get_transcript", { sessionId: s });
    expect(out.structuredContent).toMatchObject({ held: true, turns: [{ text: "Done." }] });
  });

  it("the wait's task: the same", async () => {
    const h = sleeping();
    const { session, execution, snapshot } = await endedWait(h, h.client);
    h.seedEvent(SESSION, 1, {
      turnId: WAKE_TURN,
      ts: young(),
      payload: { content: { type: "text", text: "Rebased." } },
    });
    h.seedEvent(SESSION, 2, {
      turnId: WAKE_TURN,
      ts: young(),
      type: "turn.completed",
      rawType: "turn_completion",
      payload: {},
    });
    expect(await snapshot()).toMatchObject({ status: "completed" });

    openGapAfter(h, SESSION);
    expect(await snapshot()).toMatchObject({ status: "completed" });
    expect(Date.now() - NOW).toBe(0);
    expect(resultFromTaskOutcome((await execution.settle()).outcome)).toMatchObject({
      structuredContent: { text: "Rebased." },
    });
    await session.close();
  });
});

describe("a turn whose ending event never comes does not hold its task for ever", () => {
  // The record ended and its ending event is not in the log, with a gap open. The gap does not hold
  // the task: only the turn's end does, 20 seconds long.
  const ENDED = "2026-11-26T11:59:55.000Z";

  it("the turn's task is held until its end is 20 seconds old, gap or not, then completed saying so", async () => {
    const h = sleeping();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed", { endedAt: ENDED });
    h.seedEvent(s, 1, {
      turnId: "t1",
      ts: young(),
      payload: { content: { type: "text", text: "Done." } },
    });
    openGapAfter(h, s);
    const store = new TurnTaskStore({
      client: h.client,
      principal: () => P,
      now: () => Date.now(),
    });

    expect(await store.get(taskIdFor(s, "t1"))).toMatchObject({
      status: "working",
      statusMessage: TRANSCRIPT_HELD_MESSAGE,
    });
    // 20 seconds after the end, with the gap's event only 16 seconds old: its text may be behind
    // the gap, and the task says so instead of waiting for the gap.
    vi.setSystemTime(Date.parse(ENDED) + TRANSCRIPT_ENDING_WAIT_MS);
    expect(await store.get(taskIdFor(s, "t1"))).toMatchObject({
      status: "completed",
      statusMessage: TRANSCRIPT_UNCONFIRMED_MESSAGE,
      result: {
        content: [{ type: "text", text: `Done.${TRANSCRIPT_INCOMPLETE_NOTE}` }],
        structuredContent: { text: `Done.${TRANSCRIPT_INCOMPLETE_NOTE}`, incomplete: true },
      },
    });
  });

  it("the wait's task: the same", async () => {
    const h = sleeping();
    const { session, execution, snapshot } = await endedWait(h, h.client);
    vi.setSystemTime(WAKE_TURN_ENDED + 5000);
    h.seedEvent(SESSION, 1, {
      turnId: WAKE_TURN,
      ts: young(),
      payload: { content: { type: "text", text: "Rebased." } },
    });
    openGapAfter(h, SESSION);
    expect(await snapshot()).toMatchObject({ status: "working" });
    vi.setSystemTime(WAKE_TURN_ENDED + TRANSCRIPT_ENDING_WAIT_MS);
    expect(await snapshot()).toMatchObject({
      status: "completed",
      statusMessage: TRANSCRIPT_UNCONFIRMED_MESSAGE,
    });
    expect(resultFromTaskOutcome((await execution.settle()).outcome)).toMatchObject({
      structuredContent: { text: `Rebased.${TRANSCRIPT_INCOMPLETE_NOTE}`, incomplete: true },
    });
    await session.close();
  });

  it("events that expired do not hold it: a turn that ended long ago completes at once, saying so", async () => {
    const h = sleeping();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed", { endedAt: "2026-11-26T11:00:00.000Z" });
    // The turn's events are 31 days old and gone; only a later, old event is left.
    h.seedEvent(s, 40, {
      turnId: "t9",
      type: "session.info",
      rawType: "x",
      payload: {},
      ts: new Date(NOW - 31 * 86_400_000).toISOString(),
    });
    const store = new TurnTaskStore({ client: h.client, principal: () => P, now: () => NOW });
    expect(await store.get(taskIdFor(s, "t1"))).toMatchObject({
      status: "completed",
      result: {
        content: [{ type: "text", text: TRANSCRIPT_INCOMPLETE_NOTE }],
        structuredContent: { incomplete: true },
      },
    });
    expect(Date.now() - NOW).toBe(0);
  });
});

describe("a turn that has ended, whose ending event was not read and no gap shows", () => {
  const ENDED = "2026-11-26T11:59:55.000Z";

  /** A turn that ended 5 seconds before NOW, with text and no ending event: the query returned no more. */
  async function cutShort() {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed", { endedAt: ENDED });
    say(h, s, 1, "t1", "Done: ");
    const store = (ms: number) =>
      new TurnTaskStore({ client: h.client, principal: () => P, now: () => ms });
    return { h, s, store };
  }

  it("is working, not completed with a cut text, until the turn's end is 20 seconds old", async () => {
    const { s, store } = await cutShort();
    const early = await store(NOW).get(taskIdFor(s, "t1"));
    expect(early).toMatchObject({ status: "working", statusMessage: TRANSCRIPT_HELD_MESSAGE });
    expect(early).not.toHaveProperty("result");
    expect(Date.now() - NOW).toBe(0);
  });

  it("then completes, and says the text may be incomplete", async () => {
    const { s, store } = await cutShort();
    const late = await store(Date.parse(ENDED) + TRANSCRIPT_ENDING_WAIT_MS).get(taskIdFor(s, "t1"));
    expect(late).toMatchObject({
      status: "completed",
      statusMessage: TRANSCRIPT_UNCONFIRMED_MESSAGE,
      result: {
        content: [{ type: "text", text: `Done: ${TRANSCRIPT_INCOMPLETE_NOTE}` }],
        structuredContent: { text: `Done: ${TRANSCRIPT_INCOMPLETE_NOTE}`, incomplete: true },
      },
    });
    expect(DetailedTaskV2Schema.safeParse(late).success).toBe(true);
  });

  it("a task that completed stays completed when the ending event turns up", async () => {
    const { h, s, store } = await cutShort();
    const late = Date.parse(ENDED) + TRANSCRIPT_ENDING_WAIT_MS;
    expect(await store(late).get(taskIdFor(s, "t1"))).toMatchObject({ status: "completed" });
    say(h, s, 2, "t1", "all green.");
    seedCompletion(h, s, 3, "t1");
    const again = await store(late + 1000).get(taskIdFor(s, "t1"));
    expect(again).toMatchObject({
      status: "completed",
      result: { structuredContent: { text: "Done: all green." } },
    });
    expect(again).not.toHaveProperty("statusMessage");
  });

  it("a refused cancel names the turn without ending it: it does not end the wait", async () => {
    const { h, s, store } = await cutShort();
    // The turn.failed that a refused cancel writes (operation_rejected) is not the turn's end.
    h.seedEvent(s, 2, {
      turnId: "t1",
      type: "turn.failed",
      rawType: "operation_rejected",
      payload: {},
    });
    expect(await store(NOW).get(taskIdFor(s, "t1"))).toMatchObject({
      status: "working",
      statusMessage: TRANSCRIPT_HELD_MESSAGE,
    });
    // A turn.failed of the turn itself does end it.
    h.seedEvent(s, 3, { turnId: "t1", type: "turn.failed", rawType: "kas_error", payload: {} });
    expect(await store(NOW).get(taskIdFor(s, "t1"))).toMatchObject({ status: "completed" });
  });

  it("the wait's task: held, then completed saying so", async () => {
    const h = sleeping();
    const { session, snapshot } = await endedWait(h, h.client);
    h.seedEvent(SESSION, 1, {
      turnId: WAKE_TURN,
      ts: young(),
      payload: { content: { type: "text", text: "Rebased." } },
    });
    vi.setSystemTime(WAKE_TURN_ENDED + 5000);
    expect(await snapshot()).toMatchObject({
      status: "working",
      statusMessage: TRANSCRIPT_HELD_MESSAGE,
    });
    vi.setSystemTime(WAKE_TURN_ENDED + TRANSCRIPT_ENDING_WAIT_MS);
    expect(await snapshot()).toMatchObject({
      status: "completed",
      statusMessage: TRANSCRIPT_UNCONFIRMED_MESSAGE,
    });
    await session.close();
  });
});

describe("a task that has completed stays completed", () => {
  /** What happens to the log at second `t` after the first poll: gaps open and close. */
  const LOG: Record<number, (h: InProcHarness, s: string, turn: string) => void> = {
    3: (h, s, turn) =>
      h.seedEvent(s, 3, {
        turnId: turn,
        type: "session.info",
        rawType: "x",
        payload: {},
        ts: young(),
      }),
    9: (h, s, turn) =>
      h.seedEvent(s, 2, {
        turnId: turn,
        type: "session.info",
        rawType: "x",
        payload: {},
        ts: young(),
      }),
    24: (h, s) =>
      h.seedEvent(s, 6, {
        turnId: "t2",
        type: "session.info",
        rawType: "x",
        payload: {},
        ts: young(),
      }),
    40: (h, s) =>
      h.seedEvent(s, 5, {
        turnId: "t2",
        type: "session.info",
        rawType: "x",
        payload: {},
        ts: young(),
      }),
    41: (h, s) =>
      h.seedEvent(s, 4, {
        turnId: "t2",
        type: "session.info",
        rawType: "x",
        payload: {},
        ts: young(),
      }),
    70: (h, s) =>
      h.seedEvent(s, 9, {
        turnId: "t2",
        type: "session.info",
        rawType: "x",
        payload: {},
        ts: young(),
      }),
  };
  const SECONDS = Array.from({ length: 150 }, (_, i) => i);
  /** Move the clock to `ms`, never back: a long poll behind a gap moves it on by itself. */
  const later = (ms: number) => vi.setSystemTime(Math.max(Date.now(), ms));

  /** After the first `completed`, every later answer is `completed`. */
  const monotone = (seen: string[]) => {
    const first = seen.indexOf("completed");
    expect(first).toBeGreaterThan(0);
    expect(seen.slice(first).every((x) => x === "completed")).toBe(true);
    expect(seen[0]).toBe("working");
  };

  it("the turn's task, and the handle that create answers, at every second", async () => {
    const h = sleeping();
    const s = h.seedSession({ id: "s1", status: "idle" });
    // The record ended 5 seconds ago; its ending event is not in the log.
    await putTurn(h, s, "t1", "completed", { endedAt: new Date(NOW - 5000).toISOString() });
    h.seedEvent(s, 1, {
      turnId: "t1",
      ts: young(),
      payload: { content: { type: "text", text: "Done." } },
    });
    const store = new TurnTaskStore({
      client: h.client,
      principal: () => P,
      now: () => Date.now(),
    });
    // Every answer in the order it was given: `get` and the handle `create` answers alike.
    const seen: string[] = [];
    for (const t of SECONDS) {
      later(NOW + t * 1000);
      LOG[t]?.(h, s, "t1");
      seen.push((await store.get(taskIdFor(s, "t1")))?.status ?? "none");
      const made = await store.create({
        context: { sessionId: s, turnId: "t1" },
        ttlMs: null,
        pollIntervalMs: 10,
      } as never);
      seen.push(made.status);
    }
    monotone(seen);
  });

  it("the wait's task, at every second", async () => {
    const h = sleeping();
    const { session, snapshot } = await endedWait(h, h.client);
    vi.setSystemTime(WAKE_TURN_ENDED + 5000);
    const start = Date.now();
    h.seedEvent(SESSION, 1, {
      turnId: WAKE_TURN,
      ts: young(),
      payload: { content: { type: "text", text: "Rebased." } },
    });
    const seen: string[] = [];
    for (const t of SECONDS) {
      later(start + t * 1000);
      LOG[t]?.(h, SESSION, WAKE_TURN);
      seen.push(((await snapshot()) as { status: string }).status);
      const made = await new WaitTaskStore({
        client: h.client,
        principal: () => P,
        now: () => Date.now(),
      }).create({
        context: { sessionId: SESSION, pr: PR, since: new Date(NOW).toISOString() },
        ttlMs: null,
      } as never);
      seen.push(made.status);
    }
    monotone(seen);
    await session.close();
  });
});

describe("the clock a task store reads a turn's end with", () => {
  it("a store whose own clock is two hours behind completes 20 seconds after the end, by the API's clock", async () => {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed", { endedAt: new Date(NOW - 3_600_000).toISOString() });
    say(h, s, 1, "t1", "Done.");
    const behind = () => Date.now() - 2 * 3_600_000;
    // The local clock alone: the turn ended an hour ago, and the store still holds it.
    const local = new TurnTaskStore({ client: h.client, principal: () => P, now: behind });
    expect(await local.get(taskIdFor(s, "t1"))).toMatchObject({ status: "working" });
    // The clock of the API's answers (HttpClient.serverNow, which the stdio CLI's stores use).
    const server = new TurnTaskStore({
      client: h.client,
      principal: () => P,
      now: () => Date.now(),
    });
    expect(await server.get(taskIdFor(s, "t1"))).toMatchObject({
      status: "completed",
      result: { structuredContent: { incomplete: true } },
    });
  });

  it("an event written after the turn ended lifts a clock that is behind", async () => {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed", { endedAt: new Date(NOW - 3_600_000).toISOString() });
    say(h, s, 1, "t1", "Done.");
    h.seedEvent(s, 2, {
      turnId: "t2",
      type: "session.info",
      rawType: "x",
      payload: {},
      ts: young(),
    });
    const behind = new TurnTaskStore({
      client: h.client,
      principal: () => P,
      now: () => Date.now() - 2 * 3_600_000,
    });
    expect(await behind.get(taskIdFor(s, "t1"))).toMatchObject({ status: "completed" });
  });
});

/** The harness's client with a clock of its own, as HttpClient.serverNow gives the stdio CLI. */
function withServerClock(h: InProcHarness, serverNow: () => number): InProcHarness["client"] {
  return new Proxy(h.client, {
    get(target, key) {
      if (key === "serverNow") return serverNow;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as InProcHarness["client"];
}

describe("the server's task stores take the client's clock", () => {
  it("the turn store: a turn that ended 5 seconds ago by this clock, an hour ago by the client's", async () => {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed", { endedAt: new Date(NOW - 5000).toISOString() });
    say(h, s, 1, "t1", "Done.");
    const answer = async (client: InProcHarness["client"]) =>
      (
        await modernCall(createHttpTransportHandler({ client }), P, "tasks/get", {
          taskId: taskIdFor(s, "t1"),
          _meta: TASKS_CAPABILITY,
        })
      ).json.result.status;
    expect(await answer(h.client)).toBe("working");
    expect(await answer(withServerClock(h, () => NOW + 3_600_000))).toBe("completed");
  });

  it("the wait store: the same, for a wake turn", async () => {
    const answer = async (clock?: () => number) => {
      const h = buildInProcess();
      const { session, snapshot } = await endedWait(
        h,
        clock ? withServerClock(h, clock) : h.client,
      );
      vi.setSystemTime(WAKE_TURN_ENDED + 5000);
      say(h, SESSION, 1, WAKE_TURN, "Rebased.");
      const { status } = (await snapshot()) as { status: string };
      await session.close();
      vi.setSystemTime(NOW);
      return status;
    };
    expect(await answer()).toBe("working");
    expect(await answer(() => WAKE_TURN_ENDED + 3_600_000)).toBe("completed");
  });
});

describe("the numbers the rule rests on", () => {
  it("the wait for an ending event is the gap rule's", () => {
    expect(TRANSCRIPT_ENDING_WAIT_MS).toBe(EVENT_GAP_WAIT_MS);
  });

  it("the newest event read is the one with the newest time, not the last one", async () => {
    const h = buildInProcess();
    const s = h.seedSession({ id: "s1", status: "idle" });
    h.seedEvent(s, 1, { turnId: "t1", ts: "2026-11-26T12:00:30.000Z" });
    h.seedEvent(s, 2, { turnId: "t1", ts: "2026-11-26T12:00:10.000Z" });
    const { newestEventAt } = await readTranscript(h.client, P, s);
    expect(newestEventAt).toBe(Date.parse("2026-11-26T12:00:30.000Z"));
  });
});

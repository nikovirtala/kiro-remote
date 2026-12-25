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
import { TRANSCRIPT_HELD_MESSAGE, TRANSCRIPT_WAIT_BUDGET_MS } from "../src/events.ts";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { callTool } from "../src/server.ts";
import { TurnTaskStore } from "../src/tasks/index.ts";
import { buildInProcess, type InProcHarness } from "./helpers.ts";
import { NOW, P, putTurn, taskIdFor } from "./tasks-fixtures.ts";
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
    expect(await store.get(taskIdFor(s, "t1"))).toMatchObject({
      status: "completed",
      result: { content: [{ type: "text", text: "Done: all green." }] },
    });
  });
});

const SESSION = "01KB0SESSION00000000WAIT01";
const PR = "octo/repo#7";
const WAKE_TURN = "01KB0TURN000000000000WAKE1";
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
  // The record ended, the worker died before it wrote turn.completed, and a gap is open.
  it("the turn's task is held only until the 20 second rule ends the gap", async () => {
    const h = sleeping();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed");
    h.seedEvent(s, 1, {
      turnId: "t1",
      ts: young(),
      payload: { content: { type: "text", text: "Done." } },
    });
    openGapAfter(h, s);
    h.seedEvent(s, 4, {
      turnId: "t2",
      type: "session.info",
      rawType: "pr_linked",
      payload: {},
      ts: young(),
    });
    const store = new TurnTaskStore({ client: h.client, principal: () => P, now: () => NOW });

    // Seq 2 and 3 are missing and event 4 is young: held, so not completed yet.
    expect(await store.get(taskIdFor(s, "t1"))).toMatchObject({
      status: "working",
      statusMessage: TRANSCRIPT_HELD_MESSAGE,
    });
    // The waits are spent; the event after the gap is now older than the gap rule's 20 seconds.
    vi.setSystemTime(NOW + EVENT_GAP_WAIT_MS + TRANSCRIPT_WAIT_BUDGET_MS + 1);
    expect(await store.get(taskIdFor(s, "t1"))).toMatchObject({
      status: "completed",
      result: { content: [{ type: "text", text: "Done." }] },
    });
  });

  it("the wait's task is held only until the 20 second rule ends the gap", async () => {
    const h = sleeping();
    const { session, execution, snapshot } = await endedWait(h, h.client);
    h.seedEvent(SESSION, 1, {
      turnId: WAKE_TURN,
      ts: young(),
      payload: { content: { type: "text", text: "Rebased." } },
    });
    openGapAfter(h, SESSION);
    expect(await snapshot()).toMatchObject({ status: "working" });
    vi.setSystemTime(NOW + EVENT_GAP_WAIT_MS + TRANSCRIPT_WAIT_BUDGET_MS * 2 + 1);
    expect(await snapshot()).toMatchObject({ status: "completed" });
    expect(resultFromTaskOutcome((await execution.settle()).outcome)).toMatchObject({
      structuredContent: { text: "Rebased." },
    });
    await session.close();
  });

  it("events that expired do not hold it: an old log, with the start gone", async () => {
    const h = sleeping();
    const s = h.seedSession({ id: "s1", status: "idle" });
    await putTurn(h, s, "t1", "completed");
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
      result: { content: [{ type: "text", text: "" }] },
    });
    expect(Date.now() - NOW).toBe(0);
  });
});

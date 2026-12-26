/**
 * The follower with a person's follow-up: the calls it makes, when it reads for them, and what the
 * state says at each step. The server is a fake that answers each call when the test says.
 */

import { describe, expect, it } from "vitest";
import { FakeClock, settle } from "./fake-clock.ts";
import { activity, queued, record, turn } from "./fixtures.ts";
import { Follower } from "./follower.ts";
import { ActionRunner } from "./runner.ts";
import { cardOf, type ViewState } from "./state.ts";
import type { ToolOutcome, ViewActivity } from "./wire.ts";

const T2 = "T2";
const ok = (payload: unknown): ToolOutcome => ({ isError: false, payload, text: "" });

interface Sent {
  args: Record<string, unknown>;
  at: number;
  answer(o: ToolOutcome): void;
  reject(e: unknown): void;
}

function setup(shared?: ActionRunner) {
  const clock = new FakeClock();
  const reads: Array<{ name: string; at: number; args: Record<string, unknown> }> = [];
  const failing = { activity: 0 };
  const sent: Sent[] = [];
  const states: ViewState[] = [];
  const server = { activity: (): ViewActivity => activity() };
  const call = (name: string, args: Record<string, unknown>) =>
    new Promise<ToolOutcome>((resolve, reject) => {
      sent.push({ args, at: clock.now(), answer: resolve, reject });
      void name;
    });
  const callTool = async (name: string, args: Record<string, unknown>): Promise<ToolOutcome> => {
    if (name === "kiro_view_activity") {
      reads.push({ name, at: clock.now(), args });
      if (failing.activity > 0) {
        failing.activity -= 1;
        throw new Error("The connection dropped");
      }
      return ok(server.activity());
    }
    if (name === "kiro_get_session") {
      reads.push({ name, at: clock.now(), args });
      return ok({ session: record() });
    }
    if (name === "kiro_send_prompt") {
      return call(name, args);
    }
    throw new Error(`unexpected ${name}`);
  };
  let n = 0;
  const runner =
    shared ??
    new ActionRunner({
      sessionId: "S1",
      clock,
      call: (name, args) => callTool(name, args),
      randomBytes: () => {
        n += 1;
        return Array.from({ length: 16 }, (_, i) => (n * 16 + i) & 0xff);
      },
    });
  const follower = new Follower({
    sessionId: "S1",
    title: null,
    clock,
    callTool,
    runner,
    onState: (s) => states.push(s),
  });
  return { clock, reads, sent, states, server, follower, runner, failing };
}

const kinds = (t: ReturnType<typeof setup>, since = 0) =>
  t.reads.filter((r) => r.at >= since).map((r) => r.name.replace("kiro_", ""));

describe("a follow-up from the follower", () => {
  it("makes one call with the text exactly as typed, and reads the session at once (SV-32, SV-33, SV-45)", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    t.clock.t += 500;
    const text = '  "quoted"\n\u{1F600} and a tab\t \n';
    expect(t.follower.send(text)).toBe(true);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]?.args).toMatchObject({ sessionId: "S1", prompt: text, whenBusy: "queue" });
    const before = t.reads.length;
    await t.clock.advance(0);
    // Both reads, one after the other, with no wait: the activity and then the record.
    expect(t.reads.slice(before).map((r) => r.name)).toEqual([
      "kiro_view_activity",
      "kiro_get_session",
    ]);
    expect(t.reads.slice(before).every((r) => r.at === t.clock.now())).toBe(true);
  });

  it("makes one call for two clicks, and none for an empty text", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    expect(t.follower.send("   ")).toBe(false);
    expect(t.follower.send("go")).toBe(true);
    expect(t.follower.send("go")).toBe(false);
    expect(t.sent).toHaveLength(1);
  });

  it("reads every 3 seconds while the call is unanswered, and shows it as sending", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    t.follower.send("go");
    const from = t.clock.now();
    await t.clock.advance(9_100);
    expect(kinds(t, from).filter((k) => k === "view_activity").length).toBeGreaterThanOrEqual(3);
    const entries = cardOf(t.follower.state).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.follow?.words.words).toBe("Sending\u2026");
  });

  it("is accepted when the call answers, reads again at once, and the entry is the turn's, once (SV-45, SV-56)", async () => {
    const t = setup();
    t.server.activity = () => activity({ session: { status: "running", deleting: false } });
    t.follower.start();
    await t.clock.advance(0);
    t.follower.send("also the changelog");
    await t.clock.advance(0);
    t.server.activity = () =>
      activity({
        session: { status: "running", deleting: false },
        queue: { items: [queued(T2, { asked: "also the changelog" })], omitted: 0 },
      });
    const before = t.reads.length;
    t.sent[0]?.answer(ok({ turn: { id: T2, status: "queued" } }));
    await settle();
    await t.clock.advance(0);
    expect(t.reads.length).toBeGreaterThan(before);
    const { entries } = cardOf(t.follower.state);
    expect(entries.map((e) => e.id)).toEqual([T2]);
    expect(entries[0]?.follow?.words.words).toMatch(/^Sent\./);
    expect(t.follower.state.actions.clicks[0]).toMatchObject({ stage: "accepted", turnId: T2 });
  });

  it("is accepted by a read that shows it, with the call unanswered, and a later error changes nothing (SV-55, SV-57)", async () => {
    const t = setup();
    t.server.activity = () => activity({ session: { status: "running", deleting: false } });
    t.follower.start();
    await t.clock.advance(0);
    t.follower.send("also the changelog");
    t.server.activity = () =>
      activity({
        session: { status: "running", deleting: false },
        queue: { items: [queued(T2, { asked: "also the changelog" })], omitted: 0 },
      });
    await t.clock.advance(3_100);
    expect(t.follower.state.actions.clicks[0]).toMatchObject({ stage: "accepted", by: "read" });
    t.sent[0]?.reject(new Error("closed"));
    await settle();
    expect(t.follower.state.actions.clicks[0]?.stage).toBe("accepted");
    expect(cardOf(t.follower.state).entries.map((e) => e.id)).toEqual([T2]);
  });

  it("says that it is not confirmed when the connection is lost, and Try again sends the same key and text", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    t.follower.send("go");
    t.sent[0]?.reject(new Error("closed"));
    await settle();
    const [click] = t.follower.state.actions.clicks;
    expect(click?.stage).toBe("unconfirmed");
    expect(cardOf(t.follower.state).entries[0]?.follow?.words.offers).toEqual([
      "retry",
      "discard",
      "copy",
    ]);
    expect(t.follower.retry(click?.id as string)).toBe(true);
    expect(t.sent[1]?.args).toEqual(t.sent[0]?.args);
  });

  it("sends a refused text again as a new click with a new key, and leaves no second entry", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    t.follower.send("go");
    t.sent[0]?.answer({ isError: true, payload: undefined, text: "forbidden" });
    await settle();
    const [click] = t.follower.state.actions.clicks;
    expect(click?.stage).toBe("refused");
    expect(t.follower.sendAgain(click?.id as string)).toBe(true);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]?.args.prompt).toBe("go");
    expect(t.sent[1]?.args.idempotencyKey).not.toBe(t.sent[0]?.args.idempotencyKey);
    expect(cardOf(t.follower.state).entries).toHaveLength(1);
  });

  it("offers no follow-up on a session that failed, and makes no call", async () => {
    const t = setup();
    t.server.activity = () => activity({ session: { status: "failed", deleting: false } });
    t.follower.start();
    await t.clock.advance(0);
    expect(t.follower.send("go")).toBe(false);
    expect(t.sent).toHaveLength(0);
  });

  it("keeps a call under way when the follower is closed, and shows it to the next one (the view goes away)", async () => {
    const a = setup();
    a.follower.start();
    await a.clock.advance(0);
    a.follower.send("go");
    a.follower.close();
    const b = setup(a.runner);
    expect(b.follower.state.actions.clicks[0]).toMatchObject({ stage: "sending", text: "go" });
    expect(b.follower.send("go")).toBe(false);
    const heard = a.states.length;
    a.sent[0]?.answer(ok({ turn: { id: T2 } }));
    await settle();
    expect(a.runner.state.clicks[0]).toMatchObject({ stage: "accepted", turnId: T2 });
    // The closed follower is not told, and does not draw.
    expect(a.states.length).toBe(heard);
  });

  it("shows the follow-up as failed, with its text, when the session is deleted first", async () => {
    const t = setup();
    t.server.activity = () => activity({ session: { status: "running", deleting: false } });
    t.follower.start();
    await t.clock.advance(0);
    t.follower.send("also the changelog");
    t.sent[0]?.answer(ok({ turn: { id: T2 } }));
    await settle();
    t.server.activity = () => activity({ session: { status: "deleted", deleting: false } });
    await t.clock.advance(3_100);
    const [entry] = cardOf(t.follower.state).entries;
    expect(entry?.follow).toMatchObject({
      failed: true,
      text: "also the changelog",
      words: { words: "Did not run: the session was deleted" },
    });
    // It never runs: the card makes no call of its own for it.
    expect(t.sent).toHaveLength(1);
  });

  it("holds an unconfirmed call for 5 minutes at most, reading at the quick pace for 2 of them", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    t.follower.send("go");
    const from = t.clock.now();
    await t.clock.advance(5 * 60_000 + 1_000);
    expect(t.follower.state.actions.clicks[0]).toMatchObject({
      stage: "unconfirmed",
      reason: "timeout",
    });
    const activityReads = t.reads.filter((r) => r.name === "kiro_view_activity" && r.at >= from);
    // 2 minutes at 3 seconds, then at the pace of an idle session.
    expect(activityReads.filter((r) => r.at < from + 120_000).length).toBeGreaterThanOrEqual(38);
    expect(activityReads.filter((r) => r.at >= from + 130_000).length).toBeLessThanOrEqual(7);
    void turn;
  });

  it("keeps the text of a refused follow-up when Send again is refused because another one is out (SV-34)", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    t.follower.send("first text");
    t.sent[0]?.answer({ isError: true, payload: undefined, text: "forbidden" });
    await settle();
    t.follower.send("second text");
    expect(t.sent).toHaveLength(2);
    const first = t.follower.state.actions.clicks[0];
    expect(first?.stage).toBe("refused");
    // The second is still out: Send again does nothing, and the first entry and its text stay.
    expect(t.follower.sendAgain(first?.id as string)).toBe(false);
    expect(t.sent).toHaveLength(2);
    expect(t.follower.state.actions.clicks.map((c) => c.text)).toEqual([
      "first text",
      "second text",
    ]);
    const entries = cardOf(t.follower.state).entries;
    expect(entries[0]?.follow?.words.held).toEqual(["send-again"]);
    // Once the second is answered it goes: the first text is sent with a key of its own, and the old entry goes.
    t.sent[1]?.answer(ok({ turn: { id: "T7" } }));
    await settle();
    expect(
      cardOf(t.follower.state).entries.find((e) => e.follow?.text === "first text")?.follow?.words
        .held,
    ).toEqual([]);
    expect(t.follower.sendAgain(first?.id as string)).toBe(true);
    expect(t.sent).toHaveLength(3);
    expect(t.sent[2]?.args.prompt).toBe("first text");
    expect(t.follower.state.actions.clicks.map((c) => c.text)).toEqual([
      "second text",
      "first text",
    ]);
  });

  it("asks for the turn of a follow-up that waits, whatever else is running (a turn that ended while away)", async () => {
    const t = setup();
    t.server.activity = () => activity({ session: { status: "running", deleting: false } });
    t.follower.start();
    await t.clock.advance(0);
    t.follower.send("also the changelog");
    t.sent[0]?.answer(ok({ turn: { id: T2 } }));
    await settle();
    t.server.activity = () =>
      activity({
        session: { status: "running", deleting: false },
        queue: { items: [queued(T2, { asked: "also the changelog" })], omitted: 0 },
      });
    await t.clock.advance(3_100);
    const last = t.reads.filter((r) => r.name === "kiro_view_activity").at(-1);
    expect(last?.args.turns).toEqual([T2]);
    // It ended while the card was away and the session was deleted: the turn's own record says so.
    t.server.activity = () =>
      activity({
        session: { status: "deleted", deleting: false },
        turns: [turn(T2, { asked: "also the changelog" })],
      });
    await t.clock.advance(3_100);
    expect(t.follower.state.actions.clicks[0]).toMatchObject({ followUp: "started" });
    expect(cardOf(t.follower.state).entries.every((e) => e.follow === null)).toBe(true);
  });

  it("asks again, with the turn, when the session is opened again (a turn that began long ago)", async () => {
    const a = setup();
    a.server.activity = () => activity({ session: { status: "running", deleting: false } });
    a.follower.start();
    await a.clock.advance(0);
    a.follower.send("also the changelog");
    a.sent[0]?.answer(ok({ turn: { id: T2 } }));
    await settle();
    a.follower.close();
    const b = setup(a.runner);
    b.follower.start();
    await b.clock.advance(0);
    expect(b.reads[0]?.args).toEqual({ sessionId: "S1", turns: [T2] });
  });

  it("reads again for a send after two failed reads, as Refresh does (SV-45)", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    t.failing.activity = 2;
    await t.follower.refresh();
    await t.clock.advance(31_000);
    await t.clock.advance(31_000);
    expect(t.follower.state.failures).toBeGreaterThanOrEqual(2);
    const before = t.reads.length;
    await t.clock.advance(120_000);
    expect(t.reads.length).toBe(before);
    t.follower.send("go");
    await t.clock.advance(0);
    expect(t.reads.length).toBeGreaterThan(before);
    expect(t.follower.state.failures).toBe(0);
  });
});

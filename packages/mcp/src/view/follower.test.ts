import { describe, expect, it } from "vitest";
import { FakeClock } from "./fake-clock.ts";
import { activity, record, said, step, turn } from "./fixtures.ts";
import { Follower } from "./follower.ts";
import type { ViewState } from "./state.ts";
import type { ToolOutcome, ViewActivity } from "./wire.ts";

interface Call {
  name: string;
  args: Record<string, unknown>;
  at: number;
}

const ok = (payload: unknown): ToolOutcome => ({ isError: false, payload, text: "" });
const bad = (text: string): ToolOutcome => ({ isError: true, payload: undefined, text });

/** A follower on a fake clock, and a server whose answers the test sets. */
function setup(title: string | null = null) {
  const clock = new FakeClock();
  const calls: Call[] = [];
  const states: ViewState[] = [];
  const server = {
    activity: (_args: Record<string, unknown>): ToolOutcome => ok(activity()),
    record: (): ToolOutcome => ok({ session: record() }),
  };
  const follower = new Follower({
    sessionId: "S1",
    title,
    clock,
    callTool: async (name, args) => {
      calls.push({ name, args, at: clock.now() });
      if (name === "kiro_view_activity") {
        return server.activity(args);
      }
      if (name === "kiro_get_session") {
        return server.record();
      }
      throw new Error(`unexpected ${name}`);
    },
    onState: (s) => states.push(s),
  });
  const names = () => calls.map((c) => c.name.replace("kiro_", ""));
  return { clock, calls, states, server, follower, names };
}

const answer = (over: Partial<ViewActivity>): ToolOutcome => ok(activity(over));
const running = { status: "running", deleting: false } as const;

describe("the follower", () => {
  it("reads the activity and the record when it opens, and then waits 30 seconds at rest", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    expect(t.names()).toEqual(["view_activity", "get_session"]);
    expect(t.calls[0]?.args).toEqual({ sessionId: "S1" });
    expect(t.calls[1]?.args).toEqual({ sessionId: "S1" });
    await t.clock.advance(29_000);
    expect(t.calls).toHaveLength(2);
    await t.clock.advance(1_000);
    expect(t.names()).toEqual(["view_activity", "get_session", "view_activity"]);
  });

  it("reads again from the cursor, and asks for the turns it shows as running", async () => {
    const t = setup();
    t.server.activity = () =>
      answer({
        session: running,
        rows: [step("a", { status: "pending" })],
        turns: [turn("T1", { status: "running", endedAt: null })],
        nextCursor: 5,
      });
    t.follower.start();
    await t.clock.advance(3_100);
    const second = t.calls.filter((c) => c.name === "kiro_view_activity")[1];
    expect(second?.args).toEqual({ sessionId: "S1", after: 5, turns: ["T1"] });
  });

  it("follows a running turn every 3 seconds, and slows down when it ends", async () => {
    const t = setup();
    let n = 0;
    t.server.activity = () => {
      n++;
      return n < 4
        ? answer({
            session: running,
            rows: [step(`s${n}`)],
            turns: [turn("T1", { status: "running", endedAt: null })],
            nextCursor: n,
          })
        : answer({
            session: { status: "idle", deleting: false },
            turns: [turn("T1")],
            nextCursor: n,
          });
    };
    t.follower.start();
    await t.clock.advance(60_000);
    const reads = t.calls
      .filter((c) => c.name === "kiro_view_activity")
      .map((c) => c.at - 1_000_000);
    // Opened at 0, then every 3 seconds while the turn runs. The fourth answer says idle:
    // the next read is 30 seconds later, and no more than that.
    expect(reads.slice(0, 5)).toEqual([0, 3_000, 6_000, 9_000, 39_000]);
    expect(t.follower.state.session?.status).toBe("idle");
  });

  it("reads the record when a turn begins and when it ends, and not for each row", async () => {
    const t = setup();
    let n = 0;
    t.server.activity = () => {
      n++;
      if (n === 1) return answer({});
      if (n <= 4)
        return answer({
          session: running,
          rows: [step(`s${n}`)],
          turns: [turn("T1", { status: "running", endedAt: null })],
        });
      return answer({ turns: [turn("T1")] });
    };
    t.follower.start();
    await t.clock.advance(40_000);
    const records = t.calls
      .filter((c) => c.name === "kiro_get_session")
      .map((c) => Math.round((c.at - 1_000_000) / 1000));
    // Once at the start, once when the turn began (second answer), once when it ended.
    expect(records).toHaveLength(3);
    // Never two reads of one kind closer than 3 seconds (SV-19).
    for (const name of ["kiro_view_activity", "kiro_get_session"]) {
      const times = t.calls.filter((c) => c.name === name).map((c) => c.at);
      for (let i = 1; i < times.length; i++) {
        expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(3_000);
      }
    }
  });

  it("reads at once when the last answer has more, and not before the answer", async () => {
    const t = setup();
    let n = 0;
    t.server.activity = () => {
      n++;
      return answer({ rows: [step(`s${n}`)], nextCursor: n * 200, more: n < 3 });
    };
    t.follower.start();
    await t.clock.advance(0);
    await t.clock.advance(0);
    await t.clock.advance(0);
    expect(t.calls.filter((c) => c.name === "kiro_view_activity").map((c) => c.args.after)).toEqual(
      [undefined, 200, 400],
    );
    expect(t.calls.every((c) => c.at === 1_000_000)).toBe(true);
  });

  it("reads nothing while off screen, and at once when back", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(0);
    t.follower.setOnScreen(false);
    const before = t.calls.length;
    await t.clock.advance(10 * 60_000);
    expect(t.calls).toHaveLength(before);
    t.follower.setOnScreen(true);
    await t.clock.advance(0);
    expect(t.names().slice(before)).toEqual(["view_activity", "get_session"]);
    expect(t.calls[before]?.at).toBe(1_000_000 + 10 * 60_000);
  });

  it("an answer that arrives while the card is off screen is kept, and no read follows it", async () => {
    const clock = new FakeClock();
    const calls: string[] = [];
    let release: (o: ToolOutcome) => void = () => undefined;
    const f = new Follower({
      sessionId: "S1",
      title: null,
      clock,
      callTool: (name) => {
        calls.push(name);
        return new Promise<ToolOutcome>((r) => {
          release = r;
        });
      },
      onState: () => undefined,
    });
    f.start();
    await clock.advance(0);
    expect(calls).toEqual(["kiro_view_activity"]);
    f.setOnScreen(false);
    release(answer({ rows: [step("a")] }));
    await clock.advance(10 * 60_000);
    expect(f.state.rows).toHaveLength(1);
    expect(calls).toEqual(["kiro_view_activity"]);
    expect(clock.pending).toBe(0);
  });

  it("stops after an hour without a change or a touch, and a touch starts it again", async () => {
    const t = setup();
    t.follower.start();
    await t.clock.advance(70 * 60_000);
    const reads = t.calls.filter((c) => c.name === "kiro_view_activity").length;
    // 10 minutes at 30 seconds, then 60 seconds, then nothing: about 70 reads, not 140.
    expect(reads).toBeGreaterThan(55);
    expect(reads).toBeLessThan(80);
    expect(t.clock.pending).toBe(0);
    const before = t.calls.length;
    await t.clock.advance(60 * 60_000);
    expect(t.calls).toHaveLength(before);
    t.follower.touch();
    await t.clock.advance(0);
    expect(t.calls.length).toBeGreaterThan(before);
    expect(
      t.calls.at(-1)?.name === "kiro_view_activity" || t.calls.at(-1)?.name === "kiro_get_session",
    ).toBe(true);
  });

  it("two failed reads in a row stop it until Refresh", async () => {
    const t = setup();
    t.server.activity = () => bad("boom");
    t.follower.start();
    await t.clock.advance(60_000);
    expect(t.calls.filter((c) => c.name === "kiro_view_activity")).toHaveLength(2);
    expect(t.follower.state.failures).toBe(2);
    expect(t.follower.state.error).toBe("boom");
    t.server.activity = () => answer({});
    t.follower.refresh();
    await t.clock.advance(0);
    expect(t.calls.filter((c) => c.name === "kiro_view_activity")).toHaveLength(3);
    expect(t.follower.state.failures).toBe(0);
    expect(t.follower.state.error).toBeNull();
  });

  it("a call that cannot be made counts as a failed read", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const f = new Follower({
      sessionId: "S1",
      title: null,
      clock,
      callTool: async () => {
        calls++;
        throw new Error("the host refused");
      },
      onState: () => undefined,
    });
    f.start();
    await clock.advance(60_000);
    expect(calls).toBe(3); // activity, activity, and the record that was waiting
    expect(f.state.failures).toBe(2);
  });

  it("'not found' stops it at once and says so", async () => {
    const t = setup();
    t.server.activity = () => bad("Session not found");
    t.follower.start();
    await t.clock.advance(60_000);
    expect(t.calls.filter((c) => c.name === "kiro_view_activity")).toHaveLength(1);
    expect(t.follower.state.notFound).toBe(true);
  });

  it("a deleted session is shown with the title of the opening call, and read no more", async () => {
    const t = setup("Fix the parser");
    t.server.activity = () =>
      answer({ session: { status: "deleted", deleting: false }, rows: [step("a")] });
    t.server.record = () => bad("session not found");
    t.follower.start();
    await t.clock.advance(10 * 60_000);
    expect(t.follower.state.session?.status).toBe("deleted");
    expect(t.follower.state.rows).toEqual([]);
    expect(t.follower.state.deletedTitle).toBe("Fix the parser");
    expect(t.calls.filter((c) => c.name === "kiro_view_activity")).toHaveLength(1);
    // The record's "not found" is the deletion, not a fault.
    expect(t.follower.state.failures).toBe(0);
  });

  it("a record that is for another session is not taken", async () => {
    const t = setup();
    t.server.record = () => ok({ session: record({ id: "S2" }) });
    t.follower.start();
    await t.clock.advance(1_000);
    expect(t.follower.state.record).toBeNull();
  });

  it("a record that fails does not stop the page, and is tried again after 30 seconds", async () => {
    const t = setup();
    t.server.record = () => bad("boom");
    t.follower.start();
    await t.clock.advance(100_000);
    const records = t.calls
      .filter((c) => c.name === "kiro_get_session")
      .map((c) => (c.at - 1_000_000) / 1000);
    expect(records.slice(0, 3)).toEqual([0, 30, 60]);
    expect(t.follower.state.failures).toBe(0);
  });

  it("an answer that comes after close is dropped", async () => {
    const clock = new FakeClock();
    let resolve: (o: ToolOutcome) => void = () => undefined;
    const states: ViewState[] = [];
    const f = new Follower({
      sessionId: "S1",
      title: null,
      clock,
      callTool: () => new Promise<ToolOutcome>((r) => (resolve = r)),
      onState: (s) => states.push(s),
    });
    f.start();
    await clock.advance(0);
    f.close();
    resolve(answer({ rows: [step("a")] }));
    await clock.advance(60_000);
    expect(f.state.rows).toEqual([]);
    expect(clock.pending).toBe(0);
  });

  it("a long text with pieces comes out as one text in order", async () => {
    const t = setup();
    let n = 0;
    t.server.activity = () => {
      n++;
      return n === 1
        ? answer({
            session: running,
            rows: [said("First "), said("piece. ")],
            turns: [turn("T1", { status: "running", endedAt: null })],
            nextCursor: 2,
          })
        : answer({
            session: running,
            rows: [said("Second."), step("a")],
            turns: [turn("T1", { status: "running", endedAt: null })],
            nextCursor: 4,
          });
    };
    t.follower.start();
    await t.clock.advance(3_100);
    expect(t.follower.state.rows.map((r) => (r.kind === "said" ? r.text : r.kind))).toEqual([
      "First piece. Second.",
      "step",
    ]);
  });
});

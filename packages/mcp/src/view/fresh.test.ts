import { describe, expect, it } from "vitest";
import { activity, record, step, turn } from "./fixtures.ts";
import { freshness, LAG_AFTER_MS, LIVE_READ_MS, QUIET_TURN_MS } from "./fresh.ts";
import { QUIET_MS } from "./schedule.ts";
import {
  answered,
  failed,
  opened,
  recorded,
  screen,
  started,
  touched,
  type ViewState,
} from "./state.ts";
import type { ViewActivity } from "./wire.ts";

const START = Date.parse("2026-12-25T10:00:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** The card reads once at `at`: opened then, or continuing from `from`. */
function read(over: Partial<ViewActivity>, at: number, from?: ViewState): ViewState {
  const s = from ?? opened("S1", null, at);
  return answered(started(s, "activity", at), activity(over), at);
}

const running = (startedAt: number, over: Partial<ViewActivity> = {}): Partial<ViewActivity> => ({
  session: { status: "running", deleting: false },
  turns: [turn("T1", { status: "running", startedAt: iso(startedAt), endedAt: null })],
  ...over,
});

/** Read every 3 seconds from `from` to `to`, the person touching the card now and then as they look at it. */
function readOnTime(
  s: ViewState,
  over: Partial<ViewActivity>,
  from: number,
  to: number,
): ViewState {
  let out = s;
  for (let t = from; t <= to; t += 3_000) {
    out = read(over, t, touched(out, t));
  }
  return out;
}

describe("the line at the bottom of the card, and the mark of a running turn", () => {
  it("an idle session that was read a moment ago says when it was read", () => {
    const s = read({}, START);
    expect(freshness(s, START + 1_000).text).toBe("Read just now");
    expect(freshness(s, START + 12_000).text).toBe("Read 12 seconds ago");
    expect(freshness(s, START + 20_000).text).toBe("Read 20 seconds ago");
  });

  it("before the first answer it says that it is reading, or has not read yet", () => {
    const s = opened("S1", null, START);
    expect(freshness(s, START).text).toBe("Reading\u2026");
    const failedOnce = failed(started(s, "activity", START), "activity", "x", false, START + 1);
    expect(freshness(failedOnce, START + 2).text).toBe("Not read yet");
  });

  it("a running turn with new steps that is read on time pulses", () => {
    let s = read(running(START, { rows: [step("a")] }), START);
    s = read(running(START, { rows: [step("b")] }), START + 3_000, s);
    expect(freshness(s, START + 4_000)).toEqual({ text: "Read just now", badge: "live" });
  });

  it("a turn that began a second ago, on a card that was idle for 10 minutes, is not quiet", () => {
    let s = read({}, START);
    s = readOnTime(s, {}, START + 3_000, START + 10 * MIN);
    const now = START + 10 * MIN + 1_000;
    s = read(running(now - 1_000), now, s);
    expect(freshness(s, now + 500)).toEqual({ text: "Read just now", badge: "live" });
  });

  it("a turn that began on a server whose clock is behind the page's is not quiet either", () => {
    let s = read({}, START);
    s = readOnTime(s, {}, START + 3_000, START + 10 * MIN);
    const now = START + 10 * MIN + 1_000;
    // The record says it began 10 minutes ago by the page's clock: the card saw it begin now.
    s = read(running(START), now, s);
    expect(freshness(s, now + 500)).toEqual({ text: "Read just now", badge: "live" });
    expect(freshness(s, now + 3 * MIN).text).toBe("Read 3 minutes ago");
  });

  it("a turn that began on a server whose clock is ahead of the page's is quiet like any other", () => {
    // The record says it began 10 minutes from now by the page's clock.
    let s = read(running(START + 10 * MIN, { rows: [step("a")] }), START);
    s = readOnTime(s, running(START + 10 * MIN), START + 3_000, START + 3 * MIN);
    const f = freshness(s, START + 3 * MIN + 1_000);
    expect(f).toEqual({ text: "Read just now, no new step for 3 minutes", badge: "still" });
  });

  it("a card reopened on a turn whose last event is 7 minutes old counts only what it has seen", () => {
    // The turn began 9 minutes before the card opened, and its last step came 7 minutes before.
    let s = read(running(START - 9 * MIN, { rows: [step("a")] }), START);
    s = readOnTime(s, running(START - 9 * MIN), START + 3_000, START + 2 * MIN);
    const f = freshness(s, START + 2 * MIN + 1_000);
    expect(f.text).toBe("Read just now, no new step for 2 minutes");
    expect(f.text).not.toMatch(/activity|ago,/);
    expect(f.badge).toBe("still");
  });

  it("a build that is quiet for 10 minutes and read on time says Running, without the pulse", () => {
    let s = read(running(START, { rows: [step("a")] }), START);
    s = readOnTime(s, running(START), START + 3_000, START + 10 * MIN);
    const f = freshness(s, START + 10 * MIN + 1_000);
    expect(f).toEqual({ text: "Read just now, no new step for 10 minutes", badge: "still" });
  });

  it("a turn silent for 3 hours says so, beside 'up to a minute behind'", () => {
    let s = read(running(START, { rows: [step("a")] }), START);
    s = readOnTime(s, running(START), START + 3 * 60 * MIN - 6_000, START + 3 * 60 * MIN);
    const f = freshness(s, START + 3 * 60 * MIN + 1_000);
    expect(f).toEqual({
      text: "Read just now, up to a minute behind, no new step for 3 hours",
      badge: "still",
    });
  });

  it("a turn that is both long and quiet says both", () => {
    const begun = START - LAG_AFTER_MS - MIN;
    let s = read(running(begun, { rows: [step("a")] }), START);
    s = readOnTime(s, running(begun), START + 3_000, START + QUIET_TURN_MS + 3 * MIN);
    expect(freshness(s, START + QUIET_TURN_MS + 3 * MIN + 1_000)).toEqual({
      text: "Read just now, up to a minute behind, no new step for 5 minutes",
      badge: "still",
    });
  });

  it("a long turn with new steps says it may be a minute behind, without the pulse", () => {
    const begun = START - LAG_AFTER_MS - 1_000;
    let s = read(running(begun, { rows: [step("a")] }), START);
    s = read(running(begun, { rows: [step("b")] }), START + 3_000, s);
    expect(freshness(s, START + 4_000)).toEqual({
      text: "Read just now, up to a minute behind",
      badge: "still",
    });
  });

  it("a turn just under the limit pulses", () => {
    const begun = START - LAG_AFTER_MS + 10_000;
    const s = read(running(begun, { rows: [step("a")] }), START);
    expect(freshness(s, START + 1_000).badge).toBe("live");
  });

  it("reads that are late say only that, and the turn may be out of date", () => {
    const s = read(running(START, { rows: [step("a")] }), START);
    expect(freshness(s, START + LIVE_READ_MS - 1).badge).toBe("live");
    expect(freshness(s, START + LIVE_READ_MS + 1)).toEqual({
      text: "Read 15 seconds ago",
      badge: "stale",
    });
  });

  it("after a failed read it keeps the time of the last answer and says the read failed", () => {
    let s = read(running(START, { rows: [step("a")] }), START);
    s = failed(started(s, "activity", START + 3_000), "activity", "boom", false, START + 4_000);
    expect(freshness(s, START + 5_000)).toEqual({
      text: "Read 5 seconds ago, the last read failed",
      badge: "stale",
    });
  });

  it("a card that stopped reading says how long ago it did, and that it does not read now", () => {
    let s = read({}, START);
    s = recorded(started(s, "record", START), record(), START);
    expect(freshness(s, START + QUIET_MS + 1_000).text).toBe("Read an hour ago, not reading now");
    const off = screen(read(running(START), START), false, START + 1_000);
    expect(freshness(off, START + 2_000).badge).toBe("stale");
  });
});

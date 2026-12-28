import { describe, expect, it } from "vitest";
import { activity, queued, record, turn } from "./fixtures.ts";
import {
  activityInterval,
  FAST_MS,
  nextRead,
  QUIET_MS,
  SLOW_MS,
  SLOWER_AFTER_MS,
  SLOWER_MS,
  stopFor,
} from "./schedule.ts";
import {
  answered,
  failed,
  opened,
  recorded,
  refreshed,
  screen,
  started,
  touched,
  type ViewState,
} from "./state.ts";
import type { SessionStatus, ViewActivity } from "./wire.ts";

const T0 = 1_000_000;

/** A page that has read once and the record once, so that only the schedule is left to see. */
function settled(over: Partial<ViewActivity> = {}, at = T0): ViewState {
  let s = opened("S1", null, T0);
  s = started(s, "activity");
  s = answered(s, activity(over), at);
  s = started(s, "record");
  return recorded(s, record(), at);
}

const withStatus = (status: SessionStatus, deleting = false): ViewState =>
  settled({ session: { status, deleting } });

describe("nextRead: what the page does, row by row (design 5.4)", () => {
  it("opened: reads the activity at once, then the record", () => {
    const s = opened("S1", null, T0);
    expect(nextRead(s, T0)).toEqual({ read: "activity", at: T0 });
    const afterActivity = started(s, "activity");
    expect(nextRead(afterActivity, T0)).toEqual({ read: null, why: { kind: "reading" } });
    const answeredOnce = answered(afterActivity, activity(), T0 + 100);
    expect(nextRead(answeredOnce, T0 + 100)).toEqual({ read: "record", at: T0 + 100 });
  });

  it("back on screen: reads at once, the activity and the record", () => {
    let s = settled();
    s = screen(s, false, T0 + 5_000);
    expect(nextRead(s, T0 + 10_000)).toEqual({ read: null, why: { kind: "offscreen" } });
    s = screen(s, true, T0 + 20_000);
    expect(nextRead(s, T0 + 20_000)).toEqual({ read: "activity", at: T0 + 20_000 });
    s = started(s, "activity");
    s = answered(s, activity(), T0 + 20_100);
    expect(nextRead(s, T0 + 20_100)).toEqual({ read: "record", at: T0 + 20_100 });
  });

  it("the last answer said there is more: reads again at once", () => {
    const s = settled({ more: true, nextCursor: 200 });
    expect(nextRead(s, T0)).toEqual({ read: "activity", at: T0 });
  });

  it("does not hurry after a failure, even when the last answer had more", () => {
    let s = settled({ more: true, nextCursor: 200 });
    s = started(s, "activity");
    s = failed(s, "activity", "boom", false, T0 + 10);
    const d = nextRead(s, T0 + 10);
    expect(d).toEqual({ read: "activity", at: T0 + 10 + SLOW_MS });
  });

  it.each<[string, ViewState]>([
    ["starting", withStatus("provisioning")],
    ["running", withStatus("running")],
    ["awaiting permission", withStatus("awaiting_permission")],
    ["being deleted", withStatus("idle", true)],
    ["prompts queued", settled({ queue: { items: [queued("T2")], omitted: 0 } })],
  ])("%s: the activity, 3 seconds after the last answer", (_name, s) => {
    expect(nextRead(s, T0 + 1_000)).toEqual({ read: "activity", at: T0 + FAST_MS });
  });

  it("a failed prompt in the queue does not make the page hurry", () => {
    const s = settled({
      queue: { items: [queued("T2", { status: "failed", reason: "gone" })], omitted: 0 },
    });
    expect(nextRead(s, T0 + 1_000)).toEqual({ read: "activity", at: T0 + SLOW_MS });
  });

  it.each<SessionStatus>(["idle", "failed"])(
    "%s: the activity, 30 seconds after the last answer",
    (status) => {
      expect(nextRead(withStatus(status), T0)).toEqual({ read: "activity", at: T0 + SLOW_MS });
    },
  );

  it("nothing changed for 10 minutes: every 60 seconds", () => {
    const s = settled();
    expect(activityInterval(s, T0 + SLOWER_AFTER_MS - 1)).toBe(SLOW_MS);
    expect(activityInterval(s, T0 + SLOWER_AFTER_MS)).toBe(SLOWER_MS);
    const later = T0 + SLOWER_AFTER_MS + 5_000;
    const again = answered(started(s, "activity"), activity(), later);
    expect(nextRead(again, later)).toEqual({ read: "activity", at: later + SLOWER_MS });
  });

  it("a change makes the page quick again", () => {
    let s = settled();
    const later = T0 + SLOWER_AFTER_MS + 5_000;
    s = answered(
      started(s, "activity"),
      activity({
        session: { status: "running", deleting: false },
        turns: [turn("T1", { status: "running", endedAt: null })],
      }),
      later,
    );
    // The turn began, so the record is due. It is long past its 3 seconds, and the activity follows it.
    const d = nextRead(s, later);
    expect(d.read).toBe("record");
    const afterRecord = recorded(started(s, "record"), record(), later + 50);
    expect(nextRead(afterRecord, later + 50)).toEqual({ read: "activity", at: later + FAST_MS });
  });

  it("a turn that is quiet for 10 minutes is still read every 3 seconds", () => {
    const s = settled({ session: { status: "running", deleting: false } });
    const later = T0 + SLOWER_AFTER_MS + 5_000;
    const again = answered(
      started(s, "activity"),
      activity({ session: { status: "running", deleting: false } }),
      later,
    );
    expect(nextRead(again, later)).toEqual({ read: "activity", at: later + FAST_MS });
  });

  describe("nothing for an hour without a change or a touch (SV-58)", () => {
    it("stops, and says why", () => {
      const s = settled();
      expect(stopFor(s, T0 + QUIET_MS - 1)).toBeUndefined();
      expect(nextRead(s, T0 + QUIET_MS)).toEqual({ read: null, why: { kind: "quiet" } });
    });

    it("a running session stops too", () => {
      const s = withStatus("running");
      expect(nextRead(s, T0 + QUIET_MS)).toEqual({ read: null, why: { kind: "quiet" } });
    });

    it("a touch counts as much as a change", () => {
      const s = touched(settled(), T0 + QUIET_MS - 10);
      expect(stopFor(s, T0 + QUIET_MS + 1_000)).toBeUndefined();
      expect(stopFor(s, T0 + 2 * QUIET_MS - 10)).toEqual({ kind: "quiet" });
    });

    it("a change counts as much as a touch", () => {
      const s = settled();
      const changed = answered(
        started(s, "activity"),
        activity({ session: { status: "running", deleting: false } }),
        T0 + QUIET_MS - 10,
      );
      expect(stopFor(changed, T0 + QUIET_MS + 1_000)).toBeUndefined();
    });

    it("a touch while stopped reads at once", () => {
      const stopped = settled();
      const now = T0 + QUIET_MS + 5_000;
      expect(nextRead(stopped, now)).toEqual({ read: null, why: { kind: "quiet" } });
      const s = touched(stopped, now);
      expect(nextRead(s, now)).toEqual({ read: "activity", at: now });
    });

    it("a touch before the hour does not read at once", () => {
      const s = touched(settled(), T0 + 1_000);
      expect(s.readNow).toBe(false);
      expect(nextRead(s, T0 + 1_000)).toEqual({ read: "activity", at: T0 + SLOW_MS });
    });

    it("coming back on screen reads at once", () => {
      let s = screen(settled(), false, T0 + 1_000);
      s = screen(s, true, T0 + QUIET_MS + 5_000);
      expect(nextRead(s, T0 + QUIET_MS + 5_000)).toEqual({
        read: "activity",
        at: T0 + QUIET_MS + 5_000,
      });
    });

    it("Refresh reads at once", () => {
      const now = T0 + QUIET_MS + 5_000;
      const s = refreshed(settled(), now);
      expect(nextRead(s, now)).toEqual({ read: "activity", at: now });
    });
  });

  describe("a deleted session", () => {
    const deleted = () => withStatus("deleted");

    it("reads nothing", () => {
      expect(nextRead(deleted(), T0 + 1)).toEqual({ read: null, why: { kind: "deleted" } });
      expect(nextRead(deleted(), T0 + 10 * QUIET_MS)).toEqual({
        read: null,
        why: { kind: "deleted" },
      });
    });

    it("a touch does not wake it, Refresh reads once", () => {
      const touchedDeleted = touched(deleted(), T0 + 5_000);
      expect(nextRead(touchedDeleted, T0 + 5_000)).toEqual({
        read: null,
        why: { kind: "deleted" },
      });
      const s = refreshed(deleted(), T0 + 6_000);
      expect(nextRead(s, T0 + 6_000)).toEqual({ read: "activity", at: T0 + 6_000 });
      const read = answered(
        started(s, "activity"),
        activity({ session: { status: "deleted", deleting: false } }),
        T0 + 6_100,
      );
      expect(nextRead(read, T0 + 6_100)).toEqual({ read: null, why: { kind: "deleted" } });
    });

    it("coming back on screen does not wake it either, apart from the one read", () => {
      let s = screen(deleted(), false, T0 + 1);
      s = screen(s, true, T0 + 2);
      expect(nextRead(s, T0 + 2)).toEqual({ read: "activity", at: T0 + 2 });
      s = answered(
        started(s, "activity"),
        activity({ session: { status: "deleted", deleting: false } }),
        T0 + 3,
      );
      expect(nextRead(s, T0 + 3)).toEqual({ read: null, why: { kind: "deleted" } });
    });
  });

  describe("reads that failed", () => {
    const fail = (s: ViewState, at: number) =>
      failed(started(s, "activity"), "activity", "boom", false, at);

    it("one failure is tried again at the pace of the session", () => {
      const s = fail(withStatus("running"), T0 + 10);
      expect(nextRead(s, T0 + 10)).toEqual({ read: "activity", at: T0 + 10 + FAST_MS });
    });

    it("two in a row stop the page until Refresh", () => {
      let s = fail(fail(withStatus("running"), T0 + 10), T0 + 5_000);
      expect(nextRead(s, T0 + 5_000)).toEqual({ read: null, why: { kind: "failed" } });
      expect(nextRead(s, T0 + QUIET_MS / 2)).toEqual({ read: null, why: { kind: "failed" } });
      s = refreshed(s, T0 + 6_000);
      expect(nextRead(s, T0 + 6_000)).toEqual({ read: "activity", at: T0 + 6_000 });
    });

    it("an answer in between starts the count again", () => {
      let s = fail(withStatus("running"), T0 + 10);
      s = answered(
        started(s, "activity"),
        activity({ session: { status: "running", deleting: false } }),
        T0 + 4_000,
      );
      s = fail(s, T0 + 8_000);
      expect(nextRead(s, T0 + 8_000)).toEqual({ read: "activity", at: T0 + 8_000 + FAST_MS });
    });

    it("an unknown session stops the page too", () => {
      const s = failed(
        started(opened("S1", null, T0), "activity"),
        "activity",
        "not found",
        true,
        T0 + 5,
      );
      expect(s.notFound).toBe(true);
      expect(nextRead(s, T0 + 5)).toEqual({ read: null, why: { kind: "notFound" } });
      expect(nextRead(refreshed(s, T0 + 9), T0 + 9)).toEqual({ read: "activity", at: T0 + 9 });
    });

    it("a failed first read is tried again after 3 seconds", () => {
      const first = failed(
        started(opened("S1", null, T0), "activity"),
        "activity",
        "boom",
        false,
        T0 + 5,
      );
      const s = recorded(started(first, "record"), record(), T0 + 6);
      expect(nextRead(s, T0 + 6)).toEqual({ read: "activity", at: T0 + 5 + FAST_MS });
    });
  });

  describe("off screen", () => {
    it("reads nothing, whatever else is asked", () => {
      let s = refreshed(withStatus("running"), T0);
      s = screen(s, false, T0 + 1);
      expect(nextRead(s, T0 + 1)).toEqual({ read: null, why: { kind: "offscreen" } });
      const more = screen(settled({ more: true }), false, T0 + 1);
      expect(nextRead(more, T0 + 1)).toEqual({ read: null, why: { kind: "offscreen" } });
    });

    it("also for a deleted or failed session, so the reason is the screen", () => {
      const s = screen(withStatus("running"), false, T0 + 1);
      expect(nextRead(s, T0 + 100 * QUIET_MS)).toEqual({ read: null, why: { kind: "offscreen" } });
    });
  });

  describe("the record of the session", () => {
    it("is read again when a turn begins, 3 seconds after the last read at the earliest", () => {
      let s = settled({ session: { status: "idle", deleting: false } });
      s = answered(
        started(s, "activity"),
        activity({
          session: { status: "running", deleting: false },
          turns: [turn("T2", { status: "running", endedAt: null })],
        }),
        T0 + 1_000,
      );
      expect(s.recordWanted).toBe(true);
      // The record was read at T0; its next read is due 3 seconds after that and so is the activity's.
      expect(nextRead(s, T0 + 1_000)).toMatchObject({ read: "record", at: T0 + FAST_MS });
    });

    it("is not read again when only the rows change", () => {
      const s = answered(started(settled(), "activity"), activity({ rows: [] }), T0 + 1_000);
      expect(s.recordWanted).toBe(false);
    });

    it("is read again when a turn ends", () => {
      let s = answered(
        started(settled(), "activity"),
        activity({
          session: { status: "running", deleting: false },
          turns: [turn("T2", { status: "running", endedAt: null })],
        }),
        T0 + 1_000,
      );
      s = recorded(started(s, "record"), record(), T0 + 4_000);
      expect(s.recordWanted).toBe(false);
      s = answered(
        started(s, "activity"),
        activity({ turns: [turn("T2", { status: "completed" })] }),
        T0 + 5_000,
      );
      expect(s.recordWanted).toBe(true);
    });

    it("a failure is tried again after 30 seconds, and 'not found' not at all", () => {
      const base = settled();
      const wanted = { ...base, recordWanted: true };
      const bad = failed(started(wanted, "record"), "record", "boom", false, T0 + 10);
      expect(bad.failures).toBe(0);
      expect(bad.recordWanted).toBe(true);
      expect(bad.recordGap).toBe(SLOW_MS);
      expect(nextRead({ ...bad, lastActivityEndAt: T0 + 60_000 }, T0 + 10)).toEqual({
        read: "record",
        at: T0 + 10 + SLOW_MS,
      });
      const gone = failed(started(wanted, "record"), "record", "not found", true, T0 + 10);
      expect(gone.recordWanted).toBe(false);
    });
  });

  it("never reads two things at once", () => {
    const s = started(opened("S1", null, T0), "record");
    expect(nextRead(s, T0)).toEqual({ read: null, why: { kind: "reading" } });
  });
});

describe("a click on pull requests that a read contradicted", () => {
  it("makes the card read the record again within 3 seconds, and stops once it is decided", () => {
    let s = settled();
    const base = s.actions.clicks.length;
    const click = (over: Record<string, unknown>) => ({
      id: "c1",
      key: "k1",
      action: "unlink" as const,
      slot: "unlink:me/tool#7",
      text: null,
      pr: "me/tool#7",
      prKey: "me/tool#7",
      ref: "me/tool#7",
      clickedAt: T0,
      acceptedAt: T0 + 100,
      finished: false,
      decided: false,
      doubtedAt: T0 + 200,
      notListed: false,
      attemptAt: T0,
      attempts: 1,
      stage: "accepted" as const,
      beforeGuess: null,
      by: "answer" as const,
      turnId: null,
      turnBy: null,
      followUp: null,
      reason: null,
      detail: null,
      ...over,
    });
    expect(base).toBe(0);
    s = { ...s, actions: { ...s.actions, clicks: [click({})] } };
    // The quick pace of an action: the activity at 3 seconds, and the record with it.
    expect(nextRead(s, T0 + 300)).toEqual({ read: "activity", at: T0 + FAST_MS });
    let r = started(s, "activity");
    r = answered(r, activity(), T0 + FAST_MS);
    expect(nextRead(r, T0 + FAST_MS)).toEqual({ read: "record", at: T0 + FAST_MS });
    // Decided: the ordinary pace again, the activity in 30 seconds.
    s = { ...s, actions: { ...s.actions, clicks: [click({ finished: true, decided: true })] } };
    expect(nextRead(s, T0 + 300)).toEqual({ read: "activity", at: T0 + SLOW_MS });
  });
});

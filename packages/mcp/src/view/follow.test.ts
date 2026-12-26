/**
 * The follow-up on the card, from the state's side: how a click of the person's becomes an entry
 * of the log (once, by its turn id), when the card reads for it, and what the box shows.
 */

import { describe, expect, it } from "vitest";
import { type ActionsState, createState, step } from "./actions/index.ts";
import { composeFacts } from "./compose.ts";
import { activity, queued, record, turn } from "./fixtures.ts";
import { ACTION_FAST_MS, actingSince, FAST_MS, nextRead, SLOW_MS } from "./schedule.ts";
import {
  acted,
  answered,
  askedIds,
  cardOf,
  failed,
  opened,
  recorded,
  started,
  type ViewState,
} from "./state.ts";
import type { ViewActivity } from "./wire.ts";

const T0 = 1_000_000;
const T2 = "T2";
const text = 'also "update" the changelog \u{1F600}\n  ';

/** The state of a card whose first reads were answered, with the rules' state in it. */
function settled(over: Partial<ViewActivity> = {}, actions?: ActionsState): ViewState {
  let s = opened("S1", null, T0, actions);
  s = started(s, "activity");
  s = answered(s, activity(over), T0);
  s = started(s, "record");
  return recorded(s, record(), T0);
}

/** The rules' state after the first read of an idle or running session. */
function open(status = "idle"): ActionsState {
  return step(createState("S1"), {
    type: "read",
    startedAt: T0,
    activity: { session: { status, deleting: false }, turns: [], queue: { items: [] } },
  }).state;
}

const click = (a: ActionsState, now = T0 + 10, clickText = text) =>
  step(a, { type: "click", clickId: "c1", key: "k1", action: "send", text: clickText, now }).state;

const withActions = (s: ViewState, actions: ActionsState): ViewState => ({ ...s, actions });

describe("a follow-up in the log", () => {
  it("is an entry of its own, with its text as typed, while no read shows it", () => {
    const s = withActions(settled(), click(open()));
    const { entries } = cardOf(s);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "click:c1",
      local: true,
      startedBy: "person",
      asked: text,
      follow: { clickId: "c1", text, failed: false, words: { words: "Sending\u2026" } },
    });
  });

  it("becomes the entry of its turn when a read shows it, and is never there twice (SV-56)", () => {
    let a = click(open("running"));
    a = step(a, { type: "answered", clickId: "c1", turnId: T2 }).state;
    const waiting = answered(
      withActions(settled({ session: { status: "running", deleting: false } }, a), a),
      activity({
        session: { status: "running", deleting: false },
        queue: { items: [queued(T2, { asked: text.slice(0, 200) })], omitted: 0 },
      }),
      T0 + 20,
    );
    const { entries } = cardOf(waiting);
    expect(entries.map((e) => e.id)).toEqual([T2]);
    expect(entries[0]?.local).toBeUndefined();
    expect(entries[0]?.follow).toMatchObject({
      clickId: "c1",
      text,
      words: { words: "Sent. The text is kept here until its turn starts.", offers: ["copy"] },
    });
  });

  it("is not there twice when the turn is on the card before the call has answered", () => {
    // The read came first: the click guesses the turn from it.
    const a0 = click(open("running"));
    const a = step(a0, {
      type: "read",
      startedAt: T0 + 20,
      activity: {
        session: { status: "running", deleting: false },
        turns: [],
        queue: {
          items: [
            {
              turnId: T2,
              status: "queued",
              asked: text,
              reason: null,
              queuedAt: "2026-12-25T10:00:01Z",
            },
          ],
        },
      },
    }).state;
    expect(a.clicks[0]).toMatchObject({ stage: "accepted", turnId: T2, turnBy: "guess" });
    const s = answered(
      withActions(settled({ session: { status: "running", deleting: false } }, a), a),
      activity({
        session: { status: "running", deleting: false },
        queue: { items: [queued(T2, { asked: text })], omitted: 0 },
      }),
      T0 + 30,
    );
    expect(cardOf(s).entries.map((e) => e.id)).toEqual([T2]);
  });

  it("shows no text once its turn has started", () => {
    let a = click(open("running"));
    a = step(a, { type: "answered", clickId: "c1", turnId: T2 }).state;
    a = step(a, {
      type: "read",
      startedAt: T0 + 20,
      activity: {
        session: { status: "running", deleting: false },
        turns: [
          {
            id: T2,
            status: "running",
            startedBy: "person",
            asked: text,
            reason: null,
            startedAt: "2026-12-25T10:00:02Z",
          },
        ],
        queue: { items: [] },
      },
    }).state;
    const s = answered(
      withActions(settled({ session: { status: "running", deleting: false } }, a), a),
      activity({
        session: { status: "running", deleting: false },
        turns: [turn(T2, { status: "running", endedAt: null, asked: text.slice(0, 200) })],
      }),
      T0 + 30,
    );
    const { entries } = cardOf(s);
    expect(entries.map((e) => e.id)).toEqual([T2]);
    expect(entries[0]?.follow).toBeNull();
    expect(a.clicks[0]?.text).toBeNull();
  });

  it("is one entry that failed in the queue, with its reason in words and its text to offer again (SV-46)", () => {
    let a = click(open("running"));
    a = step(a, { type: "answered", clickId: "c1", turnId: T2 }).state;
    const failedQueue = {
      session: { status: "running", deleting: false },
      turns: [],
      queue: {
        items: [
          {
            turnId: T2,
            status: "failed",
            asked: text,
            reason: "session_failed",
            queuedAt: "2026-12-25T10:00:01Z",
          },
        ],
      },
    };
    a = step(a, { type: "read", startedAt: T0 + 20, activity: failedQueue }).state;
    const s = answered(
      withActions(settled({ session: { status: "running", deleting: false } }, a), a),
      activity({
        session: { status: "running", deleting: false },
        queue: {
          items: [queued(T2, { asked: text, status: "failed", reason: "session_failed" })],
          omitted: 0,
        },
        turns: [
          turn(T2, { status: "failed", startedAt: null, reason: "session_failed", asked: text }),
        ],
      }),
      T0 + 30,
    );
    const { entries } = cardOf(s);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.follow).toMatchObject({
      failed: true,
      text,
      words: {
        words: "Did not run: the session failed",
        offers: ["send-again", "copy", "dismiss"],
      },
    });
  });

  it("stays on the card, with its text and no way to send it again, when the session was deleted first", () => {
    let a = click(open("running"));
    a = step(a, { type: "answered", clickId: "c1", turnId: T2 }).state;
    a = step(a, {
      type: "read",
      startedAt: T0 + 20,
      activity: {
        session: { status: "deleted", deleting: false },
        turns: [],
        queue: { items: [] },
      },
    }).state;
    const s = answered(
      withActions(settled({ session: { status: "running", deleting: false } }, a), a),
      activity({ session: { status: "deleted", deleting: false } }),
      T0 + 30,
    );
    const { entries } = cardOf(s);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.follow).toMatchObject({
      text,
      failed: true,
      words: { words: "Did not run: the session was deleted", offers: ["copy", "dismiss"] },
    });
  });
});

describe("the box", () => {
  const facts = (s: ViewState, typed = "", discarded = false) => composeFacts(s, typed, discarded);

  it("is not offered before the first read says what the session is", () => {
    const s = opened("S1", null, T0);
    expect(facts(s).open).toBe(false);
    expect(facts(s, "typed").kept).toBe(true);
  });

  it("says now on an idle session and after the running turn on a busy one", () => {
    expect(facts(withActions(settled(), open())).label).toBe("Send now");
    const busy = settled({ session: { status: "running", deleting: false } }, open("running"));
    expect(facts(busy).label).toBe("Send after the running turn");
    const queuedOnly = settled(
      { queue: { items: [queued(T2, { asked: "x" })], omitted: 0 } },
      open(),
    );
    expect(facts(queuedOnly).label).toBe("Send after the queued prompts");
  });

  it("does nothing for an empty text or white space alone, and for nothing else", () => {
    const s = withActions(settled(), open());
    for (const typed of ["", " ", "\n\t \n", "\u00a0\u2003"]) {
      expect(facts(s, typed).disabled, JSON.stringify(typed)).toBe(true);
    }
    for (const typed of ["a", " a ", "\u{1F600}", "0", "\u200b"]) {
      expect(facts(s, typed).disabled, JSON.stringify(typed)).toBe(false);
    }
  });

  it("does nothing while a click is out, and says why (SV-47)", () => {
    const s = withActions(settled(), click(open()));
    const f = facts(s, "another one");
    expect(f.disabled).toBe(true);
    expect(f.note).toBe("Waiting for the follow-up above to be sent.");
  });

  it("is gone on a failed, deleted or deleting session, and keeps typed text to copy (SV-48, SV-51)", () => {
    for (const session of [
      { status: "failed", deleting: false },
      { status: "deleted", deleting: false },
      { status: "running", deleting: true },
    ]) {
      const a = step(createState("S1"), {
        type: "read",
        startedAt: T0,
        activity: { session, turns: [], queue: { items: [] } },
      }).state;
      const s = withActions(settled({ session: session as ViewActivity["session"] }, a), a);
      expect(facts(s, "").open, session.status).toBe(false);
      expect(facts(s, "").kept, session.status).toBe(false);
      const typed = facts(s, "half a sentence");
      expect(typed.open).toBe(false);
      expect(typed.kept).toBe(true);
      expect(typed.note).toContain("kept here");
    }
  });

  it("says what Discard did, until the next click", () => {
    const s = withActions(settled(), open());
    expect(facts(s, "", true).note).toContain("may have been sent");
    expect(facts(s, "", false).note).toBe("");
  });
});

describe("when the card reads for a call that is out", () => {
  const acting = (at = T0 + 10): ViewState => {
    const a = click(open(), at);
    return withActions(settled(), a);
  };

  it("is read at once for a click: the activity, then the record (SV-45)", () => {
    const s = acted(acting(), T0 + 10);
    expect(nextRead(s, T0 + 10)).toEqual({ read: "activity", at: T0 + 10 });
    const afterActivity = answered(started(s, "activity"), activity(), T0 + 20);
    expect(nextRead(afterActivity, T0 + 20)).toEqual({ read: "record", at: T0 + 20 });
  });

  it("reads the activity and the record every 3 seconds for 2 minutes, on an idle session", () => {
    const s = acting();
    expect(actingSince(s)).toBe(T0 + 10);
    // Without a call out, an idle session is read every 30 seconds.
    expect(nextRead(settled(), T0 + 1_000)).toEqual({ read: "activity", at: T0 + SLOW_MS });
    const decision = nextRead(s, T0 + 1_000);
    expect(decision.read).toBe("activity");
    expect(decision.read !== null && decision.at).toBe(T0 + FAST_MS);
    // The record, too: 3 seconds after the last read of it.
    const afterActivity = answered(started(s, "activity"), activity(), T0 + FAST_MS);
    const record2 = nextRead(afterActivity, T0 + FAST_MS);
    expect(record2).toEqual({ read: "record", at: T0 + FAST_MS });
  });

  it("then reads the record with each read of the activity, while the call is unanswered", () => {
    const s = acting();
    const late = T0 + 10 + ACTION_FAST_MS + 1_000;
    // Both were read just now: the activity is next at the slow pace, and the record not before it.
    let t = started(s, "activity");
    t = answered(t, activity(), late);
    t = started(t, "record");
    t = recorded(t, record(), late + 100);
    expect(nextRead(t, late + 100)).toEqual({ read: "activity", at: late + SLOW_MS });
    // The activity was read again: the record follows at once, and only once.
    t = started(t, "activity");
    t = answered(t, activity(), late + SLOW_MS);
    const due = nextRead(t, late + SLOW_MS);
    expect(due.read).toBe("record");
    // Due now or before: a time in the past means at once.
    expect(due.read !== null && due.at).toBeLessThanOrEqual(late + SLOW_MS);
    t = started(t, "record");
    t = recorded(t, record(), late + SLOW_MS + 100);
    expect(nextRead(t, late + SLOW_MS + 100)).toEqual({
      read: "activity",
      at: late + 2 * SLOW_MS,
    });
  });

  it("goes back to the pace of the session when the call is answered or refused", () => {
    let a = click(open());
    a = step(a, { type: "answered", clickId: "c1", turnId: T2 }).state;
    const s = withActions(settled(), a);
    expect(actingSince(s)).toBeNull();
    expect(nextRead(s, T0 + 1_000)).toEqual({ read: "activity", at: T0 + SLOW_MS });
    const refused = withActions(
      settled(),
      step(click(open()), {
        type: "failed",
        clickId: "c1",
        failure: { kind: "tool-error", text: "forbidden" },
      }).state,
    );
    expect(actingSince(refused)).toBeNull();
  });

  it("keeps the quick pace for a call that is not confirmed, for 2 minutes after its latest attempt", () => {
    const a = step(click(open()), {
      type: "failed",
      clickId: "c1",
      failure: { kind: "lost" },
    }).state;
    expect(a.clicks[0]?.stage).toBe("unconfirmed");
    expect(actingSince(withActions(settled(), a))).toBe(T0 + 10);
    const again = step(a, { type: "retry", clickId: "c1", now: T0 + 500_000 }).state;
    expect(actingSince(withActions(settled(), again))).toBe(T0 + 500_000);
  });

  it("does not read while the card is off screen, whatever is out (SV-18)", () => {
    const s = { ...acting(), onScreen: false };
    expect(nextRead(s, T0 + 20_000)).toEqual({ read: null, why: { kind: "offscreen" } });
  });
});

describe("what a read asks for, and what stops it", () => {
  it("asks for the turns of follow-ups that wait, first, and then for those that run", () => {
    let a = click(open("running"));
    a = step(a, { type: "answered", clickId: "c1", turnId: T2 }).state;
    const s = answered(
      withActions(settled({ session: { status: "running", deleting: false } }, a), a),
      activity({
        session: { status: "running", deleting: false },
        turns: [turn("T1", { status: "running", endedAt: null })],
        queue: { items: [queued(T2, { asked: text })], omitted: 0 },
      }),
      T0 + 20,
    );
    expect(askedIds(s)).toEqual([T2, "T1"]);
  });

  it("stops asking for a follow-up whose turn has started or that failed", () => {
    let a = click(open("running"));
    a = step(a, { type: "answered", clickId: "c1", turnId: T2 }).state;
    expect(askedIds(withActions(settled(), a))).toEqual([T2]);
    const started = step(a, {
      type: "read",
      startedAt: T0 + 20,
      activity: {
        session: { status: "running", deleting: false },
        turns: [
          {
            id: T2,
            status: "running",
            startedBy: "person",
            asked: text,
            reason: null,
            startedAt: "2026-12-25T10:00:02Z",
          },
        ],
        queue: { items: [] },
      },
    }).state;
    expect(askedIds(withActions(settled(), started))).toEqual([]);
  });

  it("takes at most 49 ids, as many as the server keeps a place for", () => {
    let a = open("running");
    for (let i = 0; i < 60; i++) {
      a = step(a, {
        type: "click",
        clickId: `c${i}`,
        key: `k${i}`,
        action: "send",
        text: `t${i}`,
        now: T0 + 10 + i,
      }).state;
      a = step(a, { type: "answered", clickId: `c${i}`, turnId: `Q${i}` }).state;
    }
    const ids = askedIds(withActions(settled(), a));
    expect(ids).toHaveLength(49);
    expect(ids[0]).toBe("Q0");
  });

  it("a send reads again after two failed reads, as Refresh does", () => {
    let s = settled({}, click(open()));
    s = failed(failed(s, "activity", "down", false, T0 + 100), "activity", "down", false, T0 + 200);
    expect(nextRead(s, T0 + 300)).toEqual({ read: null, why: { kind: "failed" } });
    const after = acted(s, T0 + 400);
    expect(after.failures).toBe(0);
    expect(nextRead(after, T0 + 400)).toEqual({ read: "activity", at: T0 + 400 });
  });
});

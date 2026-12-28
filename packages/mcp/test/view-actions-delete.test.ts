/**
 * The rules and the words of a delete (task 3.3, SV-35, SV-48, SV-52, SV-53): the line opens and
 * holds what the person was shown, a change of it closes the line, Delete now makes one call, and
 * what the card says is only what is there to lose.
 */

import { describe, expect, it } from "vitest";
import {
  type ActivityFacts,
  DELETE_CHANGED,
  DELETE_STAYS,
  deleteBox,
  deleteClickWords,
  deleteSaid,
  followUpWords,
  isDeleting,
  lostOf,
  offered,
  prClickWords,
  prRefusalWords,
  refusalWords,
  step,
} from "../src/view/actions/index.ts";
import {
  activity,
  Card,
  lost,
  openCard,
  queued,
  record,
  S1,
  T1,
  toolError,
  turn,
} from "./view-actions-helpers.ts";

const DELETING = toolError(
  `session_deleting: session ${S1} is being deleted, so nothing else can change it`,
);

describe("what is lost", () => {
  it("is known only after a read of the activity and one of the record", () => {
    const card = new Card();
    expect(lostOf(card.state)).toBeNull();
    card.read({ activity: activity() });
    expect(lostOf(card.state)).toBeNull();
    expect(offered(card.state).delete).toBe(false);
    card.advance(10);
    card.read({ record: record() });
    expect(lostOf(card.state)).toEqual({ turn: false, prompts: 0, waits: 0 });
    expect(offered(card.state).delete).toBe(true);
  });

  it("counts a running turn, the prompts that wait and the waits, and not a link", () => {
    const card = openCard(
      {
        status: "running",
        queue: [queued("Q1", "a"), queued("Q2", "b"), queued("Q3", "c", { status: "delivered" })],
      },
      record(["me/tool#1"], ["me/tool#2"]),
    );
    expect(lostOf(card.state)).toEqual({ turn: true, prompts: 2, waits: 1 });
  });

  it("counts a prompt that is delivered while no turn runs, and not one whose turn has started (bwxxm5dg)", () => {
    const idle = openCard({ status: "idle", queue: [queued("Q3", "c", { status: "delivered" })] });
    expect(lostOf(idle.state)).toEqual({ turn: false, prompts: 1, waits: 0 });
    const started = openCard({
      status: "idle",
      turns: [turn("Q3", "c", { status: "completed" })],
      queue: [queued("Q3", "c", { status: "delivered" })],
    });
    expect(lostOf(started.state)?.prompts).toBe(0);
  });

  it("counts the prompts that the answer does not list", () => {
    const card = new Card();
    const a: ActivityFacts = {
      ...activity({ queue: [queued("Q1", "a")] }),
      queue: { items: [queued("Q1", "a")], omitted: 3 },
    };
    card.read({ activity: a, record: record() });
    expect(lostOf(card.state)?.prompts).toBe(4);
  });

  it("is offered on a failed session too", () => {
    expect(offered(openCard({ status: "failed" }).state).delete).toBe(true);
  });

  it("is not offered on a server whose activity has no `deleting` (SV-53)", () => {
    const card = new Card();
    card.read({ activity: activity(), record: record(), deletes: false });
    expect(offered(card.state).delete).toBe(false);
    expect(card.send({ type: "arm-delete" }).ignored).toBe("not-offered");
    expect(card.click("delete").ignored).toBe("not-offered");
    expect(card.calls).toHaveLength(0);
    // The rest of the card is as before.
    expect(offered(card.state).followUp).toBe(true);
  });
});

describe("the words of the box", () => {
  it("says only what is there", () => {
    expect(deleteBox({ turn: false, prompts: 0, waits: 0 })).toEqual({
      stops: null,
      lost: "The transcript is lost.",
      stays: DELETE_STAYS,
    });
    expect(deleteBox({ turn: true, prompts: 1, waits: 1 })).toEqual({
      stops: "Kiro stops at once.",
      lost: "The transcript, one waiting prompt and one wait for a pull request are lost.",
      stays: "What Kiro has pushed to GitHub stays there.",
    });
  });

  it("names each part alone, and counts", () => {
    expect(deleteBox({ turn: false, prompts: 1, waits: 0 }).lost).toBe(
      "The transcript and one waiting prompt are lost.",
    );
    expect(deleteBox({ turn: false, prompts: 0, waits: 1 }).lost).toBe(
      "The transcript and one wait for a pull request are lost.",
    );
    expect(deleteBox({ turn: false, prompts: 3, waits: 2 }).lost).toBe(
      "The transcript, 3 waiting prompts and 2 waits for a pull request are lost.",
    );
  });
});

describe("opening and closing the line", () => {
  it("changes nothing on the server: no call, however often", () => {
    const card = openCard({ status: "running" });
    card.send({ type: "arm-delete" });
    expect(card.state.deleteArmed).toBe(true);
    expect(card.state.deleteLost).toEqual({ turn: true, prompts: 0, waits: 0 });
    card.send({ type: "disarm-delete" });
    card.send({ type: "arm-delete" });
    card.send({ type: "disarm-delete" });
    expect(card.calls).toHaveLength(0);
    expect(card.state.clicks).toHaveLength(0);
  });

  it("is not a click: Delete now with the line closed makes no call", () => {
    const card = openCard();
    expect(card.click("delete").ignored).toBe("not-armed");
    card.send({ type: "arm-delete" });
    card.send({ type: "disarm-delete" });
    expect(card.click("delete").ignored).toBe("not-armed");
    expect(card.calls).toHaveLength(0);
  });

  it("closes when a turn starts, and says so", () => {
    const card = openCard();
    card.send({ type: "arm-delete" });
    card.advance(10);
    card.read({ activity: activity({ status: "running" }) });
    expect(card.state.deleteArmed).toBe(false);
    expect(card.state.deleteLost).toBeNull();
    expect(card.state.deleteChanged).toBe(true);
    // A tap that comes at that moment finds the line closed.
    expect(card.click("delete").ignored).toBe("not-armed");
    expect(card.calls).toHaveLength(0);
  });

  it("closes when a prompt is queued, and when a wait comes or goes", () => {
    for (const read of [
      { activity: activity({ queue: [queued("Q1", "a")] }) },
      { record: record([], ["me/tool#2"]) },
    ]) {
      const card = openCard();
      card.send({ type: "arm-delete" });
      card.advance(10);
      card.read(read);
      expect(card.state.deleteArmed).toBe(false);
      expect(card.state.deleteChanged).toBe(true);
    }
    const card = openCard({}, record([], ["me/tool#2"]));
    card.send({ type: "arm-delete" });
    card.advance(10);
    card.read({ record: record() });
    expect(card.state.deleteChanged).toBe(true);
  });

  it("stays open through a read that changes nothing that would be lost", () => {
    const card = openCard({ turns: [turn1()] }, record(["me/tool#1"]));
    card.send({ type: "arm-delete" });
    card.advance(10);
    card.read({
      activity: activity({ turns: [turn1()] }),
      record: record(["me/tool#1", "me/tool#3"]),
    });
    expect(card.state.deleteArmed).toBe(true);
    expect(card.state.deleteChanged).toBe(false);
  });

  it("is opened again by a person and not by the card, and the note ends when they do", () => {
    const card = openCard();
    card.send({ type: "arm-delete" });
    card.advance(10);
    card.read({ activity: activity({ status: "running" }) });
    expect(card.state.deleteChanged).toBe(true);
    card.send({ type: "arm-delete" });
    expect(card.state.deleteArmed).toBe(true);
    expect(card.state.deleteChanged).toBe(false);
    expect(card.state.deleteLost?.turn).toBe(true);
    expect(card.click("delete").calls).toHaveLength(1);
  });

  it("is closed by the second close and the second open does nothing", () => {
    const card = openCard();
    expect(card.send({ type: "disarm-delete" }).ignored).toBe("duplicate");
    card.send({ type: "arm-delete" });
    expect(card.send({ type: "arm-delete" }).ignored).toBe("duplicate");
  });

  it("closes when the session is gone", () => {
    const card = openCard();
    card.send({ type: "arm-delete" });
    card.advance(10);
    card.read({ notFound: true });
    expect(card.state.deleteArmed).toBe(false);
    expect(card.state.deleteChanged).toBe(false);
  });
});

function turn1() {
  return {
    id: T1,
    status: "completed",
    startedBy: "person",
    asked: "x",
    reason: null,
    startedAt: "2026-12-25T12:00:00.000Z",
  };
}

describe("Delete now", () => {
  it("makes one call with one key, and a second tap on it does nothing", () => {
    const card = openCard({ status: "running" });
    const a = card.deleteTwice();
    expect(a.calls).toHaveLength(1);
    expect(a.calls[0]).toMatchObject({
      tool: "kiro_delete_session",
      arguments: { sessionId: S1, idempotencyKey: a.key },
    });
    expect(card.click("delete").ignored).toBe("busy");
    card.send({ type: "arm-delete" });
    expect(card.click("delete").ignored).toBe("busy");
    expect(card.calls).toHaveLength(1);
    expect(card.state.deleteArmed).toBe(false);
    expect(card.state.deleteLost).toBeNull();
  });

  it("is not confirmed when the answer is lost, and Try again sends the same key", () => {
    const card = openCard();
    const a = card.deleteTwice();
    card.fail(a.clickId, lost);
    expect(card.get(a.clickId).stage).toBe("unconfirmed");
    const w = deleteClickWords(card.get(a.clickId));
    expect(w?.words).toContain("No answer came, so the session may be being deleted.");
    expect(w?.offers).toEqual(["retry", "discard"]);
    const r = card.retry(a.clickId);
    expect(r.calls[0]?.arguments.idempotencyKey).toBe(a.key);
  });

  it("is accepted by the next read when the answer was lost", () => {
    const card = openCard();
    const a = card.deleteTwice();
    card.fail(a.clickId, lost);
    card.advance(10);
    card.read({ activity: activity({ status: "running", deleting: true }) });
    expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", by: "read" });
    expect(isDeleting(card.state)).toBe(true);
    expect(deleteClickWords(card.get(a.clickId))).toBeNull();
    expect(deleteSaid(card.get(a.clickId))).toBe("Being deleted.");
  });

  it("ends in the same place when the session is deleted or gone meanwhile", () => {
    for (const parts of [{ activity: activity({ status: "deleted" }) }, { notFound: true }]) {
      const card = openCard();
      const a = card.deleteTwice();
      card.fail(a.clickId, lost);
      card.advance(10);
      card.read(parts);
      expect(card.get(a.clickId).stage).toBe("accepted");
      expect(card.retry(a.clickId).ignored).toBe("not-retryable");
    }
  });

  it("says that the session is deleted by someone else, when it was, without a click", () => {
    const card = openCard();
    card.read({ activity: activity({ status: "deleted" }) });
    expect(offered(card.state).delete).toBe(false);
  });

  it("is refused in words, and may be tried again as a new click", () => {
    const card = openCard();
    const a = card.deleteTwice();
    card.fail(a.clickId, toolError("forbidden"));
    expect(card.get(a.clickId).stage).toBe("refused");
    expect(deleteClickWords(card.get(a.clickId))).toMatchObject({
      words: "Not deleted: this login may not delete it.",
      offers: ["dismiss"],
    });
    expect(offered(card.state).delete).toBe(true);
    expect(card.state.deleteArmed).toBe(false);
    expect(card.deleteTwice().calls).toHaveLength(1);
  });

  it("shows the server's words for a refusal it has none for", () => {
    const card = openCard();
    const a = card.deleteTwice();
    card.fail(a.clickId, toolError("forbidden"));
    const b = card.deleteTwice();
    card.fail(b.clickId, { kind: "protocol-error", message: "insufficient_scope" });
    expect(deleteClickWords(card.get(b.clickId))?.words).toBe(
      "Not deleted: this login may not delete sessions.",
    );
  });

  it("is a delete whose retry was refused: not confirmed, with the reason", () => {
    const card = openCard();
    const a = card.deleteTwice();
    card.fail(a.clickId, lost);
    card.retry(a.clickId);
    card.fail(a.clickId, toolError("forbidden"), 2);
    const w = deleteClickWords(card.get(a.clickId));
    expect(w?.words).toContain("Trying again was refused: this login may not delete it.");
    expect(w?.offers).toEqual(["retry", "discard"]);
  });
});

describe("a refusal because the session is being deleted (w2zp3gqh)", () => {
  it("is said so for a follow-up, and is not 'not confirmed'", () => {
    const card = openCard();
    const a = card.click("send", "go on");
    card.fail(a.clickId, DELETING);
    const c = card.get(a.clickId);
    expect(c).toMatchObject({ stage: "refused", reason: "session-deleting" });
    expect(refusalWords("session-deleting")).toBe("The session is being deleted.");
    const w = followUpWords(c);
    expect(w?.words).toBe("Not sent. The session is being deleted.");
    expect(w?.words).not.toMatch(/may have been sent/i);
  });

  it("is said so for each of the pull request clicks", () => {
    for (const action of ["link", "wait"] as const) {
      const card = openCard();
      const a = card.click(action, "me/tool#7");
      card.fail(a.clickId, DELETING);
      expect(card.get(a.clickId).stage).toBe("refused");
      expect(prRefusalWords(action, "session-deleting", "me/tool#7")).toBe(
        "the session is being deleted.",
      );
      expect(prClickWords(card.get(a.clickId), true)?.words).toMatch(
        /^Not (linked|waiting for) me\/tool#7: the session is being deleted\.$/,
      );
    }
  });
});

describe("the card is never moved by a step of the rules", () => {
  it("keeps what the person was shown when the state is stepped with an event that changes nothing", () => {
    const card = openCard({ status: "running" });
    card.send({ type: "arm-delete" });
    const before = card.state;
    const r = step(before, { type: "tick", now: card.now + 1 });
    expect(r.state.deleteLost).toEqual(before.deleteLost);
    expect(r.state.deleteArmed).toBe(true);
    expect(DELETE_CHANGED).toMatch(/closed/);
  });
});

describe("a box that is opened reads first", () => {
  it("offers no Delete now until an activity read and a record read sent after it have answered", () => {
    const card = openCard();
    card.advance(1_000);
    card.send({ type: "arm-delete", now: card.now });
    expect(card.state.deleteLost).toBeNull();
    expect(card.click("delete").ignored).toBe("not-armed");
    card.read({ activity: activity({ status: "running" }) });
    expect(card.state.deleteLost).toBeNull();
    card.read({ record: record([], ["me/tool#3"]) });
    expect(card.state.deleteLost).toEqual({ turn: true, prompts: 0, waits: 1 });
    expect(card.state.deleteChanged).toBe(false);
    expect(card.click("delete").calls).toHaveLength(1);
  });

  it("says that a read failed, and the next read that works brings Delete now", () => {
    const card = openCard();
    card.advance(1_000);
    card.send({ type: "arm-delete", now: card.now });
    card.send({ type: "read-failed", startedAt: card.now - 10 });
    expect(card.state.deleteFailed).toBe(false);
    card.send({ type: "read-failed", startedAt: card.now });
    expect(card.state.deleteFailed).toBe(true);
    card.advance(10);
    card.read({ activity: activity(), record: record() });
    expect(card.state.deleteFailed).toBe(false);
    expect(card.state.deleteLost).toEqual({ turn: false, prompts: 0, waits: 0 });
  });

  it("forgets the reading when it is closed", () => {
    const card = openCard();
    card.send({ type: "arm-delete", now: card.now + 5 });
    card.send({ type: "read-failed", startedAt: card.now + 5 });
    card.send({ type: "disarm-delete" });
    expect(card.state).toMatchObject({
      deleteArmed: false,
      deleteLost: null,
      deleteSince: null,
      deleteFailed: false,
    });
  });
});

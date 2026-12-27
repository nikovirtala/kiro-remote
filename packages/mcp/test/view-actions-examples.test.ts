/**
 * The worked examples of section 7 of docs/design/session-views.md that are about a follow-up
 * or a delete, each as a sequence of clicks, answers and reads.
 */

import { describe, expect, it } from "vitest";
import { noteText, offered } from "../src/view/actions/index.ts";
import {
  activity,
  Card,
  lost,
  openCard,
  queued,
  record,
  S1,
  T1,
  T2,
  toolError,
  turn,
} from "./view-actions-helpers.ts";

const NONE = { followUp: false, delete: false, pullRequests: false, pullRequestsAdd: false };

describe("section 7: a follow-up from the card", () => {
  it("sends one call with whenBusy queue, shows the queued prompt, runs it word for word, and leaves a note", () => {
    // Turn T1 of S1 is running. The person types and chooses Send.
    const card = openCard({ status: "running", turns: [turn(T1, "start")] });
    const text = "also update the changelog";
    const send = card.click("send", text);
    expect(card.calls).toHaveLength(1);
    expect(card.calls[0]).toMatchObject({
      tool: "kiro_send_prompt",
      arguments: { sessionId: S1, prompt: text, whenBusy: "queue" },
    });

    // Answered at once with turn T2, queued.
    card.answer(send.clickId, T2);
    expect(card.get(send.clickId)).toMatchObject({ stage: "accepted", turnId: T2 });

    // The card shows the text as a queued prompt.
    card.advance(3000);
    card.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "start")],
        queue: [queued(T2, text)],
      }),
    });
    expect(card.get(send.clickId)).toMatchObject({ followUp: "waiting", text });

    // When T1 ends, T2 runs with exactly that text.
    card.advance(3000);
    card.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "start", { status: "completed" }), turn(T2, text)],
      }),
    });
    expect(card.get(send.clickId)).toMatchObject({ followUp: "started", text: null });

    // The note names T2 and holds nothing the person typed.
    const note = noteText(card.state.log) as string;
    expect(note).toBe(
      `In the Kiro sessions view, the person: sent a follow-up to session \`${S1}\` (turn \`${T2}\`).`,
    );
    expect(note).not.toContain("changelog");
    // Exactly one call was made in all.
    expect(card.calls).toHaveLength(1);
  });
});

describe("section 7: the answer is lost", () => {
  function lostCard() {
    const card = openCard({ status: "running", turns: [turn(T1, "start")] });
    const send = card.click("send", "also update the changelog");
    // The connection drops while the server is still taking the prompt.
    card.fail(send.clickId, lost);
    return { card, send };
  }

  it("locks the text with 'not confirmed', and Try again sends the same key and text", () => {
    const { card, send } = lostCard();
    expect(card.get(send.clickId)).toMatchObject({
      stage: "unconfirmed",
      text: "also update the changelog",
    });
    expect(card.click("send", "something else").ignored).toBe("busy");

    card.retry(send.clickId);
    expect(card.calls).toHaveLength(2);
    expect(card.calls[1]).toEqual(card.calls[0]);

    // Whether the first call has finished or not, the server answers with T2.
    card.answer(send.clickId, T2);
    expect(card.get(send.clickId)).toMatchObject({ stage: "accepted", turnId: T2 });
    expect(noteText(card.state.log)).toContain(`(turn \`${T2}\`)`);
  });

  it("shows T2 when it appears in the queue, without Try again", () => {
    const { card, send } = lostCard();
    card.advance(3000);
    card.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "start")],
        queue: [queued(T2, "also update the changelog")],
      }),
    });
    expect(card.get(send.clickId)).toMatchObject({ stage: "accepted", by: "read", turnId: T2 });
    expect(card.calls).toHaveLength(1);
  });

  it("stays 'not confirmed' while the first call is still running", () => {
    const { card, send } = lostCard();
    card.retry(send.clickId);
    card.fail(
      send.clickId,
      toolError(
        "idempotency-key-in-progress: the first call with this idempotency key is still running",
      ),
    );
    expect(card.get(send.clickId).stage).toBe("unconfirmed");
    expect(card.get(send.clickId).reason).toBe("idempotency-key-in-progress");
  });
});

describe("section 7: the same text twice", () => {
  it("confirms the action with T2 only, and the note names T2", () => {
    // T1 was asked "continue" and has ended. The host answers only when the turn is over.
    const card = openCard({ turns: [turn(T1, "continue", { status: "completed" })] });
    const send = card.click("send", "continue");
    card.advance(3000);
    card.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "continue", { status: "completed" }), turn(T2, "continue")],
      }),
    });
    expect(card.get(send.clickId)).toMatchObject({ stage: "accepted", turnId: T2 });
    const note = noteText(card.state.log) as string;
    expect(note).toContain(T2);
    expect(note).not.toContain(T1);
  });

  it("does not confirm the action with T1 alone", () => {
    const card = openCard({ turns: [turn(T1, "continue", { status: "completed" })] });
    const send = card.click("send", "continue");
    card.advance(3000);
    card.read({ activity: activity({ turns: [turn(T1, "continue", { status: "completed" })] }) });
    expect(card.get(send.clickId).stage).toBe("sending");
    expect(noteText(card.state.log)).toBeNull();
  });
});

describe("section 7: the view goes away", () => {
  it("shows T2 with its text in a new view, which has no click and gives no note", () => {
    // The host removes the card right after Send. The prompt runs.
    const gone = openCard({ status: "running", turns: [turn(T1, "start")] });
    gone.click("send", "also update the changelog");

    // The conversation is opened again: a new view, a new state, a first read.
    const again = new Card();
    again.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "start")],
        queue: [queued(T2, "also update the changelog")],
      }),
      record: record(),
    });
    expect(again.state.clicks).toHaveLength(0);
    expect(again.calls).toHaveLength(0);
    // The server's list is what the card draws. The rules claim nothing and say nothing.
    expect(again.state.claims).toHaveLength(0);
    expect(noteText(again.state.log)).toBeNull();
  });
});

describe("section 7: the session is deleted first", () => {
  it("shows the follow-up as failed with the reason, and keeps its text to copy", () => {
    // T2 waits in the queue when another client deletes S1.
    const card = openCard({ status: "running", turns: [turn(T1, "start")] });
    const send = card.click("send", "also update the changelog");
    card.answer(send.clickId, T2);
    card.advance(3000);
    card.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "start")],
        queue: [queued(T2, "also update the changelog")],
      }),
    });
    card.advance(3000);
    card.read({
      activity: activity({
        status: "idle",
        deleting: true,
        turns: [turn(T1, "start", { status: "failed", reason: "session_deleted" })],
        queue: [
          queued(T2, "also update the changelog", { status: "failed", reason: "session_deleted" }),
        ],
      }),
    });
    expect(card.get(send.clickId)).toMatchObject({
      stage: "accepted",
      followUp: "failed",
      reason: "session_deleted",
      text: "also update the changelog",
    });
    // No text box on the card from which it was just deleted.
    expect(offered(card.state)).toEqual(NONE);
    // The person dismisses it.
    expect(card.dismiss(send.clickId).ignored).toBeUndefined();
    expect(card.state.clicks).toHaveLength(0);
  });
});

describe("section 7: deleting during a turn", () => {
  it("takes two clicks, makes one call, says 'deleting' on both cards, and offers nothing", () => {
    // A turn of S1 has run for 2 minutes.
    const card = openCard({ status: "running", turns: [turn(T1, "start")] });
    const second = openCard({ status: "running", turns: [turn(T1, "start")] });

    // Delete: the first click changes nothing, not even a call.
    expect(card.click("delete").ignored).toBe("not-armed");
    card.send({ type: "arm-delete" });
    expect(card.calls).toHaveLength(0);
    expect(card.state.deleteArmed).toBe(true);

    // The second makes one kiro_delete_session call, answered at once.
    const del = card.click("delete");
    expect(card.calls).toEqual([
      {
        clickId: del.clickId,
        tool: "kiro_delete_session",
        arguments: { sessionId: S1, idempotencyKey: del.key },
      },
    ]);
    card.answer(del.clickId);
    expect(card.get(del.clickId)).toMatchObject({ stage: "accepted", by: "answer" });
    expect(offered(card.state)).toEqual(NONE);
    expect(noteText(card.state.log)).toBe(
      `In the Kiro sessions view, the person: asked to delete session \`${S1}\`.`,
    );

    // A second card on the same session reads "deleting" and offers no action either.
    second.advance(3000);
    second.read({
      activity: activity({ status: "running", deleting: true, turns: [turn(T1, "start")] }),
    });
    expect(offered(second.state)).toEqual(NONE);
    expect(second.click("send", "go").ignored).toBe("not-offered");

    // A later read answers deleted, and the turn's record ends with that reason.
    card.advance(30_000);
    card.read({
      activity: activity({
        status: "deleted",
        turns: [turn(T1, "start", { status: "failed", reason: "session_deleted" })],
      }),
    });
    expect(offered(card.state)).toEqual(NONE);
    expect(card.calls).toHaveLength(1);
  });

  it("is accepted by a read when the call's answer is late", () => {
    const card = openCard({ status: "running", turns: [turn(T1, "start")] });
    const del = card.deleteTwice();
    card.advance(3000);
    card.read({
      activity: activity({ status: "running", deleting: true, turns: [turn(T1, "start")] }),
    });
    expect(card.get(del.clickId)).toMatchObject({ stage: "accepted", by: "read" });
  });

  it("is refused for a session that is not the person's, and the button comes back", () => {
    const card = openCard();
    const del = card.deleteTwice();
    card.fail(del.clickId, toolError(`session not found: ${S1}`));
    expect(card.get(del.clickId)).toMatchObject({ stage: "refused", reason: "session-not-found" });
    expect(offered(card.state).delete).toBe(true);
    expect(noteText(card.state.log)).toBeNull();
  });

  it("is not confirmed when the connection drops, and Try again repeats it with the same key", () => {
    const card = openCard();
    const del = card.deleteTwice();
    card.fail(del.clickId, lost);
    expect(card.get(del.clickId).stage).toBe("unconfirmed");
    expect(offered(card.state)).toEqual(NONE);
    card.retry(del.clickId);
    expect(card.calls.map((c) => c.arguments.idempotencyKey)).toEqual([del.key, del.key]);
  });
});

describe("section 7: the PR merges, and a shared conversation", () => {
  it("offers nothing on a session that was deleted, or that is not found", () => {
    const deleted = openCard();
    deleted.read({ activity: activity({ status: "deleted" }) });
    expect(offered(deleted.state)).toEqual(NONE);

    const stranger = new Card();
    stranger.read({ notFound: true });
    expect(offered(stranger.state)).toEqual(NONE);
  });
});

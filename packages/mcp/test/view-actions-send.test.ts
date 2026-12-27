/**
 * What the card says and asks of a follow-up (task 2.2): when it runs, what the button says, how
 * each state of a click is put in words and what is offered with it, and how a call's answer or
 * rejection becomes an event. The page draws these and decides none of them.
 */

import { describe, expect, it } from "vitest";
import {
  DISCARDED_WORDS,
  failureOf,
  followUpWords,
  offered,
  outcomeEvent,
  refusalWords,
  sendLabel,
  sendTiming,
  step,
  unconfirmedWords,
} from "../src/view/actions/index.ts";
import {
  activity,
  lost,
  openCard,
  queued,
  T1,
  T2,
  toolError,
  turn,
} from "./view-actions-helpers.ts";

describe("when a follow-up runs", () => {
  it("says now on an idle session with nothing queued", () => {
    expect(sendTiming("idle", 0)).toBe("now");
    expect(sendLabel("now")).toBe("Send now");
  });

  it("says after the running turn while a turn runs, starts or waits for permission", () => {
    for (const status of ["running", "provisioning", "awaiting_permission"]) {
      expect(sendTiming(status, 0), status).toBe("after-turn");
      expect(sendTiming(status, 3), status).toBe("after-turn");
    }
    expect(sendLabel("after-turn")).toBe("Send after the running turn");
  });

  it("says after the queued prompts when no turn runs but a prompt waits or starts", () => {
    expect(sendTiming("idle", 1)).toBe("after-queue");
    expect(sendLabel("after-queue")).toBe("Send after the queued prompts");
  });

  it("offers the follow-up on a session that is idle, running or starting, and on no other", () => {
    for (const status of ["idle", "running", "provisioning", "awaiting_permission"]) {
      expect(offered(openCard({ status }).state).followUp, status).toBe(true);
    }
    expect(offered(openCard({ status: "failed" }).state).followUp).toBe(false);
    expect(offered(openCard({ status: "deleted" }).state).followUp).toBe(false);
    expect(offered(openCard({ deleting: true }).state).followUp).toBe(false);
  });
});

describe("a follow-up in words", () => {
  const card = () => openCard({ status: "running", turns: [turn(T1, "Go on")] });

  it("says that it is being sent, and offers nothing", () => {
    const c = card();
    const { clickId } = c.click("send", "also the changelog");
    expect(followUpWords(c.get(clickId))).toMatchObject({
      words: "Sending\u2026",
      tone: "neutral",
      offers: [],
    });
  });

  it("says that it was sent, and keeps the text to copy, once the call answers", () => {
    const c = card();
    const { clickId } = c.click("send", "also the changelog");
    c.answer(clickId, T2);
    expect(followUpWords(c.get(clickId))).toMatchObject({
      words: "Sent. The text is kept here until its turn starts.",
      tone: "ok",
      offers: ["copy"],
    });
  });

  it("says nothing once its turn has started: the text is dropped", () => {
    const c = card();
    const { clickId } = c.click("send", "also the changelog");
    c.answer(clickId, T2);
    c.advance(5);
    c.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "Go on"), turn(T2, "also the changelog")],
      }),
    });
    expect(c.get(clickId).followUp).toBe("started");
    expect(followUpWords(c.get(clickId))).toBeNull();
  });

  it("says why a refusal was one, shows the server's own words, and offers a new send", () => {
    const c = card();
    const { clickId } = c.click("send", "x");
    c.fail(clickId, toolError("forbidden"));
    expect(followUpWords(c.get(clickId))).toEqual({
      words: "Not sent. This login may not do that.",
      tone: "bad",
      offers: ["send-again", "copy", "dismiss"],
      held: [],
      note: null,
      detail: "forbidden",
    });
  });

  it("says that it is not confirmed, that it may have been sent, and offers Try again and Discard", () => {
    const c = card();
    const { clickId } = c.click("send", "x");
    c.fail(clickId, lost);
    const w = followUpWords(c.get(clickId));
    expect(w?.words).toBe(
      "Not confirmed. It may have been sent. The connection was lost before an answer came.",
    );
    expect(w?.offers).toEqual(["retry", "discard", "copy"]);
    expect(w?.tone).toBe("warn");
    expect(w?.note).toMatch(/may still have been sent/);
  });

  it("says that a call that is still running on the server is not confirmed", () => {
    const c = card();
    const { clickId } = c.click("send", "x");
    c.fail(clickId, toolError("idempotency-key-in-progress: retry later"));
    expect(followUpWords(c.get(clickId))?.words).toContain("Kiro is still taking it.");
  });

  it("says that a prompt did not run, with its reason, and offers it again, copied or dismissed (SV-46)", () => {
    const c = card();
    const { clickId } = c.click("send", "also the changelog");
    c.answer(clickId, T2);
    c.advance(5);
    c.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "Go on")],
        queue: [queued(T2, "also the changelog", { status: "failed", reason: "session_deleted" })],
      }),
    });
    expect(c.get(clickId).followUp).toBe("failed");
    const w = followUpWords(c.get(clickId), "the session was deleted");
    expect(w).toMatchObject({
      words: "Did not run: the session was deleted",
      tone: "bad",
      offers: ["send-again", "copy", "dismiss"],
    });
    expect(followUpWords(c.get(clickId))?.words).toBe("Did not run. No reason was recorded.");
  });

  it("says nothing of a click that is not a follow-up", () => {
    const c = card();
    c.send({ type: "arm-delete" });
    const { clickId } = c.click("delete");
    expect(followUpWords(c.get(clickId))).toBeNull();
  });

  it("has words for every refusal that the rules tell apart, and a plain one for the rest", () => {
    for (const code of [
      "steer-unsupported",
      "busy",
      "queued-prompts",
      "session-not-found",
      "forbidden",
      "unauthorized",
      "insufficient-scope",
      "repo-not-allowed",
      "key-reused",
    ]) {
      expect(refusalWords(code), code).not.toBe("The server refused it.");
    }
    expect(refusalWords("something-new")).toBe("The server refused it.");
    expect(refusalWords("toString")).toBe("The server refused it.");
    expect(refusalWords(null)).toBe("The server refused it.");
    expect(unconfirmedWords("timeout")).toBe("No answer came within 5 minutes.");
    expect(unconfirmedWords("__proto__")).toBe("No answer came.");
    expect(DISCARDED_WORDS).toContain("may have been sent");
  });
});

describe("what a call's answer or rejection is", () => {
  it("is an answer with the turn it names", () => {
    expect(
      outcomeEvent("c1", {
        isError: false,
        payload: { turn: { id: T2, status: "queued" } },
        text: "",
      }),
    ).toEqual({ type: "answered", clickId: "c1", turnId: T2, pr: null });
  });

  it("is an answer without a turn for a raw task handle, or for anything that names none (SV-55)", () => {
    for (const payload of [
      { task: { taskId: "abc", status: "working" } },
      { taskId: "abc", status: "working" },
      undefined,
      null,
      "text",
      { turn: {} },
      { turn: { id: "" } },
      { turn: { id: 7 } },
      { turn: null },
    ]) {
      expect(
        outcomeEvent("c1", { isError: false, payload, text: "" }),
        JSON.stringify(payload),
      ).toEqual({
        type: "answered",
        clickId: "c1",
        turnId: null,
        pr: null,
      });
    }
  });

  it("is a failure with the error's text when the tool answered with an error", () => {
    expect(outcomeEvent("c1", { isError: true, payload: undefined, text: "forbidden" })).toEqual({
      type: "failed",
      clickId: "c1",
      failure: { kind: "tool-error", text: "forbidden" },
    });
  });

  it("is a protocol error when the rejection has a JSON-RPC code and a message", () => {
    expect(failureOf(Object.assign(new Error("insufficient_scope"), { code: -32003 }))).toEqual({
      kind: "protocol-error",
      message: "insufficient_scope",
    });
  });

  it("is a lost call for every other rejection", () => {
    const timeout = Object.assign(new Error("Request timed out"), { code: "REQUEST_TIMEOUT" });
    for (const thrown of [timeout, new Error("closed"), "text", null, undefined, { code: 3 }]) {
      expect(failureOf(thrown), String(thrown)).toEqual({ kind: "lost" });
    }
  });

  it("makes a click accepted for an answer without a turn, and a read then names the turn", () => {
    const c = openCard({ status: "idle" });
    const { clickId } = c.click("send", "hello");
    const event = outcomeEvent(clickId, {
      isError: false,
      payload: { task: { taskId: "t" } },
      text: "",
    });
    c.send(event);
    expect(c.get(clickId)).toMatchObject({ stage: "accepted", by: "answer", turnId: null });
    c.advance(3);
    c.read({ activity: activity({ status: "running", turns: [turn(T2, "hello")] }) });
    expect(c.get(clickId)).toMatchObject({ turnId: T2, turnBy: "guess" });
  });

  it("does not let a late error undo an answer (SV-57)", () => {
    const c = openCard({ status: "idle" });
    const { clickId } = c.click("send", "hello");
    c.send(outcomeEvent(clickId, { isError: false, payload: { turn: { id: T2 } }, text: "" }));
    const r = step(c.state, { type: "failed", clickId, failure: lost });
    expect(r.ignored).toBe("settled");
    expect(r.state.clicks[0]?.stage).toBe("accepted");
  });
});

describe("an error of an attempt that Try again replaced", () => {
  it("changes nothing, so the new attempt is not made unconfirmed by the old one's end", () => {
    const c = openCard({ status: "idle" });
    const { clickId } = c.click("send", "hello");
    c.fail(clickId, lost);
    c.retry(clickId);
    expect(c.get(clickId)).toMatchObject({ stage: "sending", attempts: 2 });
    const late = step(c.state, { type: "failed", clickId, failure: lost, attempt: 1 });
    expect(late.ignored).toBe("stale");
    expect(late.state).toBe(c.state);
    const now = step(c.state, { type: "failed", clickId, failure: lost, attempt: 2 });
    expect(now.state.clicks[0]?.stage).toBe("unconfirmed");
  });

  it("does not stop the old attempt's answer from counting: the server did carry it out", () => {
    const c = openCard({ status: "idle" });
    const { clickId } = c.click("send", "hello");
    c.fail(clickId, lost);
    c.retry(clickId);
    c.answer(clickId, T2);
    expect(c.get(clickId)).toMatchObject({ stage: "accepted", turnId: T2 });
  });
});

describe("Send again, and a retry that is refused", () => {
  const refusedFirst = () => {
    const c = openCard({ status: "running", turns: [turn(T1, "Go on")] });
    const first = c.click("send", "first text");
    c.fail(first.clickId, toolError("forbidden"));
    return { c, first };
  };

  it("is held, with the reason, while another follow-up is still out, and not otherwise", () => {
    const { c, first } = refusedFirst();
    const free = followUpWords(c.get(first.clickId), undefined, true, false);
    expect(free?.offers).toContain("send-again");
    expect(free?.held).toEqual([]);
    c.click("send", "second text");
    const out = followUpWords(c.get(first.clickId), undefined, true, true);
    expect(out?.offers).toContain("send-again");
    expect(out?.held).toEqual(["send-again"]);
    expect(out?.note).toMatch(/waits until the other follow-up/);
  });

  it("is not offered at all on a session that takes no follow-up", () => {
    const { c, first } = refusedFirst();
    const gone = followUpWords(c.get(first.clickId), undefined, false, true);
    expect(gone?.offers).toEqual(["copy", "dismiss"]);
    expect(gone?.held).toEqual([]);
  });

  it("is shown as not confirmed, with the reason, when the retry of a lost call is refused", () => {
    const c = openCard({ status: "idle" });
    const { clickId } = c.click("send", "hello");
    c.fail(clickId, lost);
    c.retry(clickId);
    c.fail(clickId, toolError("forbidden"), 2);
    expect(c.get(clickId)).toMatchObject({
      stage: "unconfirmed",
      reason: "forbidden",
      detail: "forbidden",
      attempts: 2,
    });
    const w = followUpWords(c.get(clickId));
    expect(w?.words).toBe(
      "Not confirmed. It may have been sent. Trying again was refused: This login may not do that.",
    );
    expect(w?.offers).toEqual(["retry", "discard", "copy"]);
    // Send again is not offered, which would send a second prompt with a new key.
    expect(w?.offers).not.toContain("send-again");
    // The click is still the one that may be tried again.
    expect(c.retry(clickId).ignored).toBeUndefined();
  });

  it("is still a refusal when it is the first attempt that is refused", () => {
    const c = openCard({ status: "idle" });
    const { clickId } = c.click("send", "hello");
    c.fail(clickId, toolError("forbidden"));
    expect(c.get(clickId).stage).toBe("refused");
  });

  it("does not say that Try again is possible where it is not: a gone session's note only explains Discard", () => {
    const c = openCard({ status: "idle" });
    const { clickId } = c.click("send", "hello");
    c.fail(clickId, lost);
    const gone = followUpWords(c.get(clickId), undefined, false);
    expect(gone?.offers).toEqual(["discard", "copy"]);
    expect(gone?.note).not.toMatch(/Try again/);
    expect(gone?.note).toMatch(/Discard drops the text/);
    expect(followUpWords(c.get(clickId))?.note).toMatch(/Try again sends the same request/);
  });
});

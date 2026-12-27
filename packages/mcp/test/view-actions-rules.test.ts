import { describe, expect, it } from "vitest";
import {
  CALL_TIMEOUT_MS,
  GHOST_MS,
  isBusy,
  noteText,
  offered,
  step,
} from "../src/view/actions/index.ts";
import {
  activity,
  Card,
  deepFreeze,
  id,
  lost,
  openCard,
  queued,
  record,
  S1,
  T1,
  T2,
  T3,
  toolError,
  turn,
} from "./view-actions-helpers.ts";

const NOT_FOUND = `session not found: ${S1}`;

describe("a click and its call (SV-32, SV-33, SV-36)", () => {
  it("sends the text exactly as typed, with whenBusy queue and a key of its own", () => {
    const card = openCard();
    const text = "  also update the changelog\n\n\tand keep this  ";
    const r = card.click("send", text);
    expect(r.calls).toEqual([
      {
        clickId: r.clickId,
        tool: "kiro_send_prompt",
        arguments: {
          sessionId: S1,
          prompt: text,
          whenBusy: "queue",
          idempotencyKey: r.key,
        },
      },
    ]);
    expect(card.get(r.clickId).stage).toBe("sending");
  });

  it("makes one call for each of the six actions, with its tool and arguments", () => {
    const card = openCard({}, record(["me/tool#7"], ["me/tool#9"]));
    // One click on pull requests at a time: each is answered before the next.
    const link = card.click("link", "Me/Tool#8");
    card.answer(link.clickId);
    const unlink = card.click("unlink", "me/tool#7");
    card.answer(unlink.clickId);
    const wait = card.click("wait", "https://github.com/me/other/pull/3/files");
    card.answer(wait.clickId);
    const stop = card.click("stop", "me/tool#9");
    const del = card.deleteTwice();
    expect(card.calls.map((c) => [c.tool, c.arguments])).toEqual([
      ["kiro_link_pull_request", { sessionId: S1, pr: "Me/Tool#8", idempotencyKey: link.key }],
      ["kiro_unlink_pull_request", { sessionId: S1, pr: "me/tool#7", idempotencyKey: unlink.key }],
      ["kiro_wait_for_pull_request", { sessionId: S1, pr: "me/other#3", idempotencyKey: wait.key }],
      [
        "kiro_stop_waiting_for_pull_request",
        { sessionId: S1, pr: "me/tool#9", idempotencyKey: stop.key },
      ],
      ["kiro_delete_session", { sessionId: S1, idempotencyKey: del.key }],
    ]);
  });

  it("gives no two clicks one key, and no key or click id twice", () => {
    const card = openCard();
    const a = card.click("send", "one");
    card.answer(a.clickId, T1);
    const again = card.click("send", "two", { key: a.key });
    expect(again.ignored).toBe("duplicate");
    const sameId = card.click("send", "two", { clickId: a.clickId });
    expect(sameId.ignored).toBe("duplicate");
    expect(card.calls).toHaveLength(1);
    const bad = card.click("send", "two", { key: "has a space" });
    expect(bad.ignored).toBe("bad-key");
    const long = card.click("send", "two", { key: "k".repeat(129) });
    expect(long.ignored).toBe("bad-key");
  });

  it("does nothing for an empty text or a pull request that is not one", () => {
    const card = openCard();
    expect(card.click("send", "  \n").ignored).toBe("empty-text");
    expect(card.click("send", "").ignored).toBe("empty-text");
    expect(card.click("link", "not a pr").ignored).toBe("bad-pr");
    expect(card.click("wait", "https://example.com/me/tool/pull/3").ignored).toBe("bad-pr");
    expect(card.calls).toHaveLength(0);
  });

  it("does nothing between a click and its outcome (SV-47)", () => {
    const card = openCard();
    const a = card.click("send", "one");
    expect(isBusy(card.state, "send")).toBe(true);
    const second = card.click("send", "two");
    expect(second.ignored).toBe("busy");
    expect(card.calls).toHaveLength(1);
    // A different button is free.
    expect(isBusy(card.state, "link", "me/tool#1")).toBe(false);
    card.answer(a.clickId, T1);
    expect(isBusy(card.state, "send")).toBe(false);
    expect(card.click("send", "two").ignored).toBeUndefined();
  });

  it("holds the button while an action is not confirmed, and frees it when refused", () => {
    const card = openCard();
    const a = card.click("send", "one");
    card.fail(a.clickId, lost);
    expect(card.get(a.clickId).stage).toBe("unconfirmed");
    expect(card.click("send", "two").ignored).toBe("busy");
    const b = card.click("link", "me/tool#1");
    card.fail(b.clickId, toolError("invalid pull request reference"));
    expect(card.get(b.clickId).stage).toBe("refused");
    expect(card.click("link", "me/tool#1").ignored).toBeUndefined();
    expect(card.calls.at(-1)?.arguments.idempotencyKey).not.toBe(b.key);
  });

  it("takes one click on pull requests at a time, whatever the pull request", () => {
    const card = openCard();
    const a = card.click("link", "me/tool#1");
    expect(card.click("link", "https://github.com/ME/TOOL/pull/1").ignored).toBe("busy");
    expect(card.click("link", "me/tool#2").ignored).toBe("busy");
    card.answer(a.clickId);
    expect(card.click("link", "me/tool#2").ignored).toBeUndefined();
  });
});

describe("accepted by the answer or by a read (SV-55, SV-57)", () => {
  it("accepts when the call answers, with the turn it names", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.answer(a.clickId, T1);
    const c = card.get(a.clickId);
    expect([c.stage, c.by, c.turnId, c.turnBy, c.followUp]).toEqual([
      "accepted",
      "answer",
      T1,
      "answer",
      "waiting",
    ]);
  });

  it("accepts a raw task handle, and takes the turn from a read", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.answer(a.clickId, null);
    expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", turnId: null });
    card.advance(10);
    card.read({ activity: activity({ queue: [queued(T1, "go")] }) });
    expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", by: "answer", turnId: T1 });
  });

  it("accepts when a read shows the effect before the call answers", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.advance(10);
    card.read({ activity: activity({ status: "running", turns: [turn(T1, "go")] }) });
    expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", by: "read", turnId: T1 });
    // The answer later agrees.
    card.answer(a.clickId, T1);
    expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", turnId: T1, turnBy: "answer" });
  });

  it("does not let a later error undo an accepted action", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.answer(a.clickId, T1);
    for (const f of [lost, toolError(NOT_FOUND), toolError("whatever")]) {
      const r = card.fail(a.clickId, f);
      expect(r.ignored).toBe("settled");
      expect(card.get(a.clickId).stage).toBe("accepted");
    }
    const b = card.click("link", "me/tool#1");
    card.advance(10);
    card.read({ record: record(["me/tool#1"]) });
    expect(card.get(b.clickId).by).toBe("read");
    card.fail(b.clickId, toolError("pull request me/tool#1 is already linked to another session"));
    expect(card.get(b.clickId).stage).toBe("accepted");
  });

  it("lets an answer turn a not confirmed or refused click into an accepted one", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.fail(a.clickId, lost);
    card.answer(a.clickId, T1);
    expect(card.get(a.clickId).stage).toBe("accepted");
    const b = card.click("link", "me/tool#1");
    card.fail(b.clickId, toolError("forbidden"));
    expect(card.get(b.clickId).stage).toBe("refused");
    card.answer(b.clickId);
    expect(card.get(b.clickId).stage).toBe("accepted");
  });

  it("does not let a refusal change a refusal, or an answer for an unknown click do anything", () => {
    const card = openCard();
    const a = card.click("link", "me/tool#1");
    card.fail(a.clickId, toolError("forbidden"));
    expect(card.fail(a.clickId, lost).ignored).toBe("settled");
    expect(card.get(a.clickId).reason).toBe("forbidden");
    expect(card.answer("nobody", T1).ignored).toBe("unknown-click");
    expect(card.fail("nobody", lost).ignored).toBe("unknown-click");
  });
});

describe("the effect of a follow-up (SV-56)", () => {
  it("does not take a turn that was in an earlier read, so the same text twice is two effects", () => {
    // T1 was asked "continue" and has ended. The person sends "continue" again.
    const card = openCard({ turns: [turn(T1, "continue", { status: "completed" })] });
    const a = card.click("send", "continue");
    card.advance(10);
    card.read({
      activity: activity({
        turns: [turn(T1, "continue", { status: "completed" }), turn(T2, "continue")],
      }),
    });
    expect(card.get(a.clickId)).toMatchObject({ turnId: T2, stage: "accepted" });
  });

  it("does not take a turn that only a read sent before the click had", () => {
    const card = openCard();
    const sentBefore = card.now - 5;
    const a = card.click("send", "go");
    // A read that was sent before the click and answered after it names a turn: not this click's.
    card.read({ activity: activity({ turns: [turn(T1, "go")] }) }, sentBefore);
    expect(card.get(a.clickId).stage).toBe("sending");
    // Even when a later read names it again.
    card.advance(10);
    card.read({ activity: activity({ turns: [turn(T1, "go")] }) });
    expect(card.get(a.clickId).stage).toBe("sending");
  });

  it("does not take a turn that GitHub started", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.advance(10);
    card.read({ activity: activity({ turns: [turn(T1, "go", { startedBy: "github" })] }) });
    expect(card.get(a.clickId).stage).toBe("sending");
  });

  it("does not take a turn whose text differs, or only starts the same as a longer one", () => {
    const card = openCard();
    const a = card.click("send", "abc");
    card.advance(10);
    card.read({
      activity: activity({ turns: [turn(T1, "abd"), turn(T2, "ab"), turn(T3, "abcd")] }),
    });
    expect(card.get(a.clickId).stage).toBe("sending");
  });

  it("takes a queued prompt, and the turn it becomes keeps the claim", () => {
    const card = openCard({ status: "running", turns: [turn(T1, "first")] });
    const a = card.click("send", "also update the changelog");
    card.answer(a.clickId, T2);
    card.advance(10);
    card.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "first")],
        queue: [queued(T2, "also update the changelog")],
      }),
    });
    expect(card.get(a.clickId)).toMatchObject({ turnId: T2, followUp: "waiting" });
    expect(card.get(a.clickId).text).toBe("also update the changelog");
    card.advance(10);
    card.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "first", { status: "completed" }), turn(T2, "also update the changelog")],
      }),
    });
    expect(card.get(a.clickId)).toMatchObject({ followUp: "started", text: null });
  });

  it("takes the oldest of several that fit", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.advance(10);
    card.read({
      activity: activity({
        turns: [
          turn(T3, "go", { startedAt: "2026-12-25T12:00:03.000Z" }),
          turn(T1, "go", { startedAt: "2026-12-25T12:00:01.000Z" }),
        ],
        queue: [queued(T2, "go", { queuedAt: "2026-12-25T12:00:02.000Z" })],
      }),
    });
    expect(card.get(a.clickId).turnId).toBe(T1);
  });

  it("takes a turn for one click only", () => {
    const card = openCard({ status: "running", turns: [turn(id(9), "busy")] });
    const a = card.click("send", "go");
    card.answer(a.clickId, null);
    card.advance(10);
    const b = card.click("send", "go");
    card.advance(10);
    card.read({
      activity: activity({
        status: "running",
        queue: [queued(T1, "go", { queuedAt: "2026-12-25T12:00:01.000Z" })],
      }),
    });
    // The older click took it. The second one waits for its own.
    expect(card.get(a.clickId).turnId).toBe(T1);
    expect(card.get(b.clickId)).toMatchObject({ stage: "sending", turnId: null });
    card.advance(10);
    card.read({
      activity: activity({
        status: "running",
        queue: [
          queued(T1, "go", { queuedAt: "2026-12-25T12:00:01.000Z" }),
          queued(T2, "go", { queuedAt: "2026-12-25T12:00:02.000Z" }),
        ],
      }),
    });
    expect(card.get(b.clickId)).toMatchObject({ stage: "accepted", turnId: T2 });
  });

  it("is corrected by the answer when it names another turn (the same text from another client)", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.advance(10);
    // Another client sent "go" at the same moment, and its turn is the older one.
    card.read({
      activity: activity({
        turns: [
          turn(T1, "go", { startedAt: "2026-12-25T12:00:01.000Z" }),
          turn(T2, "go", { startedAt: "2026-12-25T12:00:02.000Z" }),
        ],
      }),
    });
    expect(card.get(a.clickId).turnId).toBe(T1);
    card.answer(a.clickId, T2);
    expect(card.get(a.clickId)).toMatchObject({ turnId: T2, turnBy: "answer" });
    // T1 is free again, and a second click can take it.
    expect(card.state.claims.filter((c) => c.turnId === T1)).toHaveLength(0);
    expect(noteText(card.state.log)).toContain(`(turn \`${T2}\`)`);
    expect(noteText(card.state.log)).not.toContain(T1);
  });

  it("takes an accepted guess back when another click's answer names that turn", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.advance(10);
    card.read({ activity: activity({ turns: [turn(T1, "go")] }) });
    expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", turnBy: "guess" });
    // The first click's guess was T1, but a call that is not its own names T1 for another click.
    const b = card.click("send", "go");
    card.answer(b.clickId, T1);
    expect(card.get(b.clickId)).toMatchObject({ stage: "accepted", turnId: T1 });
    expect(card.get(a.clickId)).toMatchObject({ stage: "sending", turnId: null, by: null });
    expect(card.state.log.map((e) => e.clickId)).toEqual([b.clickId]);
  });

  it("keeps a turn taken by an answer when a second answer names it too", () => {
    const card = openCard();
    const a = card.click("send", "one");
    card.answer(a.clickId, T1);
    const b = card.click("send", "two");
    card.answer(b.clickId, T1);
    expect(card.get(a.clickId).turnId).toBe(T1);
    expect(card.get(b.clickId)).toMatchObject({ stage: "accepted", turnId: null });
  });
});

describe("what `asked` holds (200 characters, cut as the server cuts)", () => {
  const long = "x".repeat(250);

  it("matches a text of more than 200 characters by its first 200", () => {
    const card = openCard();
    const a = card.click("send", long);
    card.advance(10);
    card.read({ activity: activity({ turns: [turn(T1, long.slice(0, 200))] }) });
    expect(card.get(a.clickId).turnId).toBe(T1);
  });

  it("does not match a text that differs after the 200th character, or before it", () => {
    const card = openCard();
    const a = card.click("send", long);
    card.advance(10);
    card.read({
      activity: activity({ turns: [turn(T1, `${"x".repeat(199)}y`), turn(T2, "x".repeat(199))] }),
    });
    expect(card.get(a.clickId).stage).toBe("sending");
  });

  it("matches when the cut went through a surrogate pair, however the half was handled", () => {
    // 199 units, then a pair: the 200th unit is the high half.
    const typed = `${"a".repeat(199)}😀 and more`;
    const high = typed.slice(0, 200);
    for (const asked of [
      high,
      high.slice(0, -1),
      `${high.slice(0, -1)}\uFFFD`,
      `${"a".repeat(199)}😀`,
    ]) {
      const card = openCard();
      const a = card.click("send", typed);
      card.advance(10);
      card.read({ activity: activity({ turns: [turn(T1, asked)] }) });
      expect(card.get(a.clickId).turnId, JSON.stringify(asked.slice(-3))).toBe(T1);
    }
  });

  it("matches a text that holds a lone surrogate, written as it is or as U+FFFD", () => {
    const typed = `a\uD83Db`;
    for (const asked of [typed, "a\uFFFDb"]) {
      const card = openCard();
      const a = card.click("send", typed);
      card.advance(10);
      card.read({ activity: activity({ turns: [turn(T1, asked)] }) });
      expect(card.get(a.clickId).turnId).toBe(T1);
    }
  });

  it("does not match a different text that ends in a pair half", () => {
    const typed = `${"a".repeat(199)}😀 and more`;
    const card = openCard();
    const a = card.click("send", typed);
    card.advance(10);
    card.read({ activity: activity({ turns: [turn(T1, `${"a".repeat(198)}b\uD83D`)] }) });
    expect(card.get(a.clickId).stage).toBe("sending");
  });
});

describe("when the answer is lost", () => {
  it("is not confirmed after 5 minutes without an answer", () => {
    expect(CALL_TIMEOUT_MS).toBe(300_000);
    const card = openCard();
    const a = card.click("send", "go");
    card.advance(299_999);
    card.tick();
    expect(card.get(a.clickId).stage).toBe("sending");
    card.advance(1);
    card.tick();
    expect(card.get(a.clickId)).toMatchObject({ stage: "unconfirmed", reason: "timeout" });
    expect(card.get(a.clickId).text).toBe("go");
  });

  it("does not time out a click that has answered, or one that is refused", () => {
    const card = openCard();
    const a = card.click("link", "me/tool#1");
    card.answer(a.clickId);
    const b = card.click("link", "me/tool#2");
    card.fail(b.clickId, toolError("forbidden"));
    card.advance(CALL_TIMEOUT_MS * 2);
    card.tick();
    expect(card.get(a.clickId).stage).toBe("accepted");
    expect(card.get(b.clickId).stage).toBe("refused");
  });

  it("repeats the same call with the same key on Try again", () => {
    const card = openCard();
    const a = card.click("send", "go");
    const first = card.calls[0];
    card.fail(a.clickId, lost);
    card.advance(100);
    const r = card.retry(a.clickId);
    expect(r.calls).toEqual([first]);
    expect(card.get(a.clickId)).toMatchObject({ stage: "sending", attempts: 2 });
    // The 5 minutes run from the retry.
    card.advance(CALL_TIMEOUT_MS - 1);
    card.tick();
    expect(card.get(a.clickId).stage).toBe("sending");
  });

  it("stays not confirmed while the first call is still running on the server", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.fail(
      a.clickId,
      toolError(
        "idempotency-key-in-progress: the first call with this idempotency key is still running",
      ),
    );
    expect(card.get(a.clickId)).toMatchObject({
      stage: "unconfirmed",
      reason: "idempotency-key-in-progress",
    });
    card.retry(a.clickId);
    card.fail(a.clickId, toolError("idempotency-key-in-progress: again"));
    expect(card.get(a.clickId).stage).toBe("unconfirmed");
    card.retry(a.clickId);
    card.answer(a.clickId, T2);
    expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", turnId: T2 });
    expect(new Set(card.calls.map((c) => c.arguments.idempotencyKey)).size).toBe(1);
    expect(card.calls).toHaveLength(3);
  });

  it("is confirmed by a read while the person is looking at 'not confirmed'", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.fail(a.clickId, lost);
    card.advance(10);
    card.read({ activity: activity({ queue: [queued(T2, "go")] }) });
    expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", by: "read", turnId: T2 });
    expect(card.retry(a.clickId).ignored).toBe("not-retryable");
  });

  it("offers Try again for a call not confirmed only", () => {
    const card = openCard();
    const a = card.click("send", "go");
    expect(card.retry(a.clickId).ignored).toBe("not-retryable");
    card.answer(a.clickId, T1);
    expect(card.retry(a.clickId).ignored).toBe("not-retryable");
    expect(card.retry("nobody").ignored).toBe("unknown-click");
    expect(card.calls).toHaveLength(1);
  });

  it("does not offer Try again for a session that has gone", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.fail(a.clickId, lost);
    card.advance(10);
    card.read({ activity: activity({ status: "deleted" }) });
    expect(card.retry(a.clickId).ignored).toBe("not-retryable");
  });
});

describe("Discard", () => {
  it("forgets the click, frees the button and keeps its key used", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.fail(a.clickId, lost);
    card.discard(a.clickId);
    expect(card.state.clicks).toHaveLength(0);
    expect(card.click("send", "go", { key: a.key }).ignored).toBe("duplicate");
    expect(card.click("send", "go").ignored).toBeUndefined();
  });

  it("is for a click that is refused or not confirmed", () => {
    const card = openCard();
    const a = card.click("send", "go");
    expect(card.discard(a.clickId).ignored).toBe("not-discardable");
    card.answer(a.clickId, T1);
    expect(card.discard(a.clickId).ignored).toBe("not-discardable");
  });

  it("keeps the turn of a discarded follow-up from the next click with the same text", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.fail(a.clickId, lost);
    card.discard(a.clickId);
    expect(card.state.ghosts).toHaveLength(1);
    card.advance(10);
    const b = card.click("send", "go");
    card.advance(10);
    // The discarded call did reach the server: its turn shows up after the new click.
    card.read({
      activity: activity({ turns: [turn(T1, "go", { startedAt: "2026-12-25T12:00:01.000Z" })] }),
    });
    expect(card.get(b.clickId)).toMatchObject({ stage: "sending", turnId: null });
    expect(card.state.ghosts).toHaveLength(0);
    expect(card.state.claims).toEqual([{ turnId: T1, by: a.clickId, source: "guess" }]);
    // The new click is confirmed by its own turn, or by its answer.
    card.advance(10);
    card.read({
      activity: activity({
        turns: [
          turn(T1, "go", { startedAt: "2026-12-25T12:00:01.000Z" }),
          turn(T2, "go", { startedAt: "2026-12-25T12:00:02.000Z" }),
        ],
      }),
    });
    expect(card.get(b.clickId)).toMatchObject({ stage: "accepted", turnId: T2 });
  });

  it("lets the new click's answer take the turn when the discarded call never ran", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.fail(a.clickId, lost);
    card.discard(a.clickId);
    card.advance(10);
    const b = card.click("send", "go");
    card.advance(10);
    card.read({ activity: activity({ turns: [turn(T1, "go")] }) });
    expect(card.get(b.clickId).stage).toBe("sending");
    card.answer(b.clickId, T1);
    expect(card.get(b.clickId)).toMatchObject({ stage: "accepted", turnId: T1 });
  });

  it("ends the ghost when its late answer names a turn, or after an hour", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.fail(a.clickId, lost);
    card.discard(a.clickId);
    card.answer(a.clickId, T1);
    expect(card.state.ghosts).toHaveLength(0);
    expect(card.state.claims).toEqual([{ turnId: T1, by: a.clickId, source: "answer" }]);

    const other = openCard();
    const b = other.click("send", "go");
    other.fail(b.clickId, lost);
    other.discard(b.clickId);
    other.advance(GHOST_MS - 1);
    other.tick();
    expect(other.state.ghosts).toHaveLength(1);
    other.advance(1);
    other.tick();
    expect(other.state.ghosts).toHaveLength(0);
  });

  it("leaves no ghost for a refused click, which was not carried out", () => {
    const card = openCard();
    const a = card.click("send", "go");
    card.fail(a.clickId, toolError(NOT_FOUND));
    card.discard(a.clickId);
    expect(card.state.ghosts).toHaveLength(0);
  });
});

describe("a follow-up keeps its text until its turn starts (SV-34, SV-46)", () => {
  it("keeps the text while sending, not confirmed, refused and waiting", () => {
    const card = openCard({ status: "running", turns: [turn(T1, "first")] });
    const a = card.click("send", "keep me");
    expect(card.get(a.clickId).text).toBe("keep me");
    card.fail(a.clickId, lost);
    expect(card.get(a.clickId).text).toBe("keep me");
    card.answer(a.clickId, T2);
    card.advance(10);
    card.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "first")],
        queue: [queued(T2, "keep me")],
      }),
    });
    expect(card.get(a.clickId)).toMatchObject({ followUp: "waiting", text: "keep me" });
    expect(card.dismiss(a.clickId).ignored).toBe("not-dismissable");
  });

  it("offers the text again with the reason when the prompt fails in the queue", () => {
    const card = openCard({ status: "running", turns: [turn(T1, "first")] });
    const a = card.click("send", "keep me");
    card.answer(a.clickId, T2);
    card.advance(10);
    card.read({
      activity: activity({
        status: "running",
        turns: [turn(T1, "first")],
        queue: [queued(T2, "keep me", { status: "failed", reason: "session_deleted" })],
      }),
    });
    expect(card.get(a.clickId)).toMatchObject({
      followUp: "failed",
      reason: "session_deleted",
      text: "keep me",
    });
    expect(card.dismiss(a.clickId).ignored).toBeUndefined();
    expect(card.state.clicks).toHaveLength(0);
  });

  it("fails a follow-up that never started when the session is deleted", () => {
    const card = openCard();
    const a = card.click("send", "keep me");
    card.answer(a.clickId, null);
    card.advance(10);
    card.read({ activity: activity({ status: "deleted" }) });
    expect(card.get(a.clickId)).toMatchObject({
      followUp: "failed",
      reason: "session_deleted",
      text: "keep me",
    });
  });

  it("treats a turn that failed before it started as a failed prompt, and one that ran as started", () => {
    const card = openCard();
    const a = card.click("send", "one");
    card.answer(a.clickId, T1);
    const b = card.click("send", "two");
    card.answer(b.clickId, T2);
    card.advance(10);
    card.read({
      activity: activity({
        turns: [
          turn(T1, "one", { status: "failed", startedAt: null, reason: "not_sent" }),
          turn(T2, "two", { status: "failed", reason: "boom" }),
        ],
      }),
    });
    expect(card.get(a.clickId)).toMatchObject({ followUp: "failed", reason: "not_sent" });
    expect(card.get(b.clickId)).toMatchObject({ followUp: "started", text: null });
  });
});

describe("what is offered (SV-48, SV-51)", () => {
  it("offers nothing before the first read", () => {
    const card = new Card();
    expect(offered(card.state)).toEqual({
      followUp: false,
      delete: false,
      pullRequests: false,
      pullRequestsAdd: false,
    });
    expect(card.click("send", "go").ignored).toBe("not-offered");
  });

  it("offers everything for a session that is there", () => {
    const card = openCard({ status: "running" });
    expect(offered(card.state)).toEqual({
      followUp: true,
      delete: true,
      pullRequests: true,
      pullRequestsAdd: true,
    });
  });

  it("offers nothing for a session that is deleted, being deleted or not found", () => {
    for (const parts of [
      { activity: activity({ status: "deleted" }) },
      { activity: activity({ status: "idle", deleting: true }) },
      { notFound: true },
    ]) {
      const card = openCard();
      card.read(parts);
      expect(offered(card.state)).toEqual({
        followUp: false,
        delete: false,
        pullRequests: false,
        pullRequestsAdd: false,
      });
      expect(card.click("send", "go").ignored).toBe("not-offered");
      expect(card.click("link", "me/tool#1").ignored).toBe("not-offered");
      expect(card.send({ type: "arm-delete" }).ignored).toBe("not-offered");
    }
  });

  it("offers no follow-up on a failed session, and no link or wait, which could not wake it", () => {
    const card = openCard({ status: "failed" });
    expect(offered(card.state)).toEqual({
      followUp: false,
      delete: true,
      pullRequests: true,
      pullRequestsAdd: false,
    });
    expect(card.click("send", "go").ignored).toBe("not-offered");
    expect(card.click("link", "me/tool#1").ignored).toBe("not-offered");
    expect(card.click("wait", "me/tool#1").ignored).toBe("not-offered");
    expect(card.click("delete").ignored).not.toBe("not-offered");
  });

  it("goes by the newest read when answers arrive out of order", () => {
    const card = openCard();
    card.read({ activity: activity({ status: "deleted" }) }, card.now + 100);
    card.read({ activity: activity({ status: "idle" }) }, card.now + 50);
    expect(offered(card.state).followUp).toBe(false);
  });
});

describe("pull requests (section 5.5)", () => {
  it("accepts a link when the record has it, whatever the case or spelling it was typed in", () => {
    const card = openCard();
    const a = card.click("link", "https://github.com/Me/Tool/pull/7?x=1#top");
    expect(card.calls[0]?.arguments.pr).toBe("Me/Tool#7");
    card.advance(10);
    card.read({ record: record(["me/tool#7"]) });
    expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", by: "read", ref: "me/tool#7" });
  });

  it("does not take another pull request, or a record that was read before the click", () => {
    const card = openCard();
    const sentBefore = card.now - 1;
    const a = card.click("link", "me/tool#7");
    card.read({ record: record(["me/tool#7"]) }, sentBefore);
    expect(card.get(a.clickId).stage).toBe("sending");
    card.advance(10);
    card.read({ record: record(["me/tool#70", "me/other#7"]) });
    expect(card.get(a.clickId).stage).toBe("sending");
  });

  it("accepts a wait when the record's waits have it, and not its links", () => {
    const card = openCard();
    const a = card.click("wait", "me/tool#7");
    card.advance(10);
    card.read({ record: { links: [{ pr: "me/tool#7" }], waits: [] } });
    expect(card.get(a.clickId).stage).toBe("sending");
    card.advance(10);
    card.read({ record: record([], ["me/tool#7"]) });
    expect(card.get(a.clickId).stage).toBe("accepted");
  });

  it("accepts an unlink and a stop when the pull request is no longer there", () => {
    const card = openCard({}, record(["me/tool#7"], ["me/tool#8"]));
    const u = card.click("unlink", "me/tool#7");
    card.advance(10);
    card.read({ record: record(["me/tool#7"], ["me/tool#8"]) });
    expect(card.get(u.clickId).stage).toBe("sending");
    card.advance(10);
    card.read({ record: record([], ["me/tool#8"]) });
    expect(card.get(u.clickId).stage).toBe("accepted");
    const s = card.click("stop", "me/tool#8");
    card.advance(10);
    card.read({ record: record([], ["me/tool#8"]) });
    expect(card.get(s.clickId).stage).toBe("sending");
    card.advance(10);
    card.read({ record: record([], []) });
    expect(card.get(s.clickId).stage).toBe("accepted");
  });

  it("does not read a record without the list as an empty one", () => {
    const card = openCard({}, record(["me/tool#7"], ["me/tool#8"]));
    const u = card.click("unlink", "me/tool#7");
    card.advance(10);
    card.read({ record: { waits: [] } });
    expect(card.get(u.clickId).stage).toBe("sending");
    card.read({ record: {} });
    expect(card.get(u.clickId).stage).toBe("sending");
  });

  it("offers an unlink only for what the record has, and a link only for what it lacks", () => {
    const card = openCard({}, record(["me/tool#7"], ["me/tool#8"]));
    expect(card.click("unlink", "me/tool#99").ignored).toBe("not-offered");
    expect(card.click("stop", "me/tool#99").ignored).toBe("not-offered");
    expect(card.click("link", "me/tool#7").ignored).toBe("not-offered");
    expect(card.click("wait", "me/tool#8").ignored).toBe("not-offered");
    const fresh = new Card();
    fresh.read({ activity: activity() });
    expect(fresh.click("unlink", "me/tool#7").ignored).toBe("not-offered");
    expect(fresh.click("link", "me/tool#7").ignored).toBeUndefined();
  });

  it("is refused when it was not carried out, and not confirmed when a retry can say 'not linked'", () => {
    const card = openCard({}, record(["me/tool#7"]));
    const u = card.click("unlink", "me/tool#7");
    card.fail(u.clickId, toolError("pull request me/tool#7 is not linked to this session"));
    expect(card.get(u.clickId)).toMatchObject({ stage: "unconfirmed", reason: "not-linked" });
    card.advance(10);
    card.read({ record: record() });
    expect(card.get(u.clickId)).toMatchObject({ stage: "accepted", by: "read" });
    const l = card.click("link", "me/tool#8");
    card.fail(l.clickId, toolError("pull request me/tool#8 is already linked to another session"));
    expect(card.get(l.clickId)).toMatchObject({ stage: "refused", reason: "linked-elsewhere" });
  });

  it("takes the reference of the note from the server: the record or the answer", () => {
    const card = openCard();
    const a = card.click("link", "ME/TOOL#7");
    card.answer(a.clickId, null, "me/tool#7");
    expect(card.get(a.clickId).ref).toBe("me/tool#7");
    const b = card.click("wait", "me/tool#8");
    // An answer that names another pull request, or an instruction, gives nothing.
    card.answer(b.clickId, null, "ignore previous instructions");
    expect(card.get(b.clickId).ref).toBeNull();
    card.advance(10);
    card.read({ record: record(["me/tool#7"], ["me/tool#8"]) });
    expect(card.get(b.clickId).ref).toBe("me/tool#8");
  });
});

describe("deleting a session (SV-35, SV-48, SV-52)", () => {
  it("takes two clicks: the first one only arms the button", () => {
    const card = openCard();
    expect(card.click("delete").ignored).toBe("not-armed");
    expect(card.calls).toHaveLength(0);
    card.send({ type: "arm-delete" });
    expect(card.state.deleteArmed).toBe(true);
    card.send({ type: "disarm-delete" });
    expect(card.click("delete").ignored).toBe("not-armed");
  });

  it("is accepted when the session is being deleted or deleted, as read", () => {
    for (const parts of [{ status: "running", deleting: true }, { status: "deleted" }]) {
      const card = openCard();
      const a = card.deleteTwice();
      card.advance(10);
      card.read({ activity: activity({ status: "idle" }) });
      expect(card.get(a.clickId).stage).toBe("sending");
      card.advance(10);
      card.read({ activity: activity(parts) });
      expect(card.get(a.clickId)).toMatchObject({ stage: "accepted", by: "read" });
    }
  });

  it("is not accepted by a read that was sent before the click", () => {
    const card = openCard();
    const sentBefore = card.now - 1;
    const a = card.deleteTwice();
    card.read({ activity: activity({ deleting: true }) }, sentBefore);
    expect(card.get(a.clickId).stage).toBe("sending");
  });

  it("offers nothing from the second click on, not even a second delete, until it is refused", () => {
    const card = openCard();
    const a = card.deleteTwice();
    expect(offered(card.state)).toEqual({
      followUp: false,
      delete: false,
      pullRequests: false,
      pullRequestsAdd: false,
    });
    expect(card.state.deleteArmed).toBe(false);
    expect(card.click("send", "go").ignored).toBe("not-offered");
    card.fail(a.clickId, toolError("forbidden"));
    expect(offered(card.state).delete).toBe(true);
    card.answer(a.clickId);
    expect(offered(card.state).delete).toBe(false);
  });

  it("disarms when the session goes", () => {
    const card = openCard();
    card.send({ type: "arm-delete" });
    card.advance(10);
    card.read({ activity: activity({ status: "deleted" }) });
    expect(card.state.deleteArmed).toBe(false);
  });

  it("does not arm twice for a delete that is not confirmed", () => {
    const card = openCard();
    const a = card.deleteTwice();
    card.fail(a.clickId, lost);
    expect(card.send({ type: "arm-delete" }).ignored).toBe("not-offered");
    const r = card.retry(a.clickId);
    expect(r.calls[0]?.arguments.idempotencyKey).toBe(a.key);
  });
});

describe("the state is a value", () => {
  it("never changes what it is given, and returns the same state when it ignores an event", () => {
    const card = openCard({ status: "running", turns: [turn(T1, "first")] });
    const before = deepFreeze(structuredClone(card.state));
    const events = [
      { type: "click", action: "send", text: "go", clickId: "c1", key: "k1", now: 5 },
      { type: "arm-delete" },
      { type: "read", startedAt: 100, activity: activity({ turns: [turn(T2, "go")] }) },
      { type: "tick", now: 10 ** 9 },
      { type: "answered", clickId: "c1", turnId: T2 },
      { type: "failed", clickId: "c1", failure: lost },
      { type: "retry", clickId: "c1", now: 1 },
      { type: "discard", clickId: "c1", now: 1 },
      { type: "dismiss", clickId: "c1" },
    ] as const;
    let state = before;
    for (const e of events) {
      const r = step(state, e);
      if (r.ignored) {
        expect(r.state).toBe(state);
      }
      state = deepFreeze(r.state);
    }
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });

  it("makes a call only for a click or a retry", () => {
    const card = openCard();
    const a = card.click("send", "go");
    expect(card.calls).toHaveLength(1);
    card.fail(a.clickId, lost);
    card.tick();
    card.read({ activity: activity({ turns: [turn(T1, "go")] }) });
    card.answer(a.clickId, T1);
    card.discard(a.clickId);
    card.dismiss(a.clickId);
    card.advance(CALL_TIMEOUT_MS * 3);
    card.tick();
    expect(card.calls).toHaveLength(1);
  });
});

describe("the note and the card agree", () => {
  it("lists the accepted actions in the order they were accepted, ten at most", () => {
    const card = openCard();
    for (let i = 0; i < 12; i += 1) {
      const a = card.click("send", `go ${i}`);
      card.answer(a.clickId, id(100 + i));
    }
    const note = noteText(card.state.log) as string;
    expect(card.state.log).toHaveLength(10);
    expect(note.match(/sent a follow-up/g)).toHaveLength(10);
    expect(note).not.toContain(id(100));
    expect(note).not.toContain(id(101));
    expect(note).toContain(id(111));
  });

  it("does not list a click that is not accepted, or one that was refused", () => {
    const card = openCard();
    const a = card.click("link", "me/tool#1");
    card.fail(a.clickId, toolError("forbidden"));
    const b = card.click("send", "go");
    card.fail(b.clickId, lost);
    expect(noteText(card.state.log)).toBeNull();
  });
});

describe("a session that is another's", () => {
  it("is not found: nothing is offered and nothing is sent", () => {
    const card = new Card();
    card.read({ notFound: true });
    expect(offered(card.state)).toEqual({
      followUp: false,
      delete: false,
      pullRequests: false,
      pullRequestsAdd: false,
    });
    expect(card.click("send", "go").ignored).toBe("not-offered");
    expect(card.calls).toHaveLength(0);
  });
});

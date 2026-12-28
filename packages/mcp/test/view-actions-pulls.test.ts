/**
 * The four actions on pull requests (task 2.4): what the card offers and when, one click on pull
 * requests at a time, how each click ends and how a record read decides it, what the card says
 * about it, and what the field says before a click. The rules and the words are the page's own
 * (src/view/actions); the page only draws them.
 */

import { describe, expect, it } from "vitest";
import {
  CLOSES_ON_MERGE,
  canRetry,
  DOUBT_MS,
  isPullClick,
  LINK_MEANS,
  offered,
  outcomeEvent,
  prClickWords,
  prRefusalWords,
  prSaid,
  pullForm,
  pullOut,
  pullShown,
  WAIT_MEANS,
  wakeLine,
} from "../src/view/actions/index.ts";
import {
  activity,
  Card,
  lost,
  openCard,
  record,
  T1,
  toolError,
  turn,
} from "./view-actions-helpers.ts";

describe("when pull requests are offered (the GitHub feature, SV-48)", () => {
  it("offers none until kiro_capabilities has said that the feature is on", () => {
    for (const github of ["unknown", "off", "failed"] as const) {
      const card = new Card("S1", github);
      card.read({ activity: activity(), record: record(["me/tool#1"]) });
      card.advance(10);
      expect(offered(card.state), github).toMatchObject({
        followUp: true,
        pullRequests: false,
        pullRequestsAdd: false,
      });
      for (const action of ["link", "unlink", "wait", "stop"] as const) {
        const r = card.click(action, "me/tool#1");
        expect(r.ignored, `${github} ${action}`).toBe("not-offered");
        expect(r.calls).toEqual([]);
      }
    }
  });

  it("offers them when it is on, and takes them away when a later answer says otherwise", () => {
    const card = openCard();
    expect(offered(card.state)).toMatchObject({ pullRequests: true, pullRequestsAdd: true });
    card.send({ type: "github", feature: "off" });
    expect(offered(card.state).pullRequests).toBe(false);
    expect(card.send({ type: "github", feature: "off" }).ignored).toBe("duplicate");
  });

  it("keeps the unlink and the stop of a failed session, and offers no link or wait", () => {
    const card = openCard({ status: "failed" }, record(["me/tool#1"], ["me/tool#2"]));
    expect(offered(card.state)).toMatchObject({ pullRequests: true, pullRequestsAdd: false });
    expect(card.click("link", "me/tool#3").ignored).toBe("not-offered");
    expect(card.click("wait", "me/tool#3").ignored).toBe("not-offered");
    const u = card.click("unlink", "me/tool#1");
    expect(u.ignored).toBeUndefined();
    card.answer(u.clickId);
    expect(card.click("stop", "me/tool#2").ignored).toBeUndefined();
  });

  it("offers nothing on a session that is gone, though the server would take an unlink", () => {
    for (const parts of [
      { activity: activity({ status: "deleted" }) },
      { activity: activity({ deleting: true }) },
      { notFound: true },
    ]) {
      const card = openCard({}, record(["me/tool#1"], ["me/tool#2"]));
      card.read(parts);
      expect(card.click("unlink", "me/tool#1").ignored).toBe("not-offered");
      expect(card.click("stop", "me/tool#2").ignored).toBe("not-offered");
      expect(offered(card.state)).toMatchObject({ pullRequests: false, pullRequestsAdd: false });
    }
  });
});

describe("a pull request given as an address and as owner/repo#n", () => {
  it("is one pull request: one button, one effect, one call each", () => {
    const card = openCard();
    const a = card.click("link", "https://github.com/Me/Tool/pull/7/files");
    expect(card.calls.at(-1)?.arguments.pr).toBe("Me/Tool#7");
    // The same pull request in the other spelling is the same button, and does nothing.
    expect(card.click("link", "me/tool#7").ignored).toBe("busy");
    expect(card.click("link", "ME/TOOL#7").ignored).toBe("busy");
    expect(card.calls.filter((c) => c.tool === "kiro_link_pull_request")).toHaveLength(1);
    card.advance(10);
    card.read({ record: record(["me/tool#7"]) });
    expect(card.get(a.clickId)).toMatchObject({
      stage: "accepted",
      by: "read",
      prKey: "me/tool#7",
    });
    // And once it is linked, neither spelling can be linked again.
    expect(card.click("link", "https://github.com/me/tool/pull/7").ignored).toBe("not-offered");
    expect(card.click("link", "me/tool#7").ignored).toBe("not-offered");
  });

  it("is told apart from another pull request of the same repository", () => {
    const card = openCard();
    const a = card.click("link", "me/tool#7");
    card.answer(a.clickId);
    card.advance(10);
    card.read({ record: record(["me/tool#7"]) });
    expect(card.click("link", "me/tool#70").ignored).toBeUndefined();
    expect(pullForm(card.state, "me/tool#70").hint).toBe("");
    expect(pullForm(card.state, "me/tool#7").hint).toBe("Already linked.");
  });
});

describe("how each of the four ends", () => {
  const cases = [
    { action: "link", tool: "kiro_link_pull_request", have: false },
    { action: "unlink", tool: "kiro_unlink_pull_request", have: true },
    { action: "wait", tool: "kiro_wait_for_pull_request", have: false },
    { action: "stop", tool: "kiro_stop_waiting_for_pull_request", have: true },
  ] as const;
  const start = (action: (typeof cases)[number]["action"], have: boolean) => {
    const rec =
      action === "link" || action === "unlink"
        ? record(have ? ["me/tool#7"] : [])
        : record([], have ? ["me/tool#7"] : []);
    return openCard({}, rec);
  };
  const there = (action: string, accepted: boolean): ReturnType<typeof record> =>
    action === "link" || action === "unlink"
      ? record(accepted === (action === "link") ? ["me/tool#7"] : [])
      : record([], accepted === (action === "wait") ? ["me/tool#7"] : []);

  for (const c of cases) {
    it(`${c.action}: accepted by its answer, by a read, refused, and not confirmed`, () => {
      // By its answer.
      let card = start(c.action, c.have);
      let click = card.click(c.action, "https://github.com/me/tool/pull/7");
      expect(card.calls.at(-1)).toMatchObject({
        tool: c.tool,
        arguments: { sessionId: card.state.sessionId, pr: "me/tool#7" },
      });
      card.advance(5);
      card.answer(click.clickId, null, "me/tool#7");
      expect(card.get(click.clickId)).toMatchObject({ stage: "accepted", by: "answer" });
      // By a read, with the call unanswered. A later error does not undo it (SV-57).
      card = start(c.action, c.have);
      click = card.click(c.action, "me/tool#7");
      card.advance(10);
      card.read({ record: there(c.action, true) });
      expect(card.get(click.clickId)).toMatchObject({ stage: "accepted", by: "read" });
      card.fail(click.clickId, lost);
      card.fail(click.clickId, toolError("forbidden"));
      expect(card.get(click.clickId).stage).toBe("accepted");
      // Refused: not carried out, so the same button is free again and the next click has a key of its own.
      card = start(c.action, c.have);
      click = card.click(c.action, "me/tool#7");
      card.fail(click.clickId, toolError("forbidden"));
      expect(card.get(click.clickId)).toMatchObject({ stage: "refused", reason: "forbidden" });
      const second = card.click(c.action, "me/tool#7");
      expect(second.ignored).toBeUndefined();
      expect(second.key).not.toBe(click.key);
      // Not confirmed: Try again sends the same key, and Discard frees the button.
      card = start(c.action, c.have);
      click = card.click(c.action, "me/tool#7");
      card.fail(click.clickId, lost);
      expect(card.get(click.clickId).stage).toBe("unconfirmed");
      expect(card.click(c.action, "me/tool#7").ignored).toBe("busy");
      card.retry(click.clickId);
      expect(card.calls.at(-1)?.arguments.idempotencyKey).toBe(click.key);
      card.fail(click.clickId, lost);
      card.discard(click.clickId);
      expect(card.click(c.action, "me/tool#7").ignored).toBeUndefined();
    });
  }

  it("takes the pull request of the note from the server's answer, as it spells it", () => {
    for (const [action, payload] of [
      ["link", { sessionId: "S", link: { pr: "me/tool#7", repo: "me/tool", number: 7 } }],
      ["wait", { sessionId: "S", wait: { pr: "me/tool#7", repo: "me/tool", number: 7 } }],
    ] as const) {
      expect(outcomeEvent("c", { isError: false, payload, text: "" })).toMatchObject({
        type: "answered",
        pr: "me/tool#7",
      });
      const card = openCard();
      const click = card.click(action, "ME/Tool#7");
      card.send(outcomeEvent(click.clickId, { isError: false, payload, text: "" }));
      expect(card.get(click.clickId).ref).toBe("me/tool#7");
    }
    for (const payload of [
      { pr: "x", status: "unlinked" },
      { link: { pr: 7 } },
      { link: {} },
      null,
    ]) {
      expect(outcomeEvent("c", { isError: false, payload, text: "" })).toMatchObject({ pr: null });
    }
  });
});

describe("when the click was accepted", () => {
  it("is stamped with the time of the answer, or of the read that showed it", () => {
    const card = openCard();
    const a = card.click("wait", "me/tool#7");
    card.advance(100);
    card.send({ type: "answered", clickId: a.clickId, now: card.now });
    expect(card.get(a.clickId).acceptedAt).toBe(card.now);
    const b = card.click("link", "me/tool#8");
    card.advance(100);
    card.read({ record: record(["me/tool#8"]) });
    expect(card.get(b.clickId).acceptedAt).toBe(card.now);
    // An answer that did not say when has no time: the reads after the click decide it then.
    const c = card.click("link", "me/tool#9");
    card.send({ type: "answered", clickId: c.clickId });
    expect(card.get(c.clickId).acceptedAt).toBeNull();
  });
});

describe("one click on pull requests at a time", () => {
  it("holds every other click on pull requests while one is out or not confirmed, and frees them when it ends", () => {
    const card = openCard({}, record(["me/tool#1"], ["me/tool#2"]));
    const a = card.click("link", "me/tool#7");
    for (const [action, pr] of [
      ["link", "me/tool#8"],
      ["unlink", "me/tool#1"],
      ["wait", "me/tool#9"],
      ["stop", "me/tool#2"],
    ] as const) {
      expect(card.click(action, pr).ignored, action).toBe("busy");
    }
    expect(pullOut(card.state)?.id).toBe(a.clickId);
    expect(pullForm(card.state, "me/tool#8").link.disabled).toBe(true);
    card.fail(a.clickId, lost);
    // Not confirmed: still held, until Try again ends it or Discard.
    expect(card.click("unlink", "me/tool#1").ignored).toBe("busy");
    card.discard(a.clickId);
    expect(pullOut(card.state)).toBeNull();
    const b = card.click("unlink", "me/tool#1");
    expect(b.ignored).toBeUndefined();
    card.fail(b.clickId, toolError("forbidden"));
    // Refused: not carried out, so nothing waits for it.
    expect(card.click("stop", "me/tool#2").ignored).toBeUndefined();
  });

  it("does not hold a follow-up or a delete, and they do not hold it", () => {
    const card = openCard({ status: "running", turns: [turn(T1, "Run", { status: "running" })] });
    const f = card.click("send", "also update the changelog");
    const l = card.click("link", "me/tool#7");
    expect(card.calls.map((c) => c.tool)).toEqual(["kiro_send_prompt", "kiro_link_pull_request"]);
    expect(card.click("send", "again").ignored).toBe("busy");
    expect(card.click("wait", "me/tool#8").ignored).toBe("busy");
    card.answer(l.clickId);
    expect(card.get(f.clickId).stage).toBe("sending");
    expect(card.click("wait", "me/tool#8").ignored).toBeUndefined();
    card.send({ type: "arm-delete" });
    expect(card.click("delete").ignored).toBeUndefined();
  });

  it("shows one click: a new one ends what the older one said", () => {
    const card = openCard();
    const a = card.click("link", "me/tool#7");
    card.fail(a.clickId, toolError("forbidden"));
    expect(pullShown(card.state)?.id).toBe(a.clickId);
    const b = card.click("wait", "me/tool#8");
    expect(card.get(a.clickId).finished).toBe(true);
    expect(pullShown(card.state)?.id).toBe(b.clickId);
    card.answer(b.clickId);
    card.advance(10);
    card.read({ record: record([], ["me/tool#8"]) });
    expect(pullShown(card.state)).toBeNull();
  });
});

describe("a record read decides an accepted click (sequences)", () => {
  /** What the one place says now. */
  const said = (card: Card) => {
    const c = pullShown(card.state);
    return c ? (prClickWords(c, canRetry(card.state, c))?.words ?? null) : null;
  };
  /** A read of the record, sent after everything so far. */
  const readRecord = (card: Card, links: string[], waits: string[] = []) => {
    card.advance(10);
    card.read({ record: record(links, waits) });
    card.advance(10);
  };

  it("link, then unlink: once the list is empty, nothing says that it is linked", () => {
    const card = openCard();
    const link = card.click("link", "me/tool#7");
    card.answer(link.clickId);
    expect(said(card)).toBe("Linked me/tool#7.");
    readRecord(card, ["me/tool#7"]);
    expect(said(card)).toBeNull();
    const unlink = card.click("unlink", "me/tool#7");
    card.answer(unlink.clickId);
    expect(said(card)).toBe("Unlinked me/tool#7.");
    readRecord(card, []);
    expect(said(card)).toBeNull();
    // A later read that lists it again brings back neither.
    readRecord(card, ["me/tool#7"]);
    expect(said(card)).toBeNull();
  });

  it("link, unlink, link: the link is listed and nothing says 'Unlinked'", () => {
    const card = openCard();
    for (const [action, list] of [
      ["link", ["me/tool#7"]],
      ["unlink", []],
      ["link", ["me/tool#7"]],
    ] as const) {
      const c = card.click(action, "me/tool#7");
      card.answer(c.clickId);
      readRecord(card, [...list]);
    }
    expect(said(card)).toBeNull();
    expect(card.state.clicks.every((c) => c.finished)).toBe(true);
  });

  it("an unlink that a read contradicts: the card reads once more, and then believes the record", () => {
    const card = openCard({}, record(["me/tool#7"]));
    const u = card.click("unlink", "me/tool#7");
    card.answer(u.clickId);
    // A read sent before the answer says nothing about it.
    card.read({ record: record(["me/tool#7"]) }, card.now - 1);
    expect(card.get(u.clickId).doubtedAt).toBeNull();
    // The first read after the answer still lists the link: doubt, and read again soon.
    readRecord(card, ["me/tool#7"]);
    expect(card.get(u.clickId)).toMatchObject({ finished: false });
    expect(card.get(u.clickId).doubtedAt).not.toBeNull();
    expect(said(card)).toBe("Unlinked me/tool#7.");
    // A read sent less than 3 seconds later is not believed: it may be a second read close by.
    readRecord(card, ["me/tool#7"]);
    expect(card.get(u.clickId)).toMatchObject({ finished: false, decided: false });
    // One sent 3 seconds after the doubt says the same: the record decides, and the card says nothing more.
    card.advance(DOUBT_MS);
    readRecord(card, ["me/tool#7"]);
    expect(card.get(u.clickId).finished).toBe(true);
    expect(said(card)).toBeNull();
    // And the row that the record lists may be unlinked again: nothing holds it.
    expect(card.click("unlink", "me/tool#7").ignored).toBeUndefined();
  });

  it("an unlink that a read contradicts once and then shows: finished by its effect", () => {
    const card = openCard({}, record(["me/tool#7"]));
    const u = card.click("unlink", "me/tool#7");
    card.answer(u.clickId);
    readRecord(card, ["me/tool#7"]);
    readRecord(card, []);
    expect(card.get(u.clickId).finished).toBe(true);
  });

  it("a link that another client unlinks before any read: the record decides, and nothing says 'Linked'", () => {
    const card = openCard();
    const l = card.click("link", "me/tool#7");
    card.answer(l.clickId);
    readRecord(card, []);
    card.advance(DOUBT_MS);
    readRecord(card, []);
    expect(said(card)).toBeNull();
  });

  it("a wait that two reads do not list: it says that a merged or closed pull request would explain it, until dismissed", () => {
    const card = openCard();
    const w = card.click("wait", "me/tool#7");
    card.answer(w.clickId);
    readRecord(card, [], []);
    expect(said(card)).toBe("Waiting for me/tool#7.");
    card.advance(DOUBT_MS);
    readRecord(card, [], []);
    expect(card.get(w.clickId).notListed).toBe(true);
    expect(said(card)).toBe(
      "The wait for me/tool#7 is not listed. If the pull request had already merged or closed, that woke the session.",
    );
    expect(card.dismiss(w.clickId).ignored).toBeUndefined();
    expect(said(card)).toBeNull();
  });

  it("wait, then stop, and a listed wait that fires hours later: nothing is said again", () => {
    const card = openCard();
    const w = card.click("wait", "me/tool#7");
    card.answer(w.clickId);
    readRecord(card, [], ["me/tool#7"]);
    const s = card.click("stop", "me/tool#7");
    card.answer(s.clickId);
    readRecord(card, [], []);
    expect(said(card)).toBeNull();
    const w2 = card.click("wait", "me/tool#8");
    card.answer(w2.clickId);
    readRecord(card, [], ["me/tool#8"]);
    card.advance(3 * 60 * 60 * 1000);
    readRecord(card, [], []);
    readRecord(card, [], []);
    expect(said(card)).toBeNull();
  });

  it("a link that is refused and then works keeps no refusal", () => {
    const card = openCard();
    const a = card.click("link", "me/tool#7");
    card.fail(a.clickId, toolError("forbidden"));
    expect(said(card)).toBe("Not linked me/tool#7: this login may not change it.");
    const b = card.click("link", "me/tool#7");
    card.answer(b.clickId);
    expect(said(card)).toBe("Linked me/tool#7.");
    readRecord(card, ["me/tool#7"]);
    expect(said(card)).toBeNull();
  });

  it("a refused unlink is finished when the record no longer has the link", () => {
    const card = openCard({}, record(["me/tool#7"]));
    const u = card.click("unlink", "me/tool#7");
    card.fail(u.clickId, toolError("forbidden"));
    readRecord(card, ["me/tool#7"]);
    expect(said(card)).toBe("Not unlinked me/tool#7: this login may not change it.");
    readRecord(card, []);
    expect(said(card)).toBeNull();
  });
});

describe("an unlink that worked and was sent again (issue z6v7avz8)", () => {
  it("is not refused: 'not linked' is not confirmed, and the record decides", () => {
    const card = openCard({}, record(["me/tool#7"]));
    const click = card.click("unlink", "me/tool#7");
    card.fail(click.clickId, lost);
    card.retry(click.clickId);
    card.fail(click.clickId, toolError("pull request me/tool#7 is not linked to this session"));
    expect(card.get(click.clickId)).toMatchObject({ stage: "unconfirmed", reason: "not-linked" });
    expect(prClickWords(card.get(click.clickId), true)).toMatchObject({
      words:
        "No answer came, so me/tool#7 may be unlinked. Try again is safe: it is done once at most.",
      offers: ["retry", "discard"],
    });
    card.advance(10);
    card.read({ record: record() });
    expect(card.get(click.clickId)).toMatchObject({
      stage: "accepted",
      by: "read",
      finished: true,
    });
  });

  it("stays not confirmed while the record still shows the link", () => {
    const card = openCard({}, record(["me/tool#7"]));
    const click = card.click("unlink", "me/tool#7");
    card.fail(click.clickId, toolError("pull request me/tool#7 is not linked to this session"));
    card.advance(10);
    card.read({ record: record(["me/tool#7"]) });
    expect(card.get(click.clickId).stage).toBe("unconfirmed");
  });

  it("does the same for a stop: 'not waiting' is not confirmed", () => {
    const card = openCard({}, record([], ["me/tool#7"]));
    const click = card.click("stop", "me/tool#7");
    card.fail(click.clickId, toolError("this session is not waiting for pull request me/tool#7"));
    expect(card.get(click.clickId)).toMatchObject({ stage: "unconfirmed", reason: "not-waiting" });
    card.advance(10);
    card.read({ record: record() });
    expect(card.get(click.clickId).stage).toBe("accepted");
  });
});

describe("what the card says about the click", () => {
  const words = (card: Card, id: string) =>
    prClickWords(card.get(id), canRetry(card.state, card.get(id)));

  it("says what is being done while the call is out, and that the other buttons wait", () => {
    const card = openCard();
    const click = card.click("wait", "me/tool#8");
    expect(words(card, click.clickId)).toMatchObject({
      words: "Setting up the wait for me/tool#8\u2026",
      note: "The other buttons here wait for the answer.",
      offers: [],
    });
  });

  it("says why the server refused in plain words, and the server's only where they add something", () => {
    const refusals: Array<[string, string, string]> = [
      [
        "link",
        "repos not permitted: other/repo",
        "Not linked other/repo#7: this session doesn't work in other/repo, or it isn't allowed here.",
      ],
      [
        "wait",
        "repos not permitted: other/repo",
        "Not waiting for other/repo#7: other/repo isn't allowed here.",
      ],
      [
        "link",
        "pull request other/repo#7 is already linked to another session",
        "Not linked other/repo#7: another session has it. Unlink it there first.",
      ],
      ["link", "forbidden", "Not linked other/repo#7: this login may not change it."],
      [
        "wait",
        "GitHub wake is not enabled on this deployment",
        "Not waiting for other/repo#7: this deployment does not use GitHub.",
      ],
      [
        "link",
        "invalid pull request reference",
        "Not linked other/repo#7: it is not a pull request.",
      ],
      ["link", "session not found: S1", "Not linked other/repo#7: the session is not found."],
    ];
    for (const [action, text, plain] of refusals) {
      const card = openCard();
      const click = card.click(action as "link" | "wait", "other/repo#7");
      card.fail(click.clickId, toolError(text));
      expect(words(card, click.clickId)).toMatchObject({
        words: plain,
        detail: null,
        offers: ["dismiss"],
        tone: "bad",
      });
    }
    const card = openCard();
    const click = card.click("link", "me/tool#7");
    const text = "this idempotency key was already used for a different request";
    card.fail(click.clickId, toolError(text));
    expect(words(card, click.clickId)).toMatchObject({
      words: "Not linked me/tool#7: the server refused it.",
      detail: text,
    });
    const scope = openCard();
    const s = scope.click("link", "me/tool#7");
    scope.fail(s.clickId, { kind: "protocol-error", message: "insufficient_scope" });
    expect(words(scope, s.clickId)?.words).toBe("Not linked me/tool#7: this login may only read.");
  });

  it("says that no answer came, that Try again is safe, and that Discard may leave it done", () => {
    const card = openCard();
    const click = card.click("link", "me/tool#7");
    card.fail(click.clickId, lost);
    expect(words(card, click.clickId)).toMatchObject({
      words:
        "No answer came, so me/tool#7 may be linked. Try again is safe: it is done once at most.",
      note: "Discard: it may still have gone through. The other buttons here wait for your choice.",
      offers: ["retry", "discard"],
    });
    card.retry(click.clickId);
    card.fail(click.clickId, toolError("forbidden"));
    expect(words(card, click.clickId)?.words).toBe(
      "No answer came, so me/tool#7 may be linked. Trying again was refused: this login may not change it.",
    );
  });

  it("says an error that no rule knows as an error, with the server's words, and Try again keeps the key (bwxxm5dg)", () => {
    const card = openCard();
    const click = card.click("link", "me/tool#7");
    const text = "<b>upstream</b> exploded at 12:00";
    card.fail(click.clickId, toolError(text));
    const c = card.get(click.clickId);
    expect(c).toMatchObject({ stage: "unconfirmed", reason: "unknown-error", detail: text });
    const w = words(card, click.clickId);
    expect(w).toMatchObject({
      words:
        "The server answered with an error, so me/tool#7 may be linked. Try again is safe: it is done once at most.",
      detail: text,
      offers: ["retry", "discard"],
    });
    expect(w?.words).not.toContain("No answer");
    const key = card.calls.at(-1)?.arguments.idempotencyKey;
    expect(key).toBe(c.key);
    card.retry(click.clickId);
    expect(card.calls.at(-1)?.arguments.idempotencyKey).toBe(key);
    // A connection that is lost, and an error of the host's, are still said as no answer, with no
    // words of the server's.
    for (const failure of [lost, { kind: "protocol-error", message: "Internal error" } as const]) {
      const other = openCard();
      const o = other.click("link", "me/tool#7");
      other.fail(o.clickId, failure);
      expect(words(other, o.clickId)).toMatchObject({ detail: null });
      expect(words(other, o.clickId)?.words).toMatch(/^No answer came/);
    }
  });

  it("never names a tool or a code", () => {
    const card = openCard({}, record(["me/tool#1"], ["me/tool#2"]));
    const out: string[] = [LINK_MEANS, WAIT_MEANS, CLOSES_ON_MERGE];
    for (const [action, pr] of [
      ["link", "me/tool#7"],
      ["unlink", "me/tool#1"],
      ["wait", "me/tool#8"],
      ["stop", "me/tool#2"],
    ] as const) {
      const click = card.click(action, pr);
      out.push(words(card, click.clickId)?.words ?? "");
      card.fail(click.clickId, lost);
      out.push(words(card, click.clickId)?.words ?? "", words(card, click.clickId)?.note ?? "");
      card.discard(click.clickId);
    }
    for (const text of out) {
      expect(text).not.toMatch(/kiro_|idempotency|insufficient|\bMCP\b|tool call/i);
    }
  });

  it("is only for the four actions on a pull request", () => {
    const card = openCard();
    const send = card.click("send", "hello");
    expect(isPullClick(card.get(send.clickId))).toBe(false);
    expect(prClickWords(card.get(send.clickId), true)).toBeNull();
    expect(prRefusalWords("link", "something-new", "me/tool#7")).toBeNull();
  });

  it("tells a screen reader what was done once the place is empty", () => {
    const card = openCard();
    const l = card.click("link", "me/tool#7");
    card.answer(l.clickId);
    card.advance(10);
    card.read({ record: record(["me/tool#7"]) });
    expect(prSaid(card.get(l.clickId), true)).toBe("Linked me/tool#7.");
  });
});

describe("a session that cannot be acted on offers no Try again (SV-48)", () => {
  it("says so on a session being deleted or not found, and offers only Discard", () => {
    for (const parts of [{ activity: activity({ deleting: true }) }, { notFound: true }]) {
      const card = openCard({}, record(["me/tool#7"]));
      const u = card.click("unlink", "me/tool#7");
      card.fail(u.clickId, lost);
      card.advance(10);
      card.read(parts);
      expect(prClickWords(card.get(u.clickId), false)).toMatchObject({
        words:
          "No answer came, so me/tool#7 may be unlinked. It cannot be tried again on this session.",
        offers: ["discard"],
      });
      expect(card.retry(u.clickId).ignored).toBe("not-retryable");
    }
  });

  it("offers no Try again for a link or a wait on a failed session, which is offered neither", () => {
    const card = openCard();
    const l = card.click("link", "me/tool#7");
    card.fail(l.clickId, lost);
    card.advance(10);
    card.read({ activity: activity({ status: "failed" }) });
    expect(canRetry(card.state, card.get(l.clickId))).toBe(false);
    expect(card.retry(l.clickId).ignored).toBe("not-retryable");
    // An unlink is still offered there, and may be tried again.
    card.discard(l.clickId);
    card.read({ record: record(["me/tool#1"]) });
    card.advance(10);
    const u = card.click("unlink", "me/tool#1");
    card.fail(u.clickId, lost);
    expect(canRetry(card.state, card.get(u.clickId))).toBe(true);
    expect(card.retry(u.clickId).ignored).toBeUndefined();
  });
});

describe("the field: one line, and what it can't read is said before a click", () => {
  it("says nothing when it is empty, or when a pull request is typed as it reads", () => {
    const card = openCard();
    expect(pullForm(card.state, "  ")).toMatchObject({ reading: "empty", hint: "", more: "" });
    expect(pullForm(card.state, "me/tool#7")).toMatchObject({ reading: "readable", hint: "" });
    expect(pullForm(card.state, " me/tool#7 ").hint).toBe("");
  });

  it("says how an address or another spelling reads", () => {
    for (const text of ["https://github.com/Me/Tool/pull/7/files?x=1", "Me/Tool#7 "]) {
      expect(pullForm(openCard().state, text).hint, text).toBe(
        text.startsWith("https") ? "Reads as Me/Tool#7." : "",
      );
    }
  });

  it("says in a few words that it cannot be read, and the longer reason goes to the place at the end", () => {
    for (const text of [
      "me/tool",
      "#7",
      "me/tool#0",
      "http://github.com/me/tool/pull/7",
      "https://github.com/me/tool/issues/7",
      "<img src=x onerror=alert(1)>",
    ]) {
      const f = pullForm(openCard().state, text);
      expect(f, text).toMatchObject({
        reading: "unreadable",
        invalid: true,
        hint: "Not a pull request.",
        more: "Write a pull request as owner/repo#7 or https://github.com/owner/repo/pull/7.",
      });
      expect(f.link.disabled && f.wait.disabled).toBe(true);
    }
  });

  it("says why a button waits: what the session already has", () => {
    const card = openCard({}, record(["me/tool#7"], ["me/tool#8"]));
    expect(pullForm(card.state, "me/tool#7")).toMatchObject({
      hint: "Already linked.",
      link: { disabled: true },
      wait: { disabled: false },
    });
    expect(pullForm(card.state, "https://github.com/me/tool/pull/8")).toMatchObject({
      hint: "Already waited for. Reads as me/tool#8.",
      wait: { disabled: true },
    });
  });
});

describe("the lines under the list", () => {
  const base = { github: "on", session: { status: "idle", deleting: false }, notFound: false };
  it("say when nothing on GitHub wakes the session, and nothing while the card does not know yet", () => {
    expect(wakeLine(base)).toBeNull();
    expect(wakeLine({ ...base, github: "unknown" })).toBeNull();
    // Nothing until kiro_capabilities has answered or failed, on a failed session too.
    expect(
      wakeLine({ ...base, github: "unknown", session: { status: "failed", deleting: false } }),
    ).toBeNull();
    expect(wakeLine({ ...base, github: "off" })).toBe(
      "GitHub wakes no session on this deployment.",
    );
    expect(wakeLine({ ...base, github: "failed" })).toBe(
      "The card could not find out whether GitHub wakes sessions here. Refresh asks again.",
    );
    const failed = { ...base, session: { status: "failed", deleting: false } };
    expect(wakeLine({ ...failed, hasLink: true })).toBe(
      "This session failed, so nothing here wakes it. You can still unlink.",
    );
    expect(wakeLine({ ...failed, hasLink: false })).toBe(
      "This session failed, so nothing here wakes it.",
    );
    expect(wakeLine({ ...base, session: { status: "idle", deleting: true } })).toBe(
      "This session is being deleted, so nothing here wakes it.",
    );
    expect(wakeLine({ ...base, notFound: true })).toBe(
      "This session is not found, so nothing here wakes it.",
    );
  });

  it("say that a merge is expected to delete the session, as an expectation", () => {
    expect(CLOSES_ON_MERGE).toBe(
      "This session is expected to be deleted when its last open linked pull request merges.",
    );
  });
});

describe("a word of a stranger cannot become a word of the card", () => {
  it("does not put the typed text in a sentence unless it was read as a pull request", () => {
    const card = openCard();
    const typed = "<b>me</b>/tool#7";
    expect(card.click("link", typed).ignored).toBe("bad-pr");
    expect(JSON.stringify(pullForm(card.state, typed))).not.toContain("<b>");
  });
});

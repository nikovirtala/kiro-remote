import { describe, expect, it } from "vitest";
import { CALL_TIMEOUT_MS, type Click } from "./actions/index.ts";
import { FakeClock, settle } from "./fake-clock.ts";
import { ActionRunner, type RunnerLinks } from "./runner.ts";
import type { ToolOutcome } from "./wire.ts";

const S1 = "01MAPK8SH6V2AHZ7HHZQ9EWZ01";
const T2 = "01MAPK8SH6V2AHZ7HHZQ9EWZ03";

interface Pending {
  tool: string;
  args: Record<string, unknown>;
  timeoutMs: number;
  answer(outcome: ToolOutcome): void;
  reject(thrown: unknown): void;
}

function build() {
  const clock = new FakeClock();
  const calls: Pending[] = [];
  const accepted: Click[] = [];
  const woken: string[] = [];
  const changes: number[] = [];
  let n = 0;
  const runner = new ActionRunner({
    sessionId: S1,
    clock,
    call: (tool, args, timeoutMs) =>
      new Promise<ToolOutcome>((resolve, reject) => {
        calls.push({ tool, args, timeoutMs, answer: resolve, reject });
      }),
    randomBytes: () => {
      n += 1;
      return Array.from({ length: 16 }, (_, i) => (n * 16 + i) & 0xff);
    },
    onAccepted: (click) => accepted.push(click),
  });
  const links: RunnerLinks = {
    changed: () => changes.push(clock.now()),
    wake: (why) => woken.push(why),
  };
  runner.attach(links);
  return { clock, calls, accepted, woken, changes, runner, links };
}

/** The first read: an idle session that takes a follow-up. */
function opened(t: ReturnType<typeof build>, status = "idle"): void {
  t.runner.github("on");
  t.runner.read({
    startedAt: t.clock.now(),
    activity: { session: { status, deleting: false }, turns: [], queue: { items: [] } },
  });
  t.clock.t += 10;
}

const ok = (payload: unknown): ToolOutcome => ({ isError: false, payload, text: "" });
const error = (text: string): ToolOutcome => ({ isError: true, payload: undefined, text });

describe("a follow-up that is sent", () => {
  it("makes one call, with its own key, the text as typed, and whenBusy queue (SV-32, SV-33, SV-36)", async () => {
    const t = build();
    opened(t);
    const text = '  line one "quoted" \u{1F600}\nline two\t \n';
    expect(t.runner.send(text)).toBeNull();
    expect(t.calls).toHaveLength(1);
    const [call] = t.calls;
    expect(call?.tool).toBe("kiro_send_prompt");
    expect(call?.args).toEqual({
      sessionId: S1,
      idempotencyKey: expect.stringMatching(/^view\.[0-9a-f]{32}$/),
      prompt: text,
      whenBusy: "queue",
    });
    expect(call?.timeoutMs).toBe(CALL_TIMEOUT_MS);
    expect(t.runner.state.clicks[0]).toMatchObject({ stage: "sending", text });
    // A read of the session is asked for at once (SV-45).
    expect(t.woken).toEqual(["sent"]);
  });

  it("sends nothing for an empty text or one of white space, and nothing before the first read (SV-29)", () => {
    const t = build();
    expect(t.runner.send("hello")).toBe("not-offered");
    opened(t);
    expect(t.runner.send("")).toBe("empty-text");
    expect(t.runner.send(" \n\t ")).toBe("empty-text");
    expect(t.calls).toHaveLength(0);
    expect(t.woken).toEqual([]);
  });

  it("makes one call for a double click: the same button does nothing until the click ends (SV-47)", async () => {
    const t = build();
    opened(t);
    expect(t.runner.send("hello")).toBeNull();
    expect(t.runner.send("hello")).toBe("busy");
    expect(t.runner.send("something else")).toBe("busy");
    expect(t.calls).toHaveLength(1);
    t.calls[0]?.answer(ok({ turn: { id: T2 } }));
    await settle();
    // Accepted: the next click is a new click with a key of its own.
    expect(t.runner.send("something else")).toBeNull();
    expect(t.calls).toHaveLength(2);
    const keys = t.calls.map((c) => c.args.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("is accepted when the call answers, and says so once, in one place (SV-55)", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    t.calls[0]?.answer(ok({ turn: { id: T2, status: "queued" } }));
    await settle();
    expect(t.runner.state.clicks[0]).toMatchObject({ stage: "accepted", by: "answer", turnId: T2 });
    expect(t.accepted.map((c) => c.id)).toEqual([t.runner.state.clicks[0]?.id]);
    expect(t.woken).toEqual(["sent", "accepted"]);
    t.runner.read({
      startedAt: t.clock.now(),
      activity: { session: { status: "idle", deleting: false }, turns: [], queue: { items: [] } },
    });
    expect(t.accepted).toHaveLength(1);
  });

  it("counts a raw task handle as an answer, and the turn then comes from a read", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    t.calls[0]?.answer(ok({ task: { taskId: "abc", status: "working" } }));
    await settle();
    expect(t.runner.state.clicks[0]).toMatchObject({ stage: "accepted", turnId: null });
    t.clock.t += 3000;
    t.runner.read({
      startedAt: t.clock.now(),
      activity: {
        session: { status: "running", deleting: false },
        turns: [
          {
            id: T2,
            status: "running",
            startedBy: "person",
            asked: "hello",
            reason: null,
            startedAt: "2026-12-25T12:00:00.000Z",
          },
        ],
        queue: { items: [] },
      },
    });
    expect(t.runner.state.clicks[0]?.turnId).toBe(T2);
  });

  it("is accepted when a read shows its effect, with the call unanswered, and a later error does not undo it (SV-55, SV-57)", async () => {
    const t = build();
    opened(t, "running");
    t.runner.send("also the changelog");
    t.clock.t += 3000;
    t.runner.read({
      startedAt: t.clock.now(),
      activity: {
        session: { status: "running", deleting: false },
        turns: [],
        queue: {
          items: [
            {
              turnId: T2,
              status: "queued",
              asked: "also the changelog",
              reason: null,
              queuedAt: "2026-12-25T12:00:01.000Z",
            },
          ],
        },
      },
    });
    expect(t.runner.state.clicks[0]).toMatchObject({ stage: "accepted", by: "read", turnId: T2 });
    expect(t.accepted).toHaveLength(1);
    t.calls[0]?.reject(new Error("The connection closed"));
    await settle();
    expect(t.runner.state.clicks[0]?.stage).toBe("accepted");
    expect(t.accepted).toHaveLength(1);
  });
});

describe("a follow-up that did not get through", () => {
  it("is refused when the server's error says it was not carried out, and may be sent again with a new key", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    t.calls[0]?.answer(error("forbidden"));
    await settle();
    expect(t.runner.state.clicks[0]).toMatchObject({ stage: "refused", reason: "forbidden" });
    expect(t.accepted).toHaveLength(0);
    expect(t.runner.send("hello")).toBeNull();
    expect(t.calls[1]?.args.idempotencyKey).not.toBe(t.calls[0]?.args.idempotencyKey);
  });

  it("is refused for a scope that the login lacks, which arrives as a rejection with a code", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    t.calls[0]?.reject(Object.assign(new Error("insufficient_scope"), { code: -32003 }));
    await settle();
    expect(t.runner.state.clicks[0]).toMatchObject({
      stage: "refused",
      reason: "insufficient-scope",
    });
  });

  it("is not confirmed when the connection is lost, and Try again makes the same call once more (SV-36)", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    t.calls[0]?.reject(new Error("closed"));
    await settle();
    expect(t.runner.state.clicks[0]).toMatchObject({
      stage: "unconfirmed",
      reason: "connection-lost",
    });
    // The button does nothing while the click is not confirmed, and the text is locked.
    expect(t.runner.send("hello")).toBe("busy");
    expect(t.runner.retry(t.runner.state.clicks[0]?.id as string)).toBeNull();
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]?.args).toEqual(t.calls[0]?.args);
    expect(t.woken).toEqual(["sent", "sent"]);
  });

  it("ignores the end of an attempt that Try again replaced", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    // Nothing answers for 5 minutes: not confirmed, and the first call is still out.
    await t.clock.advance(CALL_TIMEOUT_MS);
    expect(t.runner.state.clicks[0]?.stage).toBe("unconfirmed");
    t.runner.retry(t.runner.state.clicks[0]?.id as string);
    expect(t.calls).toHaveLength(2);
    // The first attempt's own timeout comes, after the retry: it says nothing of the second.
    t.calls[0]?.reject(new Error("Request timed out"));
    await settle();
    expect(t.runner.state.clicks[0]).toMatchObject({ stage: "sending", attempts: 2 });
    t.calls[1]?.answer(ok({ turn: { id: T2 } }));
    await settle();
    expect(t.runner.state.clicks[0]?.stage).toBe("accepted");
  });

  it("is not confirmed when nothing answers for 5 minutes, also with no one looking at it", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    t.runner.detach(t.links);
    await t.clock.advance(CALL_TIMEOUT_MS - 1);
    expect(t.runner.state.clicks[0]?.stage).toBe("sending");
    await t.clock.advance(1);
    expect(t.runner.state.clicks[0]).toMatchObject({ stage: "unconfirmed", reason: "timeout" });
  });

  it("keeps the answer of a call under way when the follower that sent it has gone", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    t.runner.detach(t.links);
    const before = t.changes.length;
    t.calls[0]?.answer(ok({ turn: { id: T2 } }));
    await settle();
    expect(t.runner.state.clicks[0]).toMatchObject({ stage: "accepted", turnId: T2 });
    // Nobody hears of it, and nobody is woken, until a follower is attached again.
    expect(t.changes.length).toBe(before);
    expect(t.woken).toEqual(["sent"]);
    expect(t.accepted).toHaveLength(1);
  });

  it("forgets a discarded click, and says nothing was sent after that", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    t.calls[0]?.reject(new Error("closed"));
    await settle();
    expect(t.runner.discard(t.runner.state.clicks[0]?.id as string)).toBeNull();
    expect(t.runner.state.clicks).toHaveLength(0);
    expect(t.calls).toHaveLength(1);
  });

  it("dismisses a refused click and nothing else", async () => {
    const t = build();
    opened(t);
    t.runner.send("hello");
    const id = t.runner.state.clicks[0]?.id as string;
    expect(t.runner.dismiss(id)).toBe("not-dismissable");
    t.calls[0]?.answer(error("forbidden"));
    await settle();
    expect(t.runner.dismiss(id)).toBeNull();
    expect(t.runner.state.clicks).toHaveLength(0);
  });
});

describe("what a runner never does", () => {
  it("makes a call for a read, an answer or the passing of time only if a click or a retry asked", async () => {
    const t = build();
    opened(t);
    t.runner.read({ startedAt: t.clock.now(), notFound: false });
    await t.clock.advance(10 * 60_000);
    expect(t.calls).toHaveLength(0);
  });

  it("makes no call for an action the rules do not offer: a failed session has no follow-up (SV-51)", () => {
    const t = build();
    opened(t, "failed");
    expect(t.runner.send("hello")).toBe("not-offered");
    expect(t.calls).toHaveLength(0);
  });

  it("makes no call for a session that is deleted, being deleted or not found (SV-48)", () => {
    for (const parts of [
      {
        activity: {
          session: { status: "deleted", deleting: false },
          turns: [],
          queue: { items: [] },
        },
      },
      {
        activity: {
          session: { status: "running", deleting: true },
          turns: [],
          queue: { items: [] },
        },
      },
      { notFound: true },
    ]) {
      const t = build();
      t.runner.read({ startedAt: t.clock.now(), ...parts });
      t.clock.t += 10;
      expect(t.runner.send("hello"), JSON.stringify(parts)).toBe("not-offered");
      expect(t.calls).toHaveLength(0);
    }
  });
});

describe("a pull request that is linked, unlinked, waited for or stopped", () => {
  it("makes one call for each of the four, with its tool, the pull request as it was read and a key of its own", async () => {
    const t = build();
    opened(t);
    // The record has what an unlink and a stop need.
    t.runner.read({
      startedAt: t.clock.now(),
      record: { links: [{ pr: "me/tool#1" }], waits: [{ pr: "me/tool#2" }] },
    });
    t.clock.t += 10;
    for (const [action, pr] of [
      ["link", "https://github.com/Me/Tool/pull/7"],
      ["unlink", "me/tool#1"],
      ["wait", "me/tool#8"],
      ["stop", "me/tool#2"],
    ] as const) {
      expect(t.runner.pull(action, pr)).toBeNull();
      // One click on pull requests at a time: the next waits for this one's answer.
      t.calls.at(-1)?.answer(ok({}));
      await settle();
    }
    expect(t.calls.map((c) => [c.tool, c.args.pr])).toEqual([
      ["kiro_link_pull_request", "Me/Tool#7"],
      ["kiro_unlink_pull_request", "me/tool#1"],
      ["kiro_wait_for_pull_request", "me/tool#8"],
      ["kiro_stop_waiting_for_pull_request", "me/tool#2"],
    ]);
    const keys = t.calls.map((c) => c.args.idempotencyKey);
    expect(new Set(keys).size).toBe(4);
    for (const call of t.calls) {
      expect(call.args).toMatchObject({ sessionId: S1 });
      expect(call.timeoutMs).toBe(CALL_TIMEOUT_MS);
    }
    expect(t.woken.filter((w) => w === "sent")).toHaveLength(4);
  });

  it("makes one call for a double click, in either spelling, and does nothing for text that is not a pull request", () => {
    const t = build();
    opened(t);
    expect(t.runner.pull("link", "me/tool#7")).toBeNull();
    expect(t.runner.pull("link", "me/tool#7")).toBe("busy");
    expect(t.runner.pull("link", "https://github.com/me/tool/pull/7")).toBe("busy");
    expect(t.runner.pull("link", "<b>x</b>")).toBe("bad-pr");
    expect(t.calls).toHaveLength(1);
  });

  it("takes the answer as an accepted action and says when, so that the card can tell a wait that is over", async () => {
    const t = build();
    opened(t);
    t.runner.pull("wait", "me/tool#7");
    t.clock.t += 40;
    t.calls[0]?.answer(ok({ wait: { pr: "me/tool#7" } }));
    await settle();
    const click = t.runner.state.clicks[0];
    expect(click).toMatchObject({
      stage: "accepted",
      by: "answer",
      acceptedAt: t.clock.now(),
      ref: "me/tool#7",
    });
    // Told once, with the pull request as the server names it, for the note (task 2.3).
    expect(t.accepted).toHaveLength(1);
    expect(t.accepted[0]?.ref).toBe("me/tool#7");
    expect(t.woken).toEqual(["sent", "accepted"]);
  });

  it("is accepted by a read when the answer is lost, and a later rejection does not undo it (SV-55, SV-57)", async () => {
    const t = build();
    opened(t);
    t.runner.pull("link", "me/tool#7");
    t.runner.read({
      startedAt: t.clock.now(),
      record: { links: [{ pr: "me/tool#7" }], waits: [] },
    });
    expect(t.runner.state.clicks[0]).toMatchObject({ stage: "accepted", by: "read" });
    t.calls[0]?.reject(new Error("The connection was lost"));
    await settle();
    expect(t.runner.state.clicks[0]?.stage).toBe("accepted");
    expect(t.accepted).toHaveLength(1);
  });

  it("is refused with the server's words, and Try again after a lost answer sends the same key", async () => {
    const t = build();
    opened(t);
    t.runner.pull("link", "me/tool#7");
    t.calls[0]?.answer(error("pull request me/tool#7 is already linked to another session"));
    await settle();
    expect(t.runner.state.clicks[0]).toMatchObject({
      stage: "refused",
      reason: "linked-elsewhere",
    });
    expect(t.runner.pull("wait", "me/tool#8")).toBeNull();
    t.calls[1]?.reject(new Error("The connection was lost"));
    await settle();
    const wait = t.runner.state.clicks[1] as Click;
    expect(wait.stage).toBe("unconfirmed");
    expect(t.runner.retry(wait.id)).toBeNull();
    expect(t.calls[2]?.args.idempotencyKey).toBe(t.calls[1]?.args.idempotencyKey);
  });

  it("offers nothing before the deployment has said that it has the GitHub feature", () => {
    const t = build();
    t.runner.github("failed");
    t.runner.read({
      startedAt: t.clock.now(),
      activity: { session: { status: "idle", deleting: false }, turns: [], queue: { items: [] } },
    });
    t.clock.t += 10;
    expect(t.runner.pull("link", "me/tool#7")).toBe("not-offered");
    expect(t.calls).toHaveLength(0);
    t.runner.github("on");
    expect(t.runner.pull("link", "me/tool#7")).toBeNull();
  });
});

describe("an Unlink or a Stop waiting that was accepted and that no record read has decided (d3vyprb7)", () => {
  const listed = { links: [{ pr: "me/tool#1" }], waits: [{ pr: "me/tool#2" }] };
  const cases = [
    ["unlink", "me/tool#1", "kiro_unlink_pull_request"],
    ["stop", "me/tool#2", "kiro_stop_waiting_for_pull_request"],
  ] as const;

  async function accepted(action: "unlink" | "stop", pr: string) {
    const t = build();
    opened(t);
    t.runner.read({ startedAt: t.clock.now(), record: listed });
    t.clock.t += 10;
    expect(t.runner.pull(action, pr)).toBeNull();
    t.clock.t += 20;
    t.calls[0]?.answer(ok({}));
    await settle();
    expect(t.runner.state.clicks[0]?.stage).toBe("accepted");
    return t;
  }

  it.each(cases)(
    "makes no call for a press of %s between the answer and a read (%s)",
    async (action, pr) => {
      const t = await accepted(action, pr);
      expect(t.runner.pull(action, pr)).toBe("busy");
      expect(t.runner.pull(action, pr.toUpperCase())).toBe("busy");
      expect(t.calls).toHaveLength(1);
    },
  );

  it.each(cases)(
    "is not decided by a read that was sent before the answer (%s)",
    async (action, pr) => {
      const t = await accepted(action, pr);
      t.runner.read({ startedAt: t.clock.now() - 25, record: listed });
      expect(t.runner.pull(action, pr)).toBe("busy");
      expect(t.calls).toHaveLength(1);
    },
  );

  it.each(cases)(
    "is decided by a read that shows it gone: the press then finds nothing to do (%s)",
    async (action, pr) => {
      const t = await accepted(action, pr);
      t.clock.t += 5;
      t.runner.read({ startedAt: t.clock.now(), record: { links: [], waits: [] } });
      expect(t.runner.state.clicks[0]).toMatchObject({ decided: true, finished: true });
      expect(t.runner.pull(action, pr)).toBe("not-offered");
      expect(t.calls).toHaveLength(1);
    },
  );

  it.each(cases)(
    "waits for a second read when the first still lists it, and then lets the button work again (%s)",
    async (action, pr) => {
      const t = await accepted(action, pr);
      t.clock.t += 5;
      t.runner.read({ startedAt: t.clock.now(), record: listed });
      // The record may be behind for a moment: the row says so and the button still waits.
      expect(t.runner.state.clicks[0]).toMatchObject({ decided: false, doubtedAt: t.clock.now() });
      expect(t.runner.pull(action, pr)).toBe("busy");
      t.clock.t += 3_000;
      t.runner.read({ startedAt: t.clock.now(), record: listed });
      expect(t.runner.state.clicks[0]).toMatchObject({ decided: true, finished: true });
      expect(t.runner.pull(action, pr)).toBeNull();
      expect(t.calls).toHaveLength(2);
      expect(t.calls[1]?.args.idempotencyKey).not.toBe(t.calls[0]?.args.idempotencyKey);
    },
  );

  it("still waits for the record after another click on pull requests has taken the card's one place", async () => {
    const t = await accepted("unlink", "me/tool#1");
    expect(t.runner.pull("link", "me/tool#9")).toBeNull();
    expect(t.runner.state.clicks[0]?.finished).toBe(true);
    t.calls[1]?.answer(ok({}));
    await settle();
    expect(t.runner.pull("unlink", "me/tool#1")).toBe("busy");
    expect(t.calls).toHaveLength(2);
  });

  it("does not hold Unlink of another pull request, nor Link of the same one", async () => {
    const t = build();
    opened(t);
    t.runner.read({
      startedAt: t.clock.now(),
      record: { links: [{ pr: "me/tool#1" }, { pr: "me/tool#3" }], waits: [] },
    });
    t.clock.t += 10;
    t.runner.pull("unlink", "me/tool#1");
    t.calls[0]?.answer(ok({}));
    await settle();
    expect(t.runner.pull("unlink", "me/tool#3")).toBeNull();
  });
});

describe("a delete", () => {
  /** A read of both the activity and the record: what a delete would end is known. */
  function known(
    t: ReturnType<typeof build>,
    activity: { status?: string; omitted?: number } = {},
  ) {
    t.runner.read({
      startedAt: t.clock.now(),
      activity: {
        session: { status: activity.status ?? "idle", deleting: false },
        turns: [],
        queue: { items: [], omitted: activity.omitted ?? 0 },
      },
      record: { links: [], waits: [] },
    });
    t.clock.t += 10;
  }

  it("makes no call when the line is opened or closed, and none for Delete now while it is closed", () => {
    const t = build();
    known(t);
    expect(t.runner.delete()).toBe("not-armed");
    expect(t.runner.armDelete()).toBeNull();
    expect(t.runner.disarmDelete()).toBeNull();
    expect(t.runner.delete()).toBe("not-armed");
    expect(t.calls).toHaveLength(0);
  });

  it("makes one call with a key of its own for Delete now, however often it is pressed", async () => {
    const t = build();
    known(t, { status: "running" });
    t.runner.armDelete();
    // Until reads sent after it opened have answered, Delete now does nothing.
    expect(t.runner.delete()).toBe("not-armed");
    known(t, { status: "running" });
    expect(t.runner.delete()).toBeNull();
    expect(t.runner.delete()).not.toBeNull();
    t.runner.armDelete();
    expect(t.runner.delete()).not.toBeNull();
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.tool).toBe("kiro_delete_session");
    expect(t.calls[0]?.args).toMatchObject({ sessionId: S1 });
    expect(t.calls[0]?.args.idempotencyKey).toMatch(/^view\.[0-9a-f]{32}$/);
    expect(t.woken).toContain("sent");
    t.calls[0]?.answer(ok({ sessionId: S1, status: "deleting" }));
    await settle();
    expect(t.runner.state.clicks[0]?.stage).toBe("accepted");
    expect(t.accepted.map((c) => c.action)).toEqual(["delete"]);
  });

  it("is closed, and tells the card, when what would be lost changes", () => {
    const t = build();
    known(t);
    t.runner.armDelete();
    known(t);
    const changes = t.changes.length;
    known(t, { omitted: 2 });
    expect(t.runner.state.deleteArmed).toBe(false);
    expect(t.runner.state.deleteChanged).toBe(true);
    expect(t.changes.length).toBeGreaterThan(changes);
    expect(t.runner.delete()).toBe("not-armed");
    expect(t.calls).toHaveLength(0);
  });

  it("speaks only from reads sent after the box opened, and says when one failed", () => {
    const t = build();
    known(t);
    t.clock.t += 1_000;
    t.runner.armDelete();
    expect(t.runner.state.deleteArmed).toBe(true);
    expect(t.runner.state.deleteLost).toBeNull();
    // A read sent before the box opened, answered after: it says nothing for the box.
    t.runner.read({
      startedAt: t.clock.now() - 500,
      activity: {
        session: { status: "running", deleting: false },
        turns: [],
        queue: { items: [] },
      },
      record: { links: [], waits: [{ pr: "me/tool#3" }] },
    });
    expect(t.runner.state.deleteLost).toBeNull();
    t.runner.readFailed(t.clock.now());
    expect(t.runner.state.deleteFailed).toBe(true);
    expect(t.runner.delete()).toBe("not-armed");
    // An answer that takes 3 seconds: the box waits for it.
    const sent = t.clock.now();
    t.clock.t += 3_000;
    t.runner.read({
      startedAt: sent,
      activity: {
        session: { status: "running", deleting: false },
        turns: [],
        queue: { items: [] },
      },
    });
    expect(t.runner.state.deleteLost).toBeNull();
    t.runner.read({ startedAt: sent, record: { links: [], waits: [{ pr: "me/tool#3" }] } });
    expect(t.runner.state.deleteLost).toEqual({ turn: true, prompts: 0, waits: 1 });
    expect(t.runner.state.deleteFailed).toBe(false);
    expect(t.runner.delete()).toBeNull();
    expect(t.calls).toHaveLength(1);
  });
});

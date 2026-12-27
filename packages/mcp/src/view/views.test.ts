import { describe, expect, it } from "vitest";
import { FakeClock, settle } from "./fake-clock.ts";
import { activity, listed, page, record, sessionsAt } from "./fixtures.ts";
import { type ListState, rowTitle } from "./list.ts";
import { ListFollower } from "./list-follower.ts";
import { titleOf, type ViewState } from "./state.ts";
import { Views } from "./views.ts";
import type { SessionsPage, ToolOutcome } from "./wire.ts";

const ok = (payload: unknown): ToolOutcome => ({ isError: false, payload, text: "" });
const ON = ok({ server: { github: { enabled: true, autoCloseOnMerge: "off" } } });
const asList = (p: SessionsPage) =>
  ok({ sessions: p.sessions, ...(p.cursor ? { cursor: p.cursor } : {}) });

interface Call {
  name: string;
  args: Record<string, unknown>;
  at: number;
  answer: (o: ToolOutcome) => void;
  fail: (e: Error) => void;
}

/**
 * The page's side of a host, on a fake clock: every call waits until the test answers it, so
 * a test can leave a screen while its call is under way and answer after.
 */
function host(capabilities: (n: number) => ToolOutcome | Error = () => ON) {
  const clock = new FakeClock();
  const calls: Call[] = [];
  /** The reads of `kiro_capabilities`: answered by `capabilities` at once and kept apart, so that the reads of a session are counted as they were. */
  const asked: Array<Record<string, unknown>> = [];
  const lists: ListState[] = [];
  const sessions: ViewState[] = [];
  const callTool = (name: string, args: Record<string, unknown>) => {
    if (name === "kiro_capabilities") {
      asked.push(args);
      const answer = capabilities(asked.length);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    }
    return new Promise<ToolOutcome>((resolve, reject) => {
      calls.push({ name, args, at: clock.now(), answer: resolve, fail: reject });
    });
  };
  const views = new Views({
    clock,
    callTool,
    onList: (s) => lists.push(s),
    onSession: (s) => sessions.push(s),
  });
  const pending = () => calls.filter((c) => !done.has(c));
  const done = new Set<Call>();
  /** Answer the oldest call that has not been answered. */
  const answerNext = async (o: ToolOutcome) => {
    const c = pending()[0];
    if (!c) {
      throw new Error("no call is waiting");
    }
    done.add(c);
    c.answer(o);
    // The answer is taken in on the next turn, and the timer it sets is then due at once.
    await settle();
    await clock.advance(0);
    return c;
  };
  return { clock, calls, asked, lists, sessions, views, pending, answerNext };
}

describe("the list follower", () => {
  it("reads when it opens, asks for 100, and then every 30 seconds", async () => {
    const h = host();
    h.views.showList();
    await h.clock.advance(0);
    expect(h.calls.map((c) => [c.name, c.args])).toEqual([["kiro_list_sessions", { limit: 100 }]]);
    await h.answerNext(asList(page(sessionsAt("a", 12), null)));
    expect(h.lists.at(-1)?.rows).toHaveLength(12);
    await h.clock.advance(29_000);
    expect(h.calls).toHaveLength(1);
    await h.clock.advance(1_000);
    expect(h.calls).toHaveLength(2);
    // One timer at most, and no read while the last one is not answered.
    await h.clock.advance(120_000);
    expect(h.calls).toHaveLength(2);
  });

  it("reads on at once when a page was mostly deleted sessions", async () => {
    const h = host();
    h.views.showList();
    await h.clock.advance(0);
    const gone = sessionsAt("g", 100, () => ({ status: "deleted" }));
    await h.answerNext(asList(page(gone, "c1")));
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.args).toEqual({ limit: 100, cursor: "c1" });
    expect(h.calls[1]?.at).toBe(h.calls[0]?.at);
    await h.answerNext(asList(page(sessionsAt("a", 10), null)));
    expect(h.lists.at(-1)?.rows).toHaveLength(10);
  });

  it("an answer that is not a list counts as a failed read, and two stop it until Refresh", async () => {
    const h = host();
    h.views.showList();
    await h.clock.advance(0);
    await h.answerNext(ok({ sessions: "not an array" }));
    expect(h.lists.at(-1)?.failures).toBe(1);
    expect(h.lists.at(-1)?.error).toBe("The answer is not a list of sessions");
    await h.clock.advance(30_000);
    await h.answerNext(ok({ session: record() }));
    expect(h.lists.at(-1)?.failures).toBe(2);
    await h.clock.advance(10 * 60_000);
    expect(h.calls).toHaveLength(2);
    h.views.refresh();
    await h.clock.advance(0);
    expect(h.calls).toHaveLength(3);
    await h.answerNext(asList(page([listed("x")])));
    expect(h.lists.at(-1)?.rows.map((r) => r.id)).toEqual(["x"]);
    expect(h.lists.at(-1)?.failures).toBe(0);
  });

  it("a tool error and a rejected call are failures too", async () => {
    const h = host();
    h.views.showList();
    await h.clock.advance(0);
    await h.answerNext({ isError: true, payload: undefined, text: "denied" });
    expect(h.lists.at(-1)?.error).toBe("denied");
    await h.clock.advance(30_000);
    h.calls[1]?.fail(new Error("offline"));
    await h.clock.advance(0);
    expect(h.lists.at(-1)?.failures).toBe(2);
    expect(h.lists.at(-1)?.error).toBe("offline");
  });

  it("makes no call while off screen, and reads at once when back", async () => {
    const h = host();
    h.views.showList();
    await h.clock.advance(0);
    await h.answerNext(asList(page(sessionsAt("a", 12))));
    h.views.setOnScreen(false);
    await h.clock.advance(10 * 60_000);
    expect(h.calls).toHaveLength(1);
    h.views.setOnScreen(true);
    await h.clock.advance(0);
    expect(h.calls).toHaveLength(2);
  });
});

describe("going from the list to a session and back", () => {
  async function opened() {
    const h = host();
    h.views.showList();
    await h.clock.advance(0);
    await h.answerNext(asList(page(sessionsAt("a", 12), "c1")));
    return h;
  }

  it("opening stops the list, shows the session as if the card had been opened on it, and leaving reads the list at once", async () => {
    const h = await opened();
    h.views.open("a2", null);
    expect(h.views.screen).toBe("session");
    expect(h.views.canLeave).toBe(true);
    expect(h.sessions.at(-1)?.sessionId).toBe("a2");
    await h.clock.advance(0);
    expect(h.calls.slice(1).map((c) => [c.name, c.args.sessionId])).toEqual([
      ["kiro_view_activity", "a2"],
    ]);
    await h.answerNext(ok(activity()));
    await h.answerNext(ok({ session: record({ id: "a2" }) }));
    // A minute of the session's reads does not read the list.
    await h.clock.advance(60_000);
    expect(h.calls.filter((c) => c.name === "kiro_list_sessions")).toHaveLength(1);

    const rows = h.lists.at(-1)?.rows;
    h.views.leave();
    expect(h.views.screen).toBe("list");
    // The list is drawn at once, as it was left, and then read again.
    expect(h.lists.at(-1)?.rows).toBe(rows);
    const before = h.calls.length;
    await h.clock.advance(0);
    const afterLeave = h.calls.slice(before);
    expect(afterLeave.map((c) => c.name)).toEqual(["kiro_list_sessions"]);
    const sessionCalls = h.calls.filter((c) => c.name !== "kiro_list_sessions").length;
    await h.clock.advance(120_000);
    // The session reads no more.
    expect(h.calls.filter((c) => c.name !== "kiro_list_sessions")).toHaveLength(sessionCalls);
  });

  it("leaving a session with a follow-up under way keeps the call, and the session shows it when it is opened again", async () => {
    const h = await opened();
    h.views.open("a2", null);
    await h.clock.advance(0);
    await h.answerNext(ok(activity()));
    await h.answerNext(ok({ session: record({ id: "a2" }) }));
    expect(h.views.follower?.send("go on")).toBe(true);
    const sendCall = h.calls.find((c) => c.name === "kiro_send_prompt");
    expect(sendCall?.args).toMatchObject({ sessionId: "a2", prompt: "go on", whenBusy: "queue" });
    h.views.leave();
    expect(h.views.follower).toBeUndefined();
    // The answer comes while the person is on the list.
    sendCall?.answer(ok({ turn: { id: "T9" } }));
    await settle();
    h.views.open("a2", null);
    const click = h.views.follower?.state.actions.clicks[0];
    expect(click).toMatchObject({ stage: "accepted", turnId: "T9", text: "go on" });
    // It is the same click: sent once, and the same button is free for a new one.
    expect(h.calls.filter((c) => c.name === "kiro_send_prompt")).toHaveLength(1);
  });

  it("a session opened from the list and deleted since keeps the title of its row (SV-20 is about the opening call)", async () => {
    const h = await opened();
    h.views.open("a2", rowTitle(h.views.listState, "a2"));
    await h.clock.advance(0);
    await h.answerNext(
      ok(activity({ session: { status: "deleted", deleting: false }, nextCursor: 4 })),
    );
    const s = h.sessions.at(-1);
    expect(s?.session?.status).toBe("deleted");
    expect(titleOf(s as ViewState)).toBe("Session a2");
  });

  it("a row without a title opens a deleted session as 'Kiro session'", async () => {
    const h = await opened();
    h.views.open("a2", rowTitle(undefined, "a2"));
    await h.clock.advance(0);
    await h.answerNext(ok(activity({ session: { status: "deleted", deleting: false } })));
    expect(titleOf(h.sessions.at(-1) as ViewState)).toBe("Kiro session");
  });

  it("leaving a session while its read is under way: the late answer changes nothing", async () => {
    const h = await opened();
    h.views.open("a1", null);
    await h.clock.advance(0);
    const sessionStates = h.sessions.length;
    const late = h.pending()[0];
    expect(late?.name).toBe("kiro_view_activity");
    h.views.leave();
    await h.clock.advance(0);
    // The list's own read is the one under way now.
    const listRead = h.pending().find((c) => c.name === "kiro_list_sessions");
    expect(listRead).toBeDefined();
    late?.answer(ok(activity({ session: { status: "running", deleting: false } })));
    await h.clock.advance(0);
    expect(h.sessions).toHaveLength(sessionStates);
    expect(h.views.screen).toBe("list");
    // And it asked for nothing more for the session.
    expect(h.calls.filter((c) => c.name === "kiro_get_session")).toHaveLength(0);
  });

  it("leaving the list while its read is under way: the late answer changes nothing", async () => {
    const h = await opened();
    h.views.refresh();
    await h.clock.advance(0);
    const late = h.pending().find((c) => c.name === "kiro_list_sessions");
    expect(late).toBeDefined();
    const shown = h.lists.length;
    const rows = h.lists.at(-1)?.rows;
    h.views.open("a3", null);
    late?.answer(asList(page([listed("intruder")], null)));
    await h.clock.advance(0);
    expect(h.lists).toHaveLength(shown);
    expect(h.views.listState).toBeUndefined();
    h.views.leave();
    // What was left is what is shown: the late answer was not taken in.
    expect(h.lists.at(-1)?.rows).toBe(rows);
    expect(h.lists.at(-1)?.rows.map((r) => r.id)).not.toContain("intruder");
  });

  it("a list answer that comes after the person is back is not taken for the new round's", async () => {
    const h = await opened();
    h.views.refresh();
    await h.clock.advance(0);
    const late = h.pending().find((c) => c.name === "kiro_list_sessions");
    h.views.open("a3", null);
    h.views.leave();
    await h.clock.advance(0);
    const fresh = h.pending().filter((c) => c.name === "kiro_list_sessions");
    expect(fresh).toHaveLength(2);
    late?.answer(asList(page([listed("intruder")], null)));
    await h.clock.advance(0);
    await h.answerNext(asList(page(sessionsAt("a", 12), "c1")));
    expect(h.lists.at(-1)?.rows.map((r) => r.id)).not.toContain("intruder");
    expect(h.lists.at(-1)?.rows).toHaveLength(12);
  });

  it("a session opened a second time starts fresh, and the first one's answers do not reach it", async () => {
    const h = await opened();
    h.views.open("a1", null);
    await h.clock.advance(0);
    const first = h.pending()[0];
    h.views.leave();
    h.views.open("a2", null);
    await h.clock.advance(0);
    first?.answer(ok(activity({ session: { status: "running", deleting: false } })));
    await h.clock.advance(0);
    expect(h.sessions.at(-1)?.sessionId).toBe("a2");
    expect(h.sessions.at(-1)?.session).toBeNull();
  });

  it("a card opened on a session stays on it: no way back, and the list is never read", async () => {
    const h = host();
    h.views.pin("S1", "Title");
    expect(h.views.screen).toBe("session");
    expect(h.views.canLeave).toBe(false);
    h.views.leave();
    expect(h.views.screen).toBe("session");
    h.views.showList();
    await h.clock.advance(60_000);
    expect(h.calls.some((c) => c.name === "kiro_list_sessions")).toBe(false);
  });

  it("a list read that is under way when a person opens a session is not started again on return", async () => {
    const h = await opened();
    h.views.open("a1", null);
    h.views.leave();
    await h.clock.advance(0);
    expect(h.calls.filter((c) => c.name === "kiro_list_sessions")).toHaveLength(2);
  });
});

describe("the list follower alone", () => {
  it("a suspended follower makes no call and a resumed one reads at once", async () => {
    const clock = new FakeClock();
    const calls: string[] = [];
    const f = new ListFollower({
      clock,
      callTool: async (name) => {
        calls.push(name);
        return asList(page(sessionsAt("a", 12)));
      },
      onState: () => undefined,
    });
    f.start();
    await clock.advance(0);
    f.suspend();
    await clock.advance(5 * 60_000);
    expect(calls).toHaveLength(1);
    expect(clock.pending).toBe(0);
    f.resume();
    await clock.advance(0);
    expect(calls).toHaveLength(2);
  });
});

describe("the GitHub feature, read once when the card opens", () => {
  /** A card opened on a session, its first reads answered. */
  async function openedOn(h: ReturnType<typeof host>) {
    h.views.pin("a1", null);
    await h.clock.advance(0);
    await h.answerNext(ok(activity()));
    await h.answerNext(ok({ session: record({ id: "a1" }) }));
    await settle();
  }

  it("asks kiro_capabilities once, and offers pull requests when it says that the feature is on", async () => {
    const h = host();
    await openedOn(h);
    expect(h.asked).toHaveLength(1);
    expect(h.views.github).toBe("on");
    expect(h.sessions.at(-1)?.actions.github).toBe("on");
    // Not asked again for a second session, or a second visit.
    h.views.leave();
    await h.clock.advance(60_000);
    expect(h.asked).toHaveLength(1);
  });

  it("does not ask again for a second session, or the same one opened again from the list", async () => {
    const h = host();
    h.views.showList();
    await h.clock.advance(0);
    await h.answerNext(asList(page(sessionsAt("a", 3), null)));
    for (const id of ["a1", "a2", "a1"]) {
      h.views.open(id, null);
      await h.clock.advance(0);
      await h.answerNext(ok(activity()));
      await h.answerNext(ok({ session: record({ id }) }));
      await settle();
      expect(h.sessions.at(-1)?.actions.github).toBe("on");
      h.views.leave();
      await h.clock.advance(0);
      await h.answerNext(asList(page(sessionsAt("a", 3), null)));
    }
    expect(h.asked).toHaveLength(1);
  });

  it("does not ask while the card is off screen (SV-18), and asks when it comes back", async () => {
    const h = host();
    h.views.setOnScreen(false);
    h.views.pin("a1", null);
    await h.clock.advance(60_000);
    await settle();
    expect(h.asked).toHaveLength(0);
    h.views.setOnScreen(true);
    await settle();
    expect(h.asked).toHaveLength(1);
    // A failed read is not asked again by Refresh while the card is away.
    const g = host(() => new Error("offline"));
    g.views.pin("a1", null);
    await settle();
    expect(g.asked).toHaveLength(1);
    g.views.setOnScreen(false);
    g.views.refresh();
    await settle();
    expect(g.asked).toHaveLength(1);
  });

  it("offers no pull request when it says that the feature is off", async () => {
    const h = host(() => ok({ server: { github: { enabled: false, autoCloseOnMerge: "off" } } }));
    await openedOn(h);
    expect(h.views.github).toBe("off");
    expect(h.views.follower?.pull("link", "me/tool#7")).toBe(false);
    expect(h.calls.filter((c) => c.name === "kiro_link_pull_request")).toEqual([]);
  });

  it("offers none until it has answered, and none when the read fails or has no such section", async () => {
    for (const answer of [
      () => new Error("offline"),
      () => ({ isError: true, payload: undefined, text: "unauthorized" }),
      () => ok({ capabilities: {}, kiroCliVersion: null }),
      () => ok({ server: { github: {} } }),
      () => ok({ server: { github: { enabled: "yes" } } }),
    ] as Array<() => ToolOutcome | Error>) {
      const h = host(answer);
      await openedOn(h);
      expect(h.views.github).toBe("failed");
      expect(h.views.follower?.pull("wait", "me/tool#7")).toBe(false);
    }
  });

  it("asks again when Refresh is chosen after a failed read, and only then", async () => {
    let n = 0;
    const h = host(() => (++n === 1 ? new Error("offline") : ON));
    await openedOn(h);
    expect(h.views.github).toBe("failed");
    await h.clock.advance(120_000);
    expect(h.asked).toHaveLength(1);
    h.views.refresh();
    await settle();
    expect(h.asked).toHaveLength(2);
    expect(h.views.github).toBe("on");
    expect(h.sessions.at(-1)?.actions.github).toBe("on");
    // A read that worked is not asked again by Refresh.
    h.views.refresh();
    await settle();
    expect(h.asked).toHaveLength(2);
  });

  it("makes one call for one click on Link, with a key of its own, and none for a double click", async () => {
    const h = host();
    await openedOn(h);
    expect(h.views.follower?.pull("link", "https://github.com/Me/Tool/pull/7")).toBe(true);
    expect(h.views.follower?.pull("link", "me/tool#7")).toBe(false);
    const calls = h.calls.filter((c) => c.name === "kiro_link_pull_request");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toMatchObject({ sessionId: "a1", pr: "Me/Tool#7" });
    expect(calls[0]?.args.idempotencyKey).toMatch(/^view\.[0-9a-f]{32}$/);
  });
});

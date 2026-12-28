/**
 * A call on pull requests and the reads that decide it (issue eazb266c). The follower is the real
 * one, with a FakeClock. The server answers an activity read after 100 ms and a record read after
 * 200 ms, and a link after the time the test gives. A record read shows what the server held when it
 * was sent, not when it answers, as a real one does.
 */

import { describe, expect, it } from "vitest";
import { FakeClock } from "./fake-clock.ts";
import { activity, record } from "./fixtures.ts";
import { Follower } from "./follower.ts";
import { ActionRunner } from "./runner.ts";
import type { ToolOutcome } from "./wire.ts";

const ok = (payload: unknown): ToolOutcome => ({ isError: false, payload, text: "" });
const ACTIVITY_MS = 100;
const RECORD_MS = 200;
const PR = "me/tool#7";

interface Seen {
  name: "kiro_view_activity" | "kiro_get_session";
  sentAt: number;
}

function world(callMs: number, failRecords = 0, tool = "kiro_link_pull_request") {
  const clock = new FakeClock();
  const server = { links: [] as string[] };
  const reads: Seen[] = [];
  const answeredAt: number[] = [];
  const calls: string[] = [];
  let out = 0;
  let mostOut = 0;
  const later = (ms: number) => new Promise<void>((r) => clock.setTimeout(r, ms));
  const callTool = async (name: string, args: Record<string, unknown>): Promise<ToolOutcome> => {
    if (name === "kiro_view_activity" || name === "kiro_get_session") {
      reads.push({ name, sentAt: clock.now() });
      out += 1;
      mostOut = Math.max(mostOut, out);
      const links = [...server.links];
      await later(name === "kiro_view_activity" ? ACTIVITY_MS : RECORD_MS);
      out -= 1;
      if (name === "kiro_get_session" && failRecords > 0) {
        failRecords -= 1;
        throw new Error("The connection dropped");
      }
      return name === "kiro_view_activity"
        ? ok(activity())
        : ok({
            session: record({
              links: links.map((pr) => ({ pr, repo: "me/tool", number: 7, prState: "open" })),
            }),
          });
    }
    calls.push(name);
    await later(callMs);
    if (name === tool) {
      server.links.push(String(args.pr));
    }
    answeredAt.push(clock.now());
    return ok({ link: { pr: args.pr } });
  };
  let n = 0;
  const runner = new ActionRunner({
    sessionId: "S1",
    clock,
    call: (name, args) => callTool(name, args),
    randomBytes: () => {
      n += 1;
      return Array.from({ length: 16 }, (_, i) => (n * 16 + i) & 0xff);
    },
  });
  runner.github("on");
  const follower = new Follower({
    sessionId: "S1",
    title: null,
    clock,
    callTool,
    runner,
    onState: () => undefined,
  });
  return { clock, reads, answeredAt, calls, follower, mostOut: () => mostOut };
}

describe("a link that is answered while a record read is out (eazb266c)", () => {
  // The times the issue names, and the ones around the reads' own lengths.
  const answers = [50, 100, 150, 250, 350, 500, 3_300, 3_500];
  // Where in the page's first seconds the person clicks: before, in and between the first reads, and
  // again around the reads of the next round.
  const clicks = Array.from({ length: 120 }, (_, i) => 100 + i * 50);

  it.each(answers)(
    "is decided by a record read sent after the answer, whenever it is clicked (answer after %i ms)",
    async (callMs) => {
      for (const clickAt of clicks) {
        const t = world(callMs);
        t.follower.start();
        await t.clock.advance(clickAt);
        expect(t.follower.pull("link", PR), `clicked at ${clickAt}`).toBe(true);
        await t.clock.advance(20_000);
        const click = t.follower.state.actions.clicks[0];
        const where = `answer ${callMs} ms, click at ${clickAt} ms`;
        expect(click?.stage, where).toBe("accepted");
        expect(t.calls, where).toEqual(["kiro_link_pull_request"]);
        const answered = t.answeredAt[0] as number;
        expect(
          t.reads.some((r) => r.name === "kiro_get_session" && r.sentAt >= answered),
          where,
        ).toBe(true);
        // Decided: the record shows the link, and the click has nothing more to say.
        expect(click?.finished, where).toBe(true);
        expect(
          t.follower.state.record?.links.map((l) => l.pr),
          where,
        ).toEqual([PR]);
        expect(t.mostOut(), where).toBe(1);
      }
    },
  );

  it("is read at once after a request made while an older record read failed, and not after the slow pace", async () => {
    // The first record read, sent at 100 ms and answered at 300 ms, fails. The call is clicked at
    // 150 ms and answered at 200 ms, while that read is out.
    const t = world(50, 1);
    t.follower.start();
    await t.clock.advance(150);
    expect(t.follower.pull("link", PR)).toBe(true);
    await t.clock.advance(5_000);
    const answered = t.answeredAt[0] as number;
    const after = t.reads.filter((r) => r.name === "kiro_get_session" && r.sentAt >= answered);
    expect(after[0]?.sentAt).toBeLessThanOrEqual(answered + 400);
    expect(t.follower.state.actions.clicks[0]?.finished).toBe(true);
    expect(t.mostOut()).toBe(1);
  });

  it("reads the activity again after a call answered while an activity read was out", async () => {
    const t = world(50);
    t.follower.start();
    await t.clock.advance(150);
    // The click makes its own activity read at once, and the call is answered while it is out.
    t.follower.pull("link", PR);
    await t.clock.advance(60);
    const answered = t.answeredAt[0] as number;
    await t.clock.advance(1_000);
    expect(t.reads.some((r) => r.name === "kiro_view_activity" && r.sentAt >= answered)).toBe(true);
  });

  it("does not read more when nobody acts, and never has two reads out", async () => {
    const t = world(100);
    t.follower.start();
    await t.clock.advance(120_000);
    const names = t.reads.map((r) => r.name.replace("kiro_", ""));
    // The page's opening reads, then the activity every 30 s. The same numbers as before the repair.
    expect(names.filter((n) => n === "get_session")).toHaveLength(1);
    expect(names.filter((n) => n === "view_activity")).toHaveLength(4);
    expect(t.mostOut()).toBe(1);
  });

  it("reads the record at most once more after a call, and then returns to the slow pace", async () => {
    const t = world(150);
    t.follower.start();
    await t.clock.advance(150);
    t.follower.pull("link", PR);
    await t.clock.advance(60_000);
    const records = t.reads.filter((r) => r.name === "kiro_get_session").length;
    // Opening, the call's own request, its acceptance, and what the card needs to believe a read.
    expect(records).toBeLessThanOrEqual(5);
    const last = t.reads.at(-1) as Seen;
    expect(last.sentAt).toBeLessThan(t.clock.now());
    await t.clock.advance(60_000);
    expect(t.reads.filter((r) => r.name === "kiro_get_session")).toHaveLength(records);
  });
});

/**
 * A record that lags: a read sent at `t` answers the links as they were at `t - lagMs`, as a read
 * that does not see a write yet. Two links, and the person unlinks them.
 */
function lagging(lagMs: number) {
  const clock = new FakeClock();
  const history: Array<{ at: number; links: string[] }> = [
    { at: Number.NEGATIVE_INFINITY, links: ["me/tool#1", "me/tool#2"] },
  ];
  const reads: Seen[] = [];
  const calls: Array<{ name: string; pr: unknown; key: unknown; at: number }> = [];
  const later = (ms: number) => new Promise<void>((r) => clock.setTimeout(r, ms));
  const linksAt = (t: number) => [...history].reverse().find((h) => h.at <= t)?.links ?? [];
  const callTool = async (name: string, args: Record<string, unknown>): Promise<ToolOutcome> => {
    if (name === "kiro_view_activity" || name === "kiro_get_session") {
      const sentAt = clock.now();
      reads.push({ name, sentAt });
      const links = linksAt(sentAt - lagMs);
      await later(name === "kiro_view_activity" ? ACTIVITY_MS : RECORD_MS);
      return name === "kiro_view_activity"
        ? ok(activity())
        : ok({
            session: record({
              links: links.map((pr) => ({
                pr,
                repo: "me/tool",
                number: Number(pr.split("#")[1]),
                prState: "open",
              })),
            }),
          });
    }
    calls.push({ name, pr: args.pr, key: args.idempotencyKey, at: clock.now() });
    await later(20);
    const now = linksAt(Number.POSITIVE_INFINITY).filter((l) => l !== args.pr);
    history.push({ at: clock.now(), links: now });
    return ok({ status: "unlinked" });
  };
  let n = 0;
  const runner = new ActionRunner({
    sessionId: "S1",
    clock,
    call: (name, args) => callTool(name, args),
    randomBytes: () => {
      n += 1;
      return Array.from({ length: 16 }, (_, i) => (n * 16 + i) & 0xff);
    },
  });
  runner.github("on");
  const follower = new Follower({
    sessionId: "S1",
    title: null,
    clock,
    callTool,
    runner,
    onState: () => undefined,
  });
  return { clock, reads, calls, follower };
}

describe("an Unlink whose record lags 5 seconds (the hold on its button)", () => {
  /** Unlink me/tool#1 once the card has read, and run until the first record read after the answer has said it is still linked. */
  async function doubted(t: ReturnType<typeof lagging>) {
    t.follower.start();
    await t.clock.advance(1_000);
    expect(t.follower.pull("unlink", "me/tool#1")).toBe(true);
    await t.clock.advance(400);
    const click = t.follower.state.actions.clicks[0];
    expect(click?.stage).toBe("accepted");
    expect(click?.doubtedAt).not.toBeNull();
    return click?.doubtedAt as number;
  }

  /** The button comes back only once a record read sent 3 s after the doubt has answered, and that read is made then. */
  async function holdsFor3s(t: ReturnType<typeof lagging>, doubtAt: number) {
    while (t.clock.now() < doubtAt + 3_000) {
      expect(
        t.follower.pull("unlink", "me/tool#1"),
        `pressed ${t.clock.now() - doubtAt} ms after the doubt`,
      ).toBe(false);
      await t.clock.advance(100);
    }
    await t.clock.advance(RECORD_MS + 50);
    // The read that decides is sent when the 3 seconds are up: at once, or after the one read that
    // may be out then.
    const sent = t.reads.find(
      (r) => r.name === "kiro_get_session" && r.sentAt >= doubtAt + 3_000,
    )?.sentAt;
    expect(sent).toBeDefined();
    expect((sent as number) - doubtAt).toBeLessThanOrEqual(3_000 + RECORD_MS);
    expect(t.follower.state.actions.clicks[0]?.decided).toBe(true);
  }

  it("is not lifted by the read of a second pull request unlinked 400 ms later", async () => {
    const t = lagging(5_000);
    const doubtAt = await doubted(t);
    expect(t.follower.pull("unlink", "me/tool#2")).toBe(true);
    await holdsFor3s(t, doubtAt);
    expect(t.calls.filter((c) => c.pr === "me/tool#1")).toHaveLength(1);
  });

  it("is not lifted by Refresh pressed twice", async () => {
    const t = lagging(5_000);
    const doubtAt = await doubted(t);
    t.follower.refresh();
    await t.clock.advance(300);
    t.follower.refresh();
    await t.clock.advance(300);
    await holdsFor3s(t, doubtAt);
    expect(t.calls.filter((c) => c.pr === "me/tool#1")).toHaveLength(1);
  });
});

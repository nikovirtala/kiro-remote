import { type EventItem, Repository } from "@nikovirtala/kiro-remote-core";
import { StaleReadsDdb } from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, it } from "vitest";
import type { PullInfo } from "../src/app-client.ts";
import { handleQueueMessage } from "../src/consumer.ts";
import { extractCandidates, harvestTurn } from "../src/harvest.ts";
import { consumerConfigFromEnv } from "../src/lambda/runtime.ts";
import { coreFixture, type World, world } from "./helpers.ts";

const { events: FIXTURE_EVENTS } = coreFixture<{ events: Array<Record<string, unknown>> }>(
  "pr-url-events.synthetic.json",
);

const SESSION = "S1";

/** A loosely typed recorded event, for patching fixture fields. */
interface Rec {
  type: string;
  payload: { rawOutput: { output: string }; rawInput: { command: string } };
}

function pull(over: Partial<PullInfo> = {}): PullInfo {
  return {
    number: 7,
    state: "open",
    merged: false,
    createdAt: "2026-02-01T10:00:00Z",
    headSha: "1".repeat(40),
    headRef: "kiro/fix-typo",
    authorLogin: "kiro-agent[bot]",
    body: null,
    ...over,
  };
}

/** Write the fixture turn's events into the session's log. */
async function appendFixtureEvents(w: World, turnId = "T1") {
  for (const e of FIXTURE_EVENTS) {
    await w.repo.appendEvent(SESSION, {
      turnId: (e.turnId as string) === "T1" ? turnId : (e.turnId as string),
      ts: "2026-02-01T10:00:00.000Z",
      type: e.type as string,
      rawType: e.rawType as string,
      replay: false,
      payload: e.payload,
    });
  }
}

function harvestDeps(w: World) {
  return {
    repo: w.repo,
    github: w.deps.github,
    metrics: w.metrics,
    logger: w.deps.logger,
    now: () => w.clock.now,
    requireTrailer: false,
  };
}

const infoEvents = async (w: World) =>
  (await w.repo.queryEvents(SESSION, 0)).filter((e) => e.type === "session.info");
const payloadOf = (e: EventItem) => (e.payload as { payload: Record<string, unknown> }).payload;

describe("extractCandidates (fixture: one turn that opened a PR)", () => {
  it("finds PR URLs in tool.call, tool.update and message.chunk, not in thoughts or other fields", () => {
    const events = FIXTURE_EVENTS as unknown as EventItem[];
    expect(extractCandidates(events).map((r) => `${r.owner}/${r.repo}#${r.number}`)).toEqual([
      "octo/repo#7",
      "octo/repo#3",
      "other/thing#12",
    ]);
  });

  it("finds a URL that is split across message chunks", () => {
    const chunk = (text: string) => ({
      type: "message.chunk",
      payload: { content: { type: "text", text } },
    });
    const events = [
      chunk("Opened https://github.com/octo/re"),
      chunk("po/pull/"),
      chunk("42 for you."),
      { type: "tool.call", payload: {} },
      chunk("https://github.com/octo/repo/pull/"), // cut by a tool call: not a URL
      { type: "tool.call", payload: {} },
      chunk("9"),
    ] as unknown as EventItem[];
    expect(extractCandidates(events).map((r) => r.number)).toEqual([42]);
  });

  it("works on the shape of a REAL recorded turn (no PR was opened, so no candidates)", () => {
    const { events } = coreFixture<{ events: unknown[] }>("audit-turn-no-pr.redacted.json");
    expect(events.length).toBeGreaterThan(10);
    expect(extractCandidates(events as EventItem[])).toEqual([]);
  });

  it("finds the URL where a real tool.update carries command output (rawOutput.output)", () => {
    const { events } = coreFixture<{ events: Array<Rec> }>("audit-turn-no-pr.redacted.json");
    const update = events.find(
      (e) => e.type === "tool.update" && e.payload?.rawOutput?.output !== undefined,
    );
    expect(update).toBeTruthy();
    const patched = structuredClone(update) as Rec;
    patched.payload.rawOutput.output = "https://github.com/octo/repo/pull/77\n";
    expect(extractCandidates([patched as unknown as EventItem]).map((r) => r.number)).toEqual([77]);
    // ...and the command text of a real tool.call is scanned too.
    const call = structuredClone(events.find((e) => e.type === "tool.call")) as Rec;
    call.payload.rawInput.command = "gh pr view https://github.com/octo/repo/pull/78";
    expect(extractCandidates([call as unknown as EventItem]).map((r) => r.number)).toEqual([78]);
  });

  it("each event type alone is enough", () => {
    const only = (type: string) =>
      extractCandidates((FIXTURE_EVENTS as unknown as EventItem[]).filter((e) => e.type === type));
    expect(only("tool.update").map((r) => r.number)).toEqual([7]);
    expect(only("message.chunk").map((r) => r.number)).toEqual([7, 3, 12]);
    expect(only("tool.call").map((r) => r.number)).toEqual([]); // the command text has no URL yet
    expect(only("thought.chunk")).toEqual([]);
  });
});

describe("harvestTurn", () => {
  async function setup(sessionOver: Record<string, unknown> = {}) {
    const w = world();
    w.seedSession(SESSION, {
      repos: ["octo/repo"],
      createdAt: "2026-02-01T09:00:00.000Z",
      ...sessionOver,
    });
    await appendFixtureEvents(w);
    return w;
  }

  it("links the PR the agent opened and records every other candidate with its reason", async () => {
    const w = await setup();
    w.github.pulls.set("octo/repo#7", pull());
    w.github.pulls.set("octo/repo#3", pull({ number: 3, createdAt: "2026-01-15T10:00:00Z" })); // before the session
    const res = await harvestTurn(harvestDeps(w), {
      sessionId: SESSION,
      turnId: "T1",
      afterSeq: 0,
    });

    expect(res.linked).toEqual(["octo/repo#7"]);
    expect(res.rejected).toEqual([
      { pr: "octo/repo#3", reason: "created_before_session" },
      { pr: "other/thing#12", reason: "repo_not_in_session" },
    ]);
    expect(await w.repo.getPrLink("octo/repo#7")).toMatchObject({
      sessionId: SESSION,
      linkedBy: "harvest",
      prState: "open",
      headSha: "1".repeat(40),
    });
    expect(await w.repo.getPrLink("octo/repo#3")).toBeNull();
    // Only the link made is in the change feed, as a harvest.
    expect(
      (await w.repo.readFeed("user-sub-1", 0, 10)).events.map((e) => [e.type, e.pr, e.source]),
    ).toEqual([["link.added", "octo/repo#7", "harvest"]]);

    const info = await infoEvents(w);
    const rejected = info.filter((e) => e.rawType === "pr_link_rejected");
    expect(rejected.map((e) => [payloadOf(e).pr, payloadOf(e).reason])).toEqual([
      ["octo/repo#3", "created_before_session"],
      ["other/thing#12", "repo_not_in_session"],
    ]);
    expect(rejected.every((e) => e.turnId === "T1")).toBe(true);
    expect(info.filter((e) => e.rawType === "pr_linked")).toHaveLength(1);
    expect(w.metrics.sum("LinksCreated", { method: "harvest" })).toBe(1);
    expect(w.metrics.sum("LinksRejected")).toBe(2);
  });

  it("rejects a repo outside the session's repos[] without calling GitHub", async () => {
    const w = await setup({ repos: ["acme/other"] });
    let calls = 0;
    w.deps.github.getPull = async () => {
      calls++;
      return pull();
    };
    const res = await harvestTurn(harvestDeps(w), {
      sessionId: SESSION,
      turnId: "T1",
      afterSeq: 0,
    });
    expect(res.linked).toEqual([]);
    expect(res.rejected.map((r) => r.reason)).toEqual([
      "repo_not_in_session",
      "repo_not_in_session",
      "repo_not_in_session",
    ]);
    expect(calls).toBe(0);
  });

  it("rejects a PR that does not exist", async () => {
    const w = await setup();
    const res = await harvestTurn(harvestDeps(w), {
      sessionId: SESSION,
      turnId: "T1",
      afterSeq: 0,
    });
    expect(res.rejected).toContainEqual({ pr: "octo/repo#7", reason: "pr_not_found" });
    expect(await w.repo.getPrLink("octo/repo#7")).toBeNull();
  });

  it("rejects a PR created before the session", async () => {
    const w = await setup({ createdAt: "2026-02-01T11:00:00.000Z" });
    w.github.pulls.set("octo/repo#7", pull());
    const res = await harvestTurn(harvestDeps(w), {
      sessionId: SESSION,
      turnId: "T1",
      afterSeq: 0,
    });
    expect(res.rejected).toContainEqual({ pr: "octo/repo#7", reason: "created_before_session" });
  });

  it("rejects a PR already linked to ANOTHER session, and leaves that link alone", async () => {
    const w = await setup();
    w.github.pulls.set("octo/repo#7", pull());
    await w.repo.createLink({
      repo: "octo/repo",
      number: 7,
      sessionId: "OTHER",
      linkedBy: "trailer",
      prState: "open",
      headSha: null,
    });
    const res = await harvestTurn(harvestDeps(w), {
      sessionId: SESSION,
      turnId: "T1",
      afterSeq: 0,
    });
    expect(res.linked).toEqual([]);
    expect(res.rejected).toContainEqual({ pr: "octo/repo#7", reason: "already_linked" });
    expect((await w.repo.getPrLink("octo/repo#7"))?.sessionId).toBe("OTHER");
  });

  it("a PR already linked to THIS session is not re-linked or reported", async () => {
    const w = await setup();
    w.github.pulls.set("octo/repo#7", pull());
    await harvestTurn(harvestDeps(w), { sessionId: SESSION, turnId: "T1", afterSeq: 0 });
    const before = (await infoEvents(w)).length;
    const again = await harvestTurn(harvestDeps(w), {
      sessionId: SESSION,
      turnId: "T1",
      afterSeq: 0,
    });
    expect(again.linked).toEqual([]);
    expect(again.rejected.map((r) => r.pr)).not.toContain("octo/repo#7");
    expect((await infoEvents(w)).length).toBeGreaterThanOrEqual(before);
  });

  it("only scans the settled turn's events", async () => {
    const w = await setup();
    w.github.pulls.set("octo/repo#7", pull());
    const res = await harvestTurn(harvestDeps(w), {
      sessionId: SESSION,
      turnId: "ANOTHER-TURN",
      afterSeq: 0,
    });
    expect(res).toEqual({ linked: [], rejected: [] });
  });

  it("does nothing for a deleted session", async () => {
    const w = await setup({ status: "deleted" });
    w.github.pulls.set("octo/repo#7", pull());
    expect(
      await harvestTurn(harvestDeps(w), { sessionId: SESSION, turnId: "T1", afterSeq: 0 }),
    ).toEqual({ linked: [], rejected: [] });
  });

  it("lets a transient GitHub error propagate so the message is retried", async () => {
    const w = await setup();
    w.deps.github.getPull = async () => {
      throw new Error("503");
    };
    await expect(
      harvestTurn(harvestDeps(w), { sessionId: SESSION, turnId: "T1", afterSeq: 0 }),
    ).rejects.toThrow("503");
  });

  describe("autoClose after the post-merge turn", () => {
    async function mergedLink(w: World, number: number) {
      await w.repo.createLink({
        repo: "octo/repo",
        number,
        sessionId: SESSION,
        linkedBy: "harvest",
        prState: "merged",
        headSha: null,
      });
    }
    async function pendingItem(w: World) {
      await w.repo.putInboxItem({
        PK: `SESSION#${SESSION}`,
        SK: "INBOX#01P",
        id: "01P",
        sessionId: SESSION,
        source: "github",
        deliveryId: "d-p",
        deliveryIds: ["d-p"],
        kind: "review",
        key: "octo/repo#7",
        prompt: "[GitHub webhook] This turn was started by GitHub, not by the user: pending",
        data: null,
        createdAt: new Date(0).toISOString(),
        notBefore: new Date(0).toISOString(),
        status: "pending",
        dropReason: null,
        deliveredTurnId: null,
        autoClose: false,
        ttl: 9_999_999_999,
      });
    }
    const autoCloseMsg = {
      kind: "harvest" as const,
      sessionId: SESSION,
      turnId: "T1",
      afterSeq: 0,
      autoClose: true,
    };

    it("keeps the session when that turn opened a follow-up PR, and drains its inbox", async () => {
      const w = await setup();
      await mergedLink(w, 3); // the PR whose merge woke the session
      w.github.pulls.set("octo/repo#7", pull()); // opened in this turn (its URL is in the events)
      await pendingItem(w);
      const { handleQueueMessage } = await import("../src/consumer.ts");
      await handleQueueMessage(w.deps, autoCloseMsg);

      expect((await w.repo.getPrLink("octo/repo#7"))?.prState).toBe("open");
      expect(w.commands.commands.filter((c) => c.kind === "delete")).toEqual([]);
      expect(w.metrics.sum("AutoCloseSkipped")).toBe(1);
      expect(
        w.log.lines.some((l) => l.includes("auto_close_skipped") && l.includes("octo/repo#7")),
      ).toBe(true);
      // The drain the bridge skipped happens here.
      expect(w.commands.commands.filter((c) => c.kind === "prompt")).toHaveLength(1);
    });

    it("keeps the session when the table's reads are behind the harvest that linked the follow-up PR", async () => {
      const w = await setup();
      await mergedLink(w, 3);
      w.github.pulls.set("octo/repo#7", pull());
      // A table whose reads without ConsistentRead show it as it was when the message arrived.
      const stale = new StaleReadsDdb(w.ddb);
      stale.freeze();
      const repo = new Repository({
        ddb: stale as never,
        s3: w.s3 as never,
        tableName: "t",
        bucketName: "b",
        now: () => w.clock.now,
      });
      const { handleQueueMessage } = await import("../src/consumer.ts");
      await handleQueueMessage({ ...w.deps, repo }, autoCloseMsg);

      expect((await w.repo.getPrLink("octo/repo#7"))?.prState).toBe("open");
      expect(w.commands.commands.filter((c) => c.kind === "delete")).toEqual([]);
      expect(w.metrics.sum("AutoCloseSkipped")).toBe(1);
    });

    it("asks for the close of the turn it was decided after, and drops nothing that is pending", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"], lastTurnId: "T1" }); // no events: nothing new to harvest
      await mergedLink(w, 3);
      await pendingItem(w);
      const { handleQueueMessage } = await import("../src/consumer.ts");
      await handleQueueMessage(w.deps, autoCloseMsg);

      expect(w.commands.commands).toEqual([
        {
          kind: "delete",
          sub: "user-sub-1",
          sessionId: SESSION,
          commandId: expect.any(String),
          source: "webhook",
          afterTurnId: "T1",
        },
      ]);
      // The wakes are dropped where the close is carried out (the bridge), not where it is decided.
      expect((await w.repo.queryInbox(SESSION))[0]).toMatchObject({ status: "pending" });
      expect(w.metrics.sum("WakesDropped", { reason: "auto_closed" })).toBe(0);
      expect(w.metrics.sum("AutoClosed")).toBe(1);
    });

    it("names the turn of the message even when the record has no lastTurnId", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"] });
      await mergedLink(w, 3);
      const { handleQueueMessage } = await import("../src/consumer.ts");
      await handleQueueMessage(w.deps, autoCloseMsg);

      // A turn that starts later writes lastTurnId, and then the close no longer matches.
      expect(w.commands.commands[0]).toMatchObject({ kind: "delete", afterTurnId: "T1" });
    });

    it("names the turn of the message, not the session's last turn", async () => {
      const w = world();
      // The message is for T1; a person's turn T2 has started since, and its events are not harvested.
      w.seedSession(SESSION, { repos: ["octo/repo"], lastTurnId: "T2" });
      await mergedLink(w, 3);
      const { handleQueueMessage } = await import("../src/consumer.ts");
      await handleQueueMessage(w.deps, autoCloseMsg);

      expect(w.commands.commands[0]).toMatchObject({ kind: "delete", afterTurnId: "T1" });
    });

    it("a caller that names no turn gives a close without one", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"], lastTurnId: "T2" });
      await mergedLink(w, 3);
      const { autoCloseIfDone } = await import("../src/wake.ts");
      await autoCloseIfDone(
        {
          repo: w.repo,
          queue: w.commands,
          githubQueue: w.githubQueue,
          metrics: w.metrics,
          logger: w.deps.logger,
          now: () => w.clock.now,
        },
        SESSION,
      );

      expect(w.commands.commands[0]).not.toHaveProperty("afterTurnId");
    });

    it("a decision asked for again takes every turn since the one the close was decided after", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"], lastTurnId: "T7" });
      await mergedLink(w, 3);
      const say = (turnId: string, text: string) =>
        w.repo.appendEvent(SESSION, {
          turnId,
          ts: "2026-02-01T10:00:00.000Z",
          type: "message.chunk",
          rawType: "agent_message_chunk",
          replay: false,
          payload: { content: { text } },
        });
      const end = (turnId: string) =>
        w.repo.appendEvent(SESSION, {
          turnId,
          ts: "2026-02-01T10:00:00.000Z",
          type: "turn.completed",
          rawType: "turn_completion",
          replay: false,
          payload: {},
        });
      // T5 mentions a pull request that does not count, T6 opens PR 8, T7 (the last) opens nothing.
      await say("T5", "see https://github.com/octo/repo/pull/9");
      await end("T5");
      await say("T6", "Opened https://github.com/octo/repo/pull/8");
      await end("T6");
      await say("T7", "Done.");
      await end("T7");
      w.github.pulls.set("octo/repo#8", pull({ number: 8 }));
      w.github.pulls.set("octo/repo#9", pull({ number: 9 }));
      const { handleQueueMessage } = await import("../src/consumer.ts");

      await handleQueueMessage(w.deps, { ...autoCloseMsg, turnId: "T7", sinceTurnId: "T5" });

      expect((await w.repo.getPrLink("octo/repo#8"))?.prState).toBe("open");
      expect(await w.repo.getPrLink("octo/repo#9")).toBeNull();
      expect(w.commands.commands.filter((c) => c.kind === "delete")).toEqual([]);
      expect(w.metrics.sum("AutoCloseSkipped")).toBe(1);
    });

    /** The log helpers of the tests below: a turn's text, its end, and an info written by a harvest. */
    const logOf = (w: World) => ({
      say: (turnId: string, text: string) =>
        w.repo.appendEvent(SESSION, {
          turnId,
          ts: "2026-02-01T10:00:00.000Z",
          type: "message.chunk",
          rawType: "agent_message_chunk",
          replay: false,
          payload: { content: { text } },
        }),
      end: (turnId: string) =>
        w.repo.appendEvent(SESSION, {
          turnId,
          ts: "2026-02-01T10:00:00.000Z",
          type: "turn.completed",
          rawType: "turn_completion",
          replay: false,
          payload: {},
        }),
      info: (turnId: string, kind: string) =>
        w.repo.appendEvent(SESSION, {
          turnId,
          ts: "2026-02-01T10:00:00.000Z",
          type: "session.info",
          rawType: kind,
          replay: false,
          payload: { kind },
        }),
    });

    it("a record that the harvest of an old turn wrote after a later turn ran does not hide that turn", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"], lastTurnId: "T6" });
      await mergedLink(w, 3);
      const log = logOf(w);
      // 5-8 T5, 9-12 T6, 13 T5 pr_link_rejected: T5's own harvest ran after T6 had ended.
      await log.say("T5", "see https://github.com/other/repo/pull/1");
      await log.end("T5");
      await log.say("T6", "Opened https://github.com/octo/repo/pull/8");
      await log.end("T6");
      await log.info("T5", "pr_link_rejected");
      w.github.pulls.set("octo/repo#8", pull({ number: 8 }));
      const { handleQueueMessage } = await import("../src/consumer.ts");

      await handleQueueMessage(w.deps, { ...autoCloseMsg, turnId: "T6", sinceTurnId: "T5" });

      expect((await w.repo.getPrLink("octo/repo#8"))?.prState).toBe("open");
      expect(w.commands.commands.filter((c) => c.kind === "delete")).toEqual([]);
    });

    it("in a chain of decisions the record of one does not hide a turn from the next", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"], lastTurnId: "T8" });
      const log = logOf(w);
      await log.say("T6", "Opened https://github.com/octo/repo/pull/8");
      await log.end("T6");
      await log.say("T7", "Opened https://github.com/octo/repo/pull/9");
      await log.end("T7");
      // The late harvest of T6 recorded its link after T7 had ended.
      await log.info("T6", "pr_linked");
      await log.say("T8", "Opened https://github.com/octo/repo/pull/10");
      await log.end("T8");
      for (const n of [9, 10]) {
        w.github.pulls.set(`octo/repo#${n}`, pull({ number: n }));
      }

      await harvestTurn(harvestDeps(w), {
        sessionId: SESSION,
        turnId: "T8",
        afterSeq: 0,
        sinceTurnId: "T6",
      });

      expect((await w.repo.getPrLink("octo/repo#9"))?.prState).toBe("open");
      expect((await w.repo.getPrLink("octo/repo#10"))?.prState).toBe("open");
    });

    it("a sinceTurnId that is not in the log reads all of it", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"], lastTurnId: "T7" });
      const log = logOf(w);
      await log.say("T6", "Opened https://github.com/octo/repo/pull/8");
      await log.end("T6");
      await log.say("T7", "Done.");
      await log.end("T7");
      w.github.pulls.set("octo/repo#8", pull({ number: 8 }));

      await harvestTurn(harvestDeps(w), {
        sessionId: SESSION,
        turnId: "T7",
        afterSeq: 0,
        sinceTurnId: "T-not-there",
      });

      expect((await w.repo.getPrLink("octo/repo#8"))?.prState).toBe("open");
    });

    it("a sinceTurnId that is the message's own turn reads that turn alone, as without it", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"], lastTurnId: "T7" });
      const log = logOf(w);
      await log.say("T6", "Opened https://github.com/octo/repo/pull/8");
      await log.end("T6");
      await log.say("T7", "Opened https://github.com/octo/repo/pull/9");
      await log.end("T7");
      for (const n of [8, 9]) {
        w.github.pulls.set(`octo/repo#${n}`, pull({ number: n }));
      }

      await harvestTurn(harvestDeps(w), {
        sessionId: SESSION,
        turnId: "T7",
        afterSeq: 0,
        sinceTurnId: "T7",
      });

      expect(await w.repo.getPrLink("octo/repo#8")).toBeNull();
      expect((await w.repo.getPrLink("octo/repo#9"))?.prState).toBe("open");
    });

    it("without sinceTurnId only the turn of the message is harvested", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"], lastTurnId: "T7" });
      await w.repo.appendEvent(SESSION, {
        turnId: "T6",
        ts: "2026-02-01T10:00:00.000Z",
        type: "message.chunk",
        rawType: "agent_message_chunk",
        replay: false,
        payload: { content: { text: "Opened https://github.com/octo/repo/pull/8" } },
      });
      w.github.pulls.set("octo/repo#8", pull({ number: 8 }));
      await harvestTurn(harvestDeps(w), { sessionId: SESSION, turnId: "T7", afterSeq: 0 });

      expect(await w.repo.getPrLink("octo/repo#8")).toBeNull();
    });

    it("a session that is kept keeps its pending wakes", async () => {
      const w = await setup();
      await mergedLink(w, 3);
      w.github.pulls.set("octo/repo#7", pull());
      await pendingItem(w);
      const { handleQueueMessage } = await import("../src/consumer.ts");
      await handleQueueMessage(w.deps, autoCloseMsg);
      // The open PR keeps the session, and the drain the bridge skipped delivers the wake.
      expect(w.metrics.sum("WakesDropped", { reason: "auto_closed" })).toBe(0);
      expect((await w.repo.queryInbox(SESSION))[0]?.status).not.toBe("dropped");
    });

    it("a link of unknown state (a manual link not yet seen by a webhook) also keeps the session", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"] });
      await mergedLink(w, 3);
      await w.repo.createLink({
        repo: "octo/repo",
        number: 9,
        sessionId: SESSION,
        linkedBy: "manual",
        prState: "unknown",
        headSha: null,
      });
      const { handleQueueMessage } = await import("../src/consumer.ts");
      await handleQueueMessage(w.deps, autoCloseMsg);
      expect(w.commands.commands.filter((c) => c.kind === "delete")).toEqual([]);
    });

    it("never closes a session that has prompts queued: the close is owed, the inbox is not dropped", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"] });
      await mergedLink(w, 3); // nothing is open: without a queue this deletes the session
      await pendingItem(w);
      await w.repo.putQueuedPrompt({ sessionId: SESSION, id: "Q1", prompt: "after the merge" });
      const { handleQueueMessage } = await import("../src/consumer.ts");
      await handleQueueMessage(w.deps, autoCloseMsg);

      expect(w.commands.commands.filter((c) => c.kind === "delete")).toEqual([]);
      expect((await w.repo.getSession(SESSION))?.closeAfterQueue).toBe(true);
      // The turn the decision was made after goes with the flag.
      expect((await w.repo.getSession(SESSION))?.closeAfterTurnId).toBe("T1");
      expect((await w.repo.queryInbox(SESSION))[0]).toMatchObject({ status: "pending" });
      expect((await w.repo.getQueuedPrompt(SESSION, "Q1"))?.status).toBe("queued");
      expect(w.metrics.sum("AutoClosed")).toBe(0);
      expect(w.metrics.sum("AutoCloseSkipped")).toBe(1);
      expect(w.log.lines.some((l) => l.includes("auto_close_deferred_queue"))).toBe(true);
    });

    it("without the flag, a harvest never closes", async () => {
      const w = world();
      w.seedSession(SESSION, { repos: ["octo/repo"] });
      await mergedLink(w, 3);
      const { handleQueueMessage } = await import("../src/consumer.ts");
      await handleQueueMessage(w.deps, { ...autoCloseMsg, autoClose: undefined });
      expect(w.commands.commands).toEqual([]);
    });
  });

  it("is invoked through the queue message", async () => {
    const w = await setup();
    w.github.pulls.set("octo/repo#7", pull());
    const { handleQueueMessage } = await import("../src/consumer.ts");
    await handleQueueMessage(w.deps, {
      kind: "harvest",
      sessionId: SESSION,
      turnId: "T1",
      afterSeq: 0,
    });
    expect(await w.repo.getPrLink("octo/repo#7")).not.toBeNull();
  });
});

describe("with the trailer on, a session links only the pull request that names it", () => {
  const OWN = "SESSION-OF-W";
  const line = (id: string) => `Fixes it.\n\nKiro-Remote-Session: ${id}\n`;

  /** The turn printed the address of a pull request. */
  const appendUrl = (w: World) =>
    w.repo.appendEvent(OWN, {
      turnId: "T1",
      ts: "2026-02-01T10:00:00.000Z",
      type: "tool.update",
      rawType: "tool_call_update",
      replay: false,
      payload: { rawOutput: { output: "https://github.com/octo/repo/pull/7" } },
    });

  async function harvested(body: string | null, requireTrailer = true) {
    const w = world();
    w.seedSession(OWN, { repos: ["octo/repo"] });
    await appendUrl(w);
    w.github.pulls.set("octo/repo#7", pull({ body }));
    const result = await harvestTurn(
      { ...harvestDeps(w), requireTrailer },
      { sessionId: OWN, turnId: "T1", afterSeq: 0 },
    );
    return { result, link: await w.repo.getPrLink("octo/repo#7") };
  }

  it("links its own", async () => {
    const { link } = await harvested(line(OWN));
    expect(link).toMatchObject({ sessionId: OWN, linkedBy: "harvest" });
  });

  it.each([
    ["another session's", line("SESSION-OF-H")],
    ["one that names two sessions", line(OWN) + line("SESSION-OF-H")],
    ["one without the line", "Fixes it."],
    ["one without a body", null],
  ])("refuses %s", async (_what, body) => {
    const { result, link } = await harvested(body);
    expect(link).toBeNull();
    expect(result.rejected).toEqual([{ pr: "octo/repo#7", reason: "trailer_not_for_session" }]);
  });

  it.each([
    [undefined, true],
    ["on", true],
    ["off", false],
  ])("GITHUB_PR_TRAILER=%s requires the line: %s", (value, required) => {
    const env = value === undefined ? {} : { GITHUB_PR_TRAILER: value };
    expect(consumerConfigFromEnv(env).requireTrailer).toBe(required);
  });

  it("a harvest from the queue goes by the setting", async () => {
    const w = world({ requireTrailer: true });
    w.seedSession(OWN, { repos: ["octo/repo"] });
    await appendUrl(w);
    w.github.pulls.set("octo/repo#7", pull({ body: line("SESSION-OF-H") }));
    const harvest = { kind: "harvest", sessionId: OWN, turnId: "T1", afterSeq: 0 } as const;
    await handleQueueMessage(w.deps, harvest);
    expect(await w.repo.getPrLink("octo/repo#7")).toBeNull();
    w.github.pulls.set("octo/repo#7", pull({ body: line(OWN) }));
    await handleQueueMessage(w.deps, harvest);
    expect(await w.repo.getPrLink("octo/repo#7")).toMatchObject({ sessionId: OWN });
  });

  it("with the trailer off there is no line to go by", async () => {
    const { link } = await harvested(null, false);
    expect(link).toMatchObject({ sessionId: OWN });
  });
});

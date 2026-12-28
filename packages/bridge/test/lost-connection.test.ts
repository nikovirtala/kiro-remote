/**
 * The turn that read `running` for six hours after Kiro had finished it (session 01MAW7R5GE..., 27
 * December 2026), reproduced with the fake ACP agent as the engine over the real Repository.
 *
 * Turn 2 broke at "The connection to the cloud session was lost before the turn finished" and the
 * bridge ended it as failed, while Kiro went on with it for another hour. The queued prompt that
 * came next was sent into a turn that Kiro still ran. Followed as a detached turn, the lost turn
 * keeps the session `running`, the queued prompt waits on the queue and runs after the lost turn
 * has ended, as a turn of its own at its own place.
 */

import { describe, expect, test } from "vitest";
import { CATCH_UP_MAX_AGE_MS } from "../src/catch-up.ts";
import { KIRO_CONNECTION_LOST_MESSAGE } from "../src/kas-engine.ts";
import { echoed } from "./fake-agent-spawn.ts";
import { until } from "./mark-world.ts";
import { ev, prompt, SID, wire } from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD_ID = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";
const WORK_A = "WORK OF TURN TWO";
const WORK_B = "AND ITS END";
const ANSWER_3 = "ANSWER OF TURN THREE";

const notify = (params: Record<string, unknown>) => ({
  kind: "notify",
  method: "session/update",
  params,
});
const info = (kind: string, extra: Record<string, unknown> = {}) =>
  notify({ sessionUpdate: "session_info_update", _meta: { kiro: { kind } }, ...extra });
const chunk = (text: string) =>
  notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const completion = () => info("turn_completion", { status: "end_turn" });
const turn1 = [info("turn_start"), chunk("answer one"), completion(), info("turn_end")];
const turn2Running = [info("turn_start"), chunk(WORK_A)];
const turn2Done = [...turn2Running, chunk(WORK_B), completion(), info("turn_end")];

const LAUNCH = {
  initialize: initResult(),
  newSessionId: CLOUD_ID,
  onPrompt: { messages: turn1, response: { stopReason: "end_turn" } },
};
/** The follow-up turn 2, which the engine's connection loses ten minutes in. */
const lostConnection = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: turn1 },
  onPrompt: {
    messages: turn2Running,
    error: { code: -32603, message: `${KIRO_CONNECTION_LOST_MESSAGE} Please try again.` },
  },
};
/** The same turn, which stops with an error that says nothing about Kiro's turn. */
const otherError = {
  ...lostConnection,
  onPrompt: { messages: turn2Running, error: { code: -32603, message: "Internal error" } },
};
/** What a catch-up loads while Kiro still works on turn 2, and when it has finished. */
const loadWhileRunning = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: [...turn1, ...turn2Running] },
};
const loadFinished = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: [...turn1, ...turn2Done] },
};
/** A turn 3 that Kiro runs after turn 2, for a prompt that Kiro took as a turn of its own. */
const followUp = {
  initialize: initResult(),
  onLoad: { replayBeforeResponse: true, messages: [...turn1, ...turn2Done] },
  onPrompt: {
    messages: [info("turn_start"), chunk(ANSWER_3), completion(), info("turn_end")],
    response: { stopReason: "end_turn" },
  },
};

type World = Awaited<ReturnType<typeof wire>>;

const eventsOf = async (w: World, turnId: string) =>
  (await w.repo.queryEvents(SID, 0, { limit: 1000 })).filter((e) => e.turnId === turnId);
const text = async (w: World, turnId: string) =>
  (await eventsOf(w, turnId))
    .filter((e) => e.type === "message.chunk" && e.replay !== true)
    .map((e) => (e.payload as { content?: { text?: string } }).content?.text ?? "")
    .join("");
const endsOf = async (w: World, turnId: string) =>
  (await eventsOf(w, turnId))
    .filter((e) => /^turn\.(failed|completed)$/.test(e.type))
    .map((e) => `${e.type}:${e.rawType}`);
const sendT = (w: World, id: string, whenBusy: "steer" | "queue") =>
  w.consumer.handleEvent(ev(prompt(id, whenBusy), `m-${id}`), { remainingTimeMs: () => 300 });

async function afterTurn1(scenarios: unknown[]): Promise<World> {
  const w = await wire([LAUNCH, ...scenarios]);
  await w.send({
    kind: "launch",
    sub: "user-sub-1",
    sessionId: SID,
    commandId: "c-launch",
    prompt: "first",
    repos: ["octo/repo"],
  });
  expect(await w.repo.getSession(SID)).toMatchObject({ status: "idle" });
  return w;
}

describe("a turn lost by the connection", () => {
  test("is followed to the end of the turn Kiro goes on with, and the queued prompt runs after it", async () => {
    const w = await afterTurn1([lostConnection, loadWhileRunning, loadFinished, followUp]);

    await sendT(w, "T2", "steer");
    // Not failed: Kiro's turn runs on. The session keeps the turn and a catch-up follows it.
    expect(await w.repo.getSession(SID)).toMatchObject({ status: "running", activeTurnId: "T2" });
    expect(await endsOf(w, "T2")).toEqual([]);
    expect(w.scheduler.scheduled).toHaveLength(1);
    expect(w.scheduler.scheduled[0]).toMatchObject({ turnId: "T2", turnOrdinal: 2 });
    expect(
      w.logLines
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.message === "turn_detached"),
    ).toMatchObject([{ turnId: "T2", reason: "connection_lost" }]);

    // The prompt that comes next waits on the queue, as behind any running turn.
    await sendT(w, "T3", "queue");
    expect(await w.repo.getSession(SID)).toMatchObject({ status: "running", activeTurnId: "T2" });

    // Round 1: Kiro has not finished. Round 2: it has, and the turn ends with its own answer.
    const msg = w.scheduler.scheduled[0];
    expect((await w.consumer.catchUpOnce(msg)).state).toBe("pending");
    expect((await w.consumer.catchUpOnce(msg)).state).toBe("completed");
    expect(await endsOf(w, "T2")).toEqual(["turn.completed:session_info_update"]);
    expect(await text(w, "T2")).toBe(WORK_A + WORK_B);

    // Turn 3 starts from the queue and has its own answer, and none of turn 2's.
    await w.pump();
    expect(await w.repo.getTurn(SID, "T3")).toMatchObject({
      status: "completed",
      sendState: "sending",
      turnOrdinal: 3,
    });
    expect(await text(w, "T3")).toBe(ANSWER_3);
    expect(await w.repo.getSession(SID)).toMatchObject({ status: "idle", activeTurnId: null });
  });

  test("a connection that broke on a turn Kiro does not finish waits for the limit, as any detached turn", async () => {
    const w = await afterTurn1([lostConnection, loadWhileRunning]);
    await sendT(w, "T2", "steer");
    const msg = w.scheduler.scheduled[0];
    for (let i = 0; i < 3; i++) {
      expect((await w.consumer.catchUpOnce(msg)).state).toBe("pending");
    }
    expect(await endsOf(w, "T2")).toEqual([]);
    expect(
      (
        await w.consumer.catchUpOnce({
          ...msg,
          detachedAt: msg.detachedAt - CATCH_UP_MAX_AGE_MS - 1,
        })
      ).state,
    ).toBe("expired");
    expect(await endsOf(w, "T2")).toEqual(["turn.failed:catch_up_expired"]);
  });

  test("the two kinds of error side by side: a lost connection is followed, any other error fails the turn at once", async () => {
    const cases = [
      ["the connection was lost", lostConnection, true],
      ["an internal error", otherError, false],
      [
        "a message that only mentions the connection",
        {
          ...lostConnection,
          onPrompt: {
            messages: turn2Running,
            error: { code: -32603, message: `Retry: ${KIRO_CONNECTION_LOST_MESSAGE}` },
          },
        },
        false,
      ],
    ] as const;
    for (const [what, scenario, followed] of cases) {
      const w = await afterTurn1([scenario]);
      await sendT(w, "T2", "steer");
      const ended = await endsOf(w, "T2");
      const session = await w.repo.getSession(SID);
      if (followed) {
        expect([what, ended, w.scheduler.scheduled.length]).toEqual([what, [], 1]);
        expect(session).toMatchObject({ status: "running", activeTurnId: "T2" });
      } else {
        expect([what, ended, w.scheduler.scheduled.length]).toEqual([
          what,
          ["turn.failed:turn_failed"],
          0,
        ]);
        expect(session).toMatchObject({ status: "idle", activeTurnId: null });
      }
    }
  });

  test("in a session marked for deletion the mark is looked for and no catch-up starts", async () => {
    const slow = { ...lostConnection, promptDelayMs: 400 };
    const w = await afterTurn1([slow]);
    const prompts = echoed(w.logLines, "fakeAgentPromptCalled").length;
    const running = sendT(w, "T2", "steer");
    // The prompt is with Kiro (the mark of the start is behind us); the mark lands before the error.
    await until(
      () => echoed(w.logLines, "fakeAgentPromptCalled").length > prompts,
      "the prompt to reach Kiro",
    );
    expect((await w.repo.markDeleteRequested(SID)).deleteRequestedAt).not.toBeNull();
    await running;
    expect(w.scheduler.scheduled).toHaveLength(0);
    // The worker stops for the mark, as for any turn: the delete command ends the turn.
    expect(w.logLines.map((l) => JSON.parse(l).message)).toContain(
      "worker_stopped_for_delete_mark",
    );
    expect(await endsOf(w, "T2")).toEqual([]);
    expect(await w.repo.getSession(SID)).toMatchObject({ activeTurnId: "T2" });
  });
});

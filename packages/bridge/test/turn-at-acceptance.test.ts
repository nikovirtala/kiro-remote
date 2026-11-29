/**
 * The bridge's side of keeping every prompt the API accepts on the session's prompt queue (ADR
 * "Keep every prompt the API accepts on the session's prompt queue"): a launch's first turn runs
 * under the id the API minted, and a `steer` or `reject` the API claimed for an idle session ends
 * with a record whether its turn starts or not. The fake ACP agent is the engine and the real
 * Repository runs over the in-memory DynamoDB.
 */

import type { Command } from "@nikovirtala/kiro-remote-core";
import { describe, expect, test } from "vitest";
import {
  DETACHED_DONE,
  detachedFirstTurn,
  FOLLOW_UP,
  LAUNCH,
  LAUNCH_NEVER_ENDS,
  launch,
  prompt,
  SID,
  SUB,
  wire,
} from "./queue-harness.ts";

type W = Awaited<ReturnType<typeof wire>>;

const feedOf = async (w: W) => (await w.repo.readFeed(SUB, 0, 100)).events;

/** A launch the way the API sends it now: the first turn's id, its prompt stored claimed. */
async function acceptedLaunch(w: W, turnId = "T0"): Promise<Command> {
  await w.repo.putQueuedPrompt({
    sessionId: SID,
    id: turnId,
    prompt: "first",
    sentAs: "launch",
    claimed: true,
  });
  return { ...launch(), turnId } as Command;
}

/** A steer or reject the API accepted for an idle session: stored claimed, sent `queued`. */
async function acceptedPrompt(
  w: W,
  turnId: string,
  whenBusy: "steer" | "reject",
): Promise<Command> {
  await w.repo.putQueuedPrompt({
    sessionId: SID,
    id: turnId,
    prompt: `prompt ${turnId}`,
    sentAs: whenBusy,
    claimed: true,
  });
  return { ...prompt(turnId, whenBusy), queued: true } as Command;
}

describe("a launch's first turn", () => {
  test("runs under the turn id the API minted, and the queue entry says it started", async () => {
    const w = await wire([LAUNCH]);
    await w.send(await acceptedLaunch(w));
    expect(await w.repo.getTurn(SID, "T0")).toMatchObject({
      status: "completed",
      prompt: "first",
      trigger: { source: "user" },
    });
    expect(await w.repo.getQueuedPrompt(SID, "T0")).toMatchObject({ status: "started" });
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
  });

  test("a launch command from before the API minted the id still gets one", async () => {
    const w = await wire([LAUNCH]);
    await w.send(launch());
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
    expect(await w.repo.listQueuedPrompts(SID)).toEqual([]);
  });

  test("a sandbox that never provisions fails the first turn with session_failed, said as a launch", async () => {
    const w = await wire([{ initialize: LAUNCH.initialize, emptyNewSessionId: true }]);
    await w.send(await acceptedLaunch(w));
    expect((await w.repo.getSession(SID))?.status).toBe("failed");
    expect(await w.repo.getQueuedPrompt(SID, "T0")).toMatchObject({
      status: "failed",
      failReason: "session_failed",
    });
    expect((await feedOf(w)).map((e) => [e.type, e.payload])).toEqual([
      ["prompt.failed", { turnId: "T0", launch: true, reason: "session_failed" }],
    ]);
    const failed = (await w.repo.queryEvents(SID, 0)).filter(
      (e) => e.rawType === "queued_prompt_failed",
    );
    expect(failed).toMatchObject([{ turnId: "T0" }]);
  });

  test("a redelivered launch starts nothing more", async () => {
    const w = await wire([LAUNCH, FOLLOW_UP]);
    const command = await acceptedLaunch(w);
    await w.send(command, "first");
    await w.send(command, "redelivery");
    expect(await w.repo.getQueuedPrompt(SID, "T0")).toMatchObject({ status: "started" });
    expect(w.commands.commands.filter((c) => c.kind === "prompt")).toEqual([]);
  });
});

describe("a steer or reject the API claimed for an idle session", () => {
  for (const whenBusy of ["steer", "reject"] as const) {
    test(`${whenBusy}: an idle session starts it under its turn id`, async () => {
      const w = await wire([LAUNCH, FOLLOW_UP]);
      await w.send(launch());
      await w.send(await acceptedPrompt(w, "T1", whenBusy));
      expect(await w.repo.getTurn(SID, "T1")).toMatchObject({ status: "completed" });
      expect(await w.repo.getQueuedPrompt(SID, "T1")).toMatchObject({ status: "started" });
    });
  }

  test("steer: a session that turned busy keeps it on the queue, and it runs after the turn", async () => {
    const w = await wire([LAUNCH_NEVER_ENDS, DETACHED_DONE, FOLLOW_UP]);
    await detachedFirstTurn(w);
    await w.send(await acceptedPrompt(w, "T1", "steer"));
    expect(await w.repo.getQueuedPrompt(SID, "T1")).toMatchObject({ status: "queued" });
    expect(await w.repo.getTurn(SID, "T1")).toBeNull();
    expect(await feedOf(w)).toEqual([]);
  });

  test("reject: a session that turned busy fails it with session_busy, where the caller sees it", async () => {
    const w = await wire([LAUNCH_NEVER_ENDS, DETACHED_DONE, FOLLOW_UP]);
    await detachedFirstTurn(w);
    await w.send(await acceptedPrompt(w, "T1", "reject"));
    expect(await w.repo.getQueuedPrompt(SID, "T1")).toMatchObject({
      status: "failed",
      failReason: "session_busy",
    });
    expect(await w.repo.getTurn(SID, "T1")).toBeNull();
    expect((await feedOf(w)).map((e) => [e.type, e.source, e.payload])).toEqual([
      ["prompt.failed", "bridge", { turnId: "T1", whenBusy: "reject", reason: "session_busy" }],
    ]);
    const failed = (await w.repo.queryEvents(SID, 0)).filter(
      (e) => e.rawType === "queued_prompt_failed",
    );
    expect(failed).toMatchObject([
      { turnId: "T1", payload: { payload: { whenBusy: "reject", reason: "session_busy" } } },
    ]);
  });
});

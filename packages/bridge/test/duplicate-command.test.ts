/**
 * What the API's retry of a call that died relies on: the same command sent a second time, after
 * the command queue's five minutes of content deduplication, starts nothing. The queue sees it as a
 * new message; the consumer must drop it from what is durable (the session row, the queued prompt
 * row), also when its in-memory state is gone (a fresh Lambda container).
 */

import type { Command } from "@nikovirtala/kiro-remote-core";
import { describe, expect, test } from "vitest";
import { FOLLOW_UP, LAUNCH, launch, prompt, SID, wire } from "./queue-harness.ts";

type W = Awaited<ReturnType<typeof wire>>;

/** A new Lambda container: nothing in memory, everything durable. */
function freshContainer(w: W): void {
  (w.consumer as unknown as { runtimes: Map<string, unknown> }).runtimes.clear();
}

const engines = (w: W) => w.specs.length;

describe("a command the queue delivers again after its deduplication window", () => {
  test("launch: the session row says it was launched, so no second engine starts", async () => {
    const w = await wire([LAUNCH, LAUNCH]);
    await w.repo.putQueuedPrompt({
      sessionId: SID,
      id: "T0",
      prompt: "first",
      sentAs: "launch",
      claimed: true,
    });
    const command = { ...launch(), turnId: "T0" } as Command;
    await w.send(command, "first");
    const after = engines(w);
    expect(after).toBeGreaterThan(0);

    freshContainer(w);
    await w.send(command, "again, ten minutes later");
    expect(engines(w)).toBe(after);
    expect(await w.repo.getQueuedPrompt(SID, "T0")).toMatchObject({ status: "started" });
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
  });

  for (const whenBusy of ["steer", "reject"] as const) {
    test(`${whenBusy} to an idle session: the queued prompt row says it started, so no second turn runs`, async () => {
      const w = await wire([LAUNCH, FOLLOW_UP, FOLLOW_UP]);
      await w.send(launch());
      await w.repo.putQueuedPrompt({
        sessionId: SID,
        id: "T1",
        prompt: "prompt T1",
        sentAs: whenBusy,
        claimed: true,
      });
      const command = { ...prompt("T1", whenBusy), queued: true } as Command;
      await w.send(command, "first");
      expect(await w.repo.getTurn(SID, "T1")).toMatchObject({ status: "completed" });
      const after = engines(w);

      freshContainer(w);
      await w.send(command, "again, ten minutes later");
      expect(engines(w)).toBe(after);
      expect(await w.repo.getQueuedPrompt(SID, "T1")).toMatchObject({ status: "started" });
      expect(
        (await w.repo.queryEvents(SID, 0)).filter(
          (e) => e.turnId === "T1" && e.type === "turn.failed",
        ),
      ).toEqual([]);
    });
  }

  test("queue: the prompt is on the queue once, and a second command finds nothing to start", async () => {
    const w = await wire([LAUNCH, FOLLOW_UP, FOLLOW_UP]);
    await w.send(launch());
    await w.repo.putQueuedPrompt({
      sessionId: SID,
      id: "T2",
      prompt: "prompt T2",
      sentAs: "queue",
    });
    const command = prompt("T2", "queue");
    await w.send(command, "first");
    await w.pump();
    expect(await w.repo.getTurn(SID, "T2")).toMatchObject({ status: "completed" });
    const after = engines(w);

    freshContainer(w);
    const sent = w.commands.commands.length;
    await w.send(command, "again, ten minutes later");
    await w.pump();
    expect(w.commands.commands).toHaveLength(sent);
    expect(engines(w)).toBe(after);
    expect((await w.repo.listQueuedPrompts(SID)).map((q) => [q.id, q.status])).toEqual([
      ["T2", "started"],
    ]);
  });
});

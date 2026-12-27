/**
 * Task 1.3 changes nothing for a session without the mark: a launch, a queued prompt and a wake
 * ask Kiro the same things in the same order, and write the same rows in the same order, as they
 * did before. What is new is the reads of the mark: one before `session/new` or `session/load`, and
 * one before the prompt, and nothing else. The expected lists were taken from `main` before this
 * change (the commit that task 1.3 is based on) by running this file there; the write of the turn's
 * `sendState` is the one line that a later change added to each (see `BASELINE`).
 */

import type { Command } from "@nikovirtala/kiro-remote-core";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type Backend, backends, kiroCalls, metaRead, worldOn } from "./mark-world.ts";
import { FOLLOW_UP, LAUNCH, launch, prompt } from "./queue-harness.ts";

/** A command the worker sent to the table, without the ids that change from run to run. */
function shape(c: { name: string; input: Record<string, unknown> }): string {
  const key = (c.input.Key ?? c.input.Item ?? {}) as { SK?: string };
  const sk = String(key.SK ?? "").replace(/#.*/, "#");
  return c.name === "UpdateCommand"
    ? `${c.name} ${sk} ${String(c.input.UpdateExpression)}`
    : `${c.name} ${sk}`;
}

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(`a session without the mark, on the ${name}`, () => {
    const b: Backend = make();
    const world = worldOn(b);
    beforeAll(async () => {
      await b.setup?.();
    });
    afterAll(async () => {
      await b.teardown?.();
    });

    async function observe(command: "launch" | "queued prompt" | "wake") {
      const w = await world(
        [command === "launch" ? LAUNCH : FOLLOW_UP],
        command === "launch" ? {} : { status: "idle", kiroSessionId: "sess_1" },
      );
      let send: Command;
      if (command === "launch") {
        send = launch();
      } else if (command === "queued prompt") {
        send = { ...prompt("T1", "queue"), queued: true };
        await b.repo.putQueuedPrompt({
          sessionId: w.id,
          id: "T1",
          prompt: "x",
          sentAs: "queue",
          claimed: true,
        });
      } else {
        send = {
          ...prompt("T1", "reject"),
          trigger: { source: "github" as const, deliveryIds: ["d"] },
        };
      }
      const from = b.client.log.length;
      await w.send(send);
      const sent = b.client.log.slice(from);
      return {
        calls: kiroCalls(w.logLines),
        writes: sent.filter((c) => c.name !== "GetCommand" && c.name !== "QueryCommand").map(shape),
        reads: sent.filter((c) => metaRead(c.name, c.input)).length,
      };
    }

    test.each(["launch", "queued prompt", "wake"] as const)("%s", async (kind) => {
      const seen = await observe(kind);
      if (process.env.CAPTURE_BASELINE) {
        console.log(`BASELINE ${name} ${kind} ${JSON.stringify(seen)}`);
        return;
      }
      // Two reads are new: the one before `session/new` or `session/load`, and the one before the prompt.
      expect({ ...seen, reads: seen.reads - 2 }).toEqual(BASELINE[kind]);
    });
  });
}

/**
 * What `main` did, for each kind of turn: what Kiro was asked, what was written, and how many reads
 * of META there were. The one write that the change of `fix/turn-never-sent` adds is in each list:
 * `UpdateCommand TURN# SET sendState`, a conditional write of the turn's row right before the
 * prompt, which is the whole cost of the mark in writes (reads are as on `main`).
 */
const BASELINE: Record<string, { calls: string[]; writes: string[]; reads: number }> = {
  launch: {
    calls: ["initialize", "session/new", "session/prompt"],
    writes: [
      "UpdateCommand META SET #version = #version + :one, updatedAt = :updatedAt, GSI1SK = :updatedAt, #status = :status, #activeTurnId = :activeTurnId, #kiroSessionId = :kiroSessionId, #model = :model, #mode = :mode, #effort = :effort, #lastTurnId = :lastTurnId",
      "PutCommand TURN#",
      "UpdateCommand TURN# SET sendState = :sending, turnOrdinal = :ordinal, sendingAt = :at",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET #version = #version + :one, updatedAt = :updatedAt, GSI1SK = :updatedAt, #status = :status, #activeTurnId = :activeTurnId, #kiroSessionId = :kiroSessionId",
      "UpdateCommand TURN# SET #status = :status, stopReason = :stopReason, endedAt = :endedAt",
    ],
    // 8 on `main`. The read of the session behind `session/new` is gone: the first write takes the
    // launch's settings from the item that it reads anyway (fix/turn-never-sent).
    reads: 7,
  },
  "queued prompt": {
    calls: ["initialize", "session/load", "session/prompt"],
    writes: [
      "UpdateCommand META SET #version = #version + :one, updatedAt = :updatedAt, GSI1SK = :updatedAt, #status = :status, #activeTurnId = :activeTurnId, #kiroSessionId = :kiroSessionId, #lastTurnId = :lastTurnId",
      "PutCommand TURN#",
      "UpdateCommand QPROMPT# SET #status = :status",
      "UpdateCommand TURN# SET sendState = :sending, turnOrdinal = :ordinal, sendingAt = :at",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET #version = #version + :one, updatedAt = :updatedAt, GSI1SK = :updatedAt, #status = :status, #activeTurnId = :activeTurnId, #kiroSessionId = :kiroSessionId",
      "UpdateCommand TURN# SET #status = :status, stopReason = :stopReason, endedAt = :endedAt",
    ],
    reads: 6,
  },
  wake: {
    calls: ["initialize", "session/load", "session/prompt"],
    writes: [
      "UpdateCommand META SET #version = #version + :one, updatedAt = :updatedAt, GSI1SK = :updatedAt, #status = :status, #activeTurnId = :activeTurnId, #kiroSessionId = :kiroSessionId, #lastTurnId = :lastTurnId",
      "PutCommand TURN#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand TURN# SET sendState = :sending, turnOrdinal = :ordinal, sendingAt = :at",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET eventSeq = eventSeq + :one",
      "PutCommand EVT#",
      "UpdateCommand META SET #version = #version + :one, updatedAt = :updatedAt, GSI1SK = :updatedAt, #status = :status, #activeTurnId = :activeTurnId, #kiroSessionId = :kiroSessionId",
      "UpdateCommand TURN# SET #status = :status, stopReason = :stopReason, endedAt = :endedAt",
    ],
    reads: 6,
  },
};

/**
 * The check that every test of a marked session ends with ({@link worldOn}'s `endsAgree`): the
 * row of each turn and its log agree and say one end. It takes the turns from the log and from the
 * session's `lastTurnId`, `activeTurnId` and `deletedTurnId`, a deleted session has no turn that
 * has not ended, and a test that is let off the agreement says what its log holds instead.
 */

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type Backend, backends, worldOn } from "./mark-world.ts";
import { LAUNCH } from "./queue-harness.ts";

for (const [name, make, enabled] of backends) {
  describe.skipIf(!enabled)(`the check on the end of a turn, on the ${name}`, () => {
    const b: Backend = make();
    const world = worldOn(b);

    beforeAll(async () => {
      await b.setup?.();
    });
    afterAll(async () => {
      await b.teardown?.();
    });

    /** A turn row as it is, also in a deleted session (`putTurn` would end it there). */
    const row = (id: string, turnId: string, status: "running" | "completed" | "failed") =>
      b.put({
        PK: `SESSION#${id}`,
        SK: `TURN#${turnId}`,
        id: turnId,
        sessionId: id,
        prompt: "do it",
        status,
        stopReason: null,
        startedAt: new Date(b.clock.t).toISOString(),
        endedAt: null,
        metering: null,
        trigger: { source: "user", deliveryIds: [] },
      });
    const event = (id: string, turnId: string, type: string, rawType: string) =>
      b.repo.appendEvent(id, {
        turnId,
        ts: new Date(b.clock.t).toISOString(),
        type,
        rawType,
        replay: false,
        payload: { type },
      } as never);

    test("a completed turn with no event at all does not pass, whichever field of the session names it", async () => {
      for (const field of ["lastTurnId", "activeTurnId", "deletedTurnId"] as const) {
        const w = await world([LAUNCH], { status: "idle", [field]: "T9" });
        await row(w.id, "T9", "completed");
        await expect(world.endsAgree()).rejects.toThrow(/T9 of .*completed.*\[\]/);
      }
    });

    test("a failed turn with no event does not pass either", async () => {
      const w = await world([LAUNCH], { status: "idle", lastTurnId: "T9" });
      await row(w.id, "T9", "failed");
      await expect(world.endsAgree()).rejects.toThrow(/T9 of .*failed/);
    });

    test("a deleted session whose turn row still says running does not pass", async () => {
      const w = await world([LAUNCH], { status: "deleted", deletedTurnId: "T9" });
      await row(w.id, "T9", "running");
      await expect(world.endsAgree()).rejects.toThrow(
        /session is deleted and its row says running/,
      );
    });

    test("a turn that runs in a session that is not deleted has no end, and passes", async () => {
      const w = await world([LAUNCH], { status: "running", activeTurnId: "T9", lastTurnId: "T9" });
      await row(w.id, "T9", "running");
      await expect(world.endsAgree()).resolves.toBeUndefined();
      expect(w.id).toBeTruthy();
    });

    test("a turn whose row and log say the same end passes, and a turn with no row has at most one", async () => {
      const w = await world([LAUNCH], { status: "idle", lastTurnId: "T9" });
      await row(w.id, "T9", "completed");
      await event(w.id, "T9", "turn.completed", "turn_completion");
      await event(w.id, "T8", "turn.failed", "session_deleted");
      await expect(world.endsAgree()).resolves.toBeUndefined();

      const twice = await world([LAUNCH], { status: "idle" });
      await event(twice.id, "T8", "turn.failed", "session_deleted");
      await event(twice.id, "T8", "turn.failed", "session_deleted");
      await expect(world.endsAgree()).rejects.toThrow(/T8/);
    });

    test("an exemption has to say what the log holds, and the log has to hold it", async () => {
      const silent = await world([LAUNCH], { status: "idle", lastTurnId: "T9" });
      silent.exempt = { reason: "a known fault", ends: {} };
      await expect(world.endsAgree()).rejects.toThrow(/says nothing about its log/);

      const wrong = await world([LAUNCH], { status: "idle", lastTurnId: "T9" });
      await row(wrong.id, "T9", "completed");
      await event(wrong.id, "T9", "turn.completed", "turn_completion");
      await event(wrong.id, "T9", "turn.failed", "session_deleted");
      wrong.exempt = {
        reason: "a known fault",
        ends: { T9: [["turn.completed", "turn_completion"]] },
      };
      await expect(world.endsAgree()).rejects.toThrow(/its log holds .*session_deleted/);

      const right = await world([LAUNCH], { status: "idle", lastTurnId: "T9" });
      await row(right.id, "T9", "completed");
      await event(right.id, "T9", "turn.completed", "turn_completion");
      await event(right.id, "T9", "turn.failed", "session_deleted");
      right.exempt = {
        reason: "a known fault",
        ends: {
          T9: [
            ["turn.completed", "turn_completion"],
            ["turn.failed", "session_deleted"],
          ],
        },
      };
      await expect(world.endsAgree()).resolves.toBeUndefined();
    });

    test("an exemption does not let a deleted session keep a turn that has not ended", async () => {
      const w = await world([LAUNCH], { status: "deleted", deletedTurnId: "T9" });
      await row(w.id, "T9", "running");
      w.exempt = { reason: "a known fault", ends: { T9: [] } };
      await expect(world.endsAgree()).rejects.toThrow(
        /session is deleted and its row says running/,
      );
    });
  });
}

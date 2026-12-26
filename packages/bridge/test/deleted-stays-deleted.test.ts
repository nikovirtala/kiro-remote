/**
 * A session that is deleted stays deleted, whatever finishes after it (issue kc7awnne).
 *
 * Each test puts a worker at the point where it has read the session and is about to write, and
 * lets a delete from another worker (its own runtimes, the same table) land there. What the late
 * worker writes next must not undo the delete: the session reads `deleted`, the turn keeps its
 * first ending, nothing is put on the command or GitHub queue, the event log has one ending for the
 * turn, the login's count of active sessions is right, and the log holds one info line.
 */

import type { Command } from "@nikovirtala/kiro-remote-core";
import { describe, expect, test } from "vitest";
import { KiroKeyUnavailableError } from "../src/kiro-keys.ts";
import { echoed } from "./fake-agent-spawn.ts";
import {
  DETACHED_DONE,
  ev,
  FOLLOW_UP,
  LAUNCH,
  LAUNCH_NEVER_ENDS,
  launch,
  prompt,
  SID,
  SUB,
  wire,
} from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD_ID = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";
const GONE = {
  initialize: initResult(),
  onLoad: { error: { code: -32000, message: `Session '${CLOUD_ID}' not found` } },
};
const HICCUP = {
  initialize: initResult(),
  onLoad: { error: { code: -32603, message: "Internal error" } },
};
/** The engine of the worker that deletes: it only has to answer session/delete. */
const DELETER = [{ initialize: initResult() }];
const DELETE: Command = {
  kind: "delete",
  sub: SUB,
  sessionId: SID,
  commandId: "c-delete",
  source: "rest",
};
const ACTIVE = new Set(["provisioning", "running", "idle", "awaiting_permission"]);

type World = Awaited<ReturnType<typeof wire>>;
type Input = Record<string, unknown>;
type When = (name: string, input: Input) => boolean;

/** The write of META that sets the session's status to `status`. */
const metaStatusWrite =
  (status: string): When =>
  (name, input) =>
    name === "UpdateCommand" &&
    (input.Key as { SK?: string }).SK === "META" &&
    (input.ExpressionAttributeValues as Input | undefined)?.[":status"] === status;

/** The first command after a TURN# row was written. */
const afterTurnRow = (): When => {
  let seen = false;
  return (name, input) => {
    if (seen) {
      return true;
    }
    const items =
      name === "TransactWriteCommand"
        ? (input.TransactItems as Array<{ Put?: { Item?: Input } }>).map((o) => o.Put?.Item)
        : [input.Item as Input | undefined];
    seen = items.some((i) => String(i?.SK ?? "").startsWith("TURN#"));
    return false;
  };
};

/** What was there before the late worker started, to tell what it added. */
function mark(w: World) {
  return {
    commands: w.commands.commands.length,
    github: w.githubQueue.sent.length,
    metrics: w.metrics.data.length,
    logs: w.logLines.length,
  };
}
type Mark = ReturnType<typeof mark>;

const logsSince = (w: World, m: Mark) =>
  w.logLines
    .slice(m.logs)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.message !== "acp_stderr");

async function activeSessions(w: World): Promise<number> {
  const listed = await w.repo.listSessionsByUser(SUB, { limit: 100 });
  return listed.items.filter((s) => ACTIVE.has(s.status)).length;
}

async function endingsOf(w: World, turnId: string) {
  const events = await w.repo.queryEvents(SID, 0, { limit: 500 });
  return events.filter(
    (e) => e.turnId === turnId && (e.type === "turn.failed" || e.type === "turn.completed"),
  );
}

/** What every late finish leaves: the session deleted and nothing started, sent or counted. */
async function expectStillDeleted(w: World, m: Mark) {
  const s = await w.repo.getSession(SID);
  expect(s?.status).toBe("deleted");
  expect(s?.activeTurnId).toBeNull();
  expect(await activeSessions(w)).toBe(0);
  expect(w.commands.commands.length).toBe(m.commands);
  expect(w.githubQueue.sent.length).toBe(m.github);
}

/** The late worker is quiet: no error, no metric that says a turn failed or completed. */
function expectQuiet(w: World, m: Mark) {
  // The transport logs every engine it stops (SIGTERM) as an error: that is not the worker's.
  const lines = logsSince(w, m).filter((l) => l.message !== "acp_child_exit");
  expect(lines.filter((l) => String(l.level).toUpperCase() === "ERROR")).toEqual([]);
  expect(lines.map((l) => l.message)).not.toContain("illegal_transition");
  expect(lines.map((l) => l.message)).not.toContain("cloud_turn_failed");
  const added = w.metrics.data.slice(m.metrics).map((d) => d.name);
  for (const name of [
    "CloudTurnFailed",
    "CloudLaunchFailed",
    "CatchUpCompleted",
    "TurnDuration",
    "SessionsLaunched",
  ]) {
    expect(added).not.toContain(name);
  }
}

/** One info line, with ids only, says that a turn finished after its session was deleted. */
function expectOneInfoLine(w: World, m: Mark, turnId?: string) {
  const found = logsSince(w, m).filter((l) => l.message === "turn_finished_after_delete");
  expect(found).toHaveLength(1);
  const line = found[0] as Record<string, unknown>;
  expect(String(line.level).toUpperCase()).toBe("INFO");
  expect(line.sessionId).toBe(SID);
  if (turnId) {
    expect(line.turnId).toBe(turnId);
  }
}

async function launched(scenarios: unknown[]): Promise<World> {
  const w = await wire([LAUNCH, ...scenarios]);
  await w.send(launch());
  expect((await w.repo.getSession(SID))?.status).toBe("idle");
  return w;
}

/** A launch whose turn detached: the session is `running` and a catch-up is due. */
async function detached() {
  const w = await wire([LAUNCH_NEVER_ENDS, DETACHED_DONE]);
  await w.consumer.handleEvent(ev(launch()), { remainingTimeMs: () => 300 });
  const msg = w.scheduler.scheduled[0];
  if (!msg || (await w.repo.getSession(SID))?.status !== "running") {
    throw new Error("the launch turn did not detach");
  }
  return { w, msg };
}

/* ------------------------- a catch-up round that loaded before the delete ------------------------- */

describe("a catch-up round that loaded the session before the delete", () => {
  test("finishes after it: the session stays deleted and the turn keeps the delete's ending", async () => {
    const { w, msg } = await detached();
    const deleter = await w.anotherWorker(DELETER);
    // The round has read the session and loaded Kiro's replay; the delete lands before it reads
    // the log.
    w.ddb.interleave(
      (name) => name === "QueryCommand",
      async () => {
        await deleter.handleEvent(ev(DELETE, "m-delete"));
      },
    );
    const m = mark(w);

    const result = await w.consumer.catchUpOnce(msg);

    expect(result.state).toBe("stale");
    await expectStillDeleted(w, m);
    const turn = await w.repo.getTurn(SID, msg.turnId);
    expect(turn?.status).toBe("failed");
    expect(turn?.stopReason).toBe("session_deleted");
    expect((await endingsOf(w, msg.turnId)).map((e) => [e.type, e.rawType])).toEqual([
      ["turn.failed", "session_deleted"],
    ]);
    expectQuiet(w, m);
    expectOneInfoLine(w, m, msg.turnId);
  });

  test("a round whose write is the first thing the delete beats does not undo it", async () => {
    const { w, msg } = await detached();
    const deleter = await w.anotherWorker(DELETER);
    // The delete lands between the round's last read and its write of `idle`.
    w.ddb.interleave(metaStatusWrite("idle"), async () => {
      await deleter.handleEvent(ev(DELETE, "m-delete"));
    });
    const m = mark(w);

    await w.consumer.catchUpOnce(msg);

    await expectStillDeleted(w, m);
    const turn = await w.repo.getTurn(SID, msg.turnId);
    expect(turn?.status).toBe("failed");
    expect(turn?.stopReason).toBe("session_deleted");
    expect(w.metrics.sum("CatchUpCompleted")).toBe(0);
    expectOneInfoLine(w, m, msg.turnId);
  });

  test("a turn that ended as deleted outside kiro-remote keeps that status, reason and time", async () => {
    const { w, msg } = await detached();
    const finder = await w.anotherWorker([GONE]);
    let first: { status: string; stopReason: string | null; endedAt: string | null } | undefined;
    w.ddb.interleave(
      (name) => name === "QueryCommand",
      async () => {
        // Another round finds Kiro without the session and closes the record.
        await finder.catchUpOnce(msg);
        first = (await w.repo.getTurn(SID, msg.turnId)) ?? undefined;
      },
    );
    const m = mark(w);

    await w.consumer.catchUpOnce(msg);

    expect(first).toMatchObject({ status: "failed", stopReason: "session_deleted_externally" });
    expect(first?.endedAt).not.toBeNull();
    const turn = await w.repo.getTurn(SID, msg.turnId);
    expect(turn?.status).toBe(first?.status);
    expect(turn?.stopReason).toBe("session_deleted_externally");
    expect(turn?.endedAt).toBe(first?.endedAt);
    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("deleted");
    expect(s?.deletedReason).toBe("external");
    expect((await endingsOf(w, msg.turnId)).map((e) => e.rawType)).toEqual([
      "session_deleted_externally",
    ]);
    expect(w.commands.commands.length).toBe(m.commands);
    expect(w.githubQueue.sent.length).toBe(m.github);
  });
});

/* ------------------------------- a followed turn finishes late ------------------------------- */

describe("a followed turn whose session another worker deleted", () => {
  test("ends without turning the session back to idle", async () => {
    const w = await launched([FOLLOW_UP]);
    const deleter = await w.anotherWorker(DELETER);
    // The turn ran to its end; the delete lands before the worker writes `idle`.
    w.ddb.interleave(metaStatusWrite("idle"), async () => {
      await deleter.handleEvent(ev(DELETE, "m-delete"));
    });
    const m = mark(w);

    await w.send(prompt("t-late", "steer"));

    await expectStillDeleted(w, m);
    const turn = await w.repo.getTurn(SID, "t-late");
    expect(turn?.status).toBe("failed");
    expect(turn?.stopReason).toBe("session_deleted");
    expectQuiet(w, m);
    expectOneInfoLine(w, m, "t-late");
    // Its runtime is forgotten, as after a delete.
    expect(w.consumer.runtime(SID)).toBeUndefined();
  });

  test("a wake turn that finds the session deleted as it starts gives its items back, to be dropped", async () => {
    const w = await launched([FOLLOW_UP]);
    await w.addInbox("i-wake");
    expect(await w.repo.claimInbox(SID, ["i-wake"], "wake-1")).toEqual(["i-wake"]);
    const deleter = await w.anotherWorker(DELETER);
    w.ddb.interleave(metaStatusWrite("running"), async () => {
      await deleter.handleEvent(ev(DELETE, "m-delete"));
    });
    const m = mark(w);

    await w.send({
      kind: "prompt",
      sub: SUB,
      sessionId: SID,
      commandId: "c-wake",
      turnId: "wake-1",
      prompt: "[GitHub webhook] PR merged",
      whenBusy: "reject",
      trigger: { source: "github", deliveryIds: ["d-1"], inboxIds: ["i-wake"] },
    });

    await expectStillDeleted(w, m);
    expect(await w.repo.getTurn(SID, "wake-1")).toBeNull();
    const dropped = await w.repo.queryInbox(SID, { status: "dropped" });
    expect(dropped.map((i) => [i.id, i.dropReason])).toEqual([["i-wake", "session_deleted"]]);
    expectQuiet(w, m);
    expectOneInfoLine(w, m, "wake-1");
  });

  test("a turn that fails late stays quiet when the delete came first", async () => {
    const w = await launched([HICCUP]);
    const deleter = await w.anotherWorker(DELETER);
    w.ddb.interleave(afterTurnRow(), async () => {
      await deleter.handleEvent(ev(DELETE, "m-delete"));
    });
    const m = mark(w);

    await w.send(prompt("t-fail", "steer"));

    await expectStillDeleted(w, m);
    const turn = await w.repo.getTurn(SID, "t-fail");
    expect(turn?.status).toBe("failed");
    expect(turn?.stopReason).toBe("session_deleted");
    expect((await endingsOf(w, "t-fail")).map((e) => e.rawType)).toEqual(["session_deleted"]);
    expectQuiet(w, m);
    expectOneInfoLine(w, m, "t-fail");
  });

  test("a turn that fails late keeps its own ending when the delete lands as it writes", async () => {
    const w = await launched([HICCUP]);
    const deleter = await w.anotherWorker(DELETER);
    w.ddb.interleave(metaStatusWrite("idle"), async () => {
      await deleter.handleEvent(ev(DELETE, "m-delete"));
    });
    const m = mark(w);

    await w.send(prompt("t-fail", "steer"));

    await expectStillDeleted(w, m);
    // The turn really failed before the delete: that ending is the first, and the only one.
    const turn = await w.repo.getTurn(SID, "t-fail");
    expect(turn?.status).toBe("failed");
    expect((await endingsOf(w, "t-fail")).map((e) => e.rawType)).toEqual(["turn_failed"]);
    expectOneInfoLine(w, m, "t-fail");
  });
});

/* ------------------------------------- a launch -------------------------------------- */

describe("a launch whose session is deleted", () => {
  test("while the sandbox starts, does not bring it back or run a turn", async () => {
    const w = await wire([LAUNCH]);
    const deleter = await w.anotherWorker(DELETER);
    // The sandbox is up; the delete lands before the launch writes `running` and its Kiro id.
    w.ddb.interleave(metaStatusWrite("running"), async () => {
      await deleter.handleEvent(ev(DELETE, "m-delete"));
    });
    const m = mark(w);

    await w.send(launch());

    await expectStillDeleted(w, m);
    expect(
      w.ddb.items().filter((i) => String(i.SK).startsWith("TURN#")),
      "no turn row for a turn that never started",
    ).toEqual([]);
    expectQuiet(w, m);
    expectOneInfoLine(w, m);
  });

  test("that fails because the engine could not start the sandbox does not turn it `failed`", async () => {
    const w = await wire([
      { initialize: initResult(), newSessionError: { code: -32603, message: "no sandbox" } },
    ]);
    const deleter = await w.anotherWorker(DELETER);
    // The delete lands after the worker's read of the mark before `session/new` (task 1.3: a delete
    // that landed before it stops the launch before Kiro is asked), on the read that follows it.
    let reads = 0;
    w.ddb.interleave(
      (name) => name === "GetCommand" && w.specs.length > 0 && ++reads === 2,
      async () => {
        await deleter.handleEvent(ev(DELETE, "m-delete"));
      },
    );
    const m = mark(w);

    await w.send(launch());

    await expectStillDeleted(w, m);
    expectQuiet(w, m);
    expectOneInfoLine(w, m);
  });

  test("that fails as it writes `failed` finds the delete first", async () => {
    const w = await wire([
      { initialize: initResult(), newSessionError: { code: -32603, message: "no sandbox" } },
    ]);
    const deleter = await w.anotherWorker(DELETER);
    w.ddb.interleave(metaStatusWrite("failed"), async () => {
      await deleter.handleEvent(ev(DELETE, "m-delete"));
    });
    const m = mark(w);

    await w.send(launch());

    await expectStillDeleted(w, m);
    expectOneInfoLine(w, m);
  });

  test("that fails for want of a Kiro key does not say so on a deleted session", async () => {
    let deleteNow: () => Promise<unknown> = async () => undefined;
    const w = await wire([LAUNCH], {
      kiroKeys: {
        forLogin: async () => {
          await deleteNow();
          throw new KiroKeyUnavailableError();
        },
      },
    });
    const deleter = await w.anotherWorker(DELETER);
    deleteNow = () => deleter.handleEvent(ev(DELETE, "m-delete"));
    const m = mark(w);

    await w.send(launch());

    await expectStillDeleted(w, m);
    const events = await w.repo.queryEvents(SID, 0, { limit: 100 });
    expect(events.map((e) => e.rawType)).not.toContain("kiro_key_unavailable");
    expectQuiet(w, m);
    expectOneInfoLine(w, m);
  });
});

/* ------------------------------------- what stays as it was ------------------------------------- */

describe("what behaves as before", () => {
  test("an ordinary turn ends idle, completed, and is harvested", async () => {
    const w = await launched([FOLLOW_UP]);
    const m = mark(w);

    await w.send(prompt("t-ok", "steer"));

    expect((await w.repo.getSession(SID))?.status).toBe("idle");
    expect((await w.repo.getTurn(SID, "t-ok"))?.status).toBe("completed");
    expect(w.githubQueue.sent.length).toBe(m.github + 1);
    expect(logsSince(w, m).map((l) => l.message)).not.toContain("turn_finished_after_delete");
  });

  test("a failed turn ends idle, failed, with its error and its event", async () => {
    const w = await launched([HICCUP]);
    const m = mark(w);

    await w.send(prompt("t-bad", "steer"));

    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("idle");
    expect(s?.activeTurnId).toBeNull();
    expect((await w.repo.getTurn(SID, "t-bad"))?.status).toBe("failed");
    expect((await endingsOf(w, "t-bad")).map((e) => e.rawType)).toEqual(["turn_failed"]);
    expect(w.metrics.sum("CloudTurnFailed")).toBe(1);
    expect(logsSince(w, m).map((l) => l.message)).toContain("cloud_turn_failed");
  });

  test("a delete with no turn running changes no turn", async () => {
    const w = await launched([]);
    const launchTurn = (await w.repo.queryEvents(SID, 0, { limit: 100 })).find(
      (e) => e.turnId,
    )?.turnId;
    const turnBefore = launchTurn ? await w.repo.getTurn(SID, launchTurn) : null;
    expect(turnBefore?.status).toBe("completed");
    const m = mark(w);

    await w.send(DELETE);

    expect((await w.repo.getSession(SID))?.status).toBe("deleted");
    expect(await w.repo.getTurn(SID, launchTurn as string)).toEqual(turnBefore);
    const events = await w.repo.queryEvents(SID, 0, { limit: 100 });
    expect(events.filter((e) => e.type === "turn.failed")).toEqual([]);
    expect(w.commands.commands.length).toBe(m.commands);
  });

  test("a session that came back to idle before this fix is closed by the scheduled reconcile", async () => {
    const w = await launched([GONE]);
    await w.send(DELETE);
    expect((await w.repo.getSession(SID))?.status).toBe("deleted");
    // What the late write of the old code left: the row idle again, the Kiro session gone.
    // It never carried the mark, which the bridge writes since task 1.2 (and a marked session that Kiro
    // no longer has is not `external`: see delete-command-mark.test.ts).
    const { deleteRequestedAt: _mark, ...row } = w.ddb.get(`SESSION#${SID}`, "META");
    w.ddb.put({ ...row, status: "idle", activeTurnId: null });
    expect(await activeSessions(w)).toBe(1);

    await w.send({
      kind: "reconcileAll",
      sub: "scheduler",
      sessionId: "reconcile",
      commandId: "cmd-run-1",
    });
    await w.pump();

    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("deleted");
    expect(s?.deletedReason).toBe("external");
    expect(await activeSessions(w)).toBe(0);
  });

  test("a delete that finds a turn running ends it, so no turn reads running for ever", async () => {
    const { w, msg } = await detached();

    await w.send(DELETE);

    const turn = await w.repo.getTurn(SID, msg.turnId);
    expect(turn?.status).toBe("failed");
    expect(turn?.stopReason).toBe("session_deleted");
    expect(turn?.endedAt).not.toBeNull();
    expect((await endingsOf(w, msg.turnId)).map((e) => e.rawType)).toEqual(["session_deleted"]);
    // The catch-up that comes after finds nothing to do.
    const m = mark(w);
    expect((await w.consumer.catchUpOnce(msg)).state).toBe("stale");
    expect((await w.repo.getTurn(SID, msg.turnId))?.stopReason).toBe("session_deleted");
    expect(w.commands.commands.length).toBe(m.commands);
  });
});

/* ------------------- a delete that does not get to the end of its turn ------------------- */

/** The write that ends a turn row. */
const turnEnd: When = (name, input) =>
  name === "UpdateCommand" && String((input.Key as { SK?: string }).SK).startsWith("TURN#");
const throttled = () => {
  throw Object.assign(new Error("slow down"), { name: "ThrottlingException" });
};
const died = () => {
  throw new Error("the worker died");
};

async function ending(w: World, turnId: string) {
  return (await endingsOf(w, turnId)).map((e) => [e.type, e.rawType]);
}

describe("a delete that does not get to the end of its turn", () => {
  test("the write that ends the turn fails once: a redelivered delete or the catch-up ends it", async () => {
    const { w, msg } = await detached();
    await w.repo.createWait({ sessionId: SID, pr: "octo/other#9", source: "rest" });
    w.ddb.interleave(turnEnd, throttled);

    const first = await w.send(DELETE);
    // The error is not swallowed: the command is delivered again.
    expect(first.batchItemFailures).toHaveLength(1);
    expect((await w.repo.getSession(SID))?.status).toBe("deleted");
    expect((await w.repo.getTurn(SID, msg.turnId))?.status).toBe("running");
    expect((await w.repo.getSession(SID))?.deletedTurnId).toBe(msg.turnId);

    const again = await w.anotherWorker(DELETER);
    expect((await again.handleEvent(ev(DELETE, "m-again"))).batchItemFailures).toEqual([]);
    expect((await w.consumer.catchUpOnce(msg)).state).toBe("stale");

    expect((await w.repo.getSession(SID))?.status).toBe("deleted");
    expect(await w.repo.getTurn(SID, msg.turnId)).toMatchObject({
      status: "failed",
      stopReason: "session_deleted",
    });
    // Nothing repeats: one ending event, one wait.removed.
    expect(await ending(w, msg.turnId)).toEqual([["turn.failed", "session_deleted"]]);
    const feed = (await w.repo.readFeed(SUB, 0, 100)).events;
    expect(feed.filter((e) => e.type === "wait.removed")).toHaveLength(1);
  });

  test("the write of deleted is sent twice by the SDK: the turn still ends", async () => {
    const { w, msg } = await detached();
    const send = w.ddb.send.bind(w.ddb);
    let once = true;
    // biome-ignore lint/suspicious/noExplicitAny: a test double of the client
    (w.ddb as any).send = async (c: any) => {
      if (once && metaStatusWrite("deleted")(c.constructor.name, c.input)) {
        once = false;
        await send(c);
      }
      return send(c);
    };

    await w.send(DELETE);
    await w.consumer.catchUpOnce(msg);

    expect((await w.repo.getSession(SID))?.status).toBe("deleted");
    expect((await w.repo.getTurn(SID, msg.turnId))?.status).toBe("failed");
    expect(await ending(w, msg.turnId)).toEqual([["turn.failed", "session_deleted"]]);
  });

  test("a worker that dies between the two writes: the redelivered delete ends the turn", async () => {
    const { w, msg } = await detached();
    w.ddb.interleave(turnEnd, died);
    await w.send(DELETE);
    expect((await w.repo.getTurn(SID, msg.turnId))?.status).toBe("running");

    await (await w.anotherWorker(DELETER)).handleEvent(ev(DELETE, "m-again"));

    expect(await w.repo.getTurn(SID, msg.turnId)).toMatchObject({ status: "failed" });
    expect(await ending(w, msg.turnId)).toEqual([["turn.failed", "session_deleted"]]);
  });

  test("a worker that dies between the two writes: the catch-up round ends the turn", async () => {
    const { w, msg } = await detached();
    w.ddb.interleave(turnEnd, died);
    await w.send(DELETE);
    expect((await w.repo.getTurn(SID, msg.turnId))?.status).toBe("running");

    expect((await w.consumer.catchUpOnce(msg)).state).toBe("stale");

    expect(await w.repo.getTurn(SID, msg.turnId)).toMatchObject({
      status: "failed",
      stopReason: "session_deleted",
    });
    expect(await ending(w, msg.turnId)).toEqual([["turn.failed", "session_deleted"]]);
    // The turn the delete interrupted stays off the session a client reads.
    expect((await w.repo.getSession(SID))?.activeTurnId).toBeNull();
  });

  test("a late worker ends the interrupted turn when nobody else did", async () => {
    const { w, msg } = await detached();
    w.ddb.interleave(turnEnd, died);
    await w.send(DELETE);

    // The catch-up round that loaded before the delete finishes after it.
    const late = await w.anotherWorker([DETACHED_DONE]);
    await late.catchUpOnce(msg);

    expect((await w.repo.getTurn(SID, msg.turnId))?.status).toBe("failed");
  });

  test("a close for a session Kiro no longer has: a failing end of the turn is tried again", async () => {
    const { w, msg } = await detached();
    const finder = await w.anotherWorker([GONE]);
    w.ddb.interleave(turnEnd, throttled);

    await expect(finder.catchUpOnce(msg)).rejects.toThrow("slow down");
    expect((await finder.catchUpOnce(msg)).state).toBe("stale");

    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("deleted");
    expect(s?.deletedReason).toBe("external");
    expect(await w.repo.getTurn(SID, msg.turnId)).toMatchObject({
      status: "failed",
      stopReason: "session_deleted_externally",
    });
    expect(await ending(w, msg.turnId)).toEqual([["turn.failed", "session_deleted_externally"]]);
    const events = await w.repo.queryEvents(SID, 0, { limit: 200 });
    expect(
      events.filter((e) => e.rawType === "session_deleted_externally" && e.type === "session.info"),
    ).toHaveLength(1);
  });

  test("a close that wrote `deleted` and died before it ended the turn: the next round ends it", async () => {
    const { w, msg } = await detached();
    // The close's own turn ending is done; the write after `deleted` (the turn's ending) never ran.
    await w.repo.patchSession(SID, {
      status: "deleted",
      activeTurnId: null,
      deletedTurnId: msg.turnId,
      deletedReason: "external",
    });
    const finder = await w.anotherWorker([GONE]);

    await finder.catchUpOnce(msg);

    expect(await w.repo.getTurn(SID, msg.turnId)).toMatchObject({
      status: "failed",
      stopReason: "session_deleted_externally",
    });
  });
});

describe("a launch deleted after its Kiro id was written", () => {
  test("deletes the Kiro session it created, as after the launch's own patch", async () => {
    const w = await wire([LAUNCH]);
    // The delete read the row before the Kiro id was there, so it removed nothing remote.
    w.ddb.interleave(
      (name, input) =>
        name === "PutCommand" && String((input.Item as { SK?: string }).SK).startsWith("TURN#"),
      async () => {
        await w.repo.patchSession(SID, { status: "deleted", activeTurnId: null });
      },
    );
    const m = mark(w);

    await w.send(launch());

    await expectStillDeleted(w, m);
    expect(echoed(w.logLines, "fakeAgentDeleteParams")).toHaveLength(1);
    expect(await w.repo.getTurn(SID, "none")).toBeNull();
    expectOneInfoLine(w, m);
  });
});

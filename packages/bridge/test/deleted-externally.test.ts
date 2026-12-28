/**
 * A Kiro cloud session deleted outside kiro-remote (in the Kiro Web console) while kiro-remote still
 * holds it as active. The engine's answer to `session/load` for such a session is the JSON-RPC
 * error -32000 `Session '<id>' not found` (acp-server.js of kiro-cli, whose SessionNotFoundError the engine smoke checks for
 * `session/prompt`); the fake ACP agent answers the same. Each test drives the consumer over the in-memory table and checks what
 * kiro-remote records: the three ways it finds out (a prompt, a GitHub wake, the scheduled
 * reconcile), the queue, the waits, the cap, and that only a definite not-found counts.
 */

import { type Command, MAX_CLOUD_SESSIONS } from "@nikovirtala/kiro-remote-core";
import { describe, expect, test } from "vitest";
import { isKiroSessionNotFound } from "../src/kas-engine.ts";
import { JsonRpcResponseError } from "../src/transport.ts";
import { ev, FOLLOW_UP, LAUNCH, launch, prompt, SID, SUB, wire } from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD_ID = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";

/** What Kiro answers to a session/load of a session that no longer exists. */
const GONE = {
  initialize: initResult(),
  onLoad: { error: { code: -32000, message: `Session '${CLOUD_ID}' not found` } },
};
/** A load that fails the way a service hiccup does. */
const hiccup = (code: number, message: string) => ({
  initialize: initResult(),
  onLoad: { error: { code, message } },
});

/** A launched session: idle, with its Kiro session. */
async function launched(scenarios: unknown[]) {
  const w = await wire([LAUNCH, ...scenarios]);
  await w.send(launch());
  const s = await w.repo.getSession(SID);
  expect(s?.status).toBe("idle");
  expect(s?.kiroSessionId).toBe(CLOUD_ID);
  return w;
}

const reconcileAll: Command = {
  kind: "reconcileAll",
  sub: "scheduler",
  sessionId: "reconcile",
  commandId: "cmd-run-1",
};
const reconcile = (id = SID): Command => ({
  kind: "reconcile",
  sub: SUB,
  sessionId: id,
  commandId: `cmd-reconcile-${id}`,
});

type World = Awaited<ReturnType<typeof launched>>;

async function eventsOf(w: World) {
  return await w.repo.queryEvents(SID, 0, { limit: 200 });
}
const payloadOf = (e: { payload: unknown }) => (e.payload ?? {}) as Record<string, unknown>;

/* ---------------------------- the definite answer ---------------------------- */

describe("isKiroSessionNotFound: only a definite not-found counts", () => {
  const rpc = (code: number, message: string) => new JsonRpcResponseError(code, message, undefined);

  test("the engine's SessionNotFoundError for this very session", () => {
    expect(isKiroSessionNotFound(rpc(-32000, `Session '${CLOUD_ID}' not found`), CLOUD_ID)).toBe(
      true,
    );
  });

  test("not another session's, not another error with the same code", () => {
    expect(isKiroSessionNotFound(rpc(-32000, "Session 'sess_other' not found"), CLOUD_ID)).toBe(
      false,
    );
    expect(
      isKiroSessionNotFound(
        rpc(-32000, "Required MCP server github did not become ready in time."),
        CLOUD_ID,
      ),
    ).toBe(false);
  });

  test("not a service or transport failure, a timeout or a plain error", () => {
    expect(isKiroSessionNotFound(rpc(-32603, "Internal error"), CLOUD_ID)).toBe(false);
    expect(isKiroSessionNotFound(rpc(-32001, `Session '${CLOUD_ID}' not found`), CLOUD_ID)).toBe(
      false,
    );
    expect(
      isKiroSessionNotFound(new Error("session/load timed out after 60000 ms"), CLOUD_ID),
    ).toBe(false);
    expect(isKiroSessionNotFound(new Error(`Session '${CLOUD_ID}' not found`), CLOUD_ID)).toBe(
      false,
    );
    expect(isKiroSessionNotFound(undefined, CLOUD_ID)).toBe(false);
  });
});

/* ------------------------- (a) an idle session, nothing calls ------------------------- */

describe("the scheduled reconcile", () => {
  test("an idle session Kiro no longer has is closed, with a visible reason", async () => {
    const w = await launched([GONE]);

    await w.send(reconcile());

    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("deleted");
    expect(s?.deletedReason).toBe("external");
    expect(s?.activeTurnId).toBeNull();
    // The event log says why, for a client that is polling it.
    const info = (await eventsOf(w)).find((e) => e.rawType === "session_deleted_externally");
    expect(info?.type).toBe("session.info");
    expect(payloadOf(info as { payload: unknown }).payload).toEqual({ detectedBy: "reconcile" });
  });

  test("a session Kiro still has is left alone", async () => {
    const w = await launched([FOLLOW_UP]);
    await w.send(reconcile());
    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("idle");
    expect(s?.deletedReason).toBeUndefined();
  });

  test.each([
    ["an internal error", hiccup(-32603, "Internal error")],
    ["a throttled call", hiccup(-32000, "Rate exceeded")],
    ["another session's not-found", hiccup(-32000, "Session 'sess_other' not found")],
  ])("%s is transient: the record stays and the command is not retried", async (_n, scenario) => {
    const w = await launched([scenario]);
    const res = await w.send(reconcile());
    expect(res.batchItemFailures).toEqual([]);
    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("idle");
    expect(s?.deletedReason).toBeUndefined();
  });

  test("a session that is not idle is not asked about", async () => {
    const w = await launched([GONE]);
    await w.repo.patchSession(SID, { status: "running", activeTurnId: "t-run" });
    await w.send(reconcile());
    expect((await w.repo.getSession(SID))?.status).toBe("running");
    // Only the launch spawned an engine.
    expect(w.commands.commands).toHaveLength(0);
  });

  test("the scheduled run sends each idle session a reconcile, least recently updated first", async () => {
    const w = await launched([]);
    await w.send(reconcileAll);
    expect(w.commands.commands).toEqual([
      expect.objectContaining({ kind: "reconcile", sessionId: SID, sub: SUB }),
    ]);
    // The ids differ from run to run, or the queue's content-based deduplication would fold runs.
    const first = (w.commands.commands[0] as Command).commandId;
    await w.send(reconcileAll);
    expect(w.commands.commands[1]?.commandId).not.toBe(first);
  });
});

/* -------------------------- (b) a prompt sent to the session -------------------------- */

describe("a prompt for a session Kiro no longer has", () => {
  test("fails its turn, fails every prompt queued behind it, and closes the record", async () => {
    const w = await launched([GONE]);
    await w.send(prompt("q1", "queue"));
    await w.send(prompt("q2", "queue"));
    await w.send(prompt("q3", "queue"));
    await w.pump();

    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("deleted");
    expect(s?.deletedReason).toBe("external");

    // The prompt that was loading failed with its turn; the two behind it never ran.
    const events = await eventsOf(w);
    const q1 = events.find((e) => e.turnId === "q1" && e.type === "turn.failed");
    expect(q1?.rawType).toBe("session_deleted_externally");
    for (const id of ["q2", "q3"]) {
      const queued = await w.repo.getQueuedPrompt(SID, id);
      expect(queued?.status).toBe("failed");
      expect(queued?.failReason).toBe("session_deleted_externally");
      const failed = events.find((e) => e.turnId === id && e.type === "turn.failed");
      expect(failed?.rawType).toBe("queued_prompt_failed");
      expect(payloadOf(failed as { payload: unknown }).payload).toMatchObject({
        reason: "session_deleted_externally",
      });
    }
    expect((await w.repo.getTurn(SID, "q1"))?.status).toBe("failed");

    // The account's change feed carries the same reason.
    const feed = (await w.repo.readFeed(SUB, 0, 50)).events;
    expect(
      feed
        .filter((e) => e.type === "prompt.failed")
        .map((e) => (e.payload as { turnId: string; reason: string }).reason),
    ).toEqual(["session_deleted_externally", "session_deleted_externally"]);
  });

  test("a transient failure of the load only fails the turn: the session stays idle", async () => {
    const w = await launched([hiccup(-32603, "Internal error")]);
    await w.send(prompt("t1", "steer"));
    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("idle");
    expect(s?.deletedReason).toBeUndefined();
    const failed = (await eventsOf(w)).find((e) => e.type === "turn.failed");
    expect(failed?.rawType).toBe("turn_failed");
  });
});

/* ------------------------ (c) a GitHub wake arrives for it ------------------------ */

describe("a GitHub wake for a session Kiro no longer has", () => {
  test("the wake turn fails the same way, the pending wakes are dropped with the reason", async () => {
    const w = await launched([GONE]);
    await w.addInbox("i-pending");
    // The wake the drain sends: a prompt command with a github trigger.
    await w.send({
      kind: "prompt",
      sub: SUB,
      sessionId: SID,
      commandId: "c-wake",
      turnId: "wake-1",
      prompt: "[GitHub webhook] PR merged",
      whenBusy: "steer",
      trigger: { source: "github", deliveryIds: ["d-1"], inboxIds: [] },
    });

    expect((await w.repo.getSession(SID))?.status).toBe("deleted");
    const failed = (await eventsOf(w)).find(
      (e) => e.turnId === "wake-1" && e.type === "turn.failed",
    );
    expect(failed?.rawType).toBe("session_deleted_externally");
    const pending = await w.repo.queryInbox(SID, { status: "pending" });
    expect(pending).toEqual([]);
    const dropped = await w.repo.queryInbox(SID, { status: "dropped" });
    expect(dropped.map((i) => i.dropReason)).toEqual(["session_deleted_externally"]);
  });
});

/* ------------------------------ what the close leaves ------------------------------ */

describe("closing a session Kiro no longer has", () => {
  test("removes its waits (with their events) and keeps its links as history", async () => {
    const w = await launched([GONE]);
    await w.repo.createWait({ sessionId: SID, pr: "octo/other#9", source: "rest" });
    await w.repo.createLink({
      repo: "octo/repo",
      number: 7,
      sessionId: SID,
      linkedBy: "harvest",
      prState: "open",
      headSha: null,
    });

    await w.send(reconcile());

    expect(await w.repo.queryWaits(SID)).toEqual([]);
    const feed = (await w.repo.readFeed(SUB, 0, 50)).events;
    expect(
      feed
        .filter((e) => e.type === "wait.removed")
        .map((e) => (e.payload as { reason: string }).reason),
    ).toEqual(["session_deleted"]);
    // docs/github.md: the links of a deleted session stay, and a wake for it is dropped.
    expect((await w.repo.queryLinks(SID)).map((l) => l.pr)).toEqual(["octo/repo#7"]);
  });

  test("frees the slot in the 10-session cap and in the active count", async () => {
    const w = await launched([GONE]);
    const active = async () =>
      (await w.repo.listSessionsByUser(SUB, { limit: 100 })).items.filter((s) =>
        ["provisioning", "running", "idle", "awaiting_permission"].includes(s.status),
      ).length;
    expect(await active()).toBe(1);
    expect(MAX_CLOUD_SESSIONS).toBe(10);

    await w.send(reconcile());

    expect(await active()).toBe(0);
    // The list still shows it, as deleted, with why.
    const listed = (await w.repo.listSessionsByUser(SUB, { limit: 100 })).items;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ status: "deleted", deletedReason: "external" });
  });

  test("a second report that Kiro does not have it changes nothing", async () => {
    const w = await launched([GONE]);
    await w.send(reconcile());
    const before = (await eventsOf(w)).length;
    await w.send(reconcile());
    expect((await eventsOf(w)).length).toBe(before);
  });
});

/* ------------------------- a turn still running (catch-up) ------------------------- */

describe("a detached turn whose session Kiro no longer has", () => {
  test("the catch-up closes the record instead of retrying for six hours", async () => {
    const w = await wire([
      {
        initialize: initResult(),
        newSessionId: CLOUD_ID,
        onPrompt: { messages: [], neverRespond: true },
      },
      GONE,
    ]);
    await w.consumer.handleEvent(ev(launch()), { remainingTimeMs: () => 300 });
    const msg = w.scheduler.scheduled[0];
    if (!msg) {
      throw new Error("no catch-up was scheduled");
    }
    expect((await w.repo.getSession(SID))?.status).toBe("running");

    const result = await w.consumer.catchUpOnce(msg);

    expect(result.state).toBe("stale");
    const s = await w.repo.getSession(SID);
    expect(s?.status).toBe("deleted");
    expect(s?.deletedReason).toBe("external");
    expect((await w.repo.getTurn(SID, msg.turnId))?.status).toBe("failed");
  });
});

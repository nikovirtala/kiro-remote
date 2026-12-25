/**
 * Reads that decide what a client is told or where its cursor goes are strongly consistent (SV-16):
 * the session, the queue, a turn's row and the events. Over a table whose eventually consistent
 * reads are behind ({@link StaleReadsDdb}), a read that leaves out `ConsistentRead: true` misses
 * what was written a moment ago: a turn row that is not there yet drops the turn from the answer
 * while the cursor moves past its only event, and no later read lists it.
 */

import { describe, expect, it } from "vitest";
import {
  getWaitState,
  type InboxItem,
  inboxSk,
  type Principal,
  Repository,
  readActivity,
  type ServiceDeps,
  sessionPk,
  turnSk,
} from "../src/index.ts";
import { MemoryDdb, MemoryS3, StaleReadsDdb, sessionItem } from "../src/testing/memory-ddb.ts";

const OWNER: Principal = { sub: "u1", clientId: "c", scopes: ["sessions:read"] };
const NOW = Date.parse("2026-11-26T12:00:00.000Z");

function setup() {
  const mem = new MemoryDdb();
  const ddb = new StaleReadsDdb(mem);
  const repo = new Repository({
    ddb: ddb as never,
    s3: new MemoryS3() as never,
    tableName: "t",
    bucketName: "b",
    now: () => NOW,
  });
  mem.put(sessionItem("S1", { createdBy: "u1", status: "running" }));
  const deps = { repo, queue: { enqueue: async () => {} }, allowedRepos: [] } as ServiceDeps;
  const chunk = (turnId: string, text: string) =>
    repo.appendEvent("S1", {
      turnId,
      ts: new Date(NOW).toISOString(),
      type: "message.chunk",
      rawType: "agent_message_chunk",
      replay: false,
      payload: { type: "message.chunk", content: { type: "text", text } },
    });
  const turn = (id: string) =>
    repo.putTurn({
      PK: sessionPk("S1"),
      SK: turnSk(id),
      id,
      sessionId: "S1",
      prompt: `prompt of ${id}`,
      status: "running",
      stopReason: null,
      startedAt: "2026-11-26T12:00:01.000Z",
      endedAt: null,
      metering: null,
    });
  return { mem, ddb, repo, deps, chunk, turn };
}

describe("a read that a replica may not have yet", () => {
  it("lists a turn whose row was written after the replica's last look (SV-16)", async () => {
    const { ddb, deps, chunk, turn } = setup();
    await chunk("T1", "hello");
    ddb.freeze();
    await turn("T1");

    const answer = await readActivity(deps, OWNER, "S1", { after: 0 });

    expect(answer.rows).toMatchObject([{ kind: "said", turnId: "T1", text: "hello" }]);
    expect(answer.turns.map((t) => t.id)).toEqual(["T1"]);
    expect(answer.nextCursor).toBe(1);
  });

  it("reads the events written after the replica's last look", async () => {
    const { ddb, deps, chunk } = setup();
    await chunk("T1", "a");
    ddb.freeze();
    await chunk("T1", "b");

    const answer = await readActivity(deps, OWNER, "S1", { after: 0 });

    expect(answer.rows.map((r) => (r.kind === "said" ? r.text : ""))).toEqual(["a", "b"]);
    expect(answer.nextCursor).toBe(2);
  });

  it("reads a turn's row and a session's events for the bridge and the tasks as they are", async () => {
    const { ddb, repo, chunk, turn } = setup();
    await chunk("T1", "a");
    ddb.freeze();
    await turn("T1");
    await chunk("T1", "b");

    expect((await repo.getTurn("S1", "T1"))?.id).toBe("T1");
    expect((await repo.getTurnHead("S1", "T1"))?.id).toBe("T1");
    expect((await repo.queryEvents("S1", 0)).map((e) => e.seq)).toEqual([1, 2]);
    expect((await repo.queryEventsPage("S1", 0)).items.map((e) => e.seq)).toEqual([1, 2]);
  });
});

describe("what a task follows, read just after it changed", () => {
  it("a wait that fired a moment ago is a wake, not a wait that was removed (cancelled)", async () => {
    const { ddb, repo, deps } = setup();
    await repo.createWait({ sessionId: "S1", pr: "octo/repo#7", source: "mcp" });
    ddb.freeze();
    const item: InboxItem = {
      PK: sessionPk("S1"),
      SK: inboxSk("W1"),
      id: "W1",
      sessionId: "S1",
      source: "github",
      deliveryId: "d1",
      deliveryIds: ["d1"],
      kind: "pr_wait_merged",
      key: "octo/repo#7",
      prompt: "merged",
      data: null,
      createdAt: new Date(NOW + 1000).toISOString(),
      notBefore: new Date(NOW + 1000).toISOString(),
      status: "pending",
      dropReason: null,
      deliveredTurnId: null,
      autoClose: false,
      ttl: 9_999_999_999,
    };
    expect(
      await repo.fireWait({
        sessionId: "S1",
        pr: "octo/repo#7",
        reason: "merged",
        item,
        source: "webhook",
      }),
    ).toBe(true);

    const state = await getWaitState(deps, OWNER, "S1", "octo/repo#7", new Date(NOW).toISOString());

    expect(state).toMatchObject({ waiting: false, wake: { id: "W1", outcome: "merged" } });
  });

  it("a turn whose ending was refused because it had ended is told apart from one that is missing", async () => {
    const { ddb, repo, turn } = setup();
    ddb.freeze();
    await turn("T1");
    expect(await repo.finishTurn("S1", "T1", { status: "completed", stopReason: null })).toBe(
      "ended",
    );
    expect(await repo.finishTurn("S1", "T1", { status: "failed", stopReason: "x" })).toBe(
      "already_ended",
    );
  });
});

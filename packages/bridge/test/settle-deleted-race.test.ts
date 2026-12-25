/**
 * A session deleted between a drain's read and its bump (or a settle's read and its write) is a
 * lost race for the settle hook: nothing is claimed, sent or closed, and the items are dropped.
 */

import {
  type Command,
  type CommandQueue,
  type InboxItem,
  inboxSk,
  Repository,
  sessionPk,
  turnSk,
} from "@nikovirtala/kiro-remote-core";
import { MemoryDdb, MemoryS3, sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, test } from "vitest";
import { createLogger } from "../src/logger.ts";
import { CollectingMetricSink, Metrics } from "../src/metrics.ts";
import { TurnSettler } from "../src/settle.ts";

const T0 = Date.parse("2026-02-01T00:00:00.000Z");

function world() {
  const ddb = new MemoryDdb();
  const repo = new Repository({
    ddb: ddb as never,
    s3: new MemoryS3() as never,
    tableName: "t",
    bucketName: "b",
    now: () => T0,
  });
  ddb.put(sessionItem("S1"));
  const commands: Command[] = [];
  const queue: CommandQueue = {
    async enqueue(c) {
      commands.push(c);
    },
  };
  const sink = new CollectingMetricSink();
  const lines: string[] = [];
  const settler = new TurnSettler({
    repo,
    queue,
    logger: createLogger({ level: "debug", sink: (l) => lines.push(l) }),
    metrics: new Metrics(sink),
    now: () => T0,
  });
  const inbox: InboxItem = {
    PK: sessionPk("S1"),
    SK: inboxSk("01A"),
    id: "01A",
    sessionId: "S1",
    source: "github",
    deliveryId: "d-1",
    deliveryIds: ["d-1"],
    kind: "review",
    key: "octo/repo#1",
    prompt: "wake",
    data: null,
    createdAt: new Date(T0 - 60_000).toISOString(),
    notBefore: new Date(T0 - 60_000).toISOString(),
    status: "pending",
    dropReason: null,
    deliveredTurnId: null,
    autoClose: false,
    ttl: 9_999_999_999,
  };
  return { ddb, repo, commands, sink, lines, settler, inbox };
}

describe("a delete that lands during a settle's drain", () => {
  test("the drain ends contended and sends nothing; the delete's drop ends the items as dropped", async () => {
    const w = world();
    await w.repo.putInboxItem(w.inbox);
    const realQuery = w.repo.queryInbox.bind(w.repo);
    let interleaved = false;
    w.repo.queryInbox = async (...a: Parameters<typeof realQuery>) => {
      const out = await realQuery(...a);
      if (!interleaved && out.length > 0) {
        interleaved = true;
        (w.ddb.get("SESSION#S1", "META") as { status: string }).status = "deleted";
      }
      return out;
    };

    await w.settler.drainSoon("S1");
    expect(interleaved).toBe(true);
    expect(w.commands).toHaveLength(0);
    expect(w.sink.sum("WakesDelivered")).toBe(0);
    expect(w.lines.some((l) => l.includes("wake_drain_deferred") && l.includes("contended"))).toBe(
      true,
    );
    expect((await realQuery("S1")).map((i) => i.status)).toEqual(["pending"]);

    // The delete command drops what is pending (markDeleted calls this).
    w.repo.queryInbox = realQuery;
    await w.settler.dropPending("S1", "session_deleted");
    expect((await realQuery("S1")).map((i) => i.status)).toEqual(["dropped"]);
    expect(w.sink.sum("WakesDropped")).toBe(1);
  });
});

/** The delete lands after the settle read the session, before it writes `closeAfterQueue`. */
function deleteBeforeTheCloseIsWritten(w: ReturnType<typeof world>) {
  w.ddb.interleave(
    (name, input) =>
      name === "UpdateCommand" && String(input.UpdateExpression).includes("closeAfterQueue"),
    () => {
      (w.ddb.get("SESSION#S1", "META") as { status: string }).status = "deleted";
    },
  );
}

describe("a delete that lands while a settle records the close it owes", () => {
  test("an owed close whose clearing was refused is not due: no close is sent, none is logged", async () => {
    const w = world();
    w.ddb.put(sessionItem("S1", { closeAfterQueue: true }));
    deleteBeforeTheCloseIsWritten(w);

    expect(await w.settler.settled({ sessionId: "S1", turnId: "T1", outcome: "completed" })).toBe(
      "settled",
    );

    expect((w.ddb.get("SESSION#S1", "META") as { status: string }).status).toBe("deleted");
    expect(w.commands.filter((c) => c.kind === "delete")).toEqual([]);
    expect(w.lines.some((l) => l.includes("auto_close_due_queue_empty"))).toBe(false);
  });

  test("a close that cannot be owed because the session is deleted is not logged as owed", async () => {
    const w = world();
    await w.repo.putTurn({
      PK: sessionPk("S1"),
      SK: turnSk("T1"),
      id: "T1",
      sessionId: "S1",
      prompt: "[GitHub webhook] merged",
      status: "running",
      stopReason: null,
      startedAt: new Date(T0).toISOString(),
      endedAt: null,
      metering: null,
      trigger: { source: "github", deliveryIds: ["d-1"], autoClose: true },
    });
    await w.repo.putQueuedPrompt({ sessionId: "S1", id: "Q1", prompt: "next" });
    deleteBeforeTheCloseIsWritten(w);

    await w.settler.settled({ sessionId: "S1", turnId: "T1", outcome: "completed" });

    expect(w.lines.some((l) => l.includes("auto_close_deferred_queue"))).toBe(false);
    expect(w.commands.filter((c) => c.kind === "delete")).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import {
  type Command,
  type CommandQueue,
  drainInbox,
  type InboxItem,
  inboxSk,
  type Principal,
  type Repository,
  type ServiceDeps,
  SessionNotFoundError,
  sendPrompt,
  sessionPk,
} from "../src/index.ts";
import { memoryRepository, sessionItem } from "../src/testing/memory-ddb.ts";

const T0 = Date.parse("2026-02-01T00:00:00.000Z");

class Queue implements CommandQueue {
  commands: Command[] = [];
  failNext = false;
  async enqueue(c: Command): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("sqs down");
    }
    this.commands.push(c);
  }
}

function item(id: string, over: Partial<InboxItem> = {}): InboxItem {
  return {
    PK: sessionPk("S1"),
    SK: inboxSk(id),
    id,
    sessionId: "S1",
    source: "github",
    deliveryId: `d-${id}`,
    deliveryIds: [`d-${id}`],
    kind: "review",
    key: "octo/repo#1",
    prompt: `[GitHub webhook] wake ${id}`,
    data: null,
    createdAt: new Date(T0 - 60_000).toISOString(),
    notBefore: new Date(T0 - 60_000).toISOString(),
    status: "pending",
    dropReason: null,
    deliveredTurnId: null,
    autoClose: false,
    ttl: 9_999_999_999,
    ...over,
  };
}

async function setup(sessionOver: Record<string, unknown> = {}) {
  const { repo, ddb } = await memoryRepository(() => T0);
  ddb.put(sessionItem("S1", sessionOver));
  const queue = new Queue();
  let n = 0;
  const deps = { repo, queue, now: () => T0, newId: () => `id-${++n}` };
  const put = (i: InboxItem) => repo.putInboxItem(i);
  const statuses = async () =>
    Object.fromEntries((await repo.queryInbox("S1")).map((i) => [i.id, i.status]));
  return { repo, ddb, queue, deps, put, statuses };
}

describe("drainInbox", () => {
  it("does nothing when the inbox is empty", async () => {
    const { deps, queue } = await setup();
    expect(await drainInbox(deps, "S1")).toEqual({ status: "empty" });
    expect(queue.commands).toEqual([]);
  });

  it("an idle session gets ONE prompt turn for the pending item, marked delivered with the turn id", async () => {
    const { deps, queue, put, repo, statuses } = await setup();
    await put(item("01A"));
    const res = await drainInbox(deps, "S1");
    expect(res.status).toBe("delivered");
    expect(queue.commands).toHaveLength(1);
    const cmd = queue.commands[0];
    expect(cmd).toMatchObject({
      kind: "prompt",
      sub: "user-sub-1",
      sessionId: "S1",
      whenBusy: "reject",
      trigger: { source: "github", deliveryIds: ["d-01A"], inboxIds: ["01A"] },
    });
    expect((cmd as { prompt: string }).prompt).toContain("wake 01A");
    expect(await statuses()).toEqual({ "01A": "delivered" });
    const stored = (await repo.queryInbox("S1"))[0];
    expect(stored.deliveredTurnId).toBe((cmd as { turnId: string }).turnId);
  });

  it("never enqueues into a busy session: items stay pending", async () => {
    for (const status of ["running", "awaiting_permission", "provisioning"]) {
      const { deps, queue, put, statuses } = await setup({ status });
      await put(item("01A"));
      expect((await drainInbox(deps, "S1")).status).toBe("busy");
      expect(queue.commands).toEqual([]);
      expect(await statuses()).toEqual({ "01A": "pending" });
    }
  });

  it("folds all pending items into one turn, oldest first", async () => {
    const { deps, queue, put, statuses } = await setup();
    await put(item("01C", { prompt: "third" }));
    await put(item("01A", { prompt: "first" }));
    await put(item("01B", { prompt: "second", deliveryIds: ["d-1", "d-2"] }));
    const res = await drainInbox(deps, "S1");
    expect(res.status).toBe("delivered");
    expect(queue.commands).toHaveLength(1);
    const cmd = queue.commands[0] as Extract<Command, { kind: "prompt" }>;
    expect(cmd.prompt.indexOf("first")).toBeLessThan(cmd.prompt.indexOf("second"));
    expect(cmd.prompt.indexOf("second")).toBeLessThan(cmd.prompt.indexOf("third"));
    expect(cmd.trigger?.inboxIds).toEqual(["01A", "01B", "01C"]);
    expect(cmd.trigger?.deliveryIds).toEqual(["d-01A", "d-1", "d-2", "d-01C"]);
    expect(await statuses()).toEqual({
      "01A": "delivered",
      "01B": "delivered",
      "01C": "delivered",
    });
    // Draining again finds nothing.
    expect((await drainInbox(deps, "S1")).status).toBe("empty");
    expect(queue.commands).toHaveLength(1);
  });

  it("drops items of a failed or deleted session, recording the reason", async () => {
    for (const status of ["failed", "deleted"]) {
      const { deps, queue, put, repo } = await setup({ status });
      await put(item("01A"));
      await put(item("01B"));
      expect(await drainInbox(deps, "S1")).toEqual({
        status: "dropped",
        dropped: 2,
        reason: `session_${status}`,
      });
      const items = await repo.queryInbox("S1");
      expect(items.map((i) => [i.status, i.dropReason])).toEqual([
        ["dropped", `session_${status}`],
        ["dropped", `session_${status}`],
      ]);
      expect(queue.commands).toEqual([]);
    }
  });

  it("a session with the delete mark counts as deleted: its items are dropped, whatever it runs", async () => {
    for (const status of ["idle", "running", "provisioning"]) {
      const { deps, queue, put, repo } = await setup({
        status,
        deleteRequestedAt: new Date(T0 - 1000).toISOString(),
      });
      await put(item("01A"));
      await put(item("01B"));
      expect(await drainInbox(deps, "S1")).toEqual({
        status: "dropped",
        dropped: 2,
        reason: "session_deleted",
      });
      expect((await repo.queryInbox("S1")).map((i) => [i.status, i.dropReason])).toEqual([
        ["dropped", "session_deleted"],
        ["dropped", "session_deleted"],
      ]);
      expect(queue.commands).toEqual([]);
    }
  });

  it("a failed session with the mark keeps its own reason, and a marked session that is deleted gives the deleted one", async () => {
    for (const [status, reason] of [
      ["failed", "session_failed"],
      ["deleted", "session_deleted"],
    ] as const) {
      const { deps, put } = await setup({
        status,
        deleteRequestedAt: new Date(T0 - 1000).toISOString(),
      });
      await put(item("01A"));
      expect(await drainInbox(deps, "S1")).toMatchObject({ status: "dropped", reason });
    }
  });

  it("a mark that lands after the drain's read does not make it lose: the wake is claimed and sent, and the repository's rule catches it later", async () => {
    const { repo, ddb, deps, queue, put, statuses } = await setup();
    await put(item("01A"));
    // The mark lands after the drain read the session. It does not change the version, so the bump
    // of the lock goes through: this is the window the repository's refusal of a turn closes.
    const realQuery = repo.queryInbox.bind(repo);
    let interleaved = false;
    repo.queryInbox = async (...a: Parameters<Repository["queryInbox"]>) => {
      const out = await realQuery(...a);
      if (!interleaved) {
        interleaved = true;
        const before = (ddb.get("SESSION#S1", "META") as { version: number }).version;
        await repo.markDeleteRequested("S1");
        expect((ddb.get("SESSION#S1", "META") as { version: number }).version).toBe(before);
      }
      return out;
    };

    const res = await drainInbox(deps, "S1");

    expect(res.status).toBe("delivered");
    expect(queue.commands).toHaveLength(1);
    expect(await statuses()).toEqual({ "01A": "delivered" });
    // The turn that wake would start is refused by the repository, as the bridge tests show.
    expect(await repo.patchSession("S1", { status: "running", activeTurnId: "t1" })).toMatchObject({
      result: "deleting",
    });
    // And the next drain finds the mark and drops what is pending.
    repo.queryInbox = realQuery;
    await put(item("01B"));
    expect(await drainInbox(deps, "S1")).toMatchObject({ status: "dropped", dropped: 1 });
  });

  it("holds items that are not due yet (debounce)", async () => {
    const { deps, queue, put, statuses } = await setup();
    const later = new Date(T0 + 120_000).toISOString();
    await put(item("01A", { notBefore: later }));
    expect(await drainInbox(deps, "S1")).toEqual({ status: "not_due", nextDueAt: later });
    expect(queue.commands).toEqual([]);
    // Once it is due, it goes; due items go without waiting for the not-yet-due one.
    await put(item("01B"));
    const res = await drainInbox(deps, "S1");
    expect(res.status).toBe("delivered");
    expect(await statuses()).toEqual({ "01A": "pending", "01B": "delivered" });
  });

  it("a manual prompt wins: a drain that read the inbox before it finds the prompt on the queue and waits", async () => {
    const { repo, deps, queue, put, statuses } = await setup();
    await put(item("01A"));

    // The drain reads the inbox and then, before it claims, a manual prompt
    // lands. Simulate the interleaving by running the manual prompt from inside
    // the drain's own read of the inbox.
    const realQuery = repo.queryInbox.bind(repo);
    let interleaved = false;
    repo.queryInbox = async (...a: Parameters<Repository["queryInbox"]>) => {
      const out = await realQuery(...a);
      if (!interleaved) {
        interleaved = true;
        const principal = { sub: "user-sub-1", scopes: ["sessions:write"] } as Principal;
        await sendPrompt(
          { repo, queue: new Queue(), allowedRepos: [], newId: () => "manual" } as ServiceDeps,
          principal,
          "S1",
          { prompt: "hello", whenBusy: "reject" },
        );
      }
      return out;
    };

    // The prompt is on the session's queue from the moment it was accepted, and prompts go first.
    const res = await drainInbox(deps, "S1");
    expect(res).toEqual({ status: "busy" });
    expect(queue.commands).toEqual([]);
    expect(await statuses()).toEqual({ "01A": "pending" });

    // Once the manual turn has started (and settled, the session idle again), the drain goes through.
    repo.queryInbox = realQuery;
    expect(await repo.startQueuedPrompt("S1", "manual")).toBe(true);
    expect((await drainInbox(deps, "S1")).status).toBe("delivered");
  });

  it("a drain that read the session before another writer bumped META's version loses the lock", async () => {
    const { repo, ddb, deps, queue, put, statuses } = await setup();
    await put(item("01A"));

    // Something changes the session (a turn starting) between the drain's read and its claim.
    const realQuery = repo.queryInbox.bind(repo);
    let interleaved = false;
    repo.queryInbox = async (...a: Parameters<Repository["queryInbox"]>) => {
      const out = await realQuery(...a);
      if (!interleaved) {
        interleaved = true;
        const session = await repo.getSession("S1");
        await repo.updateSession("S1", session?.version ?? 0, {});
      }
      return out;
    };

    const res = await drainInbox(deps, "S1");
    expect(res).toEqual({ status: "contended" });
    expect(queue.commands).toEqual([]);
    expect(await statuses()).toEqual({ "01A": "pending" });

    repo.queryInbox = realQuery;
    expect((await drainInbox(deps, "S1")).status).toBe("delivered");
    expect((ddb.get("SESSION#S1", "META") as { version: number }).version).toBeGreaterThan(0);
  });

  it("a session deleted between the drain's read and its bump is a lost race: nothing is claimed or sent", async () => {
    const { repo, ddb, deps, queue, put, statuses } = await setup();
    await put(item("01A"));

    // The delete lands after the drain read the session, before it bumps the version.
    const realQuery = repo.queryInbox.bind(repo);
    let interleaved = false;
    repo.queryInbox = async (...a: Parameters<Repository["queryInbox"]>) => {
      const out = await realQuery(...a);
      if (!interleaved) {
        interleaved = true;
        (ddb.get("SESSION#S1", "META") as { status: string }).status = "deleted";
      }
      return out;
    };

    expect(await drainInbox(deps, "S1")).toEqual({ status: "contended" });
    expect(queue.commands).toHaveLength(0);
    expect(Object.values(await statuses()).filter((v) => v === "delivered")).toHaveLength(0);

    // The next drain (a producer's, or the delete's own drop) finds the session deleted and drops.
    repo.queryInbox = realQuery;
    expect(await drainInbox(deps, "S1")).toEqual({
      status: "dropped",
      dropped: 1,
      reason: "session_deleted",
    });
    expect(await statuses()).toEqual({ "01A": "dropped" });
    expect(queue.commands).toHaveLength(0);
  });

  it("sendPrompt for a session deleted between its read and its bump stores and sends nothing, and says not found", async () => {
    const { repo, ddb, queue } = await setup();
    const principal = { sub: "user-sub-1", scopes: ["sessions:write"] } as Principal;
    const realList = repo.listQueuedPrompts.bind(repo);
    let interleaved = false;
    repo.listQueuedPrompts = async (...a: Parameters<Repository["listQueuedPrompts"]>) => {
      const out = await realList(...a);
      if (!interleaved) {
        interleaved = true;
        (ddb.get("SESSION#S1", "META") as { status: string }).status = "deleted";
      }
      return out;
    };

    await expect(
      sendPrompt(
        { repo, queue, allowedRepos: [], newId: () => "manual" } as ServiceDeps,
        principal,
        "S1",
        { prompt: "hello", whenBusy: "steer" },
      ),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    repo.listQueuedPrompts = realList;
    expect(queue.commands).toHaveLength(0);
    expect(await repo.listQueuedPrompts("S1")).toHaveLength(0);
  });

  it("a retry whose first run stored its prompt, and then the session was deleted, hears what became of it", async () => {
    const { repo, ddb, queue } = await setup();
    const principal = { sub: "user-sub-1", scopes: ["sessions:write"] } as Principal;
    // The first run stored the prompt and died before it sent the command.
    await repo.putQueuedPrompt({
      sessionId: "S1",
      id: "t1",
      prompt: "hello",
      sentAs: "steer",
      claimed: true,
    });
    (ddb.get("SESSION#S1", "META") as { status: string }).status = "deleted";

    const turn = await sendPrompt(
      { repo, queue, allowedRepos: [], newId: () => "other" } as ServiceDeps,
      principal,
      "S1",
      { prompt: "hello", whenBusy: "steer" },
      { run: { ids: ["t1", "c1"], recovered: true } },
    );
    expect(turn).toMatchObject({ id: "t1", status: "failed", stopReason: "session_deleted" });
    expect(queue.commands).toHaveLength(0);

    // Without a stored prompt the retry is told the session is not found.
    await expect(
      sendPrompt(
        { repo, queue, allowedRepos: [], newId: () => "other" } as ServiceDeps,
        principal,
        "S1",
        { prompt: "hello", whenBusy: "steer" },
        { run: { ids: ["t2", "c2"], recovered: true } },
      ),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  it("a session that is gone between the drain's read and its bump is a lost race too (missing)", async () => {
    const { repo, ddb, deps, queue, put, statuses } = await setup();
    await put(item("01A"));
    const realQuery = repo.queryInbox.bind(repo);
    let interleaved = false;
    repo.queryInbox = async (...a: Parameters<Repository["queryInbox"]>) => {
      const out = await realQuery(...a);
      if (!interleaved) {
        interleaved = true;
        ddb.store.delete("SESSION#S1\u0000META");
      }
      return out;
    };

    expect(await drainInbox(deps, "S1")).toEqual({ status: "contended" });
    expect(queue.commands).toHaveLength(0);
    expect(Object.values(await statuses()).filter((v) => v === "delivered")).toHaveLength(0);
  });

  it("sendPrompt for a session that is gone between its read and its bump stores and sends nothing (missing)", async () => {
    const { repo, ddb, queue } = await setup();
    const principal = { sub: "user-sub-1", scopes: ["sessions:write"] } as Principal;
    const realList = repo.listQueuedPrompts.bind(repo);
    let interleaved = false;
    repo.listQueuedPrompts = async (...a: Parameters<Repository["listQueuedPrompts"]>) => {
      const out = await realList(...a);
      if (!interleaved) {
        interleaved = true;
        ddb.store.delete("SESSION#S1\u0000META");
      }
      return out;
    };

    await expect(
      sendPrompt(
        { repo, queue, allowedRepos: [], newId: () => "manual" } as ServiceDeps,
        principal,
        "S1",
        { prompt: "hello", whenBusy: "steer" },
      ),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    repo.listQueuedPrompts = realList;
    expect(queue.commands).toHaveLength(0);
    expect(await repo.listQueuedPrompts("S1")).toHaveLength(0);
  });

  it("a retry whose first run stored its prompt, and the delete lands at the bump, hears what became of the prompt", async () => {
    const { repo, ddb, queue } = await setup();
    const principal = { sub: "user-sub-1", scopes: ["sessions:write"] } as Principal;
    // The first run stored the prompt (claimed for its command) and died before it sent it.
    await repo.putQueuedPrompt({
      sessionId: "S1",
      id: "t1",
      prompt: "hello",
      sentAs: "steer",
      claimed: true,
    });
    // The session is there when the retry reads it, and deleted before the retry bumps its version.
    const realList = repo.listQueuedPrompts.bind(repo);
    let interleaved = false;
    repo.listQueuedPrompts = async (...a: Parameters<Repository["listQueuedPrompts"]>) => {
      const out = await realList(...a);
      if (!interleaved) {
        interleaved = true;
        (ddb.get("SESSION#S1", "META") as { status: string }).status = "deleted";
      }
      return out;
    };

    const turn = await sendPrompt(
      { repo, queue, allowedRepos: [], newId: () => "other" } as ServiceDeps,
      principal,
      "S1",
      { prompt: "hello", whenBusy: "steer" },
      { run: { ids: ["t1", "c1"], recovered: true } },
    );
    expect(interleaved).toBe(true);
    expect(turn).toMatchObject({ id: "t1", status: "failed", stopReason: "session_deleted" });
    expect(queue.commands).toHaveLength(0);
  });

  it("a retry whose prompt had started, and the session was deleted since, answers running like the first call and the turn says what became of it", async () => {
    const { repo, ddb, queue } = await setup();
    const principal = { sub: "user-sub-1", scopes: ["sessions:write"] } as Principal;
    await repo.putQueuedPrompt({
      sessionId: "S1",
      id: "t1",
      prompt: "hello",
      sentAs: "steer",
      claimed: true,
    });
    expect(await repo.startQueuedPrompt("S1", "t1")).toBe(true);
    (ddb.get("SESSION#S1", "META") as { status: string }).status = "deleted";

    const turn = await sendPrompt(
      { repo, queue, allowedRepos: [], newId: () => "other" } as ServiceDeps,
      principal,
      "S1",
      { prompt: "hello", whenBusy: "steer" },
      { run: { ids: ["t1", "c1"], recovered: true } },
    );

    // The same answer a live session gives a retry of a started prompt: what became of the turn
    // is read from the turn.
    expect(turn).toMatchObject({ id: "t1", status: "running", stopReason: null });
    expect(queue.commands).toHaveLength(0);
  });

  it("two drains at once start exactly one turn", async () => {
    const { deps, queue, put } = await setup();
    await put(item("01A"));
    const [a, b] = await Promise.all([drainInbox(deps, "S1"), drainInbox(deps, "S1")]);
    expect([a.status, b.status].sort()).toEqual(["contended", "delivered"]);
    expect(queue.commands).toHaveLength(1);
  });

  it("puts the items back when the wake turn cannot be enqueued", async () => {
    const { deps, queue, put, statuses } = await setup();
    await put(item("01A"));
    queue.failNext = true;
    await expect(drainInbox(deps, "S1")).rejects.toThrow("sqs down");
    expect(await statuses()).toEqual({ "01A": "pending" });
    expect((await drainInbox(deps, "S1")).status).toBe("delivered");
  });

  it("counts a wake turn against the concurrency limit: items stay pending and are retried", async () => {
    const { deps, queue, put, ddb, statuses } = await setup();
    for (let i = 0; i < 2; i++) {
      ddb.put(sessionItem(`R${i}`, { status: "running" }));
    }
    await put(item("01A"));
    const limited = { ...deps, maxCloudSessions: 2 };
    expect(await drainInbox(limited, "S1")).toEqual({ status: "limit", running: 2, limit: 2 });
    expect(queue.commands).toEqual([]);
    expect(await statuses()).toEqual({ "01A": "pending" });
    (ddb.get("SESSION#R0", "META") as { status: string }).status = "idle";
    expect((await drainInbox(limited, "S1")).status).toBe("delivered");
  });

  it("carries autoClose onto the turn", async () => {
    const { deps, queue, put } = await setup();
    await put(item("01A", { autoClose: true, kind: "pr_merged" }));
    await drainInbox(deps, "S1");
    expect((queue.commands[0] as Extract<Command, { kind: "prompt" }>).trigger?.autoClose).toBe(
      true,
    );
  });

  it("releaseInbox only undoes the claim made for that turn", async () => {
    const { repo, put, statuses } = await setup();
    await put(item("01A"));
    await repo.claimInbox("S1", ["01A"], "turn-1");
    await repo.releaseInbox("S1", ["01A"], "other-turn");
    expect(await statuses()).toEqual({ "01A": "delivered" });
    await repo.releaseInbox("S1", ["01A"], "turn-1");
    expect(await statuses()).toEqual({ "01A": "pending" });
  });

  it("merging into a delivered item fails (it must start a new item)", async () => {
    const { repo, put } = await setup();
    await put(item("01A"));
    expect(
      await repo.mergeInboxItem("S1", "01A", { deliveryIds: ["x"], prompt: "p", data: null }),
    ).toBe(true);
    await repo.claimInbox("S1", ["01A"], "t");
    expect(
      await repo.mergeInboxItem("S1", "01A", { deliveryIds: ["y"], prompt: "q", data: null }),
    ).toBe(false);
  });
});

/**
 * Every prompt the API accepts is on the session's prompt queue, under the turn id the call returns,
 * before its command is sent (ADR "Keep every prompt the API accepts on the session's prompt
 * queue"): a launch's first turn, and a prompt sent with each whenBusy value. On the real Repository
 * over the in-memory DynamoDB.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  type Command,
  type CommandQueue,
  drainQueuedPrompts,
  getTurnState,
  launchSession,
  type Principal,
  type ServiceDeps,
  sendPrompt,
} from "../src/index.ts";
import { memoryRepository, sessionItem } from "../src/testing/memory-ddb.ts";

const OWNER = "user-sub-1";
const P: Principal = {
  sub: OWNER,
  clientId: "c",
  scopes: ["sessions:read", "sessions:write", "sessions:delete"],
};
const T0 = Date.parse("2026-02-01T11:00:00.000Z");

/** A command queue that records what the row said at the moment each command was sent. */
class Commands implements CommandQueue {
  commands: Command[] = [];
  failNext = false;
  onEnqueue: ((c: Command) => Promise<void>) | undefined;
  async enqueue(c: Command) {
    await this.onEnqueue?.(c);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("sqs is down");
    }
    this.commands.push(c);
  }
}

async function setup(status = "idle") {
  let n = 0;
  const { repo, ddb } = await memoryRepository(() => T0);
  ddb.put(sessionItem("S1", { createdBy: OWNER, status }));
  const queue = new Commands();
  const deps: ServiceDeps = {
    repo,
    queue,
    allowedRepos: ["octo/*"],
    now: () => T0,
    newId: () => `id-${String(++n).padStart(3, "0")}`,
  };
  const feed = async () => (await repo.readFeed(OWNER, 0, 200)).events;
  return { repo, deps, queue, feed };
}

const feedSchema = () => {
  const dir = fileURLToPath(new URL("../schemas/feed/", import.meta.url));
  const ajv = new Ajv2020({ strict: false });
  return ajv.compile(JSON.parse(readFileSync(`${dir}prompt.failed.json`, "utf8")));
};

describe("a prompt to an idle session is readable under its turn id before its command is sent", () => {
  for (const whenBusy of ["steer", "reject"] as const) {
    it(`${whenBusy}: stored claimed for the command, which starts it from there`, async () => {
      const w = await setup();
      let readAtSend: unknown;
      w.queue.onEnqueue = async (c) => {
        if (c.kind === "prompt") {
          readAtSend = await getTurnState(w.deps, P, "S1", c.turnId);
        }
      };
      const turn = await sendPrompt(w.deps, P, "S1", { prompt: "go", whenBusy });

      expect(readAtSend).toMatchObject({ id: turn.id, status: "queued", sentAs: whenBusy });
      expect(await getTurnState(w.deps, P, "S1", turn.id)).toMatchObject({ status: "queued" });
      expect(await w.repo.getQueuedPrompt("S1", turn.id)).toMatchObject({
        status: "delivered",
        sentAs: whenBusy,
      });
      expect(w.queue.commands).toMatchObject([
        { kind: "prompt", turnId: turn.id, whenBusy, queued: true },
      ]);
    });

    it(`${whenBusy}: a command that cannot be sent fails the prompt with not_sent`, async () => {
      const w = await setup();
      w.queue.failNext = true;
      await expect(sendPrompt(w.deps, P, "S1", { prompt: "go", whenBusy })).rejects.toThrow(
        "sqs is down",
      );
      const [row] = await w.repo.listQueuedPrompts("S1");
      expect(row).toMatchObject({ status: "failed", failReason: "not_sent", sentAs: whenBusy });
      expect(await getTurnState(w.deps, P, "S1", row?.id ?? "")).toMatchObject({
        status: "failed",
        stopReason: "not_sent",
      });
      const failed = (await w.feed()).filter((e) => e.type === "prompt.failed");
      expect(failed).toMatchObject([
        { payload: { turnId: row?.id, whenBusy, reason: "not_sent" } },
      ]);
      const validate = feedSchema();
      expect(validate(failed[0])).toBe(true);
    });
  }

  it("queue: stored queued, as before", async () => {
    const w = await setup();
    const turn = await sendPrompt(w.deps, P, "S1", { prompt: "go", whenBusy: "queue" });
    expect(await w.repo.getQueuedPrompt("S1", turn.id)).toMatchObject({
      status: "queued",
      sentAs: "queue",
    });
    expect(w.queue.commands).toMatchObject([{ kind: "prompt", whenBusy: "queue" }]);
    expect(w.queue.commands[0]).not.toHaveProperty("queued");
  });

  it("a prompt accepted for an idle session makes it busy: the next steer is refused, a queue prompt waits behind it", async () => {
    const w = await setup();
    const first = await sendPrompt(w.deps, P, "S1", { prompt: "one", whenBusy: "steer" });
    await expect(
      sendPrompt(w.deps, P, "S1", { prompt: "two", whenBusy: "steer" }),
    ).rejects.toMatchObject({ reason: "steer_unsupported" });
    const second = await sendPrompt(w.deps, P, "S1", { prompt: "three", whenBusy: "queue" });
    expect(second.status).toBe("queued");
    expect((await w.repo.listQueuedPrompts("S1")).map((q) => [q.id, q.status])).toEqual([
      [first.id, "delivered"],
      [second.id, "queued"],
    ]);
  });

  it("a claim whose command was lost is taken back by a drain of the idle session and runs under the same id", async () => {
    let now = T0;
    const { repo, ddb } = await memoryRepository(() => now);
    ddb.put(sessionItem("S1", { createdBy: OWNER, status: "idle" }));
    const queue = new Commands();
    let n = 0;
    const deps: ServiceDeps = {
      repo,
      queue,
      allowedRepos: [],
      now: () => now,
      newId: () => `id-${++n}`,
    };
    const turn = await sendPrompt(deps, P, "S1", { prompt: "go", whenBusy: "steer" });
    queue.commands.length = 0; // the command is lost
    expect(await drainQueuedPrompts(deps, "S1")).toEqual({ status: "in_flight", turnId: turn.id });
    now += 31 * 60 * 1000;
    expect(await drainQueuedPrompts(deps, "S1")).toEqual({ status: "delivered", turnId: turn.id });
    expect(queue.commands).toMatchObject([{ kind: "prompt", turnId: turn.id, queued: true }]);
  });
});

describe("a launch's first turn is readable under its turn id before the launch command is sent", () => {
  it("is stored claimed, and the launch command carries its id", async () => {
    const w = await setup();
    let readAtSend: unknown;
    w.queue.onEnqueue = async (c) => {
      if (c.kind === "launch" && c.turnId) {
        readAtSend = await getTurnState(w.deps, P, c.sessionId, c.turnId);
      }
    };
    const session = await launchSession(w.deps, P, { repos: ["octo/a"], prompt: "build it" });
    const [launch] = w.queue.commands;
    expect(launch).toMatchObject({ kind: "launch", sessionId: session.id, prompt: "build it" });
    const turnId = launch?.kind === "launch" ? launch.turnId : undefined;
    expect(typeof turnId).toBe("string");
    // The launch answers with the id its first turn runs under.
    expect(session.firstTurnId).toBe(turnId);
    expect(readAtSend).toMatchObject({ id: turnId, status: "queued", sentAs: "launch" });
    expect(await w.repo.getQueuedPrompt(session.id, turnId ?? "")).toMatchObject({
      status: "delivered",
      sentAs: "launch",
    });
  });

  it("a launch command that cannot be sent fails the first turn with not_sent, said as a launch", async () => {
    const w = await setup();
    w.queue.failNext = true;
    await expect(
      launchSession(w.deps, P, { repos: ["octo/a"], prompt: "build it" }),
    ).rejects.toThrow("sqs is down");
    const failed = (await w.feed()).filter((e) => e.type === "prompt.failed");
    expect(failed).toMatchObject([{ payload: { launch: true, reason: "not_sent" } }]);
    expect(failed[0]?.payload).not.toHaveProperty("whenBusy");
    expect(feedSchema()(failed[0])).toBe(true);
  });
});

describe("prompt.failed stays readable", () => {
  it("an event written before whenBusy could be anything but queue still validates", () => {
    const validate = feedSchema();
    expect(
      validate({
        v: 1,
        id: "e1",
        seq: 1,
        ts: "2026-02-01T11:00:00.000Z",
        effect: "annotation",
        sessionId: "S1",
        pr: null,
        source: "bridge",
        type: "prompt.failed",
        payload: { turnId: "t1", whenBusy: "queue", reason: "session_deleted" },
      }),
    ).toBe(true);
  });
});

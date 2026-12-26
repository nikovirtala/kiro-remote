/**
 * What a task on a turn says when its session was deleted (issue 5wjjcxb0, design
 * docs/design/delete-during-a-turn.md section 5.6): the turn ran, had ended, or never began.
 *
 * Every case is built from stored rows, written by the real core Repository over the in-memory
 * DynamoDB (the world of view-world.ts), the way the bridge and the API write them, and read
 * twice: through the service (what /mcp does) and through the REST API (what the stdio command
 * does, over the HTTP client).
 */

import {
  failOpenQueuedPrompts,
  queuedPromptSk,
  type Repository,
  sessionPk,
} from "@nikovirtala/kiro-remote-core";
import { describe, expect, it } from "vitest";
import type { ToolClient } from "../src/client.ts";
import { deletedSessionWords, SESSION_DELETED_WORDS, TurnTaskStore } from "../src/tasks/index.ts";
import { buildWorld, login, restClientFor, type World } from "./view-world.ts";

const WHILE_RAN = "The session was deleted while the turn ran.";
const AFTER_ENDED = "The session was deleted after the turn had ended.";
const BEFORE_PROMPT = "The session was deleted before the prompt ran.";
const S = "S1";
const T = "T1";
const NOW = Date.parse("2026-12-26T10:00:00.000Z");

const who = login();
const taskId = (sessionId = S, turnId = T) =>
  // Created at the clock of the test, with no expiry.
  Buffer.from(JSON.stringify([1, sessionId, turnId, NOW, null])).toString("base64url");

type Clients = Record<"the service" | "REST (stdio)", (w: World) => ToolClient>;
const CLIENTS: Clients = {
  "the service": (w) => w.client,
  "REST (stdio)": (w) => restClientFor(w, who) as unknown as ToolClient,
};

function store(client: ToolClient) {
  return new TurnTaskStore({ client, principal: () => who, now: () => NOW });
}

/**
 * What the bridge's delete writes (`finishDelete`, then `endInterruptedTurn` in lambda-consumer.ts):
 * the session `deleted` with the turn it found running, then that turn ended as failed. Both are
 * calls of the real repository; the first ending of a turn stands.
 */
async function deleteSession(repo: Repository, id = S) {
  await repo.patchSession(id, (item) => ({
    status: "deleted",
    activeTurnId: null,
    ...(item.activeTurnId ? { deletedTurnId: item.activeTurnId } : {}),
  }));
  const row = await repo.getSession(id);
  if (row?.deletedTurnId) {
    await repo.finishTurn(id, row.deletedTurnId, {
      status: "failed",
      stopReason: "session_deleted",
    });
  }
}

/** The cases, each as the records a deployment would hold. */
const CASES = {
  "a turn that ran when the delete came": {
    words: WHILE_RAN,
    ended: false,
    async build(w: World) {
      w.session(S, { status: "running", activeTurnId: T });
      await w.turn(S, T, "running");
      await deleteSession(w.repo);
    },
  },
  "a turn that had completed before the delete": {
    words: AFTER_ENDED,
    ended: true,
    async build(w: World) {
      w.session(S, { status: "running", activeTurnId: T });
      await w.turn(S, T, "running");
      await w.repo.finishTurn(S, T, { status: "completed", stopReason: null });
      w.patch(S, { status: "idle", activeTurnId: null });
      await deleteSession(w.repo);
    },
  },
  "a turn recorded after the delete, whose prompt never reached Kiro": {
    words: WHILE_RAN,
    ended: false,
    async build(w: World) {
      w.session(S, { status: "idle" });
      await deleteSession(w.repo);
      // putTurn sees the deleted session and ends the row it wrote as failed (session_deleted).
      expect(await w.turn(S, T, "running")).toBe("deleted");
    },
  },
  "a prompt that waited on the queue": {
    words: BEFORE_PROMPT,
    ended: undefined,
    async build(w: World) {
      w.session(S, { status: "running", activeTurnId: "T0" });
      await w.repo.putQueuedPrompt({ sessionId: S, id: T, prompt: "later" });
      // DELETE fails each queued prompt first, then the session is deleted.
      await failOpenQueuedPrompts(w.service, S, { reason: "session_deleted", source: "rest" });
      await deleteSession(w.repo);
    },
  },
  "a prompt that was claimed and not started": {
    words: BEFORE_PROMPT,
    ended: undefined,
    async build(w: World) {
      w.session(S, { status: "idle" });
      await w.repo.putQueuedPrompt({ sessionId: S, id: T, prompt: "later", claimed: true });
      await failOpenQueuedPrompts(w.service, S, { reason: "session_deleted", source: "rest" });
      await deleteSession(w.repo);
    },
  },
} as const;

describe.each(Object.entries(CLIENTS))(
  "a task on a turn of a deleted session, read through %s",
  (_name, clientOf) => {
    it.each(Object.entries(CASES))("%s", async (_case, c) => {
      const w = buildWorld();
      await c.build(w);
      const task = await store(clientOf(w)).get(taskId());
      // The status is the one the task had before the words: failed, for the reason session_deleted.
      expect(task).toMatchObject({
        status: "failed",
        statusMessage: c.words,
        error: {
          code: -32603,
          message: c.words,
          data: { sessionId: S, turnId: T, status: "failed", reason: "session_deleted" },
        },
      });
    });

    it("a launch's first turn that never started says that the prompt did not run", async () => {
      const w = buildWorld();
      w.session(S, { status: "provisioning" });
      await w.repo.putQueuedPrompt({
        sessionId: S,
        id: T,
        prompt: "first",
        sentAs: "launch",
        claimed: true,
      });
      await failOpenQueuedPrompts(w.service, S, { reason: "session_deleted", source: "rest" });
      await deleteSession(w.repo);
      expect(await store(clientOf(w)).get(taskId())).toMatchObject({
        status: "failed",
        statusMessage: BEFORE_PROMPT,
      });
    });

    it("a turn that failed or was cancelled by itself keeps its own words and status", async () => {
      const w = buildWorld();
      w.session(S, { status: "running", activeTurnId: "T3" });
      for (const [id, status, stopReason] of [
        ["T1", "failed", "sandbox_crashed"],
        ["T2", "cancelled", "cancelled"],
        ["T3", "running", null],
      ] as const) {
        await w.turn(S, id, "running");
        if (status !== "running") {
          await w.repo.finishTurn(S, id, { status, stopReason });
        }
      }
      await deleteSession(w.repo);
      const read = store(clientOf(w));
      expect(await read.get(taskId(S, "T1"))).toMatchObject({
        status: "failed",
        statusMessage: "The Kiro turn failed: sandbox_crashed.",
      });
      expect(await read.get(taskId(S, "T2"))).toMatchObject({ status: "cancelled" });
      expect(await read.get(taskId(S, "T3"))).toMatchObject({
        status: "failed",
        statusMessage: WHILE_RAN,
      });
    });

    it("a session that Kiro says is gone keeps its own text, with no field to tell the cases apart", async () => {
      const w = buildWorld();
      w.session(S, { status: "running", activeTurnId: T });
      await w.turn(S, T, "running");
      w.patch(S, {
        status: "deleted",
        activeTurnId: null,
        deletedReason: "external",
        deletedTurnId: T,
      });
      await w.repo.finishTurn(S, T, { status: "failed", stopReason: "session_deleted_externally" });
      const task = await store(clientOf(w)).get(taskId());
      expect(task).toMatchObject({
        status: "failed",
        statusMessage:
          "The session was deleted outside kiro-remote (in Kiro) before the prompt ran.",
      });
    });

    it("a live session's turns are unchanged: completed stays completed, running stays working", async () => {
      const w = buildWorld();
      w.session(S, { status: "running", activeTurnId: "T2" });
      await w.turn(S, "T2", "running");
      await w.turn(S, T, "running");
      await w.repo.finishTurn(S, T, { status: "completed", stopReason: null });
      const read = store(clientOf(w));
      expect(await read.get(taskId(S, "T2"))).toMatchObject({ status: "working" });
      expect((await read.get(taskId()))?.status).toMatch(/^(completed|working)$/);
    });
  },
);

describe("the read behind the task", () => {
  it("says which it was in endedBeforeDelete, through the service and over REST alike", async () => {
    const w = buildWorld();
    await CASES["a turn that ran when the delete came"].build(w);
    w.session("S2", { status: "running", activeTurnId: "T9" });
    await w.turn("S2", "T9", "running");
    await w.repo.finishTurn("S2", "T9", { status: "completed", stopReason: null });
    await deleteSession(w.repo, "S2");
    for (const clientOf of Object.values(CLIENTS)) {
      const client = clientOf(w);
      expect(await client.getTurn(who, S, T)).toMatchObject({
        status: "failed",
        stopReason: "session_deleted",
        endedBeforeDelete: false,
      });
      expect(await client.getTurn(who, "S2", "T9")).toMatchObject({
        status: "failed",
        stopReason: "session_deleted",
        endedBeforeDelete: true,
      });
    }
  });

  it("leaves the field out for a prompt that never ran, which says how it was sent instead", async () => {
    const w = buildWorld();
    await CASES["a prompt that waited on the queue"].build(w);
    for (const clientOf of Object.values(CLIENTS)) {
      const turn = await clientOf(w).getTurn(who, S, T);
      expect(turn).toMatchObject({
        status: "failed",
        stopReason: "session_deleted",
        sentAs: "queue",
      });
      expect(turn).not.toHaveProperty("endedBeforeDelete");
    }
  });

  it("does not answer for another user's deleted session, as for a missing one", async () => {
    const w = buildWorld();
    await CASES["a turn that ran when the delete came"].build(w);
    const other = login({ sub: "user-2" });
    expect(await w.client.getTurn(other, S, T)).toBeNull();
    expect(
      await (restClientFor(w, other) as unknown as ToolClient).getTurn(other, S, T),
    ).toBeNull();
    expect(
      await (restClientFor(w, other) as unknown as ToolClient).getTurn(other, "nope", T),
    ).toBeNull();
  });

  it("answers 404 for a turn that does not exist, also on a deleted session", async () => {
    const w = buildWorld();
    await CASES["a turn that ran when the delete came"].build(w);
    for (const clientOf of Object.values(CLIENTS)) {
      expect(await clientOf(w).getTurn(who, S, "nope")).toBeNull();
    }
  });
});

describe("the answer of the turn route for a deleted session", () => {
  const rest = (w: World) => restClientFor(w, who) as unknown as ToolClient;

  it("leaves the prompt out for a deleted session and keeps it for a live one", async () => {
    const w = buildWorld();
    await CASES["a turn that ran when the delete came"].build(w);
    expect(await rest(w).getTurn(who, S, T)).not.toHaveProperty("prompt");
    const q = buildWorld();
    await CASES["a prompt that waited on the queue"].build(q);
    expect(await rest(q).getTurn(who, S, T)).not.toHaveProperty("prompt");
    const live = buildWorld();
    live.session(S, { status: "running", activeTurnId: T });
    await live.turn(S, T, "running");
    expect(await rest(live).getTurn(who, S, T)).toHaveProperty("prompt", `prompt of ${T}`);
  });

  it("says that a turn that had completed before its session was found gone in Kiro had ended", async () => {
    const w = buildWorld();
    w.session(S, { status: "running", activeTurnId: T });
    await w.turn(S, T, "running");
    await w.repo.finishTurn(S, T, { status: "completed", stopReason: null });
    w.patch(S, { status: "deleted", activeTurnId: null, deletedReason: "external" });
    for (const clientOf of Object.values(CLIENTS)) {
      expect(await clientOf(w).getTurn(who, S, T)).toMatchObject({
        status: "failed",
        stopReason: "session_deleted",
        endedBeforeDelete: true,
      });
      expect(await store(clientOf(w)).get(taskId())).toMatchObject({ statusMessage: AFTER_ENDED });
    }
  });

  it("says that the turn ran when its record says session_deleted and the session still reads live", async () => {
    const w = buildWorld();
    w.session(S, { status: "running", activeTurnId: T });
    await w.turn(S, T, "running");
    // The delete ended the turn after the session was read as live.
    await w.repo.finishTurn(S, T, { status: "failed", stopReason: "session_deleted" });
    for (const clientOf of Object.values(CLIENTS)) {
      expect(await clientOf(w).getTurn(who, S, T)).toMatchObject({
        status: "failed",
        stopReason: "session_deleted",
        endedBeforeDelete: false,
      });
      expect(await store(clientOf(w)).get(taskId())).toMatchObject({
        status: "failed",
        statusMessage: WHILE_RAN,
      });
    }
  });
});

describe("records that have expired", () => {
  it("a prompt that never ran and whose queue row expired is not found: there is no record to say anything", async () => {
    const w = buildWorld();
    await CASES["a prompt that waited on the queue"].build(w);
    w.ddb.store.delete(`${sessionPk(S)}\u0000${queuedPromptSk(T)}`);
    for (const clientOf of Object.values(CLIENTS)) {
      expect(await store(clientOf(w)).get(taskId())).toBeUndefined();
    }
  });

  it("a turn keeps its words when its queue row has expired: the turn record has no expiry and is read first", async () => {
    const w = buildWorld();
    w.session(S, { status: "running" });
    await w.repo.putQueuedPrompt({ sessionId: S, id: T, prompt: "p", claimed: true });
    await w.turn(S, T, "running");
    await w.repo.startQueuedPrompt(S, T);
    w.patch(S, { activeTurnId: T });
    await deleteSession(w.repo);
    w.ddb.store.delete(`${sessionPk(S)}\u0000${queuedPromptSk(T)}`);
    for (const clientOf of Object.values(CLIENTS)) {
      expect(await store(clientOf(w)).get(taskId())).toMatchObject({ statusMessage: WHILE_RAN });
    }
  });
});

describe("a server that does not send the field", () => {
  /** The answer of an older server: the same record, without `endedBeforeDelete`. */
  const withoutField = (_path: string, res: { status: number; body: string }) => {
    if (res.status !== 200) return res;
    const { endedBeforeDelete: _drop, ...rest } = JSON.parse(res.body);
    return { status: 200, body: JSON.stringify(rest) };
  };

  it("says only that the session was deleted for a turn with its own record, which is still true", async () => {
    for (const name of [
      "a turn that ran when the delete came",
      "a turn that had completed before the delete",
    ] as const) {
      const v = buildWorld();
      await CASES[name].build(v);
      const task = await store(restClientFor(v, who, withoutField) as unknown as ToolClient).get(
        taskId(),
      );
      expect(task).toMatchObject({
        status: "failed",
        statusMessage: SESSION_DELETED_WORDS.unknown,
      });
    }
  });

  it("still says that a prompt read from the queue did not run", async () => {
    const w = buildWorld();
    await CASES["a prompt that waited on the queue"].build(w);
    const task = await store(restClientFor(w, who, withoutField) as unknown as ToolClient).get(
      taskId(),
    );
    expect(task).toMatchObject({ status: "failed", statusMessage: BEFORE_PROMPT });
  });

  it("an older server that hides a deleted session leaves the task not found, and a client says nothing", async () => {
    const w = buildWorld();
    await CASES["a turn that ran when the delete came"].build(w);
    const hides = (_p: string, res: { status: number; body: string }) =>
      res.status === 200 ? { status: 404, body: "{}" } : res;
    expect(
      await store(restClientFor(w, who, hides) as unknown as ToolClient).get(taskId()),
    ).toBeUndefined();
  });

  it("chooses the words from the field first, then from how the prompt was sent", () => {
    expect(deletedSessionWords({ endedBeforeDelete: true })).toBe(AFTER_ENDED);
    expect(deletedSessionWords({ endedBeforeDelete: false })).toBe(WHILE_RAN);
    expect(deletedSessionWords({ endedBeforeDelete: false, sentAs: "queue" })).toBe(WHILE_RAN);
    expect(deletedSessionWords({ sentAs: "launch" })).toBe(BEFORE_PROMPT);
    expect(deletedSessionWords({})).toBe("The session was deleted.");
  });
});

describe("the delete and the end of the turn in the same second", () => {
  // The first ending of a turn stands (finishTurn), so the stored status decides, not the clock.
  const frozen = () => buildWorld({ now: () => NOW });

  async function setup(w: World) {
    w.session(S, { status: "running", activeTurnId: T });
    await w.turn(S, T, "running");
  }

  it("the turn completes first: the delete finds it ended, and the task says so", async () => {
    const w = frozen();
    await setup(w);
    expect(await w.repo.finishTurn(S, T, { status: "completed", stopReason: null })).toBe("ended");
    await deleteSession(w.repo);
    expect(await w.repo.finishTurn(S, T, { status: "failed", stopReason: "session_deleted" })).toBe(
      "already_ended",
    );
    const row = await w.repo.getTurn(S, T);
    expect(row).toMatchObject({ status: "completed", endedAt: new Date(NOW).toISOString() });
    for (const clientOf of Object.values(CLIENTS)) {
      expect(await store(clientOf(w)).get(taskId())).toMatchObject({
        status: "failed",
        statusMessage: AFTER_ENDED,
      });
    }
  });

  it("the delete ends the turn first: the turn's own ending is refused, and the task says it ran", async () => {
    const w = frozen();
    await setup(w);
    await deleteSession(w.repo);
    // The worker finishes in the same second, and finds the turn ended.
    expect(await w.repo.finishTurn(S, T, { status: "completed", stopReason: null })).toBe(
      "already_ended",
    );
    const row = await w.repo.getTurn(S, T);
    expect(row).toMatchObject({
      status: "failed",
      stopReason: "session_deleted",
      endedAt: new Date(NOW).toISOString(),
    });
    for (const clientOf of Object.values(CLIENTS)) {
      expect(await store(clientOf(w)).get(taskId())).toMatchObject({
        status: "failed",
        statusMessage: WHILE_RAN,
      });
    }
  });
});

describe("a session that goes away between the two reads of a completed task", () => {
  it.each(Object.entries(CLIENTS))(
    "says that the turn had ended, through %s",
    async (_name, clientOf) => {
      const w = buildWorld();
      w.session(S, { status: "running", activeTurnId: T });
      await w.turn(S, T, "running");
      await w.repo.finishTurn(S, T, { status: "completed", stopReason: null });
      w.patch(S, { status: "idle", activeTurnId: null });
      const real = clientOf(w);
      // The delete lands after the task read the turn, and before it reads the transcript.
      const client = new Proxy(real, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "getTurn") return value;
          return async (...args: Parameters<ToolClient["getTurn"]>) => {
            const turn = await target.getTurn(...args);
            await deleteSession(w.repo);
            return turn;
          };
        },
      });
      const task = await store(client).get(taskId());
      expect(task).toMatchObject({ status: "failed", statusMessage: AFTER_ENDED });
    },
  );
});

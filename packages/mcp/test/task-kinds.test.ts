/**
 * Task ids that name the kind of work a task follows (?3): the id format, the store that
 * dispatches on the kind, and each kind's retention and polling. A kind without a store answers
 * like an unknown id.
 */

import type { TaskV2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import { describe, expect, it } from "vitest";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import {
  decodeTaskId,
  encodeTaskId,
  KindTaskStore,
  kindOf,
  TASK_KIND_DEFAULTS,
  TASK_POLL_INTERVAL_MS,
  TASK_TTL_MS,
  TaskNotDurableError,
  type TaskRef,
  type TaskStore,
  TasksExtension,
} from "../src/tasks/index.ts";
import { buildInProcess, modernCall, TASKS_CAPABILITY } from "./helpers.ts";
import { P } from "./tasks-fixtures.ts";

/** A turn task id the deployed server handed out on 2026-11-28, before kinds existed. */
const MINTED_BEFORE =
  "WzEsIjAxTThHUU4zNVA3VDE5QkFHUUZCMUZITUJDIiwiMDFNOEdRWlcwSlBEQzRaV0FCRUZQU0JKTkciLDE3OTU4NTgzNjI0NTEsODY0MDAwMDBd";

const encodeArray = (array: unknown[]) =>
  Buffer.from(JSON.stringify(array), "utf8").toString("base64url");

describe("the task id names a kind", () => {
  it("an id minted before kinds existed decodes to the same turn, and encodes back to itself", () => {
    const ref = decodeTaskId(MINTED_BEFORE);
    expect(ref).toEqual({
      sessionId: "01M8GQN35P7T19BAGQFB1FHMBC",
      turnId: "01M8GQZW0JPDC4ZWABEFPSBJNG",
      createdAtMs: 1795858362451,
      ttlMs: 86_400_000,
    });
    expect(ref && kindOf(ref)).toBe("turn");
    expect(ref && encodeTaskId(ref)).toBe(MINTED_BEFORE);
  });

  it.each<[string, TaskRef]>([
    ["turn", { sessionId: "s1", turnId: "t1", createdAtMs: 5, ttlMs: 1000 }],
    ["delete", { kind: "delete", sessionId: "s1", createdAtMs: 5, ttlMs: 1000 }],
    [
      "wait",
      {
        kind: "wait",
        sessionId: "s1",
        pr: "octo/repo#12",
        sinceMs: 4,
        createdAtMs: 5,
        ttlMs: null,
      },
    ],
  ])("a %s ref round-trips", (kind, ref) => {
    const id = encodeTaskId(ref);
    expect(decodeTaskId(id)).toEqual(ref);
    expect(kindOf(ref)).toBe(kind);
  });

  it("a turn task keeps the version-1 form, the other kinds use version 2", () => {
    const turn = encodeTaskId({ sessionId: "s1", turnId: "t1", createdAtMs: 5, ttlMs: 10 });
    expect(JSON.parse(Buffer.from(turn, "base64url").toString())[0]).toBe(1);
    const del = encodeTaskId({ kind: "delete", sessionId: "s1", createdAtMs: 5, ttlMs: 10 });
    expect(JSON.parse(Buffer.from(del, "base64url").toString())).toEqual([
      2,
      "delete",
      "s1",
      5,
      10,
    ]);
  });

  it.each([
    ["an unknown version", [3, "delete", "s1", 5, 10]],
    ["an unknown kind", [2, "merge", "s1", 5, 10]],
    ["version 2 with the turn form", [2, "s1", "t1", 5, 10]],
    ["a wait without its pr", [2, "wait", "s1", 4, 5, 10]],
    ["a wait in the form before since existed", [2, "wait", "s1", "octo/repo#1", 5, 10]],
    ["a wait with a pr that is not owner/repo#n", [2, "wait", "s1", "octo/repo", 4, 5, 10]],
    ["a wait with pr #0", [2, "wait", "s1", "octo/repo#0", 4, 5, 10]],
    ["a wait with a negative since", [2, "wait", "s1", "octo/repo#1", -1, 5, 10]],
    ["a wait with a since that is not a number", [2, "wait", "s1", "octo/repo#1", "x", 5, 10]],
    ["a delete with a bad session id", [2, "delete", "../s1", 5, 10]],
    ["a delete with a negative time", [2, "delete", "s1", -1, 10]],
    ["a delete with a zero TTL", [2, "delete", "s1", 5, 0]],
    ["a delete with an extra field", [2, "delete", "s1", "x", 5, 10]],
  ])("%s is not a task id", (_name, array) => {
    expect(decodeTaskId(encodeArray(array))).toBeUndefined();
  });

  it("a second spelling of a kinded id is refused (non-canonical base64url)", () => {
    const id = encodeTaskId({
      kind: "wait",
      sessionId: "s1",
      pr: "o/r#1",
      sinceMs: 1,
      createdAtMs: 1,
      ttlMs: 9,
    });
    expect(decodeTaskId(`${id}A`)).toBeUndefined();
  });
});

/** A store that answers every call, so the dispatcher's routing is what is tested. */
class Echo implements TaskStore {
  readonly calls: string[] = [];
  async create() {
    this.calls.push("create");
    return { taskId: "x" } as TaskV2;
  }
  async get(taskId: string) {
    this.calls.push(`get ${taskId}`);
    return { taskId } as never;
  }
  async update(taskId: string) {
    this.calls.push(`update ${taskId}`);
    return true;
  }
  async cancel(taskId: string) {
    this.calls.push(`cancel ${taskId}`);
    return true;
  }
}

describe("the store dispatches on the kind", () => {
  const turnId = encodeTaskId({ sessionId: "s1", turnId: "t1", createdAtMs: 5, ttlMs: 10 });
  const deleteId = encodeTaskId({ kind: "delete", sessionId: "s1", createdAtMs: 5, ttlMs: 10 });
  const waitId = encodeTaskId({
    kind: "wait",
    sessionId: "s1",
    pr: "octo/repo#7",
    sinceMs: 5,
    createdAtMs: 5,
    ttlMs: 10,
  });

  it("a turn id goes to the turn store, and each method reaches it", async () => {
    const turn = new Echo();
    const store = new KindTaskStore({ turn });
    expect(await store.get(turnId)).toEqual({ taskId: turnId });
    expect(await store.update(turnId, {})).toBe(true);
    expect(await store.cancel(turnId)).toBe(true);
    await store.create({ ttlMs: 1, context: { sessionId: "s1", turnId: "t1" } });
    expect(turn.calls).toEqual([`get ${turnId}`, `update ${turnId}`, `cancel ${turnId}`, "create"]);
  });

  it("a delete or wait id, which no store serves yet, is not found on get, update and cancel", async () => {
    const turn = new Echo();
    const store = new KindTaskStore({ turn });
    for (const id of [deleteId, waitId, "not-a-task"]) {
      expect(await store.get(id)).toBeUndefined();
      expect(await store.update(id, {})).toBe(false);
      expect(await store.cancel(id)).toBe(false);
    }
    expect(turn.calls).toEqual([]);
  });

  it("a create for a kind no store serves, or an unknown kind, cannot back a task", async () => {
    const store = new KindTaskStore({ turn: new Echo() });
    for (const kind of ["delete", "wait", "merge"]) {
      await expect(store.create({ ttlMs: 1, context: { kind } })).rejects.toBeInstanceOf(
        TaskNotDurableError,
      );
    }
  });

  it("over /mcp, a well-formed wait id for a session the caller does not own answers Task not found", async () => {
    const h = buildInProcess();
    h.seedSession({ id: "s1", status: "idle", createdBy: "someone-else" });
    const handler = createHttpTransportHandler({ client: h.client });
    // A live TTL, so the answer comes from the ownership check and not from an expired id.
    const taskId = encodeTaskId({
      kind: "wait",
      sessionId: "s1",
      pr: "octo/repo#7",
      sinceMs: Date.now(),
      createdAtMs: Date.now(),
      ttlMs: null,
    });
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const { json } = await modernCall(handler, P, method, {
        taskId,
        ...(method === "tasks/update" ? { inputResponses: {} } : {}),
        _meta: TASKS_CAPABILITY,
      });
      expect(json.error).toMatchObject({ code: -32602, message: "Task not found" });
    }
  });
});

describe("each kind has its own retention and polling", () => {
  it("a turn keeps today's values", () => {
    expect(TASK_KIND_DEFAULTS.turn).toEqual({
      ttlMs: TASK_TTL_MS,
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
    });
    expect(TASK_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(TASK_POLL_INTERVAL_MS).toBe(5_000);
  });

  it.each(["turn", "delete", "wait"] as const)(
    "a %s task is created with its kind's TTL and poll interval",
    async (kind) => {
      const seen: unknown[] = [];
      const store: TaskStore = {
        async create(params) {
          seen.push(params);
          return { taskId: "x", status: "working" } as TaskV2;
        },
        get: async () => undefined,
        update: async () => false,
        cancel: async () => false,
      };
      const extension = new TasksExtension(store);
      const ctx = {
        mcpReq: {
          envelope: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { "io.modelcontextprotocol/tasks": {} },
            },
          },
        },
      } as never;
      await extension.create(ctx, { context: kind === "turn" ? {} : { kind } });
      expect(seen).toEqual([
        expect.objectContaining({
          ttlMs: TASK_KIND_DEFAULTS[kind].ttlMs,
          pollIntervalMs: TASK_KIND_DEFAULTS[kind].pollIntervalMs,
        }),
      ]);
    },
  );

  it("the extension's options, and the call's own values, still win over the kind's", async () => {
    const seen: { ttlMs: number | null; pollIntervalMs?: number }[] = [];
    const store: TaskStore = {
      async create(params) {
        seen.push(params);
        return { taskId: "x", status: "working" } as TaskV2;
      },
      get: async () => undefined,
      update: async () => false,
      cancel: async () => false,
    };
    const ctx = {
      mcpReq: {
        envelope: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/tasks": {} },
          },
        },
      },
    } as never;
    await new TasksExtension(store, { defaultTtlMs: null, defaultPollIntervalMs: 10 }).create(ctx, {
      context: { kind: "wait" },
    });
    await new TasksExtension(store).create(ctx, { ttlMs: 7, pollIntervalMs: 3 });
    expect(seen.map((s) => [s.ttlMs, s.pollIntervalMs])).toEqual([
      [null, 10],
      [7, 3],
    ]);
  });
});

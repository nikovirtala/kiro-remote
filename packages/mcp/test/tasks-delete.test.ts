/**
 * kiro_delete_session answers with a task that completes when the session is deleted (?7), driven
 * by the Tasks requester published with the extension (@modelcontextprotocol/ext-tasks/client)
 * over /mcp and over stdio. The test plays the bridge: it marks the session deleted.
 */

import { resultFromTaskOutcome, withTasks } from "@modelcontextprotocol/ext-tasks/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  DELETE_RESEND_AFTER_MS,
  DELETE_RETRY_WINDOW_MS,
  DELETE_TASK_TTL_MS,
  MAX_CLOUD_SESSIONS,
  RECONCILE_INTERVAL_HOURS,
} from "@nikovirtala/kiro-remote-core";
import { describe, expect, it, vi } from "vitest";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { callTool, createMcpServerFactory } from "../src/server.ts";
import { DELETING_MESSAGE } from "../src/tasks/delete-store.ts";
import { DeleteTaskStore, TASK_KIND_DEFAULTS } from "../src/tasks/index.ts";
import {
  buildInProcess,
  type InProcHarness,
  modernCall,
  principal,
  type RpcAnswer,
  TASKS_CAPABILITY,
} from "./helpers.ts";
import { httpPort, pipePort } from "./tasks-port.ts";

const P = principal();
const TASKS = { defaultPollIntervalMs: 10 } as const;
const SESSION = "01KB0SESSION0000000DELETE1";

function harness(status = "idle") {
  const h = buildInProcess();
  h.seedSession({ id: SESSION, status });
  return h;
}

/** The bridge's markDeleted, as the task reads it (the fake DynamoDB applies no update expressions). */
function markDeleted(h: InProcHarness) {
  const key = `SESSION#${SESSION}\u0000META`;
  const row = h.ddb.items.get(key);
  if (!row) throw new Error("no such session");
  h.ddb.put({
    ...row,
    status: "deleted",
    activeTurnId: null,
    updatedAt: "2026-11-29T22:00:00.000Z",
  });
}

describe("kiro_delete_session over /mcp", () => {
  it("answers with a task that is working until the session is deleted, then completed", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));

    const execution = await session.callTool("kiro_delete_session", { sessionId: SESSION });
    expect(execution.kind).toBe("task");
    if (execution.kind !== "task") throw new Error("expected a task");
    expect(await session.task(execution.handle.taskId).snapshot()).toMatchObject({
      status: "working",
      statusMessage: "The session is being deleted.",
    });
    expect(h.queue.commands.map((c) => c.kind)).toEqual(["delete"]);

    markDeleted(h);
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("completed");
    expect(resultFromTaskOutcome(outcome)).toMatchObject({
      content: [{ type: "text", text: JSON.stringify({ sessionId: SESSION, status: "deleted" }) }],
      structuredContent: { sessionId: SESSION, status: "deleted" },
    });
    await session.close();
  });

  it("completes with unconfirmed: true, and says to look in Kiro Web, when Kiro never confirmed it", async () => {
    const h = harness("running");
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    const execution = await session.callTool("kiro_delete_session", { sessionId: SESSION });
    if (execution.kind !== "task") throw new Error("expected a task");

    // What the bridge writes when it closes the record without Kiro's answer.
    const key = `SESSION#${SESSION}\u0000META`;
    h.ddb.put({
      ...(h.ddb.items.get(key) as Record<string, unknown>),
      status: "deleted",
      activeTurnId: null,
      deletedReason: "unconfirmed",
      updatedAt: "2026-11-30T22:00:00.000Z",
    });
    const { outcome } = await execution.settle();

    expect(outcome.status).toBe("completed");
    expect(resultFromTaskOutcome(outcome)).toMatchObject({
      structuredContent: { sessionId: SESSION, status: "deleted", unconfirmed: true },
    });
    expect(await session.task(execution.handle.taskId).snapshot()).toMatchObject({
      status: "completed",
      statusMessage: expect.stringContaining("Kiro Web"),
    });
    await session.close();
  });

  it("a session Kiro confirmed completes with no unconfirmed field and no message", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    const execution = await session.callTool("kiro_delete_session", { sessionId: SESSION });
    if (execution.kind !== "task") throw new Error("expected a task");
    markDeleted(h);

    const { outcome } = await execution.settle();

    expect(resultFromTaskOutcome(outcome)).toMatchObject({
      structuredContent: { sessionId: SESSION, status: "deleted" },
    });
    expect(JSON.stringify(resultFromTaskOutcome(outcome))).not.toContain("unconfirmed");
    expect(await session.task(execution.handle.taskId).snapshot()).not.toHaveProperty(
      "statusMessage",
    );
    await session.close();
  });

  it("is created with the delete kind's TTL and poll interval", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client });
    const { json } = await modernCall(handler, P, "tools/call", {
      name: "kiro_delete_session",
      arguments: { sessionId: SESSION },
      _meta: TASKS_CAPABILITY,
    });
    expect(json.result).toMatchObject({
      resultType: "task",
      status: "working",
      ttlMs: TASK_KIND_DEFAULTS.delete.ttlMs,
      pollIntervalMs: TASK_KIND_DEFAULTS.delete.pollIntervalMs,
    });
  });

  it("a cancel is acknowledged and changes nothing: the task still completes when the session is deleted", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    const execution = await session.callTool("kiro_delete_session", { sessionId: SESSION });
    if (execution.kind !== "task") throw new Error("expected a task");
    await session.task(execution.handle.taskId).cancel();
    expect(h.queue.commands.map((c) => c.kind)).toEqual(["delete"]);
    expect(await session.task(execution.handle.taskId).snapshot()).toMatchObject({
      status: "working",
    });
    markDeleted(h);
    expect(await session.task(execution.handle.taskId).snapshot()).toMatchObject({
      status: "completed",
    });
    await session.close();
  });

  it("once the task completes, the session's cloud-session slot is free: a launch at the cap goes through", async () => {
    const h = harness();
    for (let i = 1; i < MAX_CLOUD_SESSIONS; i++) {
      h.seedSession({ id: `busy-${i}`, status: "running" });
    }
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    const launch = { prompt: "next", repos: ["acme/app"] };

    const execution = await session.callTool("kiro_delete_session", { sessionId: SESSION });
    // While the delete waits, the session still counts: a launch is refused (429).
    const refused = await session.callTool("kiro_launch_session", launch);
    expect(resultFromTaskOutcome((await refused.settle()).outcome)).toMatchObject({
      isError: true,
    });

    markDeleted(h);
    expect((await execution.settle()).outcome.status).toBe("completed");
    const launched = await callTool(h.client, P, "kiro_launch_session", launch);
    expect(launched.isError).toBeFalsy();
    expect(h.queue.commands.map((c) => c.kind)).toEqual(["delete", "launch"]);
    await session.close();
  });

  it("another user's requester cannot read the task", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const mine = withTasks(httpPort(handler, P));
    const execution = await mine.callTool("kiro_delete_session", { sessionId: SESSION });
    if (execution.kind !== "task") throw new Error("expected a task");
    const theirs = withTasks(httpPort(handler, principal({ sub: "user-2" })));
    await expect(theirs.task(execution.handle.taskId).snapshot()).rejects.toThrow(/Task not found/);
    // Not even once the session is deleted: "deleted" is the owner's answer only.
    markDeleted(h);
    await expect(theirs.task(execution.handle.taskId).snapshot()).rejects.toThrow(/Task not found/);
    await execution.detach();
    await mine.close();
    await theirs.close();
  });

  it("a delete that fails in the call is a tool error with no task: an unknown session, a missing scope", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    const unknown = await session.callTool("kiro_delete_session", { sessionId: "nope" });
    expect(unknown.kind).toBe("immediate");
    expect(resultFromTaskOutcome((await unknown.settle()).outcome)).toMatchObject({
      isError: true,
    });
    const readOnly = withTasks(
      httpPort(handler, principal({ scopes: ["sessions:read", "sessions:write"] })),
    );
    await expect(
      readOnly.callTool("kiro_delete_session", { sessionId: SESSION }),
    ).rejects.toThrow();
    expect(h.queue.commands).toEqual([]);
    await session.close();
    await readOnly.close();
  });

  it("a request that does not declare Tasks gets { sessionId, status: deleting } with no task", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const { json } = await modernCall(handler, P, "tools/call", {
      name: "kiro_delete_session",
      arguments: { sessionId: SESSION },
    });
    expect(json.result.taskId).toBeUndefined();
    expect(json.result.structuredContent).toEqual({ sessionId: SESSION, status: "deleting" });
    const inProcess = await callTool(harness().client, P, "kiro_delete_session", {
      sessionId: SESSION,
    });
    expect(inProcess.structuredContent).toEqual({ sessionId: SESSION, status: "deleting" });
  });
});

describe("the delete store", () => {
  it("a session already deleted is a completed task at once", async () => {
    const h = harness("deleted");
    const store = new DeleteTaskStore({ client: h.client, principal: () => P });
    const handle = await store.create({
      ttlMs: 60_000,
      context: { kind: "delete", sessionId: SESSION },
    });
    expect(handle.status).toBe("completed");
    expect(await store.get(handle.taskId)).toMatchObject({
      status: "completed",
      result: { structuredContent: { sessionId: SESSION, status: "deleted" } },
    });
  });

  it("refuses a create for a session the caller cannot read", async () => {
    const h = harness();
    const store = new DeleteTaskStore({
      client: h.client,
      principal: () => principal({ sub: "user-2" }),
    });
    await expect(
      store.create({ ttlMs: 60_000, context: { kind: "delete", sessionId: SESSION } }),
    ).rejects.toThrow(/cannot be read/);
  });

  it("a delete that Kiro does not confirm is a working task for the whole time it is tried, and then not found", async () => {
    const h = harness("running");
    let now = 1_000;
    const store = new DeleteTaskStore({ client: h.client, principal: () => P, now: () => now });
    const handle = await store.create({
      ttlMs: TASK_KIND_DEFAULTS.delete.ttlMs,
      context: { kind: "delete", sessionId: SESSION },
    });
    const HOUR = 60 * 60 * 1000;

    // The bridge tries for 24 hours from the mark, and the attempt after that closes the record: up
    // to 15 minutes later. The reconcile sends a command that was lost 25 hours after the mark, at
    // its next run (every 6 hours). The task says the same words, "working", through all of it.
    for (const hours of [
      0.5,
      1,
      12,
      23,
      24.25,
      DELETE_RESEND_AFTER_MS / HOUR + RECONCILE_INTERVAL_HOURS,
    ]) {
      now = 1_000 + hours * HOUR;
      expect(await store.get(handle.taskId), `after ${hours} hours`).toMatchObject({
        status: "working",
        statusMessage: DELETING_MESSAGE,
      });
    }
    expect(TASK_KIND_DEFAULTS.delete.ttlMs).toBe(DELETE_TASK_TTL_MS);
    expect(TASK_KIND_DEFAULTS.delete.ttlMs).toBeGreaterThan(
      DELETE_RETRY_WINDOW_MS + 15 * 60 * 1000,
    );
    expect(TASK_KIND_DEFAULTS.delete.ttlMs).toBeGreaterThan(
      DELETE_RESEND_AFTER_MS + RECONCILE_INTERVAL_HOURS * HOUR,
    );
    // Then the task is gone, like any task past its TTL.
    now = 1_000 + DELETE_TASK_TTL_MS + 1;
    expect(await store.get(handle.taskId)).toBeUndefined();
  });

  it("a task past its TTL is not found", async () => {
    const h = harness();
    let now = 1_000;
    const store = new DeleteTaskStore({ client: h.client, principal: () => P, now: () => now });
    const handle = await store.create({
      ttlMs: 500,
      context: { kind: "delete", sessionId: SESSION },
    });
    now += 501;
    expect(await store.get(handle.taskId)).toBeUndefined();
  });
});

describe("kiro_delete_session over stdio", () => {
  it("answers with a task that completes when the session is deleted", async () => {
    const h = harness();
    const [server, peer] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(
      createMcpServerFactory({ client: h.client, principal: () => P, tasks: TASKS }),
      { transport: server },
    );
    const inbox: RpcAnswer[] = [];
    peer.onmessage = (m) => {
      inbox.push(m as RpcAnswer);
    };
    await peer.start();
    let id = 0;
    const ask = async (message: Record<string, unknown>) => {
      const mine = ++id;
      await peer.send({ ...message, id: mine } as never);
      await vi.waitFor(() => expect(inbox.some((m) => m.id === mine)).toBe(true));
      return inbox.find((m) => m.id === mine) as RpcAnswer;
    };
    const session = withTasks(pipePort(ask));
    const execution = await session.callTool("kiro_delete_session", { sessionId: SESSION });
    expect(execution.kind).toBe("task");
    markDeleted(h);
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("completed");
    await session.close();
    await handle.close();
  });
});

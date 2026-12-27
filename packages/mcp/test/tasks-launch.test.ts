/**
 * kiro_launch_session answers with a task for the session's first turn (?4), driven by the Tasks
 * requester published with the extension (@modelcontextprotocol/ext-tasks/client) over /mcp and
 * over stdio. The test plays the bridge: it moves the first turn's records from the queue entry
 * the API wrote (delivered, while the sandbox starts) to a running and a settled turn.
 */

import { resultFromTaskOutcome, withTasks } from "@modelcontextprotocol/ext-tasks/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { MAX_CLOUD_SESSIONS, sessionPk, turnSk } from "@nikovirtala/kiro-remote-core";
import { describe, expect, it, vi } from "vitest";
import { createHttpTransportHandler } from "../src/http-transport.ts";
import { callTool, createMcpServerFactory } from "../src/server.ts";
import {
  buildInProcess,
  type InProcHarness,
  modernCall,
  principal,
  type RpcAnswer,
} from "./helpers.ts";
import { failQueued, seedCompletion } from "./tasks-fixtures.ts";
import { httpPort, pipePort } from "./tasks-port.ts";

const P = principal();
const TASKS = { defaultPollIntervalMs: 10 } as const;
const SESSION = "01KB0SESSION0000000LAUNCH01";
const TURN = "01KB0TURN00000000000LAUNCH1";
const LAUNCH = { prompt: "rename the flag", repos: ["acme/app"] };

/** The API mints the session id, the first turn's id, then the command id. */
const harness = (opts: { allowedRepos?: string[] } = {}) =>
  buildInProcess({ ids: [SESSION, TURN, "cmd-1"], ...opts });

async function putTurn(h: InProcHarness, status: string, stopReason: string | null = null) {
  // Seeded on the fake table as it is: `putTurn` writes a turn's row once (ADR 8kq404jn), and
  // these tests move the row from running to its end.
  h.ddb.put({
    PK: sessionPk(SESSION),
    SK: turnSk(TURN),
    id: TURN,
    sessionId: SESSION,
    prompt: LAUNCH.prompt,
    status: status as never,
    stopReason,
    startedAt: "2026-11-29T21:00:01.000Z",
    endedAt: status === "running" ? null : "2026-11-29T21:00:09.000Z",
    metering: null,
  } as never);
}

/** The bridge provisions the sandbox, starts the first turn, and it completes with its text. */
async function runFirstTurn(h: InProcHarness) {
  await putTurn(h, "running");
  await h.repo.startQueuedPrompt(SESSION, TURN);
  h.seedEvent(SESSION, 1, {
    turnId: TURN,
    payload: { content: { type: "text", text: "Renamed the flag." } },
  });
  seedCompletion(h, SESSION, 2, TURN);
  await putTurn(h, "completed");
}

describe("kiro_launch_session over /mcp", () => {
  it("answers with a task that says the sandbox is starting, then follows the first turn to its text", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));

    const execution = await session.callTool("kiro_launch_session", LAUNCH);
    expect(execution.kind).toBe("task");
    if (execution.kind !== "task") throw new Error("expected a task");

    const provisioning = await session.task(execution.handle.taskId).snapshot();
    expect(provisioning).toMatchObject({
      status: "working",
      statusMessage: "The session's sandbox is starting.",
    });

    await putTurn(h, "running");
    await h.repo.startQueuedPrompt(SESSION, TURN);
    expect(await session.task(execution.handle.taskId).snapshot()).toMatchObject({
      status: "working",
      statusMessage: "The turn is running.",
    });

    h.seedEvent(SESSION, 1, {
      turnId: TURN,
      payload: { content: { type: "text", text: "Renamed the flag." } },
    });
    seedCompletion(h, SESSION, 2, TURN);
    await putTurn(h, "completed");
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("completed");
    expect(resultFromTaskOutcome(outcome)).toMatchObject({
      content: [{ type: "text", text: "Renamed the flag." }],
      structuredContent: {
        sessionId: SESSION,
        turnId: TURN,
        status: "completed",
        text: "Renamed the flag.",
      },
    });
    expect(h.queue.commands.map((c) => c.kind)).toEqual(["launch"]);
    await session.close();
  });

  it("a sandbox that never provisions settles the task as failed with session_failed", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    const execution = await session.callTool("kiro_launch_session", LAUNCH);
    expect(execution.kind).toBe("task");
    await h.repo.patchSession(SESSION, { status: "failed" });
    // The queue's failure, as the settle of a failed session writes it.
    failQueued(h, SESSION, TURN, "session_failed");
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error.message).toBe("The session's sandbox could not be started.");
      expect(outcome.error.data).toMatchObject({ turnId: TURN, reason: "session_failed" });
    }
    await session.close();
  });

  it("a retry with the same idempotency key launches once and follows the same first turn", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    const args = { ...LAUNCH, idempotencyKey: "launch-once" };
    const first = await session.callTool("kiro_launch_session", args);
    const retry = await session.callTool("kiro_launch_session", args);
    expect([first.kind, retry.kind]).toEqual(["task", "task"]);
    await runFirstTurn(h);
    const turns = [];
    for (const execution of [first, retry]) {
      const { outcome } = await execution.settle();
      turns.push(
        (resultFromTaskOutcome(outcome) as { structuredContent: { turnId: string } })
          .structuredContent.turnId,
      );
    }
    expect(turns).toEqual([TURN, TURN]);
    expect(h.queue.commands.map((c) => c.kind)).toEqual(["launch"]);
    await session.close();
  });

  it("a launch refused in the call is a tool error with no task: a repo outside the allow-list (403)", async () => {
    const h = harness({ allowedRepos: ["acme/other"] });
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    const execution = await session.callTool("kiro_launch_session", LAUNCH);
    expect(execution.kind).toBe("immediate");
    const { outcome } = await execution.settle();
    expect(resultFromTaskOutcome(outcome)).toMatchObject({ isError: true });
    expect(h.queue.commands).toEqual([]);
    await session.close();
  });

  it("a launch refused in the call is a tool error with no task: the cloud-session cap (429)", async () => {
    const h = harness();
    for (let i = 0; i < MAX_CLOUD_SESSIONS; i++) {
      h.seedSession({ id: `busy-${i}`, status: "running" });
    }
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const session = withTasks(httpPort(handler, P));
    const execution = await session.callTool("kiro_launch_session", LAUNCH);
    expect(execution.kind).toBe("immediate");
    const { outcome } = await execution.settle();
    expect(resultFromTaskOutcome(outcome)).toMatchObject({ isError: true });
    expect(h.queue.commands).toEqual([]);
    await session.close();
  });

  it("a request that does not declare Tasks gets { sessionId, turnId } with the first turn's id, and no task", async () => {
    const h = harness();
    const handler = createHttpTransportHandler({ client: h.client, tasks: TASKS });
    const { json } = await modernCall(handler, P, "tools/call", {
      name: "kiro_launch_session",
      arguments: LAUNCH,
    });
    expect(json.result.taskId).toBeUndefined();
    expect(json.result.structuredContent).toEqual({ sessionId: SESSION, turnId: TURN });
  });

  it("the in-process client (the 2025 era's path) answers { sessionId, turnId } too", async () => {
    const h = harness();
    const out = await callTool(h.client, P, "kiro_launch_session", LAUNCH);
    expect(out.structuredContent).toEqual({ sessionId: SESSION, turnId: TURN });
  });
});

describe("kiro_launch_session over stdio", () => {
  it("answers with a task and follows the first turn to its text", async () => {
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
    const execution = await session.callTool("kiro_launch_session", LAUNCH);
    expect(execution.kind).toBe("task");
    if (execution.kind !== "task") throw new Error("expected a task");
    expect(await session.task(execution.handle.taskId).snapshot()).toMatchObject({
      status: "working",
      statusMessage: "The session's sandbox is starting.",
    });
    await runFirstTurn(h);
    const { outcome } = await execution.settle();
    expect(outcome.status).toBe("completed");
    expect(resultFromTaskOutcome(outcome)).toMatchObject({
      content: [{ type: "text", text: "Renamed the flag." }],
    });
    await session.close();
    await handle.close();
  });
});
